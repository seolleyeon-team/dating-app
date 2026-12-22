/**
 * NEW-24 — one server-side account-state policy for every callable.
 *
 * The state of an account lives on `users/{uid}` and is written only by the
 * Admin SDK (firestore.rules keeps every field below out of the client
 * allowlists):
 *
 *   suspended  decideCommunityReport("suspend"): status "suspended",
 *              loginDisabled true, isActive false,
 *              moderationActionType "indefinite_suspension"
 *              (restoreCommunityAccount reverses it)
 *   banned     decideCommunityReport("ban"): status "banned", loginDisabled
 *              true, isActive false, moderationActionType "permanent_ban"
 *              (restoreCommunityAccount refuses to lift it)
 *   withdrawn  account deletion lock (avatarCleanup lockAccountForDeletion):
 *              status "deleting", isWithdrawn true, loginDisabled true,
 *              canRejoin false — the document is deleted at the end of the
 *              pipeline
 *   suspended  (time-bound) safety/store.ts: the same fields as above plus
 *              `suspensionEndsAt` and moderationActionType
 *              "temporary_suspension" (or "investigation_restriction").
 *              Once `suspensionEndsAt` is reached the suspension is over:
 *              the classifier ignores the fields that suspension wrote, so
 *              the account has normal access without anyone lifting it. The
 *              document itself is normalised at the next sign-in and by the
 *              daily retention run.
 *   inactive   loginDisabled / isActive:false with no status above (Play
 *              review fixtures, which can never sign in), plus the legacy
 *              flags other modules still read (isDeleted, isSuspended,
 *              isBanned, accountStatus, status "blocked" / "deleted" /
 *              "restricted_rejoin")
 *
 * Firebase Auth is disabled and refresh tokens are revoked on a moderation
 * decision, but an ID token issued before it stays valid for up to an hour.
 * The state is therefore read from Firestore on every call and never taken
 * from the token.
 *
 * Which callable applies the gate, and which one is deliberately exempt, is
 * declared per export in callableAccountStatePolicy.ts and enforced by
 * callableAccountStatePolicy.test.ts.
 */
import { FieldValue, Timestamp, type Firestore } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";

export type AccountState =
  | "active"
  | "suspended"
  | "banned"
  | "withdrawn"
  | "inactive";

const BANNED_STATUSES = new Set(["banned"]);
const SUSPENDED_STATUSES = new Set(["suspended", "blocked"]);
const WITHDRAWN_STATUSES = new Set(["withdrawn", "deleting", "deleted"]);
const INACTIVE_STATUSES = new Set(["restricted_rejoin", "disabled", "inactive"]);

function normalizedStatus(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/** moderationActionType values of a suspension that carries an end time. */
const TIMED_SUSPENSION_ACTION_TYPES = new Set([
  "temporary_suspension",
  "investigation_restriction",
]);

function timestampMillis(value: unknown): number | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.getTime();
  }
  if (value && typeof value === "object") {
    const maybe = value as { toMillis?: unknown };
    if (typeof maybe.toMillis === "function") {
      const ms = (maybe.toMillis as () => unknown)();
      return typeof ms === "number" && Number.isFinite(ms) ? ms : null;
    }
  }
  return null;
}

/**
 * A time-bound suspension whose end has been reached. Exactly the shape the
 * safety store writes: status "suspended", a timed moderationActionType and a
 * valid `suspensionEndsAt`. Anything else (an indefinite suspension, a legacy
 * flag, a malformed end time) is NOT ended — fail closed.
 */
export function isEndedTimedSuspension(
  data: Record<string, unknown> | null | undefined,
  nowMs: number = Date.now()
): boolean {
  if (!data) return false;
  if (normalizedStatus(data.status) !== "suspended") return false;
  if (!TIMED_SUSPENSION_ACTION_TYPES.has(normalizedStatus(data.moderationActionType))) {
    return false;
  }
  const endsAtMs = timestampMillis(data.suspensionEndsAt);
  return endsAtMs !== null && nowMs >= endsAtMs;
}

/** The fields a timed suspension wrote, as they are once it is over. */
export const ENDED_SUSPENSION_RESTORED_FIELDS = {
  status: "active",
  loginDisabled: false,
  isActive: true,
} as const;

/**
 * The write that turns a document whose timed suspension has ended (or was
 * lifted) back into an active one. One definition: the safety store uses it
 * for a lift and for the sign-in / daily normalisation, the callable gate
 * below uses it for the prompt normalisation.
 *
 * `moderationActionType` and `moderationActionedAt` stay (later provenance
 * checks read them); everything the owner was shown about the sanction goes.
 */
export function endedSuspensionRestorePatch(nowMs: number): Record<string, unknown> {
  return {
    ...ENDED_SUSPENSION_RESTORED_FIELDS,
    suspensionEndsAt: FieldValue.delete(),
    moderationSanctionId: FieldValue.delete(),
    moderationCategoryCode: FieldValue.delete(),
    moderationAppealChannel: FieldValue.delete(),
    // FND-MOD2-5: operator free text never stays on this document.
    moderationActionReason: FieldValue.delete(),
    moderationRestoreReason: FieldValue.delete(),
    moderationRestoredAt: Timestamp.fromMillis(nowMs),
    // RES-12: no operator uid on the owner-readable document.
    moderationActionedBy: FieldValue.delete(),
    moderationRestoredBy: FieldValue.delete(),
    updatedAt: FieldValue.serverTimestamp(),
  };
}

/**
 * Prompt normalisation of an ended timed suspension (09 §2.4, MOD M1).
 *
 * firestore.rules gate every client direct write on the STORED status
 * (`callerAccountIsActive`, fail-closed: Rules do not compare the end time
 * with `request.time`), while this module classifies an ended suspension as
 * active. Until the document is rewritten the account would pass every
 * callable and be refused by every direct write. The sign-in completion and
 * the daily retention run normalise it; this does so the moment a callable
 * gate sees the ended suspension, so the gap is one call instead of a day.
 *
 *   - `data` is the document the gate has just read: when there is nothing to
 *     normalise this performs NO read and no write;
 *   - otherwise one small transaction re-reads the document and restores it
 *     only if the same suspension is still there, still ended, and no other
 *     restriction would survive (a ban, an indefinite suspension, a deletion
 *     lock, a legacy flag) — it can only ever write what the classifier
 *     already grants;
 *   - idempotent, and best-effort: a failure is logged (no uid) and never
 *     fails the call, because the callable result does not depend on it.
 */
export async function normaliseEndedTimedSuspension(
  firestore: Firestore,
  uid: string,
  data: Record<string, unknown> | null | undefined,
  nowMs: number = Date.now()
): Promise<boolean> {
  if (!isEndedTimedSuspension(data, nowMs)) return false;
  try {
    const ref = firestore.collection("users").doc(uid);
    return await firestore.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) return false;
      const current = (snapshot.data() ?? {}) as Record<string, unknown>;
      if (!isEndedTimedSuspension(current, nowMs)) return false;
      if (classifyAccountState(current, nowMs) !== "active") return false;
      transaction.set(ref, endedSuspensionRestorePatch(nowMs), { merge: true });
      return true;
    });
  } catch (error) {
    logger.warn("account state: ended suspension not normalised at the gate", {
      errorType: error instanceof Error ? error.name : typeof error,
    });
    return false;
  }
}

/**
 * The account data as it reads once an ended timed suspension is disregarded
 * (the same object when there is none). Used where a caller still looks at
 * the raw flags (the rejoin guard of the sign-in completion).
 */
export function withEndedSuspensionCleared(
  data: Record<string, unknown>,
  nowMs: number = Date.now()
): Record<string, unknown> {
  if (!isEndedTimedSuspension(data, nowMs)) return data;
  return { ...data, ...ENDED_SUSPENSION_RESTORED_FIELDS };
}

/**
 * Classifies the stored account state. A missing document is not a state:
 * callers decide what an absent `users/{uid}` means for them.
 */
export function classifyAccountState(
  data: Record<string, unknown> | null | undefined,
  nowMs: number = Date.now()
): AccountState {
  if (!data) return "active";
  // A timed suspension that has ended no longer restricts: the three fields
  // it wrote (status, loginDisabled, isActive) are read as restored. Every
  // other flag on the document still counts.
  const effective = withEndedSuspensionCleared(data, nowMs);
  // `accountStatus` has no writer in the current source; it is honoured as an
  // alias because several readers (push, avatar replay, recommendations) do.
  const statuses = [
    normalizedStatus(effective.status),
    normalizedStatus(effective.accountStatus),
  ];
  const hasStatus = (set: Set<string>) => statuses.some((s) => set.has(s));

  if (hasStatus(BANNED_STATUSES) || effective.isBanned === true) return "banned";
  if (hasStatus(SUSPENDED_STATUSES) || effective.isSuspended === true) {
    return "suspended";
  }
  if (
    hasStatus(WITHDRAWN_STATUSES) ||
    effective.isWithdrawn === true ||
    effective.isDeleted === true
  ) {
    return "withdrawn";
  }
  if (
    hasStatus(INACTIVE_STATUSES) ||
    effective.loginDisabled === true ||
    effective.isActive === false
  ) {
    return "inactive";
  }
  return "active";
}

export function isActiveAccountData(
  data: Record<string, unknown> | null | undefined
): boolean {
  return classifyAccountState(data) === "active";
}

/**
 * AUD-22 — the part of the state every "should OTHER users still see, match
 * with or be notified about this account" predicate must agree on: a
 * moderation sanction (suspended / banned) or a deletion in progress
 * (withdrawn).
 *
 * It deliberately does NOT include "inactive": Play review fixtures carry
 * `loginDisabled: true` so they can never sign in, yet they must stay visible
 * as candidates inside the review partition. A caller-side gate uses
 * assertActiveAccountState; a visibility predicate adds this to its own
 * checks.
 */
export function isRestrictedAccountData(
  data: Record<string, unknown> | null | undefined
): boolean {
  const state = classifyAccountState(data);
  return state === "suspended" || state === "banned" || state === "withdrawn";
}

/**
 * The refusal every gated callable returns. The code stays
 * `permission-denied` (the contract recovered in NEW-20); `details.detail`
 * tells the states apart without exposing moderation reasons.
 */
export function accountStateError(
  state: Exclude<AccountState, "active">
): HttpsError {
  // One message for every state: it is the string the NEW-20 contract pinned
  // (reportAndBlock.emulator-test N9, including a withdrawn status).
  return new HttpsError("permission-denied", "이용이 정지된 계정이에요.", {
    detail: `account_${state}`,
  });
}

export function assertActiveAccountState(
  data: Record<string, unknown> | null | undefined
): void {
  const state = classifyAccountState(data);
  if (state !== "active") throw accountStateError(state);
}

/**
 * Gate for callables that must not require student verification (verification
 * recovery, re-consent) but must still refuse a suspended, banned, withdrawn
 * or inactive account. Reads `users/{uid}` on every call.
 */
export async function requireActiveAccount(
  firestore: Firestore,
  uid: string
): Promise<Record<string, unknown>> {
  const snapshot = await firestore.collection("users").doc(uid).get();
  if (!snapshot.exists) {
    throw new HttpsError("failed-precondition", "가입 정보를 찾을 수 없어요.");
  }
  const data = (snapshot.data() ?? {}) as Record<string, unknown>;
  assertActiveAccountState(data);
  await normaliseEndedTimedSuspension(firestore, uid, data);
  return data;
}

/**
 * OWNER-Q-07: ordinary participation needs a verified school mailbox. The
 * same test resolveAuthedAppUser (index.ts) applies: the server-written
 * `isStudentVerified` flag and the server-written mailbox of the school
 * domain. Both fields are written only by the sign-in completion that binds
 * the mailbox; no client allow-list of firestore.rules names them.
 */
export function hasVerifiedSchoolMailbox(
  data: Record<string, unknown> | null | undefined
): boolean {
  const mailbox =
    typeof data?.studentEmail === "string" ? data.studentEmail.trim().toLowerCase() : "";
  return data?.isStudentVerified === true && mailbox.endsWith("@yonsei.ac.kr");
}

/**
 * requireActiveAccount plus the verified mailbox: the gate of a callable that
 * is ordinary participation (a meeting action, a stamp) but does not go
 * through resolveAuthedAppUser. The Play Review accounts have no mailbox and
 * are served by resolvePlayReviewUser, never by this gate.
 */
export async function requireVerifiedActiveAccount(
  firestore: Firestore,
  uid: string
): Promise<Record<string, unknown>> {
  const data = await requireActiveAccount(firestore, uid);
  if (!hasVerifiedSchoolMailbox(data)) {
    throw new HttpsError(
      "failed-precondition",
      "학생 인증이 완료된 계정으로 다시 로그인해주세요.",
      { detail: "student_verification_required" }
    );
  }
  return data;
}
