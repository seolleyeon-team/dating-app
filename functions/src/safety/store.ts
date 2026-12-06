/**
 * Safety store (09 §2.1–2.4): `safetyIdentities` and `safetySanctions`.
 *
 * An identity document is written
 *   - for EVERY withdrawal of an account with a server-verified mailbox (in
 *     the same transaction as the deletion lock and again with the final
 *     delete of users/{uid}), and
 *   - when a sanction is confirmed against an account or a withdrawn identity.
 *
 * It never stores a raw e-mail address, nickname, photo or profile. It keeps
 * `priorUids` (server-only) so reports and block edges that name an old uid
 * can be resolved, and a summary of the identity's sanctions so that the
 * re-registration check needs only document reads by id inside its
 * transaction (never a query).
 *
 * An ordinary withdrawal never blocks or delays re-registration: only an
 * active permanent ban, or an investigation restriction the operator set with
 * the `refuse_registration` effect, refuses. A report alone is never a
 * sanction; nothing here counts reports or applies a threshold.
 *
 * Firebase Auth is not touched here. A caller that confirms or lifts a
 * sanction for a live account gets an `enforcement` hint and performs the
 * sign-in block / token revocation itself (it cannot share a transaction).
 *
 * Never log a mailbox, hash, identity id or prior uid. No function here
 * returns anything meant for a client.
 */
import { createHash } from "crypto";
import {
  FieldValue,
  Timestamp,
  type DocumentReference,
  type DocumentSnapshot,
  type Firestore,
  type Transaction,
} from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";

import {
  ENDED_SUSPENSION_RESTORED_FIELDS,
  classifyAccountState,
  endedSuspensionRestorePatch,
  isEndedTimedSuspension,
} from "../accountStatePolicy";
import {
  SAFETY_IDENTITY_COLLECTION,
  SAFETY_IDENTITY_SCHEMA_VERSION,
  SAFETY_SANCTION_COLLECTION,
  SafetyIdentityConfigError,
  identityCandidates,
  isSafetyIdentityDocId,
  normalizeSafetyIdentityMailbox,
  readSafetyIdentityKeyring,
  rethrowSafetyConfigError,
  safetyPartitionOf,
  toMillis,
  type SafetyPartition,
} from "./identity";
import {
  evaluateRetention,
  isSanctionInForce,
  isViolationValid,
  legalHoldRetention,
  openCaseRetention,
  ordinaryWithdrawalRetention,
  sanctionRetention,
  summarizeRetention,
  type LegalHold,
  type RetentionRecord,
  type RetentionReviewStatus,
  type SanctionKind,
  type SanctionLiftDisposition,
} from "./retentionPolicy";

export const MAX_PRIOR_UIDS = 50;
export const MAX_OPEN_CASES = 200;
export const MAX_SANCTIONS_PER_IDENTITY = 40;
export const DELETION_LOCK_SANCTION_FIELD = "deletionLockSanction";

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const CODE = /^[a-z0-9_]{1,40}$/;
const STALE_RETRIES = 3;

/**
 * `users/{uid}.moderationAppealChannel`: where the owner of a sanctioned
 * account appeals. The in-app appeal form (`submitSafetyAppeal`, or
 * `submitSafetyAppealWithTicket` when the sign-in itself is refused). The
 * support inquiry is NOT it: submitInquiry stays behind the active-account
 * gate.
 */
export const SAFETY_APPEAL_CHANNEL = "in_app_appeal";

export type RestrictionEffect = "refuse_registration" | "suspend_account";
export type SafetyGuardStatus = "none" | "active" | "lifted";

export type SanctionSummary = {
  kind: SanctionKind;
  categoryCode: string;
  confirmedAtMs: number;
  /** Suspension / restriction end; null = none (indefinite, ban, warning). */
  endsAtMs: number | null;
  liftedAtMs: number | null;
  liftDisposition: SanctionLiftDisposition | null;
  /** investigation_restriction only. */
  effect: RestrictionEffect | null;
  reviewRequiredAtMs: number | null;
  reviewStatus: RetentionReviewStatus;
  retentionEndedAtMs: number | null;
};

export type IdentityState = {
  identityHmac: string;
  keyVersion: number;
  partition: SafetyPartition;
  /** The live account that holds this mailbox now, if any. */
  currentUid: string | null;
  /** Withdrawn uids of this mailbox, oldest first (server-only). */
  priorUids: string[];
  withdrawalCount: number;
  withdrawalStartedAtMs: number | null;
  lastWithdrawnAtMs: number | null;
  openCaseIds: string[];
  openCaseSinceMs: number | null;
  sanctions: Record<string, SanctionSummary>;
  legalHold: LegalHold | null;
  hasBlockCarryover: boolean;
  blockCarryoverPendingUid: string | null;
  createdAtMs: number;
};

function ts(ms: number | null): Timestamp | null {
  return ms === null ? null : Timestamp.fromMillis(ms);
}

function stringList(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && SAFE_ID.test(entry) && !out.includes(entry)) {
      out.push(entry);
    }
  }
  return out.slice(-max);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const SANCTION_KINDS: SanctionKind[] = [
  "warning",
  "confirmed_violation",
  "suspension",
  "permanent_ban",
  "investigation_restriction",
];

function parseSanctionSummary(raw: unknown): SanctionSummary | null {
  const data = asRecord(raw);
  const kind = SANCTION_KINDS.find((entry) => entry === data.kind);
  const confirmedAtMs = toMillis(data.confirmedAt);
  if (!kind || confirmedAtMs === null) return null;
  const disposition = data.liftDisposition;
  const reviewStatus = data.reviewStatus;
  return {
    kind,
    categoryCode: typeof data.categoryCode === "string" ? data.categoryCode : "unspecified",
    confirmedAtMs,
    endsAtMs: toMillis(data.endsAt),
    liftedAtMs: toMillis(data.liftedAt),
    liftDisposition:
      disposition === "clemency" || disposition === "overturned" || disposition === "cleared"
        ? disposition
        : null,
    effect:
      data.effect === "refuse_registration" || data.effect === "suspend_account"
        ? data.effect
        : null,
    reviewRequiredAtMs: toMillis(data.reviewRequiredAt),
    reviewStatus:
      reviewStatus === "pending" || reviewStatus === "extended" || reviewStatus === "ended"
        ? reviewStatus
        : "none",
    retentionEndedAtMs: toMillis(data.retentionEndedAt),
  };
}

function serializeSanctionSummary(summary: SanctionSummary): Record<string, unknown> {
  return {
    kind: summary.kind,
    categoryCode: summary.categoryCode,
    confirmedAt: ts(summary.confirmedAtMs),
    endsAt: ts(summary.endsAtMs),
    liftedAt: ts(summary.liftedAtMs),
    liftDisposition: summary.liftDisposition,
    effect: summary.effect,
    reviewRequiredAt: ts(summary.reviewRequiredAtMs),
    reviewStatus: summary.reviewStatus,
    retentionEndedAt: ts(summary.retentionEndedAtMs),
  };
}

export function newIdentityState(params: {
  identityHmac: string;
  keyVersion: number;
  partition: SafetyPartition;
  nowMs: number;
}): IdentityState {
  return {
    identityHmac: params.identityHmac,
    keyVersion: params.keyVersion,
    partition: params.partition,
    currentUid: null,
    priorUids: [],
    withdrawalCount: 0,
    withdrawalStartedAtMs: null,
    lastWithdrawnAtMs: null,
    openCaseIds: [],
    openCaseSinceMs: null,
    sanctions: {},
    legalHold: null,
    hasBlockCarryover: false,
    blockCarryoverPendingUid: null,
    createdAtMs: params.nowMs,
  };
}

export function parseIdentityState(
  data: Record<string, unknown>,
  nowMs: number
): IdentityState {
  const sanctions: Record<string, SanctionSummary> = {};
  for (const [id, raw] of Object.entries(asRecord(data.sanctions))) {
    const summary = SAFE_ID.test(id) ? parseSanctionSummary(raw) : null;
    if (summary) sanctions[id] = summary;
  }
  const hold = asRecord(data.legalHoldInfo);
  const holdSetAt = toMillis(hold.setAt);
  const holdReviewAt = toMillis(hold.reviewAt);
  const legalHold: LegalHold | null =
    data.legalHold === true &&
    typeof hold.basisCode === "string" &&
    typeof hold.ownerId === "string" &&
    holdSetAt !== null &&
    holdReviewAt !== null
      ? {
          basisCode: hold.basisCode,
          ownerId: hold.ownerId,
          setAtMs: holdSetAt,
          reviewAtMs: holdReviewAt,
        }
      : data.legalHold === true
        ? // A hold whose details are unreadable still holds (fail closed).
          { basisCode: "unreadable", ownerId: "unknown", setAtMs: nowMs, reviewAtMs: nowMs }
        : null;
  return {
    identityHmac: typeof data.identityHmac === "string" ? data.identityHmac : "",
    keyVersion: typeof data.keyVersion === "number" ? data.keyVersion : 1,
    partition: safetyPartitionOf(data),
    currentUid:
      typeof data.currentUid === "string" && SAFE_ID.test(data.currentUid)
        ? data.currentUid
        : null,
    priorUids: stringList(data.priorUids, MAX_PRIOR_UIDS),
    withdrawalCount:
      typeof data.withdrawalCount === "number" && data.withdrawalCount >= 0
        ? data.withdrawalCount
        : 0,
    withdrawalStartedAtMs: toMillis(data.withdrawalStartedAt),
    lastWithdrawnAtMs: toMillis(data.lastWithdrawnAt),
    openCaseIds: stringList(data.openCaseIds, MAX_OPEN_CASES),
    openCaseSinceMs: toMillis(data.openCaseSince),
    sanctions,
    legalHold,
    hasBlockCarryover: data.hasBlockCarryover === true,
    blockCarryoverPendingUid:
      typeof data.blockCarryoverPendingUid === "string" &&
      SAFE_ID.test(data.blockCarryoverPendingUid)
        ? data.blockCarryoverPendingUid
        : null,
    createdAtMs: toMillis(data.createdAt) ?? nowMs,
  };
}

/** Every retention obligation the identity carries (09 §2.3). */
export function identityObligations(state: IdentityState): RetentionRecord[] {
  const obligations: RetentionRecord[] = [];
  const withdrawnAtMs = state.lastWithdrawnAtMs ?? state.withdrawalStartedAtMs;
  if (withdrawnAtMs !== null) {
    obligations.push(ordinaryWithdrawalRetention(withdrawnAtMs));
  }
  if (state.openCaseIds.length > 0) {
    obligations.push(openCaseRetention(state.openCaseSinceMs ?? state.createdAtMs));
  }
  for (const summary of Object.values(state.sanctions)) {
    obligations.push(sanctionRetention(summary));
  }
  if (state.legalHold) obligations.push(legalHoldRetention(state.legalHold));
  return obligations;
}

/** The identity's own retention at `nowMs`; null = nothing left, purge it. */
export function identityRetention(
  state: IdentityState,
  nowMs: number
): RetentionRecord | null {
  return summarizeRetention(identityObligations(state), nowMs);
}

export function retentionFields(record: RetentionRecord): Record<string, unknown> {
  return {
    retentionCategory: record.retentionCategory,
    retentionPurpose: record.retentionPurpose,
    retentionStartedAt: ts(record.retentionStartedAtMs),
    expiresAt: ts(record.expiresAtMs),
    reviewRequiredAt: ts(record.reviewRequiredAtMs),
    legalHold: record.legalHold,
    reviewStatus: record.reviewStatus,
    purgeStatus: record.purgeStatus,
  };
}

export function guardStatusOf(state: IdentityState, nowMs: number): SafetyGuardStatus {
  const summaries = Object.values(state.sanctions);
  const restricting = summaries.some(
    (summary) =>
      (summary.kind === "permanent_ban" && summary.liftedAtMs === null) ||
      ((summary.kind === "suspension" || summary.kind === "investigation_restriction") &&
        isSanctionInForce(summary, nowMs))
  );
  if (restricting) return "active";
  return summaries.some((summary) => summary.liftedAtMs !== null) ? "lifted" : "none";
}

export function serializeIdentityState(
  state: IdentityState,
  nowMs: number
): Record<string, unknown> {
  const obligations = identityObligations(state).map((entry) =>
    evaluateRetention(entry, nowMs)
  );
  const summary =
    summarizeRetention(obligations, nowMs) ??
    // Everything has ended: the document is due for purge. It is still
    // written (never silently dropped) so the purge run removes it together
    // with what depends on it.
    ({
      ...([...obligations].sort(
        (a, b) => (b.expiresAtMs ?? 0) - (a.expiresAtMs ?? 0)
      )[0] ?? ordinaryWithdrawalRetention(nowMs)),
      purgeStatus: "due",
    } as RetentionRecord);
  const sanctions: Record<string, unknown> = {};
  for (const [id, entry] of Object.entries(state.sanctions)) {
    sanctions[id] = serializeSanctionSummary(entry);
  }
  return {
    schemaVersion: SAFETY_IDENTITY_SCHEMA_VERSION,
    identityHmac: state.identityHmac,
    keyVersion: state.keyVersion,
    dataPartition: state.partition,
    currentUid: state.currentUid,
    priorUids: state.priorUids.slice(-MAX_PRIOR_UIDS),
    withdrawalCount: state.withdrawalCount,
    withdrawalStartedAt: ts(state.withdrawalStartedAtMs),
    lastWithdrawnAt: ts(state.lastWithdrawnAtMs),
    openCaseIds: state.openCaseIds.slice(-MAX_OPEN_CASES),
    openCaseSince: ts(state.openCaseSinceMs),
    sanctions,
    // Cached summary of the sanction guard as of this write; every decision
    // recomputes it from `sanctions` and the clock.
    status: guardStatusOf(state, nowMs),
    legalHoldInfo: state.legalHold
      ? {
          basisCode: state.legalHold.basisCode,
          ownerId: state.legalHold.ownerId,
          setAt: ts(state.legalHold.setAtMs),
          reviewAt: ts(state.legalHold.reviewAtMs),
        }
      : null,
    hasBlockCarryover: state.hasBlockCarryover,
    blockCarryoverPendingUid: state.blockCarryoverPendingUid,
    obligations: obligations.map(retentionFields),
    ...retentionFields(summary),
    createdAt: ts(state.createdAtMs),
    updatedAt: ts(nowMs),
  };
}

// ---------------------------------------------------------------------------
// Effective restriction
// ---------------------------------------------------------------------------

export type EffectiveRestriction =
  | { state: "none" }
  | { state: "banned"; sanctionId: string; confirmedAtMs: number; categoryCode: string }
  | {
      state: "suspended";
      sanctionId: string;
      confirmedAtMs: number;
      categoryCode: string;
      endsAtMs: number | null;
      actionType:
        | "indefinite_suspension"
        | "temporary_suspension"
        | "investigation_restriction";
    };

/**
 * What the sanctions of an identity mean for an ACCOUNT at `nowMs`: a ban,
 * else the suspension that lasts longest (an indefinite one outlasts any
 * date), else nothing. Warnings and confirmed violations never restrict.
 */
export function effectiveRestriction(
  sanctions: Record<string, SanctionSummary>,
  nowMs: number
): EffectiveRestriction {
  const entries = Object.entries(sanctions).sort(([a], [b]) => a.localeCompare(b));
  const ban = entries.find(
    ([, summary]) => summary.kind === "permanent_ban" && summary.liftedAtMs === null
  );
  if (ban) {
    return {
      state: "banned",
      sanctionId: ban[0],
      confirmedAtMs: ban[1].confirmedAtMs,
      categoryCode: ban[1].categoryCode,
    };
  }
  let best: [string, SanctionSummary] | null = null;
  for (const entry of entries) {
    const summary = entry[1];
    const suspends =
      summary.kind === "suspension" ||
      (summary.kind === "investigation_restriction" && summary.effect === "suspend_account");
    if (!suspends || !isSanctionInForce(summary, nowMs)) continue;
    const end = summary.endsAtMs ?? Number.POSITIVE_INFINITY;
    const bestEnd = best ? best[1].endsAtMs ?? Number.POSITIVE_INFINITY : -1;
    if (end > bestEnd) best = entry;
  }
  if (!best) return { state: "none" };
  const [sanctionId, summary] = best;
  return {
    state: "suspended",
    sanctionId,
    confirmedAtMs: summary.confirmedAtMs,
    categoryCode: summary.categoryCode,
    endsAtMs: summary.endsAtMs,
    actionType:
      summary.kind === "investigation_restriction"
        ? "investigation_restriction"
        : summary.endsAtMs === null
          ? "indefinite_suspension"
          : "temporary_suspension",
  };
}

/** Whether a registration with this mailbox is refused at `nowMs`. */
export function refusesRegistration(
  sanctions: Record<string, SanctionSummary>,
  nowMs: number
): boolean {
  return Object.values(sanctions).some(
    (summary) =>
      (summary.kind === "permanent_ban" && summary.liftedAtMs === null) ||
      (summary.kind === "investigation_restriction" &&
        summary.effect === "refuse_registration" &&
        isSanctionInForce(summary, nowMs))
  );
}

function restrictionPatch(
  restriction: Exclude<EffectiveRestriction, { state: "none" }>
): Record<string, unknown> {
  // User-readable document: state, category code, start / end. Never an
  // operator id or a free-text reason (those live in moderation_audit_logs).
  return {
    status: restriction.state === "banned" ? "banned" : "suspended",
    loginDisabled: true,
    isActive: false,
    moderationActionType:
      restriction.state === "banned" ? "permanent_ban" : restriction.actionType,
    moderationCategoryCode: restriction.categoryCode,
    moderationActionedAt: ts(restriction.confirmedAtMs),
    moderationSanctionId: restriction.sanctionId,
    moderationAppealChannel: SAFETY_APPEAL_CHANNEL,
    suspensionEndsAt:
      restriction.state === "suspended" && restriction.endsAtMs !== null
        ? ts(restriction.endsAtMs)
        : FieldValue.delete(),
    // FND-MOD2-5: operator free text never stays on this document.
    moderationActionReason: FieldValue.delete(),
    moderationRestoreReason: FieldValue.delete(),
    moderationActionedBy: FieldValue.delete(),
    moderationRestoredBy: FieldValue.delete(),
    updatedAt: FieldValue.serverTimestamp(),
  };
}

function restorePatch(nowMs: number): Record<string, unknown> {
  // One definition, shared with the callable gate's prompt normalisation.
  return endedSuspensionRestorePatch(nowMs);
}

export type RestrictionSyncOutcome = "applied" | "restored" | "unchanged";

/**
 * Writes the effective restriction to a LIVE users document (buffered write:
 * call after every read of the transaction). A document under the deletion
 * lock is left alone — the lock owns `status` (P1-5). A restriction that this
 * store did not write (a legacy flag, another system) is never removed.
 */
export function syncUserRestrictionInTransaction(
  transaction: Transaction,
  userRef: DocumentReference,
  userData: Record<string, unknown> | null,
  sanctions: Record<string, SanctionSummary>,
  nowMs: number
): RestrictionSyncOutcome {
  if (!userData) return "unchanged";
  // The raw state: a timed suspension that has ended still has to be
  // normalised on the document.
  const rawState = classifyAccountState(userData, 0);
  if (rawState === "withdrawn") return "unchanged";
  const restriction = effectiveRestriction(sanctions, nowMs);
  const storedSanctionId =
    typeof userData.moderationSanctionId === "string" ? userData.moderationSanctionId : "";
  if (restriction.state !== "none") {
    if (rawState === "banned" && restriction.state !== "banned") return "unchanged";
    const sameEnd =
      restriction.state === "banned" ||
      toMillis(userData.suspensionEndsAt) === restriction.endsAtMs;
    if (
      storedSanctionId === restriction.sanctionId &&
      rawState === restriction.state &&
      sameEnd
    ) {
      return "unchanged";
    }
    transaction.set(userRef, restrictionPatch(restriction), { merge: true });
    return "applied";
  }
  const ownedBySafety =
    storedSanctionId !== "" &&
    (Object.prototype.hasOwnProperty.call(sanctions, storedSanctionId) ||
      isEndedTimedSuspension(userData, nowMs));
  if (!ownedBySafety || (rawState !== "suspended" && rawState !== "banned")) {
    return "unchanged";
  }
  // Another restriction would survive (legacy flags, status alias): the
  // account must not be written as restored.
  if (classifyAccountState({ ...userData, ...ENDED_SUSPENSION_RESTORED_FIELDS }, nowMs) !== "active") {
    return "unchanged";
  }
  transaction.set(userRef, restorePatch(nowMs), { merge: true });
  return "restored";
}

// ---------------------------------------------------------------------------
// Doc-borne (legacy) sanction evidence
// ---------------------------------------------------------------------------

export type LegacySanctionKind = "suspension" | "permanent_ban";
export type SanctionEvidence = {
  kind: LegacySanctionKind;
  sanctionedAtMs: number | null;
  /** null = no end time (indefinite suspension, permanent ban). */
  endsAtMs: number | null;
};

const MODERATION_ACTION_KINDS: Record<string, LegacySanctionKind> = {
  permanent_ban: "permanent_ban",
  indefinite_suspension: "suspension",
  temporary_suspension: "suspension",
};

/**
 * Reads the moderation sanction an account is under from its users document
 * (decideCommunityReport writes it there; so does this store).
 *
 *   - `classifyAccountState` says banned / suspended: that is the sanction.
 *   - The deletion lock overwrites `status` with "deleting" (state
 *     "withdrawn"). The lock therefore stamps what it observed in
 *     `deletionLockSanction` ("none" | "suspension" | "permanent_ban") in the
 *     same transaction, and a resumed deletion reads that back.
 *   - A withdrawn document WITHOUT the stamp falls back to the moderation
 *     fields the lock leaves in place: a `moderationActionType` sanction that
 *     was not lifted afterwards (`moderationRestoredAt`).
 *
 * An ordinary withdrawal, an inactive fixture, a restored account and a timed
 * suspension that has ended yield null.
 */
export function sanctionEvidenceFromUserData(
  data: Record<string, unknown> | null | undefined,
  nowMs: number = Date.now()
): SanctionEvidence | null {
  if (!data) return null;
  const state = classifyAccountState(data, nowMs);
  const actionType =
    typeof data.moderationActionType === "string"
      ? data.moderationActionType.trim().toLowerCase()
      : "";
  const sanctionedAtMs = toMillis(data.moderationActionedAt);
  const endsAtMs = toMillis(data.suspensionEndsAt);

  if (state === "banned") {
    return { kind: "permanent_ban", sanctionedAtMs, endsAtMs: null };
  }
  if (state === "suspended") {
    return { kind: "suspension", sanctionedAtMs, endsAtMs };
  }
  if (state === "withdrawn") {
    const stamped = data[DELETION_LOCK_SANCTION_FIELD];
    if (stamped === "none") return null;
    if (stamped === "suspension" || stamped === "permanent_ban") {
      if (stamped === "suspension" && endsAtMs !== null && nowMs >= endsAtMs) return null;
      return {
        kind: stamped,
        sanctionedAtMs,
        endsAtMs: stamped === "suspension" ? endsAtMs : null,
      };
    }
    const kind = MODERATION_ACTION_KINDS[actionType];
    if (!kind) return null;
    const restoredAtMs = toMillis(data.moderationRestoredAt);
    if (
      restoredAtMs !== null &&
      (sanctionedAtMs === null || restoredAtMs >= sanctionedAtMs)
    ) {
      return null;
    }
    if (kind === "suspension" && endsAtMs !== null && nowMs >= endsAtMs) return null;
    return {
      kind,
      sanctionedAtMs,
      endsAtMs: kind === "suspension" ? endsAtMs : null,
    };
  }
  return null;
}

function legacySanctionId(
  userData: Record<string, unknown>,
  identityDocId: string,
  kind: LegacySanctionKind
): string {
  const stored =
    typeof userData.moderationSanctionId === "string" ? userData.moderationSanctionId : "";
  if (SAFE_ID.test(stored)) return stored;
  return `legacy_${kind}_${createHash("sha256")
    .update(`${identityDocId}:${kind}`, "utf8")
    .digest("hex")
    .slice(0, 24)}`;
}

// ---------------------------------------------------------------------------
// Identity access
// ---------------------------------------------------------------------------

type LoadedIdentity = {
  ref: DocumentReference;
  exists: boolean;
  state: IdentityState;
};

class StaleReadError extends Error {
  constructor() {
    super("safety_store_stale_read");
  }
}

async function withStaleRetry<T>(run: () => Promise<T>): Promise<T> {
  let last: unknown = null;
  for (let attempt = 0; attempt < STALE_RETRIES; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof StaleReadError)) throw error;
      last = error;
    }
  }
  logger.error("safety store: a document kept changing between read and transaction");
  void last;
  throw new HttpsError("aborted", "잠시 후 다시 시도해주세요.");
}

function loadIdentity(
  snapshot: DocumentSnapshot,
  fallback: { identityHmac: string; keyVersion: number; partition: SafetyPartition },
  nowMs: number
): LoadedIdentity {
  if (snapshot.exists) {
    return {
      ref: snapshot.ref,
      exists: true,
      state: parseIdentityState((snapshot.data() ?? {}) as Record<string, unknown>, nowMs),
    };
  }
  return { ref: snapshot.ref, exists: false, state: newIdentityState({ ...fallback, nowMs }) };
}

/**
 * The identity documents that name `uid` as a prior or current uid. A query:
 * run it BEFORE a transaction and re-read the result by id inside it.
 */
export async function findIdentityRefsByUid(
  db: Firestore,
  uid: string
): Promise<DocumentReference[]> {
  if (!SAFE_ID.test(uid)) return [];
  const collection = db.collection(SAFETY_IDENTITY_COLLECTION);
  const [prior, current] = await Promise.all([
    collection.where("priorUids", "array-contains", uid).limit(5).get(),
    collection.where("currentUid", "==", uid).limit(5).get(),
  ]);
  const refs = new Map<string, DocumentReference>();
  for (const doc of [...current.docs, ...prior.docs]) refs.set(doc.id, doc.ref);
  return [...refs.values()];
}

type MailboxOwner = {
  mailbox: string;
  partition: SafetyPartition;
};

/**
 * The server-verified mailbox of an account document, if it has one.
 *
 * `users/{uid}.studentEmail` is only ever written by a verification
 * completion on the server, or (legacy rule) by a session whose Firebase
 * token carries that same verified Yonsei address — a pending verification
 * request never writes it. The field alone is therefore the proof, exactly as
 * RES-02 read it; `isStudentVerified` is not required, so a stale flag cannot
 * make a sanctioned account leave no record.
 */
export function verifiedMailboxOf(
  userData: Record<string, unknown> | null | undefined
): MailboxOwner | null {
  if (!userData) return null;
  const mailbox = normalizeSafetyIdentityMailbox(userData.studentEmail);
  if (!mailbox) return null;
  return { mailbox, partition: safetyPartitionOf(userData) };
}

function identityRefsForOwner(
  db: Firestore,
  owner: MailboxOwner,
  operation: string
): Array<{ ref: DocumentReference; identityHmac: string; keyVersion: number }> {
  try {
    return identityCandidates(
      db,
      readSafetyIdentityKeyring(),
      owner.mailbox,
      owner.partition
    ).map((candidate) => ({
      ref: candidate.ref,
      identityHmac: candidate.hmac,
      keyVersion: candidate.keyVersion,
    }));
  } catch (error) {
    return rethrowSafetyConfigError(error, operation);
  }
}

/** First existing candidate in keyring order, else the current-key one. */
function primaryOf(loaded: LoadedIdentity[]): LoadedIdentity {
  return loaded.find((entry) => entry.exists) ?? loaded[0];
}

function addPriorUid(state: IdentityState, uid: string): boolean {
  if (state.priorUids.includes(uid)) return false;
  state.priorUids = [...state.priorUids, uid].slice(-MAX_PRIOR_UIDS);
  return true;
}

function addOpenCases(state: IdentityState, caseIds: string[], nowMs: number): void {
  const merged = [...state.openCaseIds];
  for (const id of caseIds) {
    if (SAFE_ID.test(id) && !merged.includes(id)) merged.push(id);
  }
  if (merged.length > 0 && state.openCaseSinceMs === null) state.openCaseSinceMs = nowMs;
  state.openCaseIds = merged.slice(-MAX_OPEN_CASES);
}

// ---------------------------------------------------------------------------
// Open reports of a uid
// ---------------------------------------------------------------------------

const OPEN_REPORT_STATUSES = new Set(["pending", "reviewing"]);
const OPEN_REPORT_SCAN_LIMIT = 300;

/**
 * Ids of the reports that are still open AGAINST `uid`. One equality query
 * (no composite index); the status is filtered in memory. `truncated` means
 * the uid has more reports than one page: callers treat that as "has an open
 * case" (fail safe: keep).
 */
export async function findOpenReportIdsAgainst(
  db: Firestore,
  uid: string
): Promise<{ ids: string[]; truncated: boolean }> {
  if (!SAFE_ID.test(uid)) return { ids: [], truncated: false };
  const snapshot = await db
    .collection("reports")
    .where("reportedId", "==", uid)
    .limit(OPEN_REPORT_SCAN_LIMIT)
    .get();
  const ids = snapshot.docs
    .filter((doc) => OPEN_REPORT_STATUSES.has(String(doc.get("status") ?? "")))
    .map((doc) => doc.id)
    .filter((id) => SAFE_ID.test(id));
  return { ids, truncated: snapshot.size >= OPEN_REPORT_SCAN_LIMIT };
}

export function isOpenReportData(data: Record<string, unknown> | undefined): boolean {
  return !!data && OPEN_REPORT_STATUSES.has(String(data.status ?? ""));
}

// ---------------------------------------------------------------------------
// Deletion capture
// ---------------------------------------------------------------------------

export type SafetyCaptureStage = "lock" | "final";
export type SafetyCaptureOutcome =
  | "user_missing"
  /** No server-verified mailbox and no sanction: nothing to anchor. */
  | "no_mailbox"
  | "sanctioned_without_mailbox"
  /** Ordinary withdrawal recorded (30-day identity). */
  | "identity_recorded"
  /** Recorded together with a sanction and / or an open case. */
  | "recorded"
  /**
   * The key is not configured and the account has nothing that must be
   * preserved: the withdrawal goes through without the 30-day identity.
   */
  | "identity_skipped_unconfigured";

export type SafetyCaptureResult = {
  outcome: SafetyCaptureOutcome;
  /** Server-only. Null when no identity was written. */
  identityRef: DocumentReference | null;
  /** The doc-borne sanction the account was under (null = none). */
  sanction: LegacySanctionKind | null;
};

/**
 * Runs ONE transaction on `users/{uid}`: reads the document, records the
 * identity (and the sanction / open cases the account carries), then applies
 * `mutate` (the deletion lock, or the final delete of the document) — all or
 * nothing. The sanction is therefore read before the lock can overwrite it,
 * and the identity is durable before anything is deleted.
 *
 *   stage "lock"   the withdrawal starts: the uid becomes a prior uid.
 *   stage "final"  the withdrawal completes: the 30-day clock starts here.
 *
 * Idempotent: a resumed or duplicate cleanup writes the same identity (same
 * id, same prior uid, the first lock time is kept).
 *
 * Key not configured (missing / malformed secret):
 *   - an account that is sanctioned, has a safety sanction record, or has an
 *     open report against it: the transaction aborts with a retryable
 *     `unavailable`; nothing is deleted and the record is not dropped;
 *   - any other account: the withdrawal goes through WITHOUT an identity
 *     (the right to withdraw outranks the 30-day same-user marker, which
 *     restricts nothing). The outcome says so and it is logged (label only).
 */
export async function captureSafetyIdentityOnUserMutation(
  db: Firestore,
  uid: string,
  mutate: (
    transaction: Transaction,
    userRef: DocumentReference,
    /** The doc-borne sanction observed in this transaction (null = none). */
    sanction: LegacySanctionKind | null
  ) => void,
  options: { nowMs?: number; stage?: SafetyCaptureStage } = {}
): Promise<SafetyCaptureResult> {
  const userRef = db.collection("users").doc(uid);
  const stage = options.stage ?? "final";
  const result = await withStaleRetry(async () => {
    const nowMs = options.nowMs ?? Date.now();
    // Queries and the mailbox are read before the transaction and the
    // documents they point at are re-read by id inside it.
    const before = await userRef.get();
    const beforeData = before.exists
      ? ((before.data() ?? {}) as Record<string, unknown>)
      : null;
    const beforeOwner = verifiedMailboxOf(beforeData);
    const [openReports, sanctionDocs] = before.exists
      ? await Promise.all([
          findOpenReportIdsAgainst(db, uid),
          db.collection(SAFETY_SANCTION_COLLECTION).where("subjectUid", "==", uid).limit(1).get(),
        ])
      : [{ ids: [] as string[], truncated: false }, null];
    const mustPreserve =
      sanctionEvidenceFromUserData(beforeData, nowMs) !== null ||
      openReports.ids.length > 0 ||
      openReports.truncated ||
      (sanctionDocs !== null && !sanctionDocs.empty);

    let candidates: Array<{ ref: DocumentReference; identityHmac: string; keyVersion: number }> = [];
    let unconfigured = false;
    if (beforeOwner) {
      try {
        candidates = identityCandidates(
          db,
          readSafetyIdentityKeyring(),
          beforeOwner.mailbox,
          beforeOwner.partition
        ).map((candidate) => ({
          ref: candidate.ref,
          identityHmac: candidate.hmac,
          keyVersion: candidate.keyVersion,
        }));
      } catch (error) {
        if (!(error instanceof SafetyIdentityConfigError) || mustPreserve) {
          return rethrowSafetyConfigError(error, "record_on_deletion");
        }
        unconfigured = true;
      }
    }

    return db.runTransaction(async (transaction) => {
      const snapshots = await transaction.getAll(
        userRef,
        ...candidates.map((candidate) => candidate.ref)
      );
      const userSnapshot = snapshots[0];
      if (!userSnapshot.exists) {
        if (before.exists) throw new StaleReadError();
        mutate(transaction, userRef, null);
        return { outcome: "user_missing" as const, identityRef: null, sanction: null };
      }
      const userData = (userSnapshot.data() ?? {}) as Record<string, unknown>;
      const owner = verifiedMailboxOf(userData);
      if (
        (owner?.mailbox ?? null) !== (beforeOwner?.mailbox ?? null) ||
        (owner?.partition ?? null) !== (beforeOwner?.partition ?? null)
      ) {
        throw new StaleReadError();
      }
      const evidence = sanctionEvidenceFromUserData(userData, nowMs);
      if (!owner) {
        // Never verified a mailbox: there is nothing a re-registration could
        // be matched on (a Kakao sign-in alone carries no mailbox).
        mutate(transaction, userRef, evidence?.kind ?? null);
        return {
          outcome: evidence
            ? ("sanctioned_without_mailbox" as const)
            : ("no_mailbox" as const),
          identityRef: null,
          sanction: evidence?.kind ?? null,
        };
      }
      if (unconfigured) {
        if (evidence) throw new StaleReadError();
        mutate(transaction, userRef, null);
        return {
          outcome: "identity_skipped_unconfigured" as const,
          identityRef: null,
          sanction: null,
        };
      }

      const loaded = candidates.map((candidate, index) =>
        loadIdentity(
          snapshots[index + 1],
          { ...candidate, partition: owner.partition },
          nowMs
        )
      );
      const primary = primaryOf(loaded);
      const state = primary.state;
      const isNewPriorUid = addPriorUid(state, uid);
      if (state.currentUid === uid) state.currentUid = null;
      if (state.blockCarryoverPendingUid === uid) state.blockCarryoverPendingUid = null;
      if (isNewPriorUid) {
        state.withdrawalCount += 1;
        state.withdrawalStartedAtMs = nowMs;
        state.lastWithdrawnAtMs = null;
      } else if (state.withdrawalStartedAtMs === null) {
        state.withdrawalStartedAtMs = nowMs;
      }
      if (stage === "final") state.lastWithdrawnAtMs = nowMs;
      addOpenCases(state, openReports.ids, nowMs);

      let sanctioned = false;
      if (evidence) {
        sanctioned = true;
        const sanctionId = legacySanctionId(userData, primary.ref.id, evidence.kind);
        if (!state.sanctions[sanctionId]) {
          if (Object.keys(state.sanctions).length >= MAX_SANCTIONS_PER_IDENTITY) {
            throw new HttpsError("resource-exhausted", "잠시 후 다시 시도해주세요.");
          }
          const summary: SanctionSummary = {
            kind: evidence.kind,
            categoryCode: "legacy_moderation",
            confirmedAtMs: evidence.sanctionedAtMs ?? nowMs,
            endsAtMs: evidence.endsAtMs,
            liftedAtMs: null,
            liftDisposition: null,
            effect: null,
            reviewRequiredAtMs: null,
            reviewStatus: "none",
            retentionEndedAtMs: null,
          };
          state.sanctions[sanctionId] = summary;
          transaction.set(
            db.collection(SAFETY_SANCTION_COLLECTION).doc(sanctionId),
            sanctionDocument({
              sanctionId,
              identityId: primary.ref.id,
              subjectUid: uid,
              partition: owner.partition,
              summary,
              source: "legacy_user_doc",
              endConditionCode: null,
              sourceReportId: null,
              auditLogId: null,
              nowMs,
            })
          );
        }
      }
      transaction.set(primary.ref, serializeIdentityState(state, nowMs));
      mutate(transaction, userRef, evidence?.kind ?? null);
      const hasCase = state.openCaseIds.length > 0;
      return {
        outcome:
          sanctioned || hasCase ? ("recorded" as const) : ("identity_recorded" as const),
        identityRef: primary.ref,
        sanction: evidence?.kind ?? null,
      };
    });
  });
  if (result.outcome !== "user_missing" && result.outcome !== "no_mailbox") {
    logger.info("account deletion: safety identity capture", {
      outcome: result.outcome,
      stage,
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Sanction documents
// ---------------------------------------------------------------------------

function sanctionDocument(params: {
  sanctionId: string;
  identityId: string | null;
  subjectUid: string | null;
  partition: SafetyPartition;
  summary: SanctionSummary;
  source: "moderation" | "legacy_user_doc";
  endConditionCode: string | null;
  sourceReportId: string | null;
  auditLogId: string | null;
  nowMs: number;
}): Record<string, unknown> {
  const { summary, nowMs } = params;
  return {
    schemaVersion: 1,
    sanctionId: params.sanctionId,
    identityId: params.identityId,
    // The uid the decision was made about (it may be a withdrawn one).
    subjectUid: params.subjectUid,
    dataPartition: params.partition,
    source: params.source,
    endConditionCode: params.endConditionCode,
    sourceReportId: params.sourceReportId,
    auditLogId: params.auditLogId,
    ...serializeSanctionSummary(summary),
    status: summary.liftedAtMs === null ? "active" : "lifted",
    ...retentionFields(evaluateRetention(sanctionRetention(summary), nowMs)),
    createdAt: ts(nowMs),
    updatedAt: ts(nowMs),
  };
}

function sanctionDocumentUpdate(
  summary: SanctionSummary,
  nowMs: number
): Record<string, unknown> {
  return {
    ...serializeSanctionSummary(summary),
    status: summary.liftedAtMs === null ? "active" : "lifted",
    ...retentionFields(evaluateRetention(sanctionRetention(summary), nowMs)),
    updatedAt: ts(nowMs),
  };
}

export type SanctionSubject = { uid: string } | { identityId: string };

export type ConfirmSanctionInput = {
  /** Deterministic id chosen by the caller (e.g. the audit record id). */
  sanctionId: string;
  subject: SanctionSubject;
  kind: SanctionKind;
  /** User-visible category code (never free text). */
  categoryCode: string;
  /** suspension / investigation_restriction: end time; null = none. */
  endsAtMs?: number | null;
  /** investigation_restriction only. */
  effect?: RestrictionEffect;
  /** investigation_restriction only: fixed code of the end condition. */
  endConditionCode?: string;
  sourceReportId?: string | null;
  auditLogId?: string | null;
  /**
   * No double sanction (console decisions): when the subject is ALREADY under
   * the same or a stronger restriction at commit time, the suspension / ban
   * asked for is not added; the decision is recorded as a
   * `confirmed_violation` instead (the violation was confirmed, the
   * restriction in force is untouched). Decided inside the transaction, so
   * concurrent decisions on several reports of one account apply one
   * restriction. Only meaningful for `suspension` and `permanent_ban`.
   */
  ifAlreadyRestricted?: "record_violation";
};

export type SanctionEnforcement = "none" | "revoke_tokens" | "disable_sign_in";

/** What the companion of a confirmation learns from the same transaction. */
export type SanctionCompanionContext = {
  /** users/{subject uid} as this transaction read it (null: no document). */
  subjectData: Record<string, unknown> | null;
  /** The live account of the identity before the restriction was written. */
  liveData: Record<string, unknown> | null;
  /** `ifAlreadyRestricted` kept a restriction: 3 ban, 2 indefinite, 1 timed. */
  keptRank: number | null;
};

/**
 * Documents of the CALLER that must change in the same commit as the sanction
 * (MOD M1: the report that is decided, its audit record, its content-hide
 * job). `refs` are read with the store's own documents in one batched read;
 * `apply` runs once the outcome is decided and may add writes or throw to
 * abort everything. It is called for an idempotent replay too
 * (`outcome.created === false`). A decision and its sanction therefore commit
 * together or not at all, and two different decisions on one report conflict
 * on the report document instead of both being applied.
 */
export type SanctionCompanion = {
  refs: DocumentReference[];
  apply: (
    transaction: Transaction,
    snapshots: DocumentSnapshot[],
    outcome: ConfirmSanctionResult,
    context: SanctionCompanionContext
  ) => void;
};

export type ConfirmSanctionResult = {
  sanctionId: string;
  /** false = this id was already confirmed (idempotent replay). */
  created: boolean;
  /** The kind that is stored under this id (differs from the input after `ifAlreadyRestricted`). */
  kind: SanctionKind;
  /** Stored end time of this sanction (null = none). */
  endsAtMs: number | null;
  /** Set when `ifAlreadyRestricted` kept an existing restriction: its sanction id, if it has one. */
  keptRestrictionSanctionId?: string | null;
  /** Server-only. Null for an account without a verified mailbox. */
  identityId: string | null;
  /** The live account whose users document now carries the restriction. */
  appliedToUid: string | null;
  /** What the caller has to do in Firebase Auth for `appliedToUid`. */
  enforcement: SanctionEnforcement;
};

function invalid(detail: string): HttpsError {
  return new HttpsError("invalid-argument", "요청을 확인해주세요.", { detail });
}

function validateConfirmInput(input: ConfirmSanctionInput, nowMs: number): SanctionSummary {
  if (!SAFE_ID.test(input.sanctionId)) throw invalid("sanction_id_invalid");
  if (!SANCTION_KINDS.includes(input.kind)) throw invalid("sanction_kind_invalid");
  if (!CODE.test(input.categoryCode)) throw invalid("category_code_invalid");
  const endsAtMs = input.endsAtMs ?? null;
  if (endsAtMs !== null && (!Number.isFinite(endsAtMs) || endsAtMs <= nowMs)) {
    throw invalid("ends_at_not_in_future");
  }
  if (
    endsAtMs !== null &&
    input.kind !== "suspension" &&
    input.kind !== "investigation_restriction"
  ) {
    throw invalid("ends_at_not_applicable");
  }
  let effect: RestrictionEffect | null = null;
  if (input.kind === "investigation_restriction") {
    if (input.effect !== "refuse_registration" && input.effect !== "suspend_account") {
      throw invalid("restriction_effect_required");
    }
    if (!input.endConditionCode || !CODE.test(input.endConditionCode)) {
      throw invalid("restriction_end_condition_required");
    }
    effect = input.effect;
  } else if (input.effect !== undefined || input.endConditionCode !== undefined) {
    throw invalid("restriction_fields_not_applicable");
  }
  for (const id of [input.sourceReportId, input.auditLogId]) {
    if (id != null && !SAFE_ID.test(id)) throw invalid("reference_id_invalid");
  }
  return {
    kind: input.kind,
    categoryCode: input.categoryCode,
    confirmedAtMs: nowMs,
    endsAtMs,
    liftedAtMs: null,
    liftDisposition: null,
    effect,
    reviewRequiredAtMs: null,
    reviewStatus: "none",
    retentionEndedAtMs: null,
  };
}

function enforcementOf(
  restriction: EffectiveRestriction,
  sanctionId: string
): SanctionEnforcement {
  if (restriction.state === "none" || restriction.sanctionId !== sanctionId) return "none";
  if (restriction.state === "banned") return "disable_sign_in";
  // A timed suspension ends by itself: the sign-in is not disabled, so no
  // one has to re-enable it. Tokens are revoked so the state is re-read.
  return restriction.endsAtMs === null && restriction.actionType === "indefinite_suspension"
    ? "disable_sign_in"
    : "revoke_tokens";
}

type ExistingRestriction = { rank: number; endsAtMs: number | null; sanctionId: string | null };

/** 3 permanent ban, 2 suspension without an end, 1 time-bound, 0 none. */
function existingRestrictionOf(
  sanctions: Record<string, SanctionSummary>,
  userData: Record<string, unknown> | null,
  nowMs: number
): ExistingRestriction {
  const candidates: ExistingRestriction[] = [];
  // An investigation restriction is provisional: it never stands in for the
  // suspension or ban a confirmed violation asks for.
  const fromStore = effectiveRestriction(
    Object.fromEntries(
      Object.entries(sanctions).filter(([, entry]) => entry.kind !== "investigation_restriction")
    ),
    nowMs
  );
  if (fromStore.state === "banned") {
    candidates.push({ rank: 3, endsAtMs: null, sanctionId: fromStore.sanctionId });
  } else if (fromStore.state === "suspended") {
    candidates.push({
      rank: fromStore.endsAtMs === null ? 2 : 1,
      endsAtMs: fromStore.endsAtMs,
      sanctionId: fromStore.sanctionId,
    });
  }
  if (userData) {
    // A restriction stored only on the document (decided before this store).
    const state = classifyAccountState(userData, nowMs);
    const stored =
      typeof userData.moderationSanctionId === "string" && SAFE_ID.test(userData.moderationSanctionId)
        ? userData.moderationSanctionId
        : null;
    const provisional = userData.moderationActionType === "investigation_restriction";
    if (state === "banned") candidates.push({ rank: 3, endsAtMs: null, sanctionId: stored });
    if (state === "suspended" && !provisional) {
      const endsAtMs = toMillis(userData.suspensionEndsAt);
      candidates.push({ rank: endsAtMs === null ? 2 : 1, endsAtMs, sanctionId: stored });
    }
  }
  return candidates.reduce<ExistingRestriction>(
    (best, entry) =>
      entry.rank > best.rank ||
      (entry.rank === best.rank && (entry.endsAtMs ?? 0) > (best.endsAtMs ?? 0))
        ? entry
        : best,
    { rank: 0, endsAtMs: null, sanctionId: null }
  );
}

/**
 * `ifAlreadyRestricted: "record_violation"` — the summary that is stored, and
 * the restriction that was kept (null when the requested one applies).
 */
function applyExistingRestrictionPolicy(
  input: ConfirmSanctionInput,
  summary: SanctionSummary,
  existing: ExistingRestriction
): { summary: SanctionSummary; kept: ExistingRestriction | null } {
  if (input.ifAlreadyRestricted !== "record_violation") return { summary, kept: null };
  const requestedRank =
    summary.kind === "permanent_ban"
      ? 3
      : summary.kind === "suspension"
        ? summary.endsAtMs === null
          ? 2
          : 1
        : 0;
  if (requestedRank === 0 || existing.rank === 0) return { summary, kept: null };
  const stronger =
    existing.rank > requestedRank ||
    (existing.rank === requestedRank &&
      (requestedRank !== 1 || (existing.endsAtMs ?? 0) >= (summary.endsAtMs ?? 0)));
  if (!stronger) return { summary, kept: null };
  return { summary: { ...summary, kind: "confirmed_violation", endsAtMs: null }, kept: existing };
}

/**
 * Confirms a sanction for a live account or for a withdrawn identity.
 *
 *   subject {uid}         the account exists: the sanction is bound to its
 *                         identity (created if the account has a verified
 *                         mailbox) and written to users/{uid}. The account is
 *                         being deleted: bound to the identity only. The
 *                         account is gone: resolved through `priorUids`.
 *   subject {identityId}  a withdrawn identity (operator console).
 *
 * Confirming against a withdrawn identity never restores the deleted account
 * or its Auth user. If the mailbox has registered again, the new account gets
 * the restriction in the same transaction.
 *
 * Idempotent on `sanctionId`. Fails closed (retryable `unavailable`) when the
 * identity key is not configured for an account that has a mailbox.
 */
export async function confirmSafetySanction(
  db: Firestore,
  input: ConfirmSanctionInput,
  options: { nowMs?: number; companion?: SanctionCompanion } = {}
): Promise<ConfirmSanctionResult> {
  const sanctionRef = db.collection(SAFETY_SANCTION_COLLECTION).doc(input.sanctionId);
  const companionRefs = options.companion?.refs ?? [];
  const result = await withStaleRetry(async () => {
    const nowMs = options.nowMs ?? Date.now();
    const summary = validateConfirmInput(input, nowMs);
    const subjectUid = "uid" in input.subject ? input.subject.uid : null;
    if (subjectUid !== null && !SAFE_ID.test(subjectUid)) throw invalid("uid_invalid");

    let userRef: DocumentReference | null = null;
    let beforeOwner: MailboxOwner | null = null;
    let userExistedBefore = false;
    let identityRefs: Array<{ ref: DocumentReference; identityHmac: string; keyVersion: number }> = [];
    if (subjectUid !== null) {
      userRef = db.collection("users").doc(subjectUid);
      const before = await userRef.get();
      userExistedBefore = before.exists;
      if (before.exists) {
        beforeOwner = verifiedMailboxOf((before.data() ?? {}) as Record<string, unknown>);
        if (beforeOwner) identityRefs = identityRefsForOwner(db, beforeOwner, "confirm_sanction");
      } else {
        const found = await findIdentityRefsByUid(db, subjectUid);
        if (found.length === 0) {
          throw new HttpsError("not-found", "대상을 찾을 수 없어요.", {
            detail: "safety_subject_not_found",
          });
        }
        identityRefs = found.map((ref) => ({ ref, identityHmac: "", keyVersion: 1 }));
      }
    } else {
      const identityId = (input.subject as { identityId: string }).identityId;
      if (!isSafetyIdentityDocId(identityId)) throw invalid("identity_id_invalid");
      identityRefs = [
        {
          ref: db.collection(SAFETY_IDENTITY_COLLECTION).doc(identityId),
          identityHmac: "",
          keyVersion: 1,
        },
      ];
    }

    return db.runTransaction(async (transaction) => {
      const snapshots = await transaction.getAll(
        sanctionRef,
        ...(userRef ? [userRef] : []),
        ...identityRefs.map((entry) => entry.ref),
        ...companionRefs
      );
      const sanctionSnapshot = snapshots[0];
      const userSnapshot = userRef ? snapshots[1] : null;
      const ownCount = (userRef ? 2 : 1) + identityRefs.length;
      const identitySnapshots = snapshots.slice(userRef ? 2 : 1, ownCount);
      const companionSnapshots = snapshots.slice(ownCount);
      const userData = userSnapshot?.exists
        ? ((userSnapshot.data() ?? {}) as Record<string, unknown>)
        : null;
      // The caller's documents change in this commit (or abort it).
      const finish = (
        outcome: ConfirmSanctionResult,
        context: Omit<SanctionCompanionContext, "subjectData">
      ): ConfirmSanctionResult => {
        options.companion?.apply(transaction, companionSnapshots, outcome, {
          subjectData: userData,
          ...context,
        });
        return outcome;
      };
      if (sanctionSnapshot.exists) {
        const storedSummary = parseSanctionSummary(sanctionSnapshot.data());
        return finish(
          {
            sanctionId: input.sanctionId,
            created: false,
            kind: storedSummary?.kind ?? input.kind,
            endsAtMs: storedSummary?.endsAtMs ?? null,
            identityId: (sanctionSnapshot.get("identityId") as string | null) ?? null,
            appliedToUid: null,
            enforcement: "none" as const,
          },
          { liveData: null, keptRank: null }
        );
      }
      if (userRef && userExistedBefore !== (userData !== null)) throw new StaleReadError();
      const owner = verifiedMailboxOf(userData);
      if ((owner?.mailbox ?? null) !== (beforeOwner?.mailbox ?? null)) {
        throw new StaleReadError();
      }
      const partition = owner?.partition ?? safetyPartitionOf(userData);

      // ---- account without a verified mailbox: no identity -----------------
      if (userData && !owner) {
        if (classifyAccountState(userData, nowMs) === "withdrawn") {
          // Being deleted and no verified mailbox: there is no identity the
          // sanction could follow and the deletion lock owns the document.
          // Nothing is recorded; the caller is told the subject is unbindable.
          throw new HttpsError("not-found", "대상을 찾을 수 없어요.", {
            detail: "safety_subject_not_found",
          });
        }
        const decided = applyExistingRestrictionPolicy(
          input,
          summary,
          existingRestrictionOf({}, userData, nowMs)
        );
        const summary_ = decided.summary;
        const sanctions = { [input.sanctionId]: summary_ };
        transaction.create(
          sanctionRef,
          sanctionDocument({
            sanctionId: input.sanctionId,
            identityId: null,
            subjectUid,
            partition,
            summary: summary_,
            source: "moderation",
            endConditionCode: input.endConditionCode ?? null,
            sourceReportId: input.sourceReportId ?? null,
            auditLogId: input.auditLogId ?? null,
            nowMs,
          })
        );
        const synced = syncUserRestrictionInTransaction(
          transaction,
          userRef as DocumentReference,
          userData,
          sanctions,
          nowMs
        );
        return finish(
          {
            sanctionId: input.sanctionId,
            created: true,
            kind: summary_.kind,
            endsAtMs: summary_.endsAtMs,
            ...(decided.kept ? { keptRestrictionSanctionId: decided.kept.sanctionId } : {}),
            identityId: null,
            appliedToUid: synced === "applied" ? subjectUid : null,
            enforcement:
              synced === "applied"
                ? enforcementOf(effectiveRestriction(sanctions, nowMs), input.sanctionId)
                : ("none" as const),
          },
          { liveData: userData, keptRank: decided.kept ? decided.kept.rank : null }
        );
      }

      // ---- identity-bound --------------------------------------------------
      const loaded = identitySnapshots.map((snapshot, index) =>
        loadIdentity(snapshot, { ...identityRefs[index], partition }, nowMs)
      );
      if (!userData) {
        // Withdrawn subject: the identity must exist and still name the uid.
        const named = loaded.filter(
          (entry) =>
            entry.exists &&
            (subjectUid === null ||
              entry.state.priorUids.includes(subjectUid) ||
              entry.state.currentUid === subjectUid)
        );
        if (named.length === 0) {
          if (subjectUid !== null) throw new StaleReadError();
          throw new HttpsError("not-found", "대상을 찾을 수 없어요.", {
            detail: "safety_subject_not_found",
          });
        }
        loaded.splice(0, loaded.length, ...named);
      }
      const primary = primaryOf(loaded);
      const state = primary.state;
      const accountState = userData ? classifyAccountState(userData, nowMs) : null;
      if (userData && subjectUid !== null) {
        if (accountState === "withdrawn") addPriorUid(state, subjectUid);
        else state.currentUid = subjectUid;
      }
      if (Object.keys(state.sanctions).length >= MAX_SANCTIONS_PER_IDENTITY) {
        throw new HttpsError("resource-exhausted", "제재 기록 한도를 초과했어요.", {
          detail: "safety_sanction_limit",
        });
      }

      // The live account this identity belongs to now: the subject itself, or
      // the account that registered again with the mailbox.
      let liveRef: DocumentReference | null = null;
      let liveData: Record<string, unknown> | null = null;
      if (userData && accountState !== "withdrawn") {
        liveRef = userRef;
        liveData = userData;
      } else if (state.currentUid && state.currentUid !== subjectUid) {
        liveRef = db.collection("users").doc(state.currentUid);
        const liveSnapshot = await transaction.get(liveRef);
        liveData = liveSnapshot.exists
          ? ((liveSnapshot.data() ?? {}) as Record<string, unknown>)
          : null;
      }

      const decided = applyExistingRestrictionPolicy(
        input,
        summary,
        existingRestrictionOf(state.sanctions, liveData, nowMs)
      );
      const stored = decided.summary;
      state.sanctions[input.sanctionId] = stored;

      transaction.set(primary.ref, serializeIdentityState(state, nowMs));
      transaction.create(
        sanctionRef,
        sanctionDocument({
          sanctionId: input.sanctionId,
          identityId: primary.ref.id,
          subjectUid,
          partition: state.partition,
          summary: stored,
          source: "moderation",
          endConditionCode: input.endConditionCode ?? null,
          sourceReportId: input.sourceReportId ?? null,
          auditLogId: input.auditLogId ?? null,
          nowMs,
        })
      );
      const synced =
        liveRef && liveData
          ? syncUserRestrictionInTransaction(transaction, liveRef, liveData, state.sanctions, nowMs)
          : "unchanged";
      return finish(
        {
          sanctionId: input.sanctionId,
          created: true,
          kind: stored.kind,
          endsAtMs: stored.endsAtMs,
          ...(decided.kept ? { keptRestrictionSanctionId: decided.kept.sanctionId } : {}),
          identityId: primary.ref.id,
          appliedToUid: synced === "applied" && liveRef ? liveRef.id : null,
          enforcement:
            synced === "applied"
              ? enforcementOf(effectiveRestriction(state.sanctions, nowMs), input.sanctionId)
              : ("none" as const),
        },
        { liveData, keptRank: decided.kept ? decided.kept.rank : null }
      );
    });
  });
  logger.info("safety sanction confirmed", {
    kind: input.kind,
    created: result.created,
    identityBound: result.identityId !== null,
    appliedToLiveAccount: result.appliedToUid !== null,
  });
  return result;
}

/** A warning is a sanction that never restricts (valid for 1 year). */
export function recordSafetyWarning(
  db: Firestore,
  input: Omit<ConfirmSanctionInput, "kind" | "endsAtMs" | "effect" | "endConditionCode">,
  options: { nowMs?: number; companion?: SanctionCompanion } = {}
): Promise<ConfirmSanctionResult> {
  return confirmSafetySanction(db, { ...input, kind: "warning" }, options);
}

/**
 * Operator-set restriction while a report is under investigation. Never set
 * automatically and never derived from a report count.
 */
export function setInvestigationRestriction(
  db: Firestore,
  input: Omit<ConfirmSanctionInput, "kind"> & {
    effect: RestrictionEffect;
    endConditionCode: string;
  },
  options: { nowMs?: number; companion?: SanctionCompanion } = {}
): Promise<ConfirmSanctionResult> {
  return confirmSafetySanction(db, { ...input, kind: "investigation_restriction" }, options);
}

export type LiftSanctionResult = {
  /** false = unknown id or already lifted (idempotent). */
  lifted: boolean;
  kind: SanctionKind | null;
  /** The live account whose restriction was removed from users/{uid}. */
  restoredUid: string | null;
  /** "enable_sign_in": the caller re-enables Firebase Auth for restoredUid. */
  enforcement: "none" | "enable_sign_in";
};

/**
 * Lifts a sanction (appeal accepted, operator clemency, restriction cleared).
 * The record stays for its retention period; with `overturned` it becomes an
 * unsubstantiated one and goes at the next purge run. A live account that
 * carried the restriction gets normal access back in the same transaction
 * unless another sanction of its identity is still in force.
 */
export async function liftSafetySanction(
  db: Firestore,
  input: { sanctionId: string; disposition: SanctionLiftDisposition },
  options: { nowMs?: number } = {}
): Promise<LiftSanctionResult> {
  if (!SAFE_ID.test(input.sanctionId)) throw invalid("sanction_id_invalid");
  const sanctionRef = db.collection(SAFETY_SANCTION_COLLECTION).doc(input.sanctionId);
  const none: LiftSanctionResult = {
    lifted: false,
    kind: null,
    restoredUid: null,
    enforcement: "none",
  };
  const result = await withStaleRetry(async () => {
    const nowMs = options.nowMs ?? Date.now();
    const before = await sanctionRef.get();
    if (!before.exists) return none;
    const identityId = before.get("identityId");
    const identityRef = isSafetyIdentityDocId(identityId)
      ? db.collection(SAFETY_IDENTITY_COLLECTION).doc(identityId)
      : null;
    const subjectUid = before.get("subjectUid");
    return db.runTransaction(async (transaction) => {
      const [sanctionSnapshot, identitySnapshot] = await transaction.getAll(
        sanctionRef,
        ...(identityRef ? [identityRef] : [])
      );
      if (!sanctionSnapshot.exists) return none;
      const stored = parseSanctionSummary(sanctionSnapshot.data());
      if (!stored) return none;
      if (stored.liftedAtMs !== null) return { ...none, kind: stored.kind };
      const lifted: SanctionSummary = {
        ...stored,
        liftedAtMs: nowMs,
        liftDisposition: input.disposition,
      };
      let sanctions: Record<string, SanctionSummary> = { [input.sanctionId]: lifted };
      let liveUid: string | null =
        typeof subjectUid === "string" && SAFE_ID.test(subjectUid) ? subjectUid : null;
      let state: IdentityState | null = null;
      if (identityRef && identitySnapshot?.exists) {
        state = parseIdentityState(
          (identitySnapshot.data() ?? {}) as Record<string, unknown>,
          nowMs
        );
        state.sanctions[input.sanctionId] = lifted;
        sanctions = state.sanctions;
        // No account holds the mailbox now (a withdrawal started): the
        // subject's own document may still exist — a deletion that did not go
        // through — and must not keep a lifted sanction. A document under the
        // deletion lock is left alone by the sync below.
        liveUid = state.currentUid ?? liveUid;
      }
      let liveRef: DocumentReference | null = null;
      let liveData: Record<string, unknown> | null = null;
      if (liveUid) {
        liveRef = db.collection("users").doc(liveUid);
        const liveSnapshot = await transaction.get(liveRef);
        liveData = liveSnapshot.exists
          ? ((liveSnapshot.data() ?? {}) as Record<string, unknown>)
          : null;
      }
      const wasAuthDisabling =
        liveData !== null &&
        liveData.moderationSanctionId === input.sanctionId &&
        (stored.kind === "permanent_ban" ||
          (stored.kind === "suspension" && stored.endsAtMs === null));
      if (state && identityRef) {
        transaction.set(identityRef, serializeIdentityState(state, nowMs));
      }
      transaction.set(sanctionRef, sanctionDocumentUpdate(lifted, nowMs), { merge: true });
      const synced =
        liveRef && liveData
          ? syncUserRestrictionInTransaction(transaction, liveRef, liveData, sanctions, nowMs)
          : "unchanged";
      return {
        lifted: true,
        kind: stored.kind,
        restoredUid: synced === "restored" && liveRef ? liveRef.id : null,
        enforcement:
          synced === "restored" && wasAuthDisabling
            ? ("enable_sign_in" as const)
            : ("none" as const),
      };
    });
  });
  logger.info("safety sanction lift", {
    lifted: result.lifted,
    disposition: input.disposition,
    restoredLiveAccount: result.restoredUid !== null,
  });
  return result;
}

/** Clears an investigation restriction (its end condition was met). */
export function clearInvestigationRestriction(
  db: Firestore,
  sanctionId: string,
  options: { nowMs?: number } = {}
): Promise<LiftSanctionResult> {
  return liftSafetySanction(db, { sanctionId, disposition: "cleared" }, options);
}

// ---------------------------------------------------------------------------
// Operator views and case links (server-only)
// ---------------------------------------------------------------------------

export type SafetyIdentityResolution = {
  /** Server-only: never returned to a client. */
  identityId: string;
  /** true when `uid` is the live account of the identity. */
  isCurrentUid: boolean;
  currentUid: string | null;
};

/**
 * "Which identity does reported uid X belong to" — for a withdrawn uid (via
 * `priorUids`) or the live one. Server-only.
 */
export async function resolveSafetyIdentityForUid(
  db: Firestore,
  uid: string
): Promise<SafetyIdentityResolution | null> {
  const refs = await findIdentityRefsByUid(db, uid);
  if (refs.length === 0) return null;
  const snapshots = await db.getAll(...refs);
  const existing = snapshots.find((snapshot) => snapshot.exists);
  if (!existing) return null;
  const state = parseIdentityState(
    (existing.data() ?? {}) as Record<string, unknown>,
    Date.now()
  );
  return {
    identityId: existing.id,
    isCurrentUid: state.currentUid === uid,
    currentUid: state.currentUid,
  };
}

export type IdentityCaseHistory = {
  identityId: string;
  dataPartition: SafetyPartition;
  currentUid: string | null;
  priorUids: string[];
  /** Repeated withdraw / re-register evasion is visible here. */
  withdrawalCount: number;
  lastWithdrawnAtMs: number | null;
  openCaseIds: string[];
  guardStatus: SafetyGuardStatus;
  restriction: EffectiveRestriction;
  registrationRefused: boolean;
  legalHold: boolean;
  retention: RetentionRecord | null;
  sanctions: Array<
    SanctionSummary & {
      sanctionId: string;
      inForce: boolean;
      valid: boolean;
      sourceReportId: string | null;
      auditLogId: string | null;
      subjectUid: string | null;
    }
  >;
};

/**
 * The case history of an identity for the OPERATOR console. Contains prior
 * uids and the identity id: never pass any of it to a client of the user.
 */
export async function listIdentityCaseHistory(
  db: Firestore,
  subject: SanctionSubject,
  options: { nowMs?: number } = {}
): Promise<IdentityCaseHistory | null> {
  const nowMs = options.nowMs ?? Date.now();
  let ref: DocumentReference | null = null;
  if ("identityId" in subject) {
    if (!isSafetyIdentityDocId(subject.identityId)) return null;
    ref = db.collection(SAFETY_IDENTITY_COLLECTION).doc(subject.identityId);
  } else {
    ref = (await findIdentityRefsByUid(db, subject.uid))[0] ?? null;
  }
  if (!ref) return null;
  const snapshot = await ref.get();
  if (!snapshot.exists) return null;
  const state = parseIdentityState((snapshot.data() ?? {}) as Record<string, unknown>, nowMs);
  const ids = Object.keys(state.sanctions);
  const docs =
    ids.length > 0
      ? await db.getAll(...ids.map((id) => db.collection(SAFETY_SANCTION_COLLECTION).doc(id)))
      : [];
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  return {
    identityId: ref.id,
    dataPartition: state.partition,
    currentUid: state.currentUid,
    priorUids: state.priorUids,
    withdrawalCount: state.withdrawalCount,
    lastWithdrawnAtMs: state.lastWithdrawnAtMs,
    openCaseIds: state.openCaseIds,
    guardStatus: guardStatusOf(state, nowMs),
    restriction: effectiveRestriction(state.sanctions, nowMs),
    registrationRefused: refusesRegistration(state.sanctions, nowMs),
    legalHold: state.legalHold !== null,
    retention: identityRetention(state, nowMs),
    sanctions: ids
      .map((id, index) => ({
        sanctionId: id,
        ...state.sanctions[id],
        // "Restricts something now": a warning / confirmed violation never does.
        inForce:
          state.sanctions[id].kind === "warning" ||
          state.sanctions[id].kind === "confirmed_violation"
            ? false
            : state.sanctions[id].kind === "permanent_ban"
              ? state.sanctions[id].liftedAtMs === null
              : isSanctionInForce(state.sanctions[id], nowMs),
        valid: isViolationValid(state.sanctions[id], nowMs),
        sourceReportId: text(docs[index]?.get("sourceReportId")),
        auditLogId: text(docs[index]?.get("auditLogId")),
        subjectUid: text(docs[index]?.get("subjectUid")),
      }))
      .sort((a, b) => a.confirmedAtMs - b.confirmedAtMs),
  };
}

async function mutateIdentityById(
  db: Firestore,
  ref: DocumentReference,
  nowMs: number,
  change: (state: IdentityState) => boolean
): Promise<boolean> {
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) return false;
    const state = parseIdentityState((snapshot.data() ?? {}) as Record<string, unknown>, nowMs);
    if (!change(state)) return false;
    transaction.set(ref, serializeIdentityState(state, nowMs));
    return true;
  });
}

/**
 * Links a report that was accepted AFTER its target withdrew to the target's
 * identity, so the 30-day identity is kept until the case closes. (Reports
 * that are open when the target withdraws are linked by the deletion itself.)
 */
export async function linkOpenCaseToIdentity(
  db: Firestore,
  params: { reportId: string; reportedUid: string },
  options: { nowMs?: number } = {}
): Promise<"linked" | "already_linked" | "no_identity"> {
  if (!SAFE_ID.test(params.reportId)) throw invalid("report_id_invalid");
  const nowMs = options.nowMs ?? Date.now();
  const refs = await findIdentityRefsByUid(db, params.reportedUid);
  if (refs.length === 0) return "no_identity";
  const changed = await mutateIdentityById(db, refs[0], nowMs, (state) => {
    if (state.openCaseIds.includes(params.reportId)) return false;
    addOpenCases(state, [params.reportId], nowMs);
    return true;
  });
  return changed ? "linked" : "already_linked";
}

/**
 * The case is closed and its follow-up is done: the identity stops being
 * retained for it (its other obligations are untouched).
 */
export async function releaseCaseFromIdentities(
  db: Firestore,
  reportId: string,
  options: { nowMs?: number } = {}
): Promise<number> {
  if (!SAFE_ID.test(reportId)) throw invalid("report_id_invalid");
  const nowMs = options.nowMs ?? Date.now();
  const found = await db
    .collection(SAFETY_IDENTITY_COLLECTION)
    .where("openCaseIds", "array-contains", reportId)
    .limit(10)
    .get();
  let released = 0;
  for (const doc of found.docs) {
    const changed = await mutateIdentityById(db, doc.ref, nowMs, (state) => {
      if (!state.openCaseIds.includes(reportId)) return false;
      state.openCaseIds = state.openCaseIds.filter((id) => id !== reportId);
      if (state.openCaseIds.length === 0) state.openCaseSinceMs = null;
      return true;
    });
    if (changed) released += 1;
  }
  return released;
}

/** Serious incident: nothing of this identity is purged while the hold stands. */
export async function setIdentityLegalHold(
  db: Firestore,
  params: { identityId: string; basisCode: string; ownerId: string; reviewAtMs: number },
  options: { nowMs?: number } = {}
): Promise<boolean> {
  const nowMs = options.nowMs ?? Date.now();
  if (!isSafetyIdentityDocId(params.identityId)) throw invalid("identity_id_invalid");
  if (!CODE.test(params.basisCode)) throw invalid("legal_hold_basis_invalid");
  if (!SAFE_ID.test(params.ownerId)) throw invalid("legal_hold_owner_invalid");
  if (!Number.isFinite(params.reviewAtMs) || params.reviewAtMs <= nowMs) {
    throw invalid("legal_hold_review_date_invalid");
  }
  return mutateIdentityById(
    db,
    db.collection(SAFETY_IDENTITY_COLLECTION).doc(params.identityId),
    nowMs,
    (state) => {
      state.legalHold = {
        basisCode: params.basisCode,
        ownerId: params.ownerId,
        setAtMs: state.legalHold?.setAtMs ?? nowMs,
        reviewAtMs: params.reviewAtMs,
      };
      return true;
    }
  );
}

export async function clearIdentityLegalHold(
  db: Firestore,
  identityId: string,
  options: { nowMs?: number } = {}
): Promise<boolean> {
  if (!isSafetyIdentityDocId(identityId)) throw invalid("identity_id_invalid");
  return mutateIdentityById(
    db,
    db.collection(SAFETY_IDENTITY_COLLECTION).doc(identityId),
    options.nowMs ?? Date.now(),
    (state) => {
      if (!state.legalHold) return false;
      state.legalHold = null;
      return true;
    }
  );
}

// ---------------------------------------------------------------------------
// Re-registration
// ---------------------------------------------------------------------------

export type ReRegistrationMode =
  /**
   * A reservation (legacy verification mail): no write. It cannot apply a
   * restriction, and the legacy hosted page completes without this hook, so
   * a mailbox under ANY restriction in force (also a suspension) is refused
   * here; it can be reserved again once the suspension has ended.
   */
  | "probe"
  /** The mailbox is being bound to `uid` in this transaction. */
  | "bind";

export type ReRegistrationResult = {
  /** Active permanent ban / registration-refusing restriction. */
  refused: boolean;
  /** The restriction written to users/{uid} in this transaction. */
  restriction: EffectiveRestriction;
  /** Block carry-over edges wait for `applyPendingBlockCarryover`. */
  carryoverPending: boolean;
};

const NOT_REFUSED: ReRegistrationResult = {
  refused: false,
  restriction: { state: "none" },
  carryoverPending: false,
};

/**
 * The re-registration hook of the mailbox-verification completion paths. Call
 * it INSIDE the transaction that creates the account or the mailbox binding,
 * after every other read of that transaction and before its first write
 * (document reads by id through one `getAll`; never a query).
 *
 * On a verified mailbox whose identity exists:
 *   active permanent ban, or an investigation restriction with the
 *   `refuse_registration` effect          → `refused` (nothing is written)
 *   suspension in force                   → users/{uid} is written suspended
 *                                           until the ORIGINAL end time
 *   ended suspension                      → nothing (normal access); a
 *                                           document that still carries it is
 *                                           normalised
 *   valid warnings / violations, open reports
 *                                         → linked: the identity now names
 *                                           `uid` as its current uid
 *   block carry-over edges                → marked pending for `uid`
 *
 * An ordinary withdrawal (no sanction) changes nothing about the
 * registration: no refusal, no delay, no restriction.
 *
 * Fails closed (retryable `unavailable`) when the key is not configured:
 * registration never guesses.
 */
export async function applyReRegistrationInTransaction(
  db: Firestore,
  transaction: Transaction,
  params: {
    mailbox: unknown;
    uid: string;
    mode: ReRegistrationMode;
    /** The account document as read in this transaction (null = new). */
    userData?: Record<string, unknown> | null;
    partition?: SafetyPartition;
    nowMs?: number;
  }
): Promise<ReRegistrationResult> {
  const mailbox = normalizeSafetyIdentityMailbox(params.mailbox);
  if (!mailbox) return NOT_REFUSED;
  const nowMs = params.nowMs ?? Date.now();
  const partition = params.partition ?? safetyPartitionOf(params.userData ?? null);
  const candidates = identityRefsForOwner(db, { mailbox, partition }, "re_registration");
  const snapshots = await transaction.getAll(...candidates.map((entry) => entry.ref));
  const existing = snapshots
    .map((snapshot, index) =>
      loadIdentity(snapshot, { ...candidates[index], partition }, nowMs)
    )
    .filter((entry) => entry.exists);
  const userRef = db.collection("users").doc(params.uid);
  const userData = params.userData ?? null;
  if (existing.length === 0) {
    // No identity. The only thing left to do is to normalise a timed
    // suspension that ended on an existing account.
    if (params.mode === "bind" && userData) {
      syncUserRestrictionInTransaction(transaction, userRef, userData, {}, nowMs);
    }
    return NOT_REFUSED;
  }
  // Decisions use every existing document of the mailbox (one per key that
  // was current when it was created).
  const merged: Record<string, SanctionSummary> = {};
  for (const entry of existing) Object.assign(merged, entry.state.sanctions);
  if (refusesRegistration(merged, nowMs)) {
    return { refused: true, restriction: effectiveRestriction(merged, nowMs), carryoverPending: false };
  }
  if (params.mode === "probe") {
    const restriction = effectiveRestriction(merged, nowMs);
    return { refused: restriction.state !== "none", restriction, carryoverPending: false };
  }
  let carryoverPending = false;
  for (const entry of existing) {
    const state = entry.state;
    const before = JSON.stringify([
      state.currentUid,
      state.priorUids,
      state.blockCarryoverPendingUid,
    ]);
    if (state.currentUid !== params.uid) {
      // One mailbox ↔ one account: a previous current uid is a withdrawn one.
      if (state.currentUid) addPriorUid(state, state.currentUid);
      state.currentUid = params.uid;
      state.priorUids = state.priorUids.filter((uid) => uid !== params.uid);
    }
    if (state.hasBlockCarryover) {
      state.blockCarryoverPendingUid = params.uid;
      carryoverPending = true;
    }
    const after = JSON.stringify([
      state.currentUid,
      state.priorUids,
      state.blockCarryoverPendingUid,
    ]);
    if (before !== after) {
      transaction.set(entry.ref, serializeIdentityState(state, nowMs));
    }
  }
  const restriction = effectiveRestriction(merged, nowMs);
  if (restriction.state !== "none") {
    // A new account has no document yet: the restriction is merged into the
    // shell the caller writes next.
    transaction.set(userRef, restrictionPatch(restriction), { merge: true });
  } else if (userData) {
    syncUserRestrictionInTransaction(transaction, userRef, userData, merged, nowMs);
  }
  return { refused: false, restriction, carryoverPending };
}

/** Count-only server log for a refused registration. */
export function logRegistrationRefused(path: string): void {
  logger.warn("registration refused: restricted mailbox", { path });
}
