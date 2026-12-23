import { createHash } from "crypto";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import {
  HttpsError,
  onCall,
  type CallableOptions,
  type CallableRequest,
} from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import {
  emptySocialCounts,
  emptySocialDocs,
  loadAccountDeletionSocialDocs,
  planAccountDeletionSocialOperations,
  applySocialCleanupOperation,
  socialCountsFromDocs,
  type AccountDeletionSocialDocs,
  type SocialCleanupOperation,
} from "./accountDeletionSocialCleanup";
import {
  applyMeetingCleanupOperation,
  emptyMeetingCounts,
  emptyMeetingDocs,
  loadAccountDeletionMeetingDocs,
  meetingCountsFromDocs,
  planAccountDeletionMeetingOperations,
  type AccountDeletionMeetingDocs,
  type MeetingCleanupOperation,
} from "./accountDeletionMeetingCleanup";
import { neutraliseNotificationDispatchLogOrThrow } from "./notificationDispatchLogAccountDeletion";
import { purgeResidualRecordsForDeletedUserOrThrow } from "./accountDeletionResidualRecords";
import { onboardingPhotoStoragePrefix } from "./onboardingPhotoRequirement";
import {
  resolveAccountDeletionOwner,
  type AccountDeletionOwner,
} from "./accountDeletionAuthorization";
import { releaseAdultIdentityOwnership } from "./adultIdentityOwnership";
import { kakaoIdentityHash } from "./kakaoIdentityLink";
import { captureBlockCarryover } from "./safety/blockCarryover";
import { SAFETY_IDENTITY_HMAC_KEY as SANCTION_IDENTITY_HMAC_KEY } from "./safety/identity";
import {
  DELETION_LOCK_SANCTION_FIELD,
  captureSafetyIdentityOnUserMutation,
} from "./safety/store";
import { normalizeYonseiEmail } from "./studentVerificationEmail";

const DEFAULT_SOURCE_PHOTO_BUCKET = "seolleyeon-final-private-source-photos";
const DEFAULT_AVATAR_TEMP_BUCKET = "seolleyeon-final-avatar-temp";
const DEFAULT_APPROVED_AVATAR_BUCKET = "seolleyeon-final-approved-avatars";
const DEFAULT_CHAT_PROFILE_PHOTO_BUCKET = "seolleyeon-final-chat-profile-photos";
const CLEANUP_REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
const ALLOWED_REASONS = new Set(["consent_withdrawal", "account_deletion"]);
const ACTIVE_JOB_STATUSES = new Set([
  "queued",
  "running",
  "qa_pending",
  "preview_ready",
  "needs_review",
  "no_previewable",
  "no_previewable_candidates",
  "retryable_failed",
  "pending",
  "generating",
]);

export const CLEANUP_AVATAR_MEDIA_CALLABLE_OPTIONS: CallableOptions = {
  timeoutSeconds: 120,
  memory: "512MiB",
  invoker: "public",
  enforceAppCheck: true,
  // Every deletion of an account with a verified mailbox records its safety
  // identity (keyed mailbox HMAC) before anything is deleted (09 §2.2).
  secrets: [SANCTION_IDENTITY_HMAC_KEY],
};

export type AvatarCleanupReason = "consent_withdrawal" | "account_deletion";

export type AvatarCleanupCounts = {
  storageObjectsDeleted: number;
  candidatesSanitized: number;
  jobsCancelled: number;
  privateMediaSanitized: number;
  usersSanitized: number;
  clipEmbeddingsDeleted: number;
  cleanupRequestsUpdated: number;
  publicUsersDeleted: number;
  authUsersDeleted: number;
  skippedUnsafeRefs: number;
  userPrivateDeleted: number;
  phoneHashIndexDeleted: number;
  userPrivateVerificationDeleted: number;
  verifiedPhoneHashIndexOwnersDeleted: number;
  deviceTokensDeleted: number;
  notificationsDeleted: number;
  contactBlockedHashesDeleted: number;
  contactBlockedHashIndexOwnersDeleted: number;
  blockTargetsDeleted: number;
  reverseBlockTargetsDeleted: number;
  recommendationExclusionTargetsDeleted: number;
  reverseRecommendationExclusionTargetsDeleted: number;
  kakaoFriendPairsDeleted: number;
  studentEmailBindingsDeleted: number;
  kakaoIdentitiesDeleted: number;
  interactionsDeleted: number;
  asksDeleted: number;
  friendshipsDeleted: number;
  friendEdgesDeleted: number;
  matchesEnded: number;
  chatRoomsClosed: number;
  recEventsDeleted: number;
  bambooPostsSoftDeleted: number;
  bambooCommentsSoftDeleted: number;
  friendInvitesScrubbed: number;
  eventTeamMembershipsRemoved: number;
  eventTeamInvitesCancelled: number;
  chatMessagesAnonymized: number;
  // P1-5
  groupChatRoomsDetached: number;
  onboardingPhotoObjectsDeleted: number;
  blindMeetingDnaDeleted: number;
  blindMeetingApplicationsClosed: number;
  blindMeetingPublicProfilesScrubbed: number;
  blindMeetingPartyMembersScrubbed: number;
  blindMeetingPartyMembershipsDeleted: number;
  blindMeetingStatsDeleted: number;
};

export type AccountDeletionDocs = {
  phoneHash: string | null;
  verifiedPhoneHash: string | null;
  deviceTokenIds: string[];
  notificationIds: string[];
  /** P0-3: users/{uid}/bambooHiddenContent — what this user reported in Bamboo. */
  bambooHiddenContentIds?: string[];
  contactBlockedHashIds: string[];
  blockTargetIds: string[];
  reverseBlockViewerUids: string[];
  recommendationExclusionTargetIds: string[];
  reverseRecommendationExclusionViewerUids: string[];
  // kakao-friend-pairs contract §9: pair docs this uid is a member of.
  kakaoFriendPairIds: string[];
  // Identity-contract PII: only ids whose documents name this uid as
  // `appUserId` are ever listed here (verified again at apply time).
  studentEmailBindingIds: string[];
  kakaoIdentityHashIds: string[];
  social: AccountDeletionSocialDocs;
  /** P1-5: blind-meeting personal data keyed by / naming this uid. */
  meeting: AccountDeletionMeetingDocs;
  /**
   * P1-5: server-written onboarding source photographs
   * (users/{uid}/onboarding/photos/*) listed from Storage at load time.
   */
  onboardingPhotoObjects: GcsRef[];
};

export type AvatarCleanupResponse = {
  status: "completed";
  counts: AvatarCleanupCounts;
};

type ResolvedCleanupUser = {
  userId: string;
  email: string;
  data: Record<string, unknown>;
};

type ResolveCleanupUser = (
  auth: CallableRequest<unknown>["auth"],
) => Promise<ResolvedCleanupUser>;

type GcsRef = {
  bucket: string;
  path: string;
};

export type CleanupDocs = {
  userData: Record<string, unknown>;
  privateMediaData: Record<string, unknown>;
  candidateDocs: Array<{ id: string; data: Record<string, unknown> }>;
  jobDocs: Array<{ id: string; data: Record<string, unknown> }>;
  existingRequest?: Record<string, unknown> | null;
  accountDeletionDocs: AccountDeletionDocs;
};

export type CleanupOperation =
  | { kind: "markPending"; requestId: string; reason: AvatarCleanupReason }
  | { kind: "deleteStorage"; ref: GcsRef }
  | { kind: "sanitizeCandidate"; id: string; reason: AvatarCleanupReason }
  | { kind: "cancelJob"; id: string; reason: AvatarCleanupReason }
  | { kind: "sanitizePrivateMedia"; reason: AvatarCleanupReason }
  | { kind: "deleteClipEmbedding" }
  | { kind: "sanitizeUser"; reason: AvatarCleanupReason }
  | { kind: "writeAudit"; reason: AvatarCleanupReason; counts: AvatarCleanupCounts }
  | { kind: "markCompleted"; requestId: string; response: AvatarCleanupResponse }
  | { kind: "deletePublicUser" }
  | { kind: "deletePublicProfile" }
  | { kind: "deleteAuthUser" }
  | { kind: "lockAccountForDeletion" }
  | { kind: "deleteUserPrivate" }
  | { kind: "deletePhoneHashIndex"; phoneHash: string }
  | { kind: "deleteUserPrivateVerification" }
  | { kind: "deleteVerifiedPhoneHashIndexOwner"; phoneHash: string }
  | { kind: "deleteDeviceToken"; tokenId: string }
  | { kind: "deleteNotification"; notificationId: string }
  | { kind: "deleteBambooHiddenContent"; key: string }
  | { kind: "deleteContactBlockedHash"; phoneHash: string }
  | { kind: "deleteContactBlockedHashIndexOwner"; phoneHash: string }
  | { kind: "deleteBlockTarget"; targetUid: string }
  | { kind: "deleteReverseBlockTarget"; viewerUid: string }
  | { kind: "deleteRecommendationExclusionTarget"; targetUid: string }
  | { kind: "deleteReverseRecommendationExclusionTarget"; viewerUid: string }
  | { kind: "deleteKakaoFriendPair"; pairId: string }
  | { kind: "deleteStudentEmailBinding"; emailHash: string }
  | { kind: "deleteKakaoIdentity"; kakaoIdentityHash: string }
  | SocialCleanupOperation
  | MeetingCleanupOperation;

export type CleanupExecutor = {
  load(uid: string, requestId: string): Promise<CleanupDocs>;
  apply(operation: CleanupOperation): Promise<void>;
};

/** Minimal Storage file surface used by the generation-aware delete. */
export type CleanupStorageFile = {
  exists(): Promise<[boolean, ...unknown[]]>;
  getMetadata(): Promise<[{ generation?: string | number }, ...unknown[]]>;
  delete(options?: { ifGenerationMatch?: number; ignoreNotFound?: boolean }): Promise<unknown>;
};

/**
 * Deletes exactly the object generation that was observed. A missing object is
 * a no-op (already gone); a generation mismatch (412) is rethrown so the
 * cleanup request stays retryable and Firestore metadata is never sanitized
 * ahead of an object that was replaced concurrently.
 */
export async function deleteStorageObjectWithGenerationMatch(
  file: CleanupStorageFile,
): Promise<"deleted" | "missing"> {
  const [exists] = await file.exists();
  if (!exists) return "missing";
  const [metadata] = await file.getMetadata();
  const generation = Number(metadata.generation);
  if (!Number.isFinite(generation) || generation <= 0) {
    throw new Error("avatar_cleanup_object_generation_unavailable");
  }
  await file.delete({ ifGenerationMatch: generation });
  return "deleted";
}

export type CleanupExecutorOptions = {
  /**
   * "require" (default, app withdrawal): users/{uid} is expected to exist.
   * "skip_if_missing" (deleted-account purge): never create a users stub for an
   * identity that no longer exists; user-document operations are skipped.
   */
  userDocPolicy?: "require" | "skip_if_missing";
};

function envValue(name: string, fallback: string): string {
  const value = process.env[name]?.trim();
  return value && value.length > 0 ? value : fallback;
}

function sourcePhotoBucket(): string {
  return envValue("SOURCE_PHOTO_BUCKET", DEFAULT_SOURCE_PHOTO_BUCKET);
}

function avatarTempBucket(): string {
  return envValue("AVATAR_TEMP_BUCKET", DEFAULT_AVATAR_TEMP_BUCKET);
}

function approvedAvatarBucket(): string {
  return envValue("APPROVED_AVATAR_BUCKET", DEFAULT_APPROVED_AVATAR_BUCKET);
}

function chatProfilePhotoBucket(): string {
  return envValue(
    "CHAT_PROFILE_PHOTO_BUCKET",
    DEFAULT_CHAT_PROFILE_PHOTO_BUCKET,
  );
}

/**
 * P1-5: the bucket uploadOnboardingPhoto writes to — the project's default
 * bucket (getStorage().bucket()). Resolved lazily so pure planning code and
 * tests without an initialised app keep working; an unresolvable default
 * means no onboarding object can be matched (fail closed, counted as unsafe).
 */
export function onboardingPhotoBucket(): string {
  const configured = envValue("ONBOARDING_PHOTO_BUCKET", "");
  if (configured) return configured;
  try {
    return getStorage().bucket().name;
  } catch {
    return "";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readMap(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function requirePathSegment(value: string, label: string): string {
  const normalized = value.trim();
  if (!/^[A-Za-z0-9_-]+$/.test(normalized)) {
    throw new HttpsError(
      "invalid-argument",
      `${label} is not a safe path segment.`,
    );
  }
  return normalized;
}

/**
 * Firestore document IDs may contain punctuation such as `:`, which is
 * present in normal iOS FCM registration tokens. They must still be one path
 * segment: non-empty and never contain a slash. This intentionally remains
 * stricter for app-owned IDs via requirePathSegment above.
 */
export function requireFirestoreDocumentId(value: string, label: string): string {
  const normalized = value.trim();
  if (
    !normalized ||
    normalized.includes("/") ||
    normalized === "." ||
    normalized === ".." ||
    /^__.*__$/.test(normalized)
  ) {
    throw new HttpsError(
      "invalid-argument",
      `${label} is not a safe Firestore document ID.`,
    );
  }
  return normalized;
}

function parseGcsUri(value: string): GcsRef | null {
  const match = value.match(/^(?:gs|gcs):\/\/([^/]+)\/(.+)$/);
  if (!match) return null;
  const bucket = match[1].trim();
  const path = match[2].trim();
  if (!bucket || !path || path.startsWith("/") || path.includes("..")) {
    return null;
  }
  return { bucket, path };
}

function gcsRefFromFields(
  value: unknown,
  bucketField = "storageBucket",
  pathField = "storagePath",
): GcsRef | null {
  const data = readMap(value);
  const gcsUri = asString(data.gcsUri);
  if (gcsUri) return parseGcsUri(gcsUri);
  const bucket = asString(data[bucketField]);
  const path = asString(data[pathField]);
  if (!bucket || !path || path.startsWith("/") || path.includes("..")) {
    return null;
  }
  return { bucket, path };
}

export function isUidBoundCleanupRef(ref: GcsRef, uid: string): boolean {
  const safeUid = requirePathSegment(uid, "uid");
  const allowed: Array<{ bucket: string; prefix: string }> = [
    { bucket: sourcePhotoBucket(), prefix: `users/${safeUid}/source/` },
    { bucket: avatarTempBucket(), prefix: `users/${safeUid}/candidates/` },
    { bucket: avatarTempBucket(), prefix: `users/${safeUid}/jobs/` },
    { bucket: approvedAvatarBucket(), prefix: `users/${safeUid}/avatar/` },
    { bucket: chatProfilePhotoBucket(), prefix: `users/${safeUid}/chat-profile/` },
  ];
  const onboardingBucket = onboardingPhotoBucket();
  if (onboardingBucket) {
    allowed.push({ bucket: onboardingBucket, prefix: onboardingPhotoStoragePrefix(safeUid) });
  }
  return allowed.some(
    (item) => item.bucket.length > 0 && ref.bucket === item.bucket && ref.path.startsWith(item.prefix),
  );
}

/** Storage listing surface used to enumerate onboarding photo objects. */
export type OnboardingPhotoBucketLike = {
  name: string;
  getFiles(options: { prefix: string; autoPaginate?: boolean }): Promise<[Array<{ name: string }>, ...unknown[]]>;
};

/** P1-5: every object under the uid's onboarding prefix (nothing else). */
export async function listOnboardingPhotoObjects(
  bucket: OnboardingPhotoBucketLike,
  uid: string,
): Promise<GcsRef[]> {
  const safeUid = requirePathSegment(uid, "uid");
  const prefix = onboardingPhotoStoragePrefix(safeUid);
  const [files] = await bucket.getFiles({ prefix, autoPaginate: true });
  return files
    .map((file) => asString(file.name))
    .filter((name) => name.startsWith(prefix) && !name.includes(".."))
    .map((name) => ({ bucket: bucket.name, path: name }));
}

function emptyCounts(): AvatarCleanupCounts {
  return {
    storageObjectsDeleted: 0,
    candidatesSanitized: 0,
    jobsCancelled: 0,
    privateMediaSanitized: 0,
    usersSanitized: 0,
    clipEmbeddingsDeleted: 0,
    cleanupRequestsUpdated: 0,
    publicUsersDeleted: 0,
    authUsersDeleted: 0,
    skippedUnsafeRefs: 0,
    userPrivateDeleted: 0,
    phoneHashIndexDeleted: 0,
    userPrivateVerificationDeleted: 0,
    verifiedPhoneHashIndexOwnersDeleted: 0,
    deviceTokensDeleted: 0,
    notificationsDeleted: 0,
    contactBlockedHashesDeleted: 0,
    contactBlockedHashIndexOwnersDeleted: 0,
    blockTargetsDeleted: 0,
    reverseBlockTargetsDeleted: 0,
    recommendationExclusionTargetsDeleted: 0,
    reverseRecommendationExclusionTargetsDeleted: 0,
    kakaoFriendPairsDeleted: 0,
    studentEmailBindingsDeleted: 0,
    kakaoIdentitiesDeleted: 0,
    ...emptySocialCounts(),
    ...emptyMeetingCounts(),
    onboardingPhotoObjectsDeleted: 0,
  };
}

const BLOCKS_TARGET_PATH = /^blocks\/([^/]+)\/targets\/([^/]+)$/;
const RECOMMENDATION_EXCLUSION_TARGET_PATH =
  /^recommendationExclusions\/([^/]+)\/targets\/([^/]+)$/;

export function isBlocksTargetRefPath(path: string, targetUid: string): boolean {
  const match = path.match(BLOCKS_TARGET_PATH);
  return match !== null && match[2] === targetUid;
}

/**
 * Reverse viewers of a uid's blocks and recommendation exclusions.
 *
 * Both contracts are written symmetrically in one atomic write
 * (reportAndBlockUser and contact blocks: blocks/{A}/targets/{B} +
 * blocks/{B}/targets/{A}; kakao-friend avoidance:
 * recommendationExclusions/{A}/targets/{B} + /{B}/targets/{A}), so the set of
 * viewers whose target subcollection names this uid equals the uid's own
 * target ids. This replaces a collection-group `documentId() == uid` filter
 * that Firestore rejects for bare ids (the account_deletion cleanup threw on
 * every request since 2026-07-29).
 */
export function deriveReverseTargetViewerUids(params: {
  uid: string;
  blockTargetIds: string[];
  recommendationExclusionTargetIds: string[];
}): { reverseBlockViewerUids: string[]; reverseRecommendationExclusionViewerUids: string[] } {
  const own = (ids: string[]) =>
    Array.from(new Set(ids.map((id) => id.trim()).filter((id) => id && id !== params.uid)));
  return {
    reverseBlockViewerUids: own(params.blockTargetIds),
    reverseRecommendationExclusionViewerUids: own(params.recommendationExclusionTargetIds),
  };
}

export function isRecommendationExclusionTargetRefPath(
  path: string,
  targetUid: string,
): boolean {
  const match = path.match(RECOMMENDATION_EXCLUSION_TARGET_PATH);
  return match !== null && match[2] === targetUid;
}

export function accountDeletionDocsFromParts(
  parts: Partial<AccountDeletionDocs> = {},
): AccountDeletionDocs {
  return {
    phoneHash: parts.phoneHash ?? null,
    verifiedPhoneHash: parts.verifiedPhoneHash ?? null,
    deviceTokenIds: parts.deviceTokenIds ?? [],
    notificationIds: parts.notificationIds ?? [],
    bambooHiddenContentIds: parts.bambooHiddenContentIds ?? [],
    contactBlockedHashIds: parts.contactBlockedHashIds ?? [],
    blockTargetIds: parts.blockTargetIds ?? [],
    reverseBlockViewerUids: parts.reverseBlockViewerUids ?? [],
    recommendationExclusionTargetIds:
      parts.recommendationExclusionTargetIds ?? [],
    reverseRecommendationExclusionViewerUids:
      parts.reverseRecommendationExclusionViewerUids ?? [],
    kakaoFriendPairIds: parts.kakaoFriendPairIds ?? [],
    studentEmailBindingIds: parts.studentEmailBindingIds ?? [],
    kakaoIdentityHashIds: parts.kakaoIdentityHashIds ?? [],
    social: parts.social ?? emptySocialDocs(),
    meeting: parts.meeting ?? emptyMeetingDocs(),
    onboardingPhotoObjects: parts.onboardingPhotoObjects ?? [],
  };
}

export function planAccountDeletionPiiOperations(params: {
  uid: string;
  docs: AccountDeletionDocs;
}): CleanupOperation[] {
  const uid = requirePathSegment(params.uid, "uid");
  const docs = params.docs;
  const operations: CleanupOperation[] = [];

  for (const tokenId of docs.deviceTokenIds) {
    operations.push({ kind: "deleteDeviceToken", tokenId });
  }
  for (const notificationId of docs.notificationIds) {
    operations.push({ kind: "deleteNotification", notificationId });
  }
  // Deleting users/{uid} does not delete its subcollections; without this the
  // deleted account's uid stayed linked to the Bamboo content it reported.
  for (const key of docs.bambooHiddenContentIds ?? []) {
    operations.push({ kind: "deleteBambooHiddenContent", key });
  }
  for (const phoneHash of docs.contactBlockedHashIds) {
    operations.push({ kind: "deleteContactBlockedHash", phoneHash });
    operations.push({
      kind: "deleteContactBlockedHashIndexOwner",
      phoneHash,
    });
  }
  if (docs.phoneHash) {
    operations.push({ kind: "deletePhoneHashIndex", phoneHash: docs.phoneHash });
  }
  operations.push({ kind: "deleteUserPrivate" });
  if (docs.verifiedPhoneHash) {
    operations.push({
      kind: "deleteVerifiedPhoneHashIndexOwner",
      phoneHash: docs.verifiedPhoneHash,
    });
  }
  operations.push({ kind: "deleteUserPrivateVerification" });
  for (const targetUid of docs.blockTargetIds) {
    operations.push({ kind: "deleteBlockTarget", targetUid });
  }
  for (const viewerUid of docs.reverseBlockViewerUids) {
    if (viewerUid === uid) continue;
    operations.push({ kind: "deleteReverseBlockTarget", viewerUid });
  }
  for (const targetUid of docs.recommendationExclusionTargetIds) {
    operations.push({ kind: "deleteRecommendationExclusionTarget", targetUid });
  }
  for (const viewerUid of docs.reverseRecommendationExclusionViewerUids) {
    if (viewerUid === uid) continue;
    operations.push({
      kind: "deleteReverseRecommendationExclusionTarget",
      viewerUid,
    });
  }
  // kakao-friend-pairs contract §9: every pair doc this uid is a member of is
  // deleted (chunked per-doc operations, idempotent). The bilateral exclusion
  // docs are already covered by the source-agnostic target deletions above.
  for (const pairId of docs.kakaoFriendPairIds) {
    operations.push({ kind: "deleteKakaoFriendPair", pairId });
  }
  // Identity-contract PII (auth re-architecture §5): the mailbox binding and
  // the Kakao identity mapping are deleted only when they name this uid.
  for (const emailHash of docs.studentEmailBindingIds) {
    operations.push({ kind: "deleteStudentEmailBinding", emailHash });
  }
  for (const identityHash of docs.kakaoIdentityHashIds) {
    operations.push({ kind: "deleteKakaoIdentity", kakaoIdentityHash: identityHash });
  }
  operations.push(
    ...planAccountDeletionSocialOperations({ uid, docs: docs.social }),
  );
  // P1-5: blind-meeting personal data and the onboarding source photographs.
  operations.push(
    ...planAccountDeletionMeetingOperations({ uid, docs: docs.meeting }),
  );
  for (const ref of uniqueUidBoundRefs(uid, docs.onboardingPhotoObjects).refs) {
    operations.push({ kind: "deleteStorage", ref });
  }

  return operations;
}

function applyAccountDeletionCounts(
  counts: AvatarCleanupCounts,
  uid: string,
  docs: AccountDeletionDocs,
): void {
  counts.userPrivateDeleted = 1;
  counts.phoneHashIndexDeleted = docs.phoneHash ? 1 : 0;
  counts.userPrivateVerificationDeleted = 1;
  counts.verifiedPhoneHashIndexOwnersDeleted = docs.verifiedPhoneHash ? 1 : 0;
  counts.deviceTokensDeleted = docs.deviceTokenIds.length;
  counts.notificationsDeleted = docs.notificationIds.length;
  counts.contactBlockedHashesDeleted = docs.contactBlockedHashIds.length;
  counts.contactBlockedHashIndexOwnersDeleted = docs.contactBlockedHashIds.length;
  counts.blockTargetsDeleted = docs.blockTargetIds.length;
  counts.reverseBlockTargetsDeleted = docs.reverseBlockViewerUids.filter(
    (viewerUid) => viewerUid !== uid,
  ).length;
  counts.recommendationExclusionTargetsDeleted =
    docs.recommendationExclusionTargetIds.length;
  counts.reverseRecommendationExclusionTargetsDeleted =
    docs.reverseRecommendationExclusionViewerUids.filter(
      (viewerUid) => viewerUid !== uid,
    ).length;
  counts.kakaoFriendPairsDeleted = docs.kakaoFriendPairIds.length;
  counts.studentEmailBindingsDeleted = docs.studentEmailBindingIds.length;
  counts.kakaoIdentitiesDeleted = docs.kakaoIdentityHashIds.length;
  Object.assign(counts, socialCountsFromDocs(docs.social));
  Object.assign(counts, meetingCountsFromDocs(docs.meeting));
  counts.onboardingPhotoObjectsDeleted = uniqueUidBoundRefs(
    uid,
    docs.onboardingPhotoObjects,
  ).refs.length;
}

function requestDocId(uid: string, clientRequestId: string): string {
  return createHash("sha256")
    .update(`${uid}:${clientRequestId}:avatar_cleanup_v1`)
    .digest("hex")
    .slice(0, 32);
}

function uidHash(uid: string): string {
  return createHash("sha256").update(uid).digest("hex").slice(0, 16);
}

function safeErrorLogFields(error: unknown): {
  errorType: string;
  errorCode?: string | number;
} {
  const errorCode = isRecord(error) ? error.code : undefined;
  return {
    errorType:
      error instanceof HttpsError
        ? "HttpsError"
        : error instanceof Error
          ? "Error"
          : typeof error,
    ...(typeof errorCode === "string" || typeof errorCode === "number"
      ? { errorCode }
      : {}),
  };
}

export function requireAvatarCleanupRequest(value: unknown): {
  clientRequestId: string;
  reason: AvatarCleanupReason;
} {
  const data = readMap(value);
  const clientRequestId = asString(data.clientRequestId);
  const reason = asString(data.reason);
  if (!CLEANUP_REQUEST_ID.test(clientRequestId)) {
    throw new HttpsError("invalid-argument", "avatar_cleanup_request_invalid");
  }
  if (!ALLOWED_REASONS.has(reason)) {
    throw new HttpsError("invalid-argument", "avatar_cleanup_reason_invalid");
  }
  return {
    clientRequestId,
    reason: reason as AvatarCleanupReason,
  };
}

function uniqueUidBoundRefs(
  uid: string,
  refs: Array<GcsRef | null>,
): { refs: GcsRef[]; skippedUnsafeRefs: number } {
  const seen = new Set<string>();
  const safeRefs: GcsRef[] = [];
  let skippedUnsafeRefs = 0;
  for (const ref of refs) {
    if (!ref) continue;
    if (!isUidBoundCleanupRef(ref, uid)) {
      skippedUnsafeRefs += 1;
      continue;
    }
    const key = `${ref.bucket}/${ref.path}`;
    if (!seen.has(key)) {
      seen.add(key);
      safeRefs.push(ref);
    }
  }
  return { refs: safeRefs, skippedUnsafeRefs };
}

function collectCleanupRefs(uid: string, docs: CleanupDocs): {
  refs: GcsRef[];
  skippedUnsafeRefs: number;
} {
  const refs: Array<GcsRef | null> = [];
  const sourcePhotos = Array.isArray(docs.privateMediaData.sourcePhotos)
    ? docs.privateMediaData.sourcePhotos
    : [];
  for (const entry of sourcePhotos) {
    refs.push(gcsRefFromFields(entry));
  }
  refs.push(gcsRefFromFields(docs.privateMediaData.chatRealPhoto));

  const avatar = readMap(docs.userData.avatar);
  const approvedAvatarStoragePath = asString(avatar.approvedAvatarStoragePath);
  if (approvedAvatarStoragePath) {
    refs.push(parseGcsUri(approvedAvatarStoragePath));
  }

  for (const candidate of docs.candidateDocs) {
    const imageRef = asString(candidate.data.imageRef);
    if (imageRef) refs.push(parseGcsUri(imageRef));
  }
  return uniqueUidBoundRefs(uid, refs);
}

export function planAvatarCleanup(params: {
  uid: string;
  requestId: string;
  reason: AvatarCleanupReason;
  docs: CleanupDocs;
}): { duplicate: boolean; response?: AvatarCleanupResponse; operations: CleanupOperation[] } {
  const existingStatus = asString(params.docs.existingRequest?.status);
  const existingReason = asString(params.docs.existingRequest?.reason);
  if (existingReason && existingReason !== params.reason) {
    throw new HttpsError("already-exists", "avatar_cleanup_request_conflict");
  }
  if (existingStatus === "completed") {
    const existingResponse = readMap(params.docs.existingRequest?.response);
    return {
      duplicate: true,
      response: {
        status: "completed",
        counts: { ...emptyCounts(), ...readMap(existingResponse.counts) },
      },
      operations: [],
    };
  }

  const counts = emptyCounts();
  const { refs, skippedUnsafeRefs } = collectCleanupRefs(params.uid, params.docs);
  counts.skippedUnsafeRefs = skippedUnsafeRefs;
  counts.storageObjectsDeleted = refs.length;
  counts.candidatesSanitized = params.docs.candidateDocs.length;
  counts.jobsCancelled = params.docs.jobDocs.filter((job) =>
    ACTIVE_JOB_STATUSES.has(asString(job.data.status).toLowerCase()),
  ).length;
  counts.privateMediaSanitized = 1;
  counts.usersSanitized = 1;
  counts.clipEmbeddingsDeleted = 1;
  counts.cleanupRequestsUpdated = 1;
  if (params.reason === "account_deletion") {
    counts.publicUsersDeleted = 1;
    counts.authUsersDeleted = 1;
    applyAccountDeletionCounts(counts, params.uid, params.docs.accountDeletionDocs);
  }

  const accountDeletionPiiOperations =
    params.reason === "account_deletion"
      ? planAccountDeletionPiiOperations({
          uid: params.uid,
          docs: params.docs.accountDeletionDocs,
        })
      : [];

  const response: AvatarCleanupResponse = {
    status: "completed",
    counts,
  };
  return {
    duplicate: false,
    response,
    operations: [
      { kind: "markPending", requestId: params.requestId, reason: params.reason },
      ...(params.reason === "account_deletion"
        ? ([{ kind: "lockAccountForDeletion" }] as CleanupOperation[])
        : []),
      ...params.docs.jobDocs
        .filter((job) => ACTIVE_JOB_STATUSES.has(asString(job.data.status).toLowerCase()))
        .map((job): CleanupOperation => ({
          kind: "cancelJob",
          id: job.id,
          reason: params.reason,
        })),
      ...refs.map((ref): CleanupOperation => ({ kind: "deleteStorage", ref })),
      ...params.docs.candidateDocs.map((candidate): CleanupOperation => ({
        kind: "sanitizeCandidate",
        id: candidate.id,
        reason: params.reason,
      })),
      { kind: "sanitizePrivateMedia", reason: params.reason },
      { kind: "deleteClipEmbedding" },
      { kind: "sanitizeUser", reason: params.reason },
      { kind: "writeAudit", reason: params.reason, counts },
      ...accountDeletionPiiOperations,
      ...(params.reason === "account_deletion"
        ? ([
            { kind: "deletePublicProfile" },
            { kind: "deletePublicUser" },
            { kind: "deleteAuthUser" },
          ] as CleanupOperation[])
        : []),
      { kind: "markCompleted", requestId: params.requestId, response },
    ],
  };
}

export async function executeAvatarCleanup(params: {
  uid: string;
  clientRequestId: string;
  reason: AvatarCleanupReason;
  executor: CleanupExecutor;
}): Promise<AvatarCleanupResponse> {
  const uid = requirePathSegment(params.uid, "uid");
  const requestId = requestDocId(uid, params.clientRequestId);
  const docs = await params.executor.load(uid, requestId);
  const plan = planAvatarCleanup({
    uid,
    requestId,
    reason: params.reason,
    docs,
  });
  if (plan.duplicate && plan.response) return plan.response;
  for (const operation of plan.operations) {
    await params.executor.apply(operation);
  }
  if (!plan.response) {
    throw new HttpsError("internal", "avatar_cleanup_plan_empty");
  }
  return plan.response;
}

export type LoadAccountDeletionDocsOptions = {
  /** P1-5: lists users/{uid}/onboarding/photos/* from Storage; default none. */
  listOnboardingPhotoObjects?: (uid: string) => Promise<GcsRef[]>;
};

export async function loadAccountDeletionDocs(
  firestore: Firestore,
  uid: string,
  options: LoadAccountDeletionDocsOptions = {},
): Promise<AccountDeletionDocs> {
  const safeUid = requirePathSegment(uid, "uid");
  const [meeting, onboardingPhotoObjects] = await Promise.all([
    loadAccountDeletionMeetingDocs(firestore, safeUid),
    options.listOnboardingPhotoObjects
      ? options.listOnboardingPhotoObjects(safeUid)
      : Promise.resolve([] as GcsRef[]),
  ]);
  const [
    userSnap,
    userPrivateSnap,
    verificationSnap,
    deviceTokensSnap,
    notificationsSnap,
    bambooHiddenContentSnap,
    contactBlockedHashesSnap,
    blockTargetsSnap,
    recommendationExclusionTargetsSnap,
    reverseBlockTargetsSnap,
    kakaoFriendPairsSnap,
    social,
  ] = await Promise.all([
    firestore.collection("users").doc(safeUid).get(),
    firestore.collection("userPrivate").doc(safeUid).get(),
    firestore.collection("userPrivateVerifications").doc(safeUid).get(),
    firestore.collection("users").doc(safeUid).collection("deviceTokens").get(),
    firestore.collection("users").doc(safeUid).collection("notifications").get(),
    firestore.collection("users").doc(safeUid).collection("bambooHiddenContent").get(),
    firestore
      .collection("users")
      .doc(safeUid)
      .collection("contactBlockedHashes")
      .get(),
    firestore.collection("blocks").doc(safeUid).collection("targets").get(),
    firestore
      .collection("recommendationExclusions")
      .doc(safeUid)
      .collection("targets")
      .get(),
    // Reverse block / exclusion viewers are derived from the owner's own
    // target ids (see deriveReverseTargetViewerUids); a collection-group
    // documentId() filter on a bare uid is rejected by Firestore.
    Promise.resolve({ docs: [] as Array<{ ref: { path: string } }> }),
    firestore
      .collection("kakaoFriendPairs")
      .where("memberUids", "array-contains", safeUid)
      .get(),
    loadAccountDeletionSocialDocs(firestore, safeUid),
  ]);

  void reverseBlockTargetsSnap;
  const { reverseBlockViewerUids, reverseRecommendationExclusionViewerUids } =
    deriveReverseTargetViewerUids({
      uid: safeUid,
      blockTargetIds: blockTargetsSnap.docs.map((doc) => doc.id),
      recommendationExclusionTargetIds: recommendationExclusionTargetsSnap.docs.map(
        (doc) => doc.id,
      ),
    });

  // Identity-contract PII (auth re-architecture §5). Candidate document ids
  // come from the user's own doc; each is deleted only when its `appUserId`
  // names this uid, so a mailbox or Kakao identity that was re-bound to a
  // different account is never touched.
  const userData = (userSnap.data() ?? {}) as Record<string, unknown>;
  const normalizedEmail = normalizeYonseiEmail(userData.studentEmail);
  const bindingCandidateIds = normalizedEmail
    ? [createHash("sha256").update(normalizedEmail, "utf8").digest("hex")]
    : [];
  const connection =
    userData.kakaoFriendConnection &&
    typeof userData.kakaoFriendConnection === "object" &&
    !Array.isArray(userData.kakaoFriendConnection)
      ? (userData.kakaoFriendConnection as Record<string, unknown>)
      : {};
  const identityCandidateIds = new Set<string>();
  const linkedIdentityHash = asString(connection.kakaoIdentityHash);
  if (/^[0-9a-f]{64}$/.test(linkedIdentityHash)) {
    identityCandidateIds.add(linkedIdentityHash);
  }
  // Legacy fallback: accounts keyed by their Kakao id may have been mapped
  // without kakaoFriendConnection bookkeeping.
  identityCandidateIds.add(kakaoIdentityHash(safeUid));

  const [bindingSnaps, identitySnaps] = await Promise.all([
    bindingCandidateIds.length > 0
      ? firestore.getAll(
          ...bindingCandidateIds.map((id) =>
            firestore.collection("studentEmailBindings").doc(id),
          ),
        )
      : Promise.resolve([]),
    identityCandidateIds.size > 0
      ? firestore.getAll(
          ...[...identityCandidateIds].map((id) =>
            firestore.collection("kakaoIdentities").doc(id),
          ),
        )
      : Promise.resolve([]),
  ]);
  const studentEmailBindingIds = bindingSnaps
    .filter(
      (snap) => snap.exists && asString(snap.data()?.appUserId) === safeUid,
    )
    .map((snap) => snap.id);
  const kakaoIdentityHashIds = identitySnaps
    .filter(
      (snap) => snap.exists && asString(snap.data()?.appUserId) === safeUid,
    )
    .map((snap) => snap.id);

  return accountDeletionDocsFromParts({
    phoneHash: asString(userPrivateSnap.data()?.phoneHash) || null,
    verifiedPhoneHash: asString(verificationSnap.data()?.phoneHash) || null,
    deviceTokenIds: deviceTokensSnap.docs.map((doc) => doc.id),
    notificationIds: notificationsSnap.docs.map((doc) => doc.id),
    bambooHiddenContentIds: bambooHiddenContentSnap.docs.map((doc) => doc.id),
    contactBlockedHashIds: contactBlockedHashesSnap.docs.map((doc) => doc.id),
    blockTargetIds: blockTargetsSnap.docs.map((doc) => doc.id),
    reverseBlockViewerUids,
    recommendationExclusionTargetIds:
      recommendationExclusionTargetsSnap.docs.map((doc) => doc.id),
    reverseRecommendationExclusionViewerUids,
    kakaoFriendPairIds: kakaoFriendPairsSnap.docs.map((doc) => doc.id),
    studentEmailBindingIds,
    kakaoIdentityHashIds,
    social,
    meeting,
    onboardingPhotoObjects,
  });
}

export function createAvatarCleanupFirestoreExecutor(
  firestore: Firestore,
  uid: string,
  authUid?: string | null,
  options: CleanupExecutorOptions = {},
): CleanupExecutor {
  const userDocPolicy = options.userDocPolicy ?? "require";
  let userDocExistsPromise: Promise<boolean> | null = null;
  const userDocExists = (): Promise<boolean> => {
    if (!userDocExistsPromise) {
      userDocExistsPromise = firestore
        .collection("users")
        .doc(uid)
        .get()
        .then((snap) => snap.exists);
    }
    return userDocExistsPromise;
  };
  const skipUserDocOperation = async (): Promise<boolean> =>
    userDocPolicy === "skip_if_missing" && !(await userDocExists());
  return {
    async load(loadUid: string, requestId: string): Promise<CleanupDocs> {
      const [userSnap, privateSnap, candidateQuery, jobQuery, requestSnap, accountDeletionDocs] =
        await Promise.all([
          firestore.collection("users").doc(loadUid).get(),
          firestore.collection("userPrivateMedia").doc(loadUid).get(),
          firestore
            .collection("avatarCandidates")
            .where("uid", "==", loadUid)
            .get(),
          firestore.collection("avatarJobs").where("uid", "==", loadUid).get(),
          firestore.collection("avatarMediaCleanupRequests").doc(requestId).get(),
          loadAccountDeletionDocs(firestore, loadUid, {
            listOnboardingPhotoObjects: (listUid) =>
              listOnboardingPhotoObjects(
                getStorage().bucket() as unknown as OnboardingPhotoBucketLike,
                listUid,
              ),
          }),
        ]);
      return {
        userData: (userSnap.data() ?? {}) as Record<string, unknown>,
        privateMediaData: (privateSnap.data() ?? {}) as Record<string, unknown>,
        candidateDocs: candidateQuery.docs.map((doc) => ({
          id: doc.id,
          data: (doc.data() ?? {}) as Record<string, unknown>,
        })),
        jobDocs: jobQuery.docs.map((doc) => ({
          id: doc.id,
          data: (doc.data() ?? {}) as Record<string, unknown>,
        })),
        existingRequest: requestSnap.exists
          ? ((requestSnap.data() ?? {}) as Record<string, unknown>)
          : null,
        accountDeletionDocs,
      };
    },
    async apply(operation: CleanupOperation): Promise<void> {
      const now = FieldValue.serverTimestamp();
      switch (operation.kind) {
        case "markPending":
          await firestore
            .collection("avatarMediaCleanupRequests")
            .doc(operation.requestId)
            .set(
              {
                uid,
                uidHash: uidHash(uid),
                reason: operation.reason,
                status: "pending",
                startedAt: now,
                updatedAt: now,
              },
              { merge: true },
            );
          return;
        case "deleteStorage":
          await deleteStorageObjectWithGenerationMatch(
            getStorage().bucket(operation.ref.bucket).file(operation.ref.path),
          );
          return;
        case "sanitizeCandidate":
          await firestore.collection("avatarCandidates").doc(operation.id).set(
            {
              status: "deleted",
              cleanupReason: operation.reason,
              imageRef: FieldValue.delete(),
              previewUrl: FieldValue.delete(),
              approvedAvatarUrl: FieldValue.delete(),
              approvedAvatarStoragePath: FieldValue.delete(),
              qa: {},
              imageDeletedAt: now,
              updatedAt: now,
            },
            { merge: true },
          );
          return;
        case "cancelJob":
          await firestore.collection("avatarJobs").doc(operation.id).set(
            {
              status: "cancelled",
              cleanupReason: operation.reason,
              sourcePhotoRefs: [],
              sourcePhotoIds: [],
              selectedCandidateId: FieldValue.delete(),
              updatedAt: now,
            },
            { merge: true },
          );
          return;
        case "sanitizePrivateMedia":
          await firestore.collection("userPrivateMedia").doc(uid).set(
            {
              sourcePhotos: [],
              currentAvatarSourcePhotoId: FieldValue.delete(),
              currentAvatarJobId: FieldValue.delete(),
              avatarSourceSelectionVersion: FieldValue.delete(),
              photoConsent: {
                avatarGeneration: false,
                clipRecommendation: false,
                profileDisplayOriginalPhoto: false,
                chatPartnerRealPhotoDisclosure: false,
                sourcePhotoRetention: false,
                withdrawnAt: now,
              },
              chatRealPhoto: {
                enabled: false,
                photoId: "",
                sourcePhotoId: "",
                deletedAt: now,
                updatedAt: now,
              },
              clip: {
                embeddingStatus: "deleted",
                sourcePhotoIds: [],
                deletedAt: now,
              },
              cleanupReason: operation.reason,
              updatedAt: now,
            },
            { merge: true },
          );
          return;
        case "deleteClipEmbedding":
          await firestore.collection("clipEmbeddings").doc(uid).delete();
          return;
        case "sanitizeUser":
          if (await skipUserDocOperation()) return;
          await firestore.collection("users").doc(uid).set(
            {
              profileImageMode: "avatar",
              profileImageUrl: FieldValue.delete(),
              photoUrls: FieldValue.delete(),
              avatar: {
                status: "none",
                approvedAvatarUrl: FieldValue.delete(),
                approvedAvatarStoragePath: FieldValue.delete(),
                avatarId: FieldValue.delete(),
                selectedCandidateId: FieldValue.delete(),
                sourceJobId: FieldValue.delete(),
                updatedAt: now,
              },
              onboarding: {
                avatarUrls: [],
                photoUrls: [],
                sourcePhotoUploadStatus: "avatar_media_cleaned",
              },
              cleanupReason: operation.reason,
              updatedAt: now,
            },
            { merge: true },
          );
          return;
        case "writeAudit":
          await firestore
            .collection("avatarMediaCleanupAudit")
            .doc(
              createHash("sha256")
                .update(`${uid}:${Date.now()}`)
                .digest("hex")
                .slice(0, 24),
            )
            .set({
              uidHash: uidHash(uid),
              reason: operation.reason,
              status: "completed",
              counts: operation.counts,
            });
          return;
        case "lockAccountForDeletion":
          if (await skipUserDocOperation()) return;
          // Safety lifecycle (09 §2.2): the lock overwrites `status` (banned /
          // suspended become "deleting"), so the sanction is read in the SAME
          // transaction and the safety identity of the mailbox — the minimal
          // 30-day record of an ordinary withdrawal, plus the sanction and
          // the open reports the account carries — is committed with the
          // lock, before any document of this account is deleted. An account
          // whose record must be kept and cannot be written aborts here with
          // a retryable error and nothing has been deleted yet. What the lock
          // observed is stamped on the document so a resumed deletion does
          // not have to infer it from the overwritten status.
          const locked = await captureSafetyIdentityOnUserMutation(
            firestore,
            uid,
            (transaction, userRef, sanction) => {
              transaction.set(
                userRef,
                {
                  [DELETION_LOCK_SANCTION_FIELD]: sanction ?? "none",
                  status: "deleting",
                  isWithdrawn: true,
                  withdrawnAt: now,
                  loginDisabled: true,
                  profileVisible: false,
                  canRejoin: false,
                  updatedAt: now,
                },
                { merge: true },
              );
            },
            { stage: "lock" },
          );
          // The block edges of this account are recorded under its identity
          // before deleteBlockTarget / deleteReverseBlockTarget remove them
          // (idempotent; a resumed deletion adds nothing twice).
          if (locked.identityRef) {
            await captureBlockCarryover(firestore, {
              uid,
              identityRef: locked.identityRef,
            });
          }
          await firestore
            .collection("publicProfiles")
            .doc(uid)
            .delete()
            .catch(() => undefined);
          return;
        case "deletePublicProfile":
          await firestore
            .collection("publicProfiles")
            .doc(uid)
            .delete()
            .catch(() => undefined);
          // FND-SCHED2-3: every other cleanup step has run by now (a seat
          // release pushes to the remaining members and records this uid as
          // related), so nothing after this writes the uid into the
          // server-only push dispatch log again. Throws while records are
          // left; the request is retried and continues.
          await neutraliseNotificationDispatchLogOrThrow(firestore, uid);
          // FND-MEETA-1 / FND-MEETB-1: evidence records and profile copies of
          // meetings that still name the account (no-show inputs, match
          // snapshot entries, safety-flag pairs, ops reviews), the
          // test-purchase designation and account-bound rights tickets.
          // Throws while records are left; the request is retried.
          await purgeResidualRecordsForDeletedUserOrThrow(firestore, uid);
          return;
        case "deletePublicUser":
          // Last point at which the account state exists: the withdrawal
          // COMPLETES here, so the 30-day clock of the identity starts in
          // the transaction that deletes the document. A sanction applied,
          // or a report accepted, AFTER the lock is captured here too.
          await captureSafetyIdentityOnUserMutation(
            firestore,
            uid,
            (transaction, userRef) => {
              transaction.delete(userRef);
            },
            { stage: "final" },
          );
          return;
        case "deleteAuthUser": {
          const authIds = new Set(
            [uid, authUid].filter((value): value is string => !!value),
          );
          for (const authId of authIds) {
            try {
              await getAuth().deleteUser(authId);
            } catch (error) {
              const code =
                error && typeof error === "object" && "code" in error
                  ? String((error as { code?: unknown }).code ?? "")
                  : "";
              if (code !== "auth/user-not-found") {
                throw error;
              }
            }
          }
          return;
        }
        case "deleteUserPrivate":
          await firestore.collection("userPrivate").doc(uid).delete();
          return;
        case "deletePhoneHashIndex": {
          const phoneHash = requirePathSegment(operation.phoneHash, "phoneHash");
          const indexRef = firestore.collection("phoneHashIndex").doc(phoneHash);
          const indexSnap = await indexRef.get();
          if (indexSnap.exists && asString(indexSnap.data()?.userId) === uid) {
            await indexRef.delete();
          }
          return;
        }
        case "deleteUserPrivateVerification":
          // AUD-11: the ownership claims are keyed by the identity hashes and
          // carry the uid; they go with the record they protect (P1-5: no
          // personal-data residue after deletion). Idempotent.
          await releaseAdultIdentityOwnership(firestore, uid);
          await firestore.collection("userPrivateVerifications").doc(uid).delete();
          return;
        case "deleteVerifiedPhoneHashIndexOwner": {
          const phoneHash = requirePathSegment(operation.phoneHash, "phoneHash");
          await firestore
            .collection("verifiedPhoneHashIndex")
            .doc(phoneHash)
            .collection("owners")
            .doc(uid)
            .delete();
          return;
        }
        case "deleteDeviceToken": {
          const tokenId = requireFirestoreDocumentId(operation.tokenId, "tokenId");
          await firestore
            .collection("users")
            .doc(uid)
            .collection("deviceTokens")
            .doc(tokenId)
            .delete();
          return;
        }
        case "deleteBambooHiddenContent": {
          const key = requirePathSegment(operation.key, "bambooHiddenContentKey");
          await firestore
            .collection("users")
            .doc(uid)
            .collection("bambooHiddenContent")
            .doc(key)
            .delete();
          return;
        }
        case "deleteNotification": {
          const notificationId = requirePathSegment(
            operation.notificationId,
            "notificationId",
          );
          await firestore
            .collection("users")
            .doc(uid)
            .collection("notifications")
            .doc(notificationId)
            .delete();
          return;
        }
        case "deleteContactBlockedHash": {
          const phoneHash = requirePathSegment(operation.phoneHash, "phoneHash");
          await firestore
            .collection("users")
            .doc(uid)
            .collection("contactBlockedHashes")
            .doc(phoneHash)
            .delete();
          return;
        }
        case "deleteContactBlockedHashIndexOwner": {
          const phoneHash = requirePathSegment(operation.phoneHash, "phoneHash");
          await firestore
            .collection("contactBlockedHashIndex")
            .doc(phoneHash)
            .collection("owners")
            .doc(uid)
            .delete();
          return;
        }
        case "deleteBlockTarget": {
          const targetUid = requirePathSegment(operation.targetUid, "targetUid");
          await firestore
            .collection("blocks")
            .doc(uid)
            .collection("targets")
            .doc(targetUid)
            .delete();
          return;
        }
        case "deleteReverseBlockTarget": {
          const viewerUid = requirePathSegment(operation.viewerUid, "viewerUid");
          if (viewerUid === uid) return;
          await firestore
            .collection("blocks")
            .doc(viewerUid)
            .collection("targets")
            .doc(uid)
            .delete();
          return;
        }
        case "deleteRecommendationExclusionTarget": {
          const targetUid = requirePathSegment(operation.targetUid, "targetUid");
          await firestore
            .collection("recommendationExclusions")
            .doc(uid)
            .collection("targets")
            .doc(targetUid)
            .delete();
          return;
        }
        case "deleteReverseRecommendationExclusionTarget": {
          const viewerUid = requirePathSegment(operation.viewerUid, "viewerUid");
          if (viewerUid === uid) return;
          await firestore
            .collection("recommendationExclusions")
            .doc(viewerUid)
            .collection("targets")
            .doc(uid)
            .delete();
          return;
        }
        case "deleteKakaoFriendPair": {
          const pairId = requirePathSegment(operation.pairId, "pairId");
          // Idempotent: ids come from the memberUids array-contains query, so
          // this uid is a member; a re-run simply deletes a missing doc.
          await firestore.collection("kakaoFriendPairs").doc(pairId).delete();
          return;
        }
        case "deleteStudentEmailBinding": {
          const emailHash = requirePathSegment(operation.emailHash, "emailHash");
          const bindingRef = firestore
            .collection("studentEmailBindings")
            .doc(emailHash);
          const bindingSnap = await bindingRef.get();
          // Ownership is re-verified at apply time: a mailbox that was bound
          // to a different appUserId in the meantime is never deleted.
          if (
            bindingSnap.exists &&
            asString(bindingSnap.data()?.appUserId) === uid
          ) {
            await bindingRef.delete();
          }
          return;
        }
        case "deleteKakaoIdentity": {
          const identityHash = requirePathSegment(
            operation.kakaoIdentityHash,
            "kakaoIdentityHash",
          );
          const identityRef = firestore
            .collection("kakaoIdentities")
            .doc(identityHash);
          const identitySnap = await identityRef.get();
          if (
            identitySnap.exists &&
            asString(identitySnap.data()?.appUserId) === uid
          ) {
            await identityRef.delete();
          }
          return;
        }
        case "deleteInteraction":
        case "deleteAsk":
        case "deleteFriendship":
        case "deleteFriendEdge":
        case "endMatch":
        case "closeChatRoom":
        case "deleteRecEvent":
        case "deleteRecEventsParent":
        case "softDeleteBambooPost":
        case "softDeleteBambooComment":
        // P0-3: the plan deletes the private Bamboo ownership mappings after
        // the content steps; without this case the executor dropped them and
        // a deleted account's uid stayed in bamboo_post_authors/comment_authors.
        case "deleteBambooOwnershipMapping":
        case "scrubFriendInvite":
        case "removeEventTeamMember":
        case "cancelEventTeamInvite":
        case "anonymizeChatMessages":
        case "detachGroupChatMember":
          await applySocialCleanupOperation(firestore, uid, operation);
          return;
        case "deleteBlindMeetingDna":
        case "deleteBlindMeetingDnaDraft":
        case "closeBlindMeetingApplication":
        case "scrubBlindMeetingPublicProfile":
        case "scrubBlindMeetingPartyMember":
        case "deleteBlindMeetingPartyMembership":
        case "deleteBlindMeetingStats":
          await applyMeetingCleanupOperation(firestore, uid, operation);
          return;
        case "markCompleted":
          await firestore
            .collection("avatarMediaCleanupRequests")
            .doc(operation.requestId)
            .set(
              {
                status: "completed",
                response: operation.response,
                completedAt: now,
                updatedAt: now,
              },
              { merge: true },
            );
          return;
      }
    },
  };
}

export type CleanupExecutorFactory = (
  firestore: Firestore,
  uid: string,
  authUid: string | null,
  options: CleanupExecutorOptions,
) => CleanupExecutor;

export type CleanupAvatarMediaHandlerDeps = {
  firestore: Firestore;
  /** Feature authorization (student-verified users doc) for consent withdrawal. */
  resolveUser: ResolveCleanupUser;
  /** Owner-lifecycle authorization for account deletion (auth uid only). */
  resolveOwner?: (
    firestore: Firestore,
    auth: CallableRequest<unknown>["auth"],
  ) => Promise<AccountDeletionOwner>;
  executorFactory?: CleanupExecutorFactory;
};

/**
 * Callable body, separated from `onCall` so authorization can be unit tested.
 *
 * `account_deletion` is authorized by identity ownership alone: the owner is
 * `request.auth.uid`, whether or not that identity finished student
 * verification or has a `users/{uid}` document. `consent_withdrawal` remains a
 * feature action on a verified account and keeps the feature resolver.
 */
export async function handleCleanupAvatarMediaRequest(
  deps: CleanupAvatarMediaHandlerDeps,
  request: Pick<CallableRequest<unknown>, "auth" | "data">,
): Promise<AvatarCleanupResponse> {
  const { clientRequestId, reason } = requireAvatarCleanupRequest(request.data);
  const authUid =
    typeof request.auth?.uid === "string" ? request.auth.uid : null;
  const executorFactory =
    deps.executorFactory ?? createAvatarCleanupFirestoreExecutor;
  let uid: string;
  let executorOptions: CleanupExecutorOptions = {};
  if (reason === "account_deletion") {
    const owner = await (deps.resolveOwner ?? resolveAccountDeletionOwner)(
      deps.firestore,
      request.auth,
    );
    uid = requirePathSegment(owner.uid, "uid");
    executorOptions = {
      userDocPolicy: owner.usersDocExists ? "require" : "skip_if_missing",
    };
  } else {
    const user = await deps.resolveUser(request.auth);
    uid = requirePathSegment(user.userId, "uid");
  }
  try {
    return await executeAvatarCleanup({
      uid,
      clientRequestId,
      reason,
      executor: executorFactory(deps.firestore, uid, authUid, executorOptions),
    });
  } catch (error) {
    logger.error("Avatar media cleanup failed", {
      uidHash: uidHash(uid),
      reason,
      status: "failed",
      ...safeErrorLogFields(error),
    });
    if (error instanceof HttpsError) throw error;
    throw new HttpsError("internal", "avatar_cleanup_failed");
  }
}

export function createCleanupAvatarMediaFunction(
  firestore: Firestore,
  resolveUser: ResolveCleanupUser,
) {
  return onCall(CLEANUP_AVATAR_MEDIA_CALLABLE_OPTIONS, (request) =>
    handleCleanupAvatarMediaRequest({ firestore, resolveUser }, request),
  );
}
