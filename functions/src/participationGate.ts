/**
 * OWNER-Q-07 — the account gate of the callables that are ordinary
 * participation (a safety stamp, the meeting icebreaker) but do not go
 * through the shared resolver of index.ts.
 *
 * Two kinds of account pass, and nothing else:
 *   - an active account with a verified school mailbox
 *     (requireVerifiedActiveAccount: server-written flag + school mailbox);
 *   - the store-review session exactly as resolvePlayReviewUser defines it
 *     (fixed uid, the three server-issued claims, the review document, the
 *     same account-state policy). These callables accepted the review
 *     account before the mailbox requirement existed; it keeps that scope
 *     and gains none.
 *
 * A document that merely looks like a review document, or review claims on
 * another uid, is refused by resolvePlayReviewUser ("permission-denied"); an
 * ordinary account never reaches that branch because the claim is issued
 * only by the review sign-in.
 */
import type { Firestore } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";

import { requireVerifiedActiveAccount } from "./accountStatePolicy";
import { resolvePlayReviewUser } from "./playReviewAccess";

export type ParticipationAuth =
  | { uid?: string; token?: Record<string, unknown> }
  | null
  | undefined;

export async function requireParticipationAccount(
  firestore: Firestore,
  auth: ParticipationAuth
): Promise<Record<string, unknown>> {
  const uid = typeof auth?.uid === "string" ? auth.uid.trim() : "";
  if (uid.length === 0) {
    throw new HttpsError("unauthenticated", "로그인이 필요해요.");
  }
  if (auth?.token?.playReviewer === true) {
    const review = await resolvePlayReviewUser(firestore, auth);
    return review.data;
  }
  return requireVerifiedActiveAccount(firestore, uid);
}
