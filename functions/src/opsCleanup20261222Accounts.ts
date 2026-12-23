/**
 * D1 — one-off removal of the test accounts on a FIXED list (ledger 11, task
 * section 7.2 item 3). The lead classifies; this module re-validates every
 * target on fresh data right before it is touched and skips it (reason code)
 * when a protection predicate fails.
 *
 * What removes an account is the repository's own deletion pipeline — the
 * plan `executeAvatarCleanup(reason = account_deletion)` that the app
 * withdrawal and the daily deleted-account purge run — under the purge's own
 * request id, so the daily purge later sees the owner as already handled.
 * Nothing of that pipeline is re-implemented here. This module only adds
 * what the pipeline does not reach for an account that will never come back:
 *   - a 1:1 room whose every participant is a target of this run (or no
 *     longer exists) is deleted with everything below it, BEFORE the
 *     pipeline would merely close it;
 *   - `modelRecs/{uid}/**` and `dailyRecs/{uid}/**`;
 *   - documents left below `users/{uid}` after the pipeline deleted the
 *     document itself;
 *   - optionally (`sweepUnreferencedObjects`) objects under the uid's own
 *     prefixes that no document referenced.
 *
 * What it never does: a pipeline step that notifies, moves hearts, refunds or
 * re-queues somebody (seat release, friend-party dissolution, event-team
 * member removal). A target for which the pipeline would plan one is skipped.
 * The paid-generation cost ledger (`avatarJobs/{id}.generationCostLedger`)
 * stays where the pipeline leaves it: job documents are never deleted.
 */
import { createHash } from "node:crypto";

import { getAuth } from "firebase-admin/auth";
import { type DocumentReference, type Firestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";

import {
  DELETED_ACCOUNT_PURGE_REASON,
  DELETED_ACCOUNT_PURGE_REQUEST_ID,
} from "./accountDeletionAvatarMediaPurge";
import { isGroupChatRoom } from "./accountDeletionSocialCleanup";
import {
  createAvatarCleanupFirestoreExecutor,
  deleteStorageObjectWithGenerationMatch,
  executeAvatarCleanup,
  isUidBoundCleanupRef,
  loadAccountDeletionDocs,
  planAvatarCleanup,
  type CleanupExecutor,
  type CleanupOperation,
  type CleanupStorageFile,
} from "./avatarCleanup";
import { SETTLED_MEETING_STATUSES } from "./blindMeeting/types";
import {
  IAP_PURCHASE_HOLDS_COLLECTION,
  IAP_REAL_TRANSACTIONS_COLLECTION,
  IAP_TEST_PURCHASE_DESIGNATIONS_COLLECTION,
  IAP_TEST_TRANSACTIONS_COLLECTION,
  TEST_HEART_TRANSACTIONS_COLLECTION,
  testPurchaseDesignationRef,
} from "./iapTestPurchase";
import {
  OPS_SAFE_ID,
  OpsUsageError,
  assertExpectedCount,
  bump,
  isOpsRecord,
  opsErrorCode,
  parseOpsInstant,
} from "./opsCleanup20261222Common";
import {
  PLAY_REVIEW_ACCOUNT_TYPE,
  PLAY_REVIEW_FIXTURE_ACCOUNT_TYPE,
  PLAY_REVIEW_FIXTURE_UIDS,
  PLAY_REVIEWER_UID,
  dataPartitionOf,
  isPlayReviewFixtureData,
  isPlayReviewUserData,
} from "./playReviewAccess";
import { SAFETY_RIGHTS_TICKET_COLLECTION } from "./safety/appeals";
import {
  SAFETY_APPEAL_COLLECTION,
  SAFETY_SANCTION_COLLECTION,
  readSafetyIdentityKeyring,
} from "./safety/identity";
import {
  findIdentityRefsByUid,
  findOpenReportIdsAgainst,
  isOpenReportData,
  sanctionEvidenceFromUserData,
  verifiedMailboxOf,
} from "./safety/store";
import { runWithConcurrency } from "./shared/boundedConcurrency";
import {
  STUDENT_EMAIL_BINDINGS_COLLECTION,
  normalizeStudentEmailForBinding,
  studentEmailBindingId,
} from "./studentEmailBinding";

// ---------------------------------------------------------------------------
// List file
// ---------------------------------------------------------------------------

export type AccountTargetKind = "auth_only" | "doc_only_fixture" | "account";
export const ACCOUNT_TARGET_KINDS: readonly AccountTargetKind[] = [
  "auth_only",
  "doc_only_fixture",
  "account",
];

export type AccountTarget = {
  uid: string;
  kind: AccountTargetKind;
  /** What the list says about a mailbox binding of this account (default: none). */
  confirmedBinding: boolean;
};

export type AccountTargetList = {
  targets: AccountTarget[];
  protect: ReadonlySet<string>;
  /** `inventoryAt` of the file, when it carries one. */
  inventoryAtMs: number | null;
};

/**
 * `{ "targets": [{ "uid", "kind", "confirmedBinding"? }], "protect": [{ "uid" } | "uid"],
 *    "inventoryAt"? }`. Other keys (`group`, `why`, `decidedAt`, ...) are
 * ignored. A malformed entry stops the run before anything is read; the
 * message names the position, never the value.
 */
export function parseAccountTargetList(raw: unknown): AccountTargetList {
  if (!isOpsRecord(raw)) throw new OpsUsageError("the list file must be a JSON object");
  if (!Array.isArray(raw.targets)) throw new OpsUsageError("the list file needs a `targets` array");
  const seen = new Set<string>();
  const targets: AccountTarget[] = raw.targets.map((entry, index) => {
    if (!isOpsRecord(entry)) throw new OpsUsageError(`targets[${index}] is not an object`);
    const uid = typeof entry.uid === "string" ? entry.uid : "";
    if (!OPS_SAFE_ID.test(uid)) throw new OpsUsageError(`targets[${index}].uid is not one document id`);
    if (seen.has(uid)) throw new OpsUsageError(`targets[${index}].uid is listed twice`);
    seen.add(uid);
    const kind = entry.kind;
    if (typeof kind !== "string" || !(ACCOUNT_TARGET_KINDS as readonly string[]).includes(kind)) {
      throw new OpsUsageError(`targets[${index}].kind must be one of ${ACCOUNT_TARGET_KINDS.join(", ")}`);
    }
    if (entry.confirmedBinding !== undefined && typeof entry.confirmedBinding !== "boolean") {
      throw new OpsUsageError(`targets[${index}].confirmedBinding must be a boolean`);
    }
    return { uid, kind: kind as AccountTargetKind, confirmedBinding: entry.confirmedBinding === true };
  });
  const protect = new Set<string>();
  const rawProtect = raw.protect === undefined ? [] : raw.protect;
  if (!Array.isArray(rawProtect)) throw new OpsUsageError("`protect` must be an array");
  rawProtect.forEach((entry, index) => {
    const uid = typeof entry === "string" ? entry : isOpsRecord(entry) && typeof entry.uid === "string" ? entry.uid : "";
    if (!OPS_SAFE_ID.test(uid)) throw new OpsUsageError(`protect[${index}] is not one document id`);
    protect.add(uid);
  });
  let inventoryAtMs: number | null = null;
  if (raw.inventoryAt !== undefined) {
    inventoryAtMs = parseOpsInstant(raw.inventoryAt);
    if (inventoryAtMs === null) throw new OpsUsageError("`inventoryAt` must be an ISO-8601 instant with an offset");
  }
  return { targets, protect, inventoryAtMs };
}

// ---------------------------------------------------------------------------
// Pipeline operations this tool may run
// ---------------------------------------------------------------------------

/**
 * Operation kinds of the deletion plan that only touch the target's own
 * records, or the shared records exactly as every account deletion does, and
 * that neither notify, move hearts, refund nor re-queue. A plan with any
 * other kind (also a kind added to the pipeline later) is not executed.
 */
export const ACCOUNT_CLEANUP_ALLOWED_OPERATIONS: ReadonlySet<string> = new Set([
  "markPending",
  "lockAccountForDeletion",
  "cancelJob",
  "deleteStorage",
  "sanitizeCandidate",
  "sanitizePrivateMedia",
  "deleteClipEmbedding",
  "sanitizeUser",
  "writeAudit",
  "deleteDeviceToken",
  "deleteNotification",
  "deleteBambooHiddenContent",
  "deleteContactBlockedHash",
  "deleteContactBlockedHashIndexOwner",
  "deletePhoneHashIndex",
  "deleteUserPrivate",
  "deleteVerifiedPhoneHashIndexOwner",
  "deleteUserPrivateVerification",
  "deleteBlockTarget",
  "deleteReverseBlockTarget",
  "deleteRecommendationExclusionTarget",
  "deleteReverseRecommendationExclusionTarget",
  "deleteKakaoFriendPair",
  "deleteStudentEmailBinding",
  "deleteKakaoIdentity",
  "deleteInteraction",
  "deleteAsk",
  "deleteFriendship",
  "deleteFriendEdge",
  "endMatch",
  "closeChatRoom",
  "anonymizeChatMessages",
  "detachGroupChatMember",
  "deleteRecEvent",
  "deleteRecEventsParent",
  "softDeleteBambooPost",
  "softDeleteBambooComment",
  "deleteBambooOwnershipMapping",
  "scrubFriendInvite",
  "cancelEventTeamInvite",
  "deleteBlindMeetingDna",
  "deleteBlindMeetingDnaDraft",
  // Only without a confirmed seat (see firstDisallowedOperation).
  "closeBlindMeetingApplication",
  "scrubBlindMeetingPublicProfile",
  "deleteBlindMeetingStats",
  "deletePublicProfile",
  "deletePublicUser",
  "deleteAuthUser",
  "markCompleted",
]);

/** The kind of the first operation this tool must not run, or null. */
export function firstDisallowedOperation(operations: readonly CleanupOperation[]): string | null {
  for (const operation of operations) {
    if (!ACCOUNT_CLEANUP_ALLOWED_OPERATIONS.has(operation.kind)) return operation.kind;
    if (
      operation.kind === "closeBlindMeetingApplication" &&
      (operation.seatMeetingIds?.length ?? 0) > 0
    ) {
      // Releasing a confirmed seat opens a replacement search and pushes to
      // the remaining members.
      return "closeBlindMeetingApplication(seat)";
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Pure predicates
// ---------------------------------------------------------------------------

const SETTLED_MEETING_APP_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "followupOpen",
  "readOnly",
  "archived",
  "cancelled",
]);

/** Whether a meeting document is over. Anything unknown counts as running. */
export function isBlindMeetingOver(raw: Record<string, unknown> | undefined): boolean {
  if (!raw) return false;
  if (typeof raw.serverStatus === "string") {
    return (SETTLED_MEETING_STATUSES as readonly string[]).includes(raw.serverStatus);
  }
  return typeof raw.status === "string" && SETTLED_MEETING_APP_STATUSES.has(raw.status);
}

const REVIEW_ID_SHAPE = /^play-(?:reviewer|fixture)-[A-Za-z0-9_-]{1,100}$/;

export function isReviewFixedId(uid: string): boolean {
  return (
    uid === PLAY_REVIEWER_UID ||
    (PLAY_REVIEW_FIXTURE_UIDS as readonly string[]).includes(uid) ||
    REVIEW_ID_SHAPE.test(uid)
  );
}

/** A document of the Play review partition, in any of the shapes it is written in. */
export function isReviewPartitionData(data: Record<string, unknown> | null | undefined): boolean {
  if (!data) return false;
  return (
    isPlayReviewUserData(data) ||
    isPlayReviewFixtureData(data) ||
    dataPartitionOf(data) !== "production" ||
    data.accountType === PLAY_REVIEW_ACCOUNT_TYPE ||
    data.accountType === PLAY_REVIEW_FIXTURE_ACCOUNT_TYPE ||
    data.reviewAccess === true ||
    data.reviewFixtureEnabled === true ||
    data.reviewFixture === true
  );
}

/**
 * A hearts-ledger entry that records a purchase or its store refund. An
 * entry this function does not recognise is NOT a purchase; callers treat a
 * ledger that is too long to read whole as one (fail safe).
 */
export function isPurchaseHeartEntry(data: Record<string, unknown> | undefined): boolean {
  if (!data) return false;
  if (typeof data.transactionKey === "string" && data.transactionKey.trim() !== "") return true;
  const labels = [data.feature, data.type, data.source, data.reason]
    .filter((value): value is string => typeof value === "string")
    .join(" ")
    .toLowerCase();
  return /iap|purchase|store_|in_app/.test(labels);
}

export type KindCheckInput = {
  kind: AccountTargetKind;
  authExists: boolean;
  userDocExists: boolean;
  /** The clean-up request of this uid exists (an earlier run started it). */
  started: boolean;
};

/**
 * The reason a target no longer has the shape the list gave it, or null.
 * A record that is missing counts as "already removed by this tool" only
 * when the clean-up request of the uid exists; otherwise somebody else
 * changed the account since the inventory and the target is left alone.
 */
export function kindMismatchReason(input: KindCheckInput): string | null {
  switch (input.kind) {
    case "auth_only":
      if (input.userDocExists) return "KIND_MISMATCH_USER_DOC_PRESENT";
      if (!input.authExists && !input.started) return "KIND_MISMATCH_AUTH_RECORD_MISSING";
      return null;
    case "doc_only_fixture":
      if (input.authExists) return "KIND_MISMATCH_AUTH_RECORD_PRESENT";
      if (!input.userDocExists && !input.started) return "KIND_MISMATCH_USER_DOC_MISSING";
      return null;
    case "account":
      if (!input.authExists && !input.started) return "KIND_MISMATCH_AUTH_RECORD_MISSING";
      if (!input.userDocExists && !input.started) return "KIND_MISMATCH_USER_DOC_MISSING";
      return null;
  }
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

export type AccountCleanupOptions = {
  apply: boolean;
  expect: number | null;
  /** Instant of the lead's inventory; required for a write. */
  inventoryAtMs: number | null;
  /** Also delete objects under the uid's own prefixes that no document referenced. */
  sweepUnreferencedObjects?: boolean;
  /** After the run: count where the uids that were worked on still appear (read-only, slow). */
  reachScan?: boolean;
  /** Test seam: called at every stage boundary; a throw is a failure injected there. */
  faultInjector?: (stage: string) => void | Promise<void>;
};

export type AccountCleanupReport = {
  tool: "ops_cleanup_20261222/test_accounts";
  mode: "dry-run" | "apply";
  status: "nothing_to_do" | "would_delete" | "deleted" | "failed";
  listed: number;
  listedByKind: Record<string, number>;
  protectListed: number;
  /** Whether the "changed since the inventory" predicates were evaluated. */
  inventoryChecked: boolean;
  outcome: {
    /** apply: targets this run removed or finished removing. */
    deleted: number;
    /** dry run: targets a run with --apply would work on. */
    wouldDelete: number;
    /** Targets with nothing left to do. */
    alreadyComplete: number;
    skipped: number;
    failed: number;
  };
  /** Every protection predicate that hit, by reason code (a target can hit several). */
  skipReasons: Record<string, number>;
  /** `<stage>:<error code>` of the targets that failed. */
  failures: Record<string, number>;
  /** Pipeline operations by kind: applied (apply) or planned (dry run). */
  pipelineOperations: Record<string, number>;
  rooms: {
    /** 1:1 rooms whose every participant is a target or gone: deleted / would be. */
    deleted: number;
    documentsBelowDeleted: number;
    /** 1:1 rooms shared with an account that stays: left to the pipeline (closed, target side anonymised). */
    sharedLeftToPipeline: number;
    /** Group rooms: left to the pipeline (member detached), never deleted here. */
    groupLeftToPipeline: number;
  };
  /** Documents of the uid's own trees: deleted after the pipeline (apply) or present now (dry run). */
  ownTree: Record<string, number>;
  storage: {
    /** dry run: objects now under the uid's own prefixes (the pipeline deletes the referenced ones). */
    underUidPrefixesNow: number;
    /** apply: objects still there after the pipeline, deleted by the sweep. */
    unreferencedDeleted: number;
    /** apply without the sweep: objects still there after the pipeline, left. */
    unreferencedLeft: number;
  };
  /**
   * Only with `reachScan`: where the uids that were not skipped still appear
   * (after the run), `<collection>.<probe>` -> documents.
   */
  reach?: Record<string, number>;
};

/** Thrown inside a target's run to skip it with a reason code. */
class TargetSkip extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

type AuthState = {
  exists: boolean;
  claimKeys: string[];
  email: string | null;
  activityMs: number | null;
};

async function loadAuthState(uid: string): Promise<AuthState> {
  try {
    const user = await getAuth().getUser(uid);
    const times = [user.metadata.creationTime, user.metadata.lastSignInTime, user.metadata.lastRefreshTime]
      .map((value) => (typeof value === "string" ? Date.parse(value) : NaN))
      .filter((value) => Number.isFinite(value));
    return {
      exists: true,
      claimKeys: Object.keys(user.customClaims ?? {}),
      email: typeof user.email === "string" && user.email.trim() !== "" ? user.email : null,
      activityMs: times.length > 0 ? Math.max(...times) : null,
    };
  } catch (error) {
    if (isOpsRecord(error) && error.code === "auth/user-not-found") {
      return { exists: false, claimKeys: [], email: null, activityMs: null };
    }
    throw error;
  }
}

/** The request document the deleted-account purge uses for this uid. */
export function accountCleanupRequestRef(db: Firestore, uid: string): DocumentReference {
  const id = createHash("sha256")
    .update(`${uid}:${DELETED_ACCOUNT_PURGE_REQUEST_ID}:avatar_cleanup_v1`)
    .digest("hex")
    .slice(0, 32);
  return db.collection("avatarMediaCleanupRequests").doc(id);
}

type TargetVerdict = {
  reasons: string[];
  authExists: boolean;
  userDocExists: boolean;
  requestStatus: "none" | "pending" | "completed";
};

const HEART_LEDGER_SCAN_LIMIT = 300;
const REPORT_SCAN_LIMIT = 300;

type RunContext = {
  db: Firestore;
  list: AccountTargetList;
  byUid: Map<string, AccountTarget>;
  options: AccountCleanupOptions;
  inventoryAtMs: number | null;
};

/**
 * Every protection predicate of one target, on data read now. An empty
 * `reasons` means the target may be worked on.
 */
async function evaluateTarget(ctx: RunContext, target: AccountTarget): Promise<TargetVerdict> {
  const { db } = ctx;
  const uid = target.uid;
  const reasons = new Set<string>();
  const userRef = db.collection("users").doc(uid);

  const [
    auth,
    userSnap,
    profileSnap,
    designationSnap,
    designationByField,
    requestSnap,
    realPurchases,
    testPurchases,
    purchaseHolds,
    testHearts,
    refundDebts,
    heartLedger,
    reportsAgainst,
    reportsBy,
    sanctions,
    identityRefs,
    appeals,
    rightsTickets,
    bindingsOfUid,
    meetings,
    applicationSnap,
    restrictionSnap,
    deletionDocs,
  ] = await Promise.all([
    loadAuthState(uid),
    userRef.get(),
    db.collection("publicProfiles").doc(uid).get(),
    testPurchaseDesignationRef(db, uid).get(),
    db.collection(IAP_TEST_PURCHASE_DESIGNATIONS_COLLECTION).where("uid", "==", uid).limit(1).get(),
    accountCleanupRequestRef(db, uid).get(),
    db.collection(IAP_REAL_TRANSACTIONS_COLLECTION).where("uid", "==", uid).limit(1).get(),
    db.collection(IAP_TEST_TRANSACTIONS_COLLECTION).where("uid", "==", uid).limit(1).get(),
    db.collection(IAP_PURCHASE_HOLDS_COLLECTION).where("uid", "==", uid).limit(1).get(),
    db.collection(TEST_HEART_TRANSACTIONS_COLLECTION).where("uid", "==", uid).limit(1).get(),
    userRef.collection("iapRefundDebts").limit(1).get(),
    db.collection("heartTransactions").where("uid", "==", uid).limit(HEART_LEDGER_SCAN_LIMIT).get(),
    findOpenReportIdsAgainst(db, uid),
    db.collection("reports").where("reporterId", "==", uid).limit(REPORT_SCAN_LIMIT).get(),
    db.collection(SAFETY_SANCTION_COLLECTION).where("subjectUid", "==", uid).limit(1).get(),
    findIdentityRefsByUid(db, uid),
    db.collection(SAFETY_APPEAL_COLLECTION).where("uid", "==", uid).limit(1).get(),
    db.collection(SAFETY_RIGHTS_TICKET_COLLECTION).where("uid", "==", uid).limit(1).get(),
    db.collection(STUDENT_EMAIL_BINDINGS_COLLECTION).where("appUserId", "==", uid).limit(5).get(),
    db.collection("blindMeetings").where("participantIds", "array-contains", uid).get(),
    db.collection("blindMeetingApplications").doc(uid).get(),
    db.collection("blindMeetingRestrictions").doc(uid).get(),
    loadAccountDeletionDocs(db, uid),
  ]);

  const userData = userSnap.exists ? ((userSnap.data() ?? {}) as Record<string, unknown>) : null;
  const profileData = profileSnap.exists ? ((profileSnap.data() ?? {}) as Record<string, unknown>) : null;
  const requestData = requestSnap.exists ? ((requestSnap.data() ?? {}) as Record<string, unknown>) : null;
  const requestStatus: TargetVerdict["requestStatus"] = !requestData
    ? "none"
    : requestData.status === "completed"
      ? "completed"
      : "pending";
  // The clean-up request of this uid exists: an earlier run already took the
  // decision on fresh data and wrote. Two predicates below are changed by
  // that work itself (the lock records the safety identity of a verified
  // mailbox; the pipeline deletes the binding) and must not stop the run
  // that finishes it.
  const started = requestStatus !== "none";

  // --- the list itself and the fixed review identities --------------------
  if (ctx.list.protect.has(uid)) reasons.add("LIST_PROTECTED");
  if (isReviewFixedId(uid)) reasons.add("REVIEW_FIXED_ID");
  if (isReviewPartitionData(userData) || isReviewPartitionData(profileData)) reasons.add("REVIEW_PARTITION");

  // --- operator / privileged identities -----------------------------------
  if (userData?.accountType === "operations" || auth.claimKeys.includes("operations")) {
    reasons.add("OPERATIONS_ACCOUNT");
  }
  if (auth.claimKeys.some((key) => key !== "operations")) reasons.add("CUSTOM_CLAIM");
  if (designationSnap.exists || !designationByField.empty) reasons.add("DEVELOPER_DESIGNATION");

  // --- money ---------------------------------------------------------------
  if (
    !realPurchases.empty ||
    !refundDebts.empty ||
    heartLedger.size >= HEART_LEDGER_SCAN_LIMIT ||
    heartLedger.docs.some((doc) => isPurchaseHeartEntry(doc.data()))
  ) {
    reasons.add("REAL_PURCHASE");
  }
  if (!testPurchases.empty || !purchaseHolds.empty || !testHearts.empty) reasons.add("TEST_PURCHASE_RECORD");

  // --- safety records the retention design keeps --------------------------
  if (
    reportsAgainst.ids.length > 0 ||
    reportsAgainst.truncated ||
    reportsBy.size >= REPORT_SCAN_LIMIT ||
    reportsBy.docs.some((doc) => isOpenReportData(doc.data()))
  ) {
    reasons.add("SAFETY_OPEN_REPORT");
  }
  if (!sanctions.empty || sanctionEvidenceFromUserData(userData) !== null || restrictionSnap.exists) {
    reasons.add("SAFETY_SANCTION_RECORD");
  }
  if (identityRefs.length > 0 && !started) reasons.add("SAFETY_IDENTITY_RECORD");
  if (userData?.legalHold === true) reasons.add("LEGAL_HOLD");
  if (!appeals.empty || !rightsTickets.empty) reasons.add("SAFETY_APPEAL_OR_RIGHTS_TICKET");

  // --- meetings: anything the pipeline would settle by notifying, refunding
  // or re-queueing somebody else -------------------------------------------
  if (meetings.docs.some((doc) => !isBlindMeetingOver(doc.data()))) reasons.add("LIVE_MEETING_MEMBER");
  const boundMeetingId = applicationSnap.exists ? applicationSnap.get("meetingId") : null;
  if (typeof boundMeetingId === "string" && OPS_SAFE_ID.test(boundMeetingId.trim())) {
    const bound = await db.collection("blindMeetings").doc(boundMeetingId.trim()).get();
    if (bound.exists && !isBlindMeetingOver(bound.data())) reasons.add("LIVE_MEETING_MEMBER");
  }
  if ((deletionDocs.meeting.seatMeetingIds?.length ?? 0) > 0) reasons.add("MEETING_SEAT_CONFIRMED");
  if (deletionDocs.meeting.partyIds.length > 0 || deletionDocs.meeting.hasPartyMembership) {
    reasons.add("FRIEND_PARTY_MEMBER");
  }
  if (deletionDocs.social.eventTeamSetupIds.length > 0) reasons.add("EVENT_TEAM_MEMBER");

  // --- mailbox -------------------------------------------------------------
  let bindingPresent = !bindingsOfUid.empty || verifiedMailboxOf(userData) !== null;
  if (auth.email) {
    const normalized = normalizeStudentEmailForBinding(auth.email);
    const [byMailbox, holders] = await Promise.all([
      db.collection(STUDENT_EMAIL_BINDINGS_COLLECTION).doc(studentEmailBindingId(auth.email)).get(),
      db.collection("users").where("studentEmail", "==", normalized).limit(3).get(),
    ]);
    if (byMailbox.exists) {
      if (String(byMailbox.get("appUserId") ?? "") === uid) bindingPresent = true;
      else reasons.add("MAILBOX_BOUND_TO_OTHER_ACCOUNT");
    }
    if (holders.docs.some((doc) => doc.id !== uid)) reasons.add("MAILBOX_IN_USE_BY_OTHER_ACCOUNT");
  }
  // A binding the list does not know is always a mismatch; a binding the
  // list names and that is gone is one only before any run started.
  if (bindingPresent && !target.confirmedBinding) reasons.add("MAILBOX_BINDING_MISMATCH");
  if (!bindingPresent && target.confirmedBinding && !started) reasons.add("MAILBOX_BINDING_MISMATCH");
  if (bindingPresent && verifiedMailboxOf(userData) !== null) {
    // The pipeline records the safety identity of a verified mailbox with the
    // keyed hash; without the key it would delete the account without it.
    try {
      readSafetyIdentityKeyring();
    } catch {
      reasons.add("SAFETY_IDENTITY_KEY_MISSING");
    }
  }

  // --- shape and time ------------------------------------------------------
  if (requestData && requestData.reason !== DELETED_ACCOUNT_PURGE_REASON) reasons.add("CLEANUP_REQUEST_CONFLICT");
  // A completed request makes the pipeline a no-op. An account that exists
  // beside one was created again after it: not the account of the inventory.
  if (requestStatus === "completed" && (auth.exists || userSnap.exists)) {
    reasons.add("CLEANUP_REQUEST_COMPLETED_ACCOUNT_PRESENT");
  }
  const mismatch = kindMismatchReason({
    kind: target.kind,
    authExists: auth.exists,
    userDocExists: userSnap.exists,
    started,
  });
  if (mismatch) reasons.add(mismatch);
  if (ctx.inventoryAtMs !== null) {
    if (auth.activityMs !== null && auth.activityMs > ctx.inventoryAtMs) {
      reasons.add("AUTH_ACTIVITY_AFTER_INVENTORY");
    }
    // The lock of this tool's own earlier run rewrites the document; only a
    // change before any run started counts.
    if (!started && userSnap.exists && (userSnap.updateTime?.toMillis() ?? 0) > ctx.inventoryAtMs) {
      reasons.add("USER_DOC_CHANGED_AFTER_INVENTORY");
    }
  }

  // --- the plan itself -----------------------------------------------------
  const disallowed = firstDisallowedOperation(
    planAvatarCleanup({
      uid,
      requestId: requestSnap.id,
      reason: DELETED_ACCOUNT_PURGE_REASON,
      docs: {
        userData: userData ?? {},
        privateMediaData: {},
        candidateDocs: [],
        jobDocs: [],
        existingRequest: null,
        accountDeletionDocs: deletionDocs,
      },
    }).operations,
  );
  if (disallowed) reasons.add("PIPELINE_OPERATION_NOT_ALLOWED");

  return {
    reasons: [...reasons].sort(),
    authExists: auth.exists,
    userDocExists: userSnap.exists,
    requestStatus,
  };
}

// ---------------------------------------------------------------------------
// Own trees
// ---------------------------------------------------------------------------

/** Existing documents at and below `ref`, deepest first (`ref` itself last). */
async function existingSubtree(db: Firestore, ref: DocumentReference): Promise<DocumentReference[]> {
  const all: DocumentReference[] = [];
  const walk = async (node: DocumentReference): Promise<void> => {
    for (const collection of await node.listCollections()) {
      for (const child of await collection.listDocuments()) await walk(child);
    }
    all.push(node);
  };
  await walk(ref);
  const existing: DocumentReference[] = [];
  for (let i = 0; i < all.length; i += 300) {
    const chunk = all.slice(i, i + 300);
    const snaps = await db.getAll(...chunk);
    snaps.forEach((snap, index) => {
      if (snap.exists) existing.push(chunk[index]);
    });
  }
  return existing;
}

/** Deletes in the given order, so the document listed last is the last write. */
async function deleteInOrder(db: Firestore, refs: readonly DocumentReference[]): Promise<void> {
  for (let i = 0; i < refs.length; i += 400) {
    const batch = db.batch();
    for (const ref of refs.slice(i, i + 400)) batch.delete(ref);
    await batch.commit();
  }
}

type OwnTreePlan = { label: string; refs: DocumentReference[] };

/** Documents keyed by the uid that the pipeline does not reach. */
async function planOwnTree(db: Firestore, uid: string): Promise<OwnTreePlan[]> {
  const plans: OwnTreePlan[] = [];
  for (const root of ["modelRecs", "dailyRecs"]) {
    const refs = await existingSubtree(db, db.collection(root).doc(uid));
    if (refs.length > 0) plans.push({ label: `${root}/{uid}/**`, refs });
  }
  const userRef = db.collection("users").doc(uid);
  for (const collection of await userRef.listCollections()) {
    const refs: DocumentReference[] = [];
    for (const child of await collection.listDocuments()) refs.push(...(await existingSubtree(db, child)));
    if (refs.length > 0) plans.push({ label: `users/{uid}/${collection.id}/**`, refs });
  }
  return plans;
}

// ---------------------------------------------------------------------------
// Rooms
// ---------------------------------------------------------------------------

type RoomPlan = {
  /** One entry per deletable room: everything below it, the room document last. */
  deletable: DocumentReference[][];
  sharedLeft: number;
  groupLeft: number;
};

async function planRooms(ctx: RunContext, uid: string): Promise<RoomPlan> {
  const { db } = ctx;
  const plan: RoomPlan = { deletable: [], sharedLeft: 0, groupLeft: 0 };
  const rooms = await db.collection("chat_rooms").where("participantIds", "array-contains", uid).get();
  const removable = new Map<string, boolean>();
  const isRemovable = async (other: string): Promise<boolean> => {
    const known = removable.get(other);
    if (known !== undefined) return known;
    let verdict = false;
    if (OPS_SAFE_ID.test(other) && !ctx.list.protect.has(other) && !isReviewFixedId(other)) {
      const listed = ctx.byUid.get(other);
      if (listed) {
        // Another target: only when it would itself be removed right now.
        verdict = (await evaluateTarget(ctx, listed)).reasons.length === 0;
      } else {
        // Not on the list: only when nothing of the account exists any more.
        const [auth, user] = await Promise.all([loadAuthState(other), db.collection("users").doc(other).get()]);
        verdict = !auth.exists && !user.exists;
      }
    }
    removable.set(other, verdict);
    return verdict;
  };
  for (const room of rooms.docs) {
    const data = (room.data() ?? {}) as Record<string, unknown>;
    if (isGroupChatRoom(data)) {
      plan.groupLeft += 1;
      continue;
    }
    const others = [
      ...new Set(
        (Array.isArray(data.participantIds) ? data.participantIds : []).filter(
          (value): value is string => typeof value === "string" && value !== uid,
        ),
      ),
    ];
    let deletable = !isReviewPartitionData(data);
    for (const other of others) {
      if (!deletable) break;
      deletable = await isRemovable(other);
    }
    if (deletable) plan.deletable.push(await existingSubtree(db, room.ref));
    else plan.sharedLeft += 1;
  }
  return plan;
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

function envBucket(name: string, fallback: string): string {
  const value = process.env[name]?.trim();
  return value && value.length > 0 ? value : fallback;
}

/**
 * The prefixes the pipeline itself treats as owned by the uid. The bucket
 * names mirror `avatarCleanup.ts`; every object found is checked with the
 * pipeline's own `isUidBoundCleanupRef` before it is deleted, so a drift of
 * this list can only make the sweep find less, never delete more.
 */
function uidObjectPrefixes(uid: string): Array<{ bucket: string; prefix: string }> {
  const source = envBucket("SOURCE_PHOTO_BUCKET", "seolleyeon-final-private-source-photos");
  const temp = envBucket("AVATAR_TEMP_BUCKET", "seolleyeon-final-avatar-temp");
  const approved = envBucket("APPROVED_AVATAR_BUCKET", "seolleyeon-final-approved-avatars");
  const chat = envBucket("CHAT_PROFILE_PHOTO_BUCKET", "seolleyeon-final-chat-profile-photos");
  return [
    { bucket: source, prefix: `users/${uid}/source/` },
    { bucket: temp, prefix: `users/${uid}/candidates/` },
    { bucket: temp, prefix: `users/${uid}/jobs/` },
    { bucket: approved, prefix: `users/${uid}/avatar/` },
    { bucket: chat, prefix: `users/${uid}/chat-profile/` },
  ];
}

async function listUidObjects(uid: string): Promise<Array<{ bucket: string; path: string }>> {
  const found: Array<{ bucket: string; path: string }> = [];
  for (const { bucket, prefix } of uidObjectPrefixes(uid)) {
    const [files] = await getStorage().bucket(bucket).getFiles({ prefix, autoPaginate: true });
    for (const file of files) {
      const ref = { bucket, path: file.name };
      if (file.name.startsWith(prefix) && isUidBoundCleanupRef(ref, uid)) found.push(ref);
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Reach scan (read-only)
// ---------------------------------------------------------------------------

const REACH_FIELDS = [
  "uid", "userId", "ownerId", "ownerUid", "appUserId", "authorId", "senderId", "reporterId", "reportedId",
  "targetUserId", "subjectUid", "fromUserId", "toUserId", "leaderId", "leaderUserId", "inviterUserId", "createdBy",
  "currentUid",
];
const REACH_ARRAYS = [
  "participantIds", "memberIds", "memberUids", "userIds", "members", "uids", "acceptedUserIds", "pendingInviteeIds",
  "priorUids",
];

/**
 * Where a uid still appears in the root collections: a document keyed by it,
 * documents below a missing document keyed by it, and the common owner /
 * member fields. Counts per `<collection>.<probe>`; nothing is written.
 */
export async function scanUidReach(db: Firestore, uid: string, into: Record<string, number>): Promise<void> {
  const roots = await db.listCollections();
  // The scan runs after the targets were handled: a probe that the service
  // refuses (a field without a single-field index, a collection the operator
  // may not read) is counted and never loses the report of the run.
  const probe = async (label: string, read: () => Promise<number>): Promise<void> => {
    try {
      const size = await read();
      if (size > 0) bump(into, label, size);
    } catch (error) {
      bump(into, `(probe failed: ${opsErrorCode(error)})`);
    }
  };
  await runWithConcurrency(roots, 6, async (collection) => {
    const own = collection.doc(uid);
    await probe(`${collection.id}/{uid}`, async () => ((await own.get()).exists ? 1 : 0));
    let below: Awaited<ReturnType<typeof own.listCollections>> = [];
    try {
      below = await own.listCollections();
    } catch (error) {
      bump(into, `(probe failed: ${opsErrorCode(error)})`);
    }
    for (const sub of below) {
      await probe(`${collection.id}/{uid}/${sub.id}`, async () => (await sub.limit(200).select().get()).size);
    }
    for (const field of REACH_FIELDS) {
      await probe(
        `${collection.id}.${field}`,
        async () => (await collection.where(field, "==", uid).limit(50).select().get()).size,
      );
    }
    for (const field of REACH_ARRAYS) {
      await probe(
        `${collection.id}.${field}[]`,
        async () => (await collection.where(field, "array-contains", uid).limit(50).select().get()).size,
      );
    }
  });
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

export async function runTestAccountCleanup(
  db: Firestore,
  list: AccountTargetList,
  options: AccountCleanupOptions,
): Promise<AccountCleanupReport> {
  assertExpectedCount(options, list.targets.length);
  const inventoryAtMs = options.inventoryAtMs ?? list.inventoryAtMs;
  if (options.apply && inventoryAtMs === null) {
    throw new OpsUsageError("--apply requires --inventory-at <instant of the inventory> (or `inventoryAt` in the list)");
  }
  const ctx: RunContext = {
    db,
    list,
    byUid: new Map(list.targets.map((target) => [target.uid, target])),
    options,
    inventoryAtMs,
  };
  const report: AccountCleanupReport = {
    tool: "ops_cleanup_20261222/test_accounts",
    mode: options.apply ? "apply" : "dry-run",
    status: "nothing_to_do",
    listed: list.targets.length,
    listedByKind: {},
    protectListed: list.protect.size,
    inventoryChecked: inventoryAtMs !== null,
    outcome: { deleted: 0, wouldDelete: 0, alreadyComplete: 0, skipped: 0, failed: 0 },
    skipReasons: {},
    failures: {},
    pipelineOperations: {},
    rooms: { deleted: 0, documentsBelowDeleted: 0, sharedLeftToPipeline: 0, groupLeftToPipeline: 0 },
    ownTree: {},
    storage: { underUidPrefixesNow: 0, unreferencedDeleted: 0, unreferencedLeft: 0 },
  };
  for (const target of list.targets) bump(report.listedByKind, target.kind);
  const inject = async (stage: string): Promise<void> => {
    if (options.faultInjector) await options.faultInjector(stage);
  };

  /** Targets that were not skipped and did not fail: the reach scan covers these. */
  const handledUids: string[] = [];
  const plannedRoomPaths = new Set<string>();
  for (const target of list.targets) {
    const uid = target.uid;
    let stage = "evaluate";
    try {
      const verdict = await evaluateTarget(ctx, target);
      if (verdict.reasons.length > 0) {
        report.outcome.skipped += 1;
        for (const reason of verdict.reasons) bump(report.skipReasons, reason);
        continue;
      }

      stage = "plan";
      const requestRef = accountCleanupRequestRef(db, uid);
      const inner = createAvatarCleanupFirestoreExecutor(db, uid, null, { userDocPolicy: "skip_if_missing" });
      const roomPlan = await planRooms(ctx, uid);
      report.rooms.sharedLeftToPipeline += roomPlan.sharedLeft;
      report.rooms.groupLeftToPipeline += roomPlan.groupLeft;

      if (!options.apply) {
        const planned =
          verdict.requestStatus === "completed"
            ? []
            : planAvatarCleanup({
                uid,
                requestId: requestRef.id,
                reason: DELETED_ACCOUNT_PURGE_REASON,
                docs: await inner.load(uid, requestRef.id),
              }).operations;
        if (firstDisallowedOperation(planned)) throw new TargetSkip("PIPELINE_OPERATION_NOT_ALLOWED");
        for (const operation of planned) bump(report.pipelineOperations, operation.kind);
        const ownTree = await planOwnTree(db, uid);
        for (const tree of ownTree) bump(report.ownTree, tree.label, tree.refs.length);
        const objects = await listUidObjects(uid);
        report.storage.underUidPrefixesNow += objects.length;
        for (const refs of roomPlan.deletable) {
          // A room of two targets is seen from both sides in a dry run
          // (nothing is deleted in between): counted once.
          const roomPath = refs[refs.length - 1]?.path ?? "";
          if (plannedRoomPaths.has(roomPath)) continue;
          plannedRoomPaths.add(roomPath);
          report.rooms.deleted += 1;
          report.rooms.documentsBelowDeleted += Math.max(0, refs.length - 1);
        }
        // Objects still there after the pipeline completed are referenced by
        // no document: work only for a run that sweeps them.
        const sweep = options.sweepUnreferencedObjects === true;
        if (verdict.requestStatus === "completed" && !sweep) report.storage.unreferencedLeft += objects.length;
        const work =
          planned.length > 0 || roomPlan.deletable.length > 0 || ownTree.length > 0 || (sweep && objects.length > 0);
        if (work) report.outcome.wouldDelete += 1;
        else report.outcome.alreadyComplete += 1;
        handledUids.push(uid);
        continue;
      }

      let worked = false;

      // 1. Rooms that have no remaining participant: deleted whole, the room
      //    document last, before the pipeline would merely close them.
      stage = "rooms";
      for (const refs of roomPlan.deletable) {
        await inject("rooms");
        await deleteInOrder(db, refs);
        report.rooms.deleted += 1;
        report.rooms.documentsBelowDeleted += Math.max(0, refs.length - 1);
        worked = true;
      }

      // 2. The deletion pipeline, unchanged, under the purge's request id.
      stage = "pipeline";
      const guarded: CleanupExecutor = {
        async load(loadUid, requestId) {
          const docs = await inner.load(loadUid, requestId);
          const plan = planAvatarCleanup({
            uid: loadUid,
            requestId,
            reason: DELETED_ACCOUNT_PURGE_REASON,
            docs,
          });
          // Checked on the documents the plan is built from, before the
          // first write of this target.
          if (firstDisallowedOperation(plan.operations)) throw new TargetSkip("PIPELINE_OPERATION_NOT_ALLOWED");
          return docs;
        },
        async apply(operation) {
          if (firstDisallowedOperation([operation])) throw new TargetSkip("PIPELINE_OPERATION_NOT_ALLOWED");
          stage = `pipeline:${operation.kind}`;
          await inject(stage);
          await inner.apply(operation);
          bump(report.pipelineOperations, operation.kind);
          worked = true;
        },
      };
      await executeAvatarCleanup({
        uid,
        clientRequestId: DELETED_ACCOUNT_PURGE_REQUEST_ID,
        reason: DELETED_ACCOUNT_PURGE_REASON,
        executor: guarded,
      });

      // 3. What the pipeline does not reach in the uid's own trees.
      stage = "ownTree";
      for (const tree of await planOwnTree(db, uid)) {
        await inject(`ownTree:${tree.label}`);
        await deleteInOrder(db, tree.refs);
        bump(report.ownTree, tree.label, tree.refs.length);
        worked = true;
      }

      // 4. Objects under the uid's own prefixes that no document referenced.
      stage = "storage";
      const leftovers = await listUidObjects(uid);
      if (options.sweepUnreferencedObjects === true) {
        for (const ref of leftovers) {
          await inject("storage");
          const outcome = await deleteStorageObjectWithGenerationMatch(
            getStorage().bucket(ref.bucket).file(ref.path) as unknown as CleanupStorageFile,
          );
          if (outcome === "deleted") {
            report.storage.unreferencedDeleted += 1;
            worked = true;
          }
        }
      } else {
        report.storage.unreferencedLeft += leftovers.length;
      }

      if (worked) report.outcome.deleted += 1;
      else report.outcome.alreadyComplete += 1;
      handledUids.push(uid);
    } catch (error) {
      if (error instanceof TargetSkip) {
        report.outcome.skipped += 1;
        bump(report.skipReasons, error.reason);
      } else {
        report.outcome.failed += 1;
        bump(report.failures, `${stage}:${opsErrorCode(error)}`);
      }
    }
  }

  if (options.reachScan === true) {
    const reach: Record<string, number> = {};
    try {
      for (const uid of handledUids) await scanUidReach(db, uid, reach);
    } catch (error) {
      bump(reach, `(scan failed: ${opsErrorCode(error)})`);
    }
    report.reach = Object.fromEntries(Object.entries(reach).sort(([a], [b]) => a.localeCompare(b)));
  }

  report.status =
    report.outcome.failed > 0
      ? "failed"
      : report.outcome.deleted > 0
        ? "deleted"
        : report.outcome.wouldDelete > 0
          ? "would_delete"
          : "nothing_to_do";
  return report;
}
