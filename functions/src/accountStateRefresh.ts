/**
 * `refreshMyAccountState` (FND-MOD-2) — the caller's own account state,
 * normalised first.
 *
 * The client of a suspended account calls it when the end time it displays
 * is reached (and when the app resumes): an ended timed suspension is lifted
 * on the server clock in this call (safety/suspensionExpiry.ts), so the
 * listener on the own users document sees `status: "active"` at once and the
 * security rules accept direct writes again. The 15-minute moderation
 * schedule does the same for accounts whose client is not running.
 *
 * Outside the account-state gate on purpose: a restricted account is exactly
 * who calls it. It is not an oracle and not a way around a sanction:
 *   - it reads and writes only `users/{request.auth.uid}`;
 *   - it writes only what `classifyAccountState` already grants (an ended
 *     timed suspension; any other restriction stays, and a sanction of the
 *     account's safety identity that is still in force is re-applied);
 *   - it returns the caller's own classification and the sanction notice
 *     fields the caller can already read on the own users document. No
 *     operator text, no operator, no report, no other account;
 *   - `appeal` is the state of the caller's OWN newest appeal (status and
 *     times only — never its text, the sanction ids or the operator's
 *     words). `submitSafetyAppeal` answers `{accepted:true}` for every
 *     outcome on purpose; the sanction screen of a signed-in account reads
 *     what happened to the appeal here. Only appeals stored for this very uid
 *     are read (single-field equality), so a session without an account
 *     document learns nothing.
 */
import type { Firestore } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { HttpsError, onCall } from "firebase-functions/v2/https";

import { classifyAccountState } from "./accountStatePolicy";
import { withAppCheck } from "./appCheckPolicy";
import { SAFETY_APPEAL_COLLECTION, toMillis } from "./safety/identity";
import { kstDateKeyCompact } from "./shared/kstDate";
import { normaliseEndedSuspensionOf } from "./safety/suspensionExpiry";

const SAFE_UID = /^[A-Za-z0-9_-]{1,128}$/;

export const REFRESH_MY_ACCOUNT_STATE_CALLABLE_OPTIONS = withAppCheck({ maxInstances: 3 });

export type RefreshedAccountState = {
  serverNow: number;
  /** classifyAccountState of the own document at `serverNow`. */
  state: string;
  /** true: this call lifted an ended timed suspension. */
  normalised: boolean;
  /** The stored status the security rules read for direct writes. */
  storedStatusActive: boolean;
  sanction: { actionType: string | null; categoryCode: string | null; endsAtMs: number | null } | null;
  /**
   * The caller's newest appeal, or null when none is stored for this account.
   * `submittedToday`: one appeal per KST day is stored; a second one the same
   * day is accepted but not stored.
   */
  appeal: {
    status: "open" | "accepted" | "rejected";
    submittedAtMs: number | null;
    decidedAtMs: number | null;
    submittedToday: boolean;
  } | null;
};

const APPEAL_STATUSES = ["open", "accepted", "rejected"] as const;
/** More than one appeal per day cannot exist; a page of the newest is enough. */
const APPEAL_PAGE = 60;

/** The newest appeal stored for this account (status and times only). */
async function newestAppealOf(
  db: Firestore,
  uid: string,
  nowMs: number
): Promise<RefreshedAccountState["appeal"]> {
  // Equality on one field: no composite index. Sorted here.
  const found = await db.collection(SAFETY_APPEAL_COLLECTION).where("uid", "==", uid).limit(APPEAL_PAGE).get();
  let newest: { status: (typeof APPEAL_STATUSES)[number]; submittedAtMs: number | null; decidedAtMs: number | null } | null = null;
  for (const doc of found.docs) {
    const stored: unknown = doc.get("status");
    const status = APPEAL_STATUSES.find((value) => value === stored) ?? "open";
    const submittedAtMs = toMillis(doc.get("createdAt"));
    if (newest === null || (submittedAtMs ?? 0) > (newest.submittedAtMs ?? 0)) {
      newest = { status, submittedAtMs, decidedAtMs: toMillis(doc.get("decidedAt")) };
    }
  }
  if (newest === null) return null;
  return {
    ...newest,
    submittedToday:
      newest.submittedAtMs !== null &&
      kstDateKeyCompact(new Date(newest.submittedAtMs)) === kstDateKeyCompact(new Date(nowMs)),
  };
}

/** The handler body (exported for tests; the callable adds App Check and the session). */
export async function refreshAccountStateOf(
  db: Firestore,
  uid: string,
  options: { nowMs?: number } = {}
): Promise<RefreshedAccountState> {
  let normalised = false;
  try {
    normalised = (await normaliseEndedSuspensionOf(db, uid, options)) === "restored";
  } catch (error) {
    // The state below is still the truth of the document; the sweep retries.
    logger.warn("refreshMyAccountState: not normalised in the call", {
      errorType: error instanceof Error ? error.name : typeof error,
    });
  }
  const snapshot = await db.collection("users").doc(uid).get();
  const data = snapshot.exists ? ((snapshot.data() ?? {}) as Record<string, unknown>) : null;
  const nowMs = options.nowMs ?? Date.now();
  // No document: nothing to report about (the sign-in flow decides what an
  // absent account means); never "active with direct writes".
  const state = data ? classifyAccountState(data, nowMs) : "active";
  const restricted = state === "suspended" || state === "banned";
  let appeal: RefreshedAccountState["appeal"] = null;
  if (data) {
    try {
      appeal = await newestAppealOf(db, uid, nowMs);
    } catch (error) {
      // The account state is the answer of this call; the appeal state is
      // read again by the next one.
      logger.warn("refreshMyAccountState: appeal state not read", {
        errorType: error instanceof Error ? error.name : typeof error,
      });
    }
  }
  return {
    serverNow: nowMs,
    state,
    normalised,
    storedStatusActive: data ? classifyAccountState(data, 0) === "active" : false,
    sanction: restricted && data
      ? {
          actionType: typeof data.moderationActionType === "string" ? data.moderationActionType : null,
          categoryCode: typeof data.moderationCategoryCode === "string" ? data.moderationCategoryCode : null,
          endsAtMs: toMillis(data.suspensionEndsAt),
        }
      : null,
    appeal,
  };
}

export function createRefreshMyAccountStateFunction(db: Firestore) {
  return onCall(REFRESH_MY_ACCOUNT_STATE_CALLABLE_OPTIONS, async (request) => {
    const uid = request.auth?.uid;
    if (!uid || !SAFE_UID.test(uid)) throw new HttpsError("unauthenticated", "로그인이 필요해요.");
    return refreshAccountStateOf(db, uid);
  });
}
