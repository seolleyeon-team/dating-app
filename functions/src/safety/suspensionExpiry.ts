/**
 * FND-MOD-2 — the end of a timed suspension does not depend on a client
 * restart.
 *
 * `classifyAccountState` reads a timed suspension whose end time has passed
 * as active (server time), so every callable accepts the account again at
 * once. firestore.rules gate the client's DIRECT writes on the stored status
 * (`callerAccountIsActive`), which is only rewritten when something
 * normalises the document: until now the callable gate (first gated call),
 * the sign-in completion or the daily retention run — and for an account
 * without a safety identity only the first two.
 *
 * Chosen mechanism (two parts, both server time, no rule change):
 *   1. `runEndedSuspensionSweep`, part of the 15-minute moderation schedule:
 *      every users document whose `suspensionEndsAt` has passed is
 *      normalised, whether or not the client is running;
 *   2. `refreshMyAccountState` (accountStateRefresh.ts — the safety store itself
 *      exposes no client endpoint but the two appeal ones), a callable outside
 *      the account-state gate that the client calls when the end time it displays is reached (and on
 *      resume): the document is normalised in that call, so the listener on
 *      the own users document sees `status: "active"` at once.
 * Not chosen:
 *   - comparing `suspensionEndsAt` with `request.time` in the rules: the
 *     classification (deletion lock, ban, legacy flags, aliases) would be
 *     implemented twice, once in a language without tests of the classifier,
 *     and every direct write would evaluate it; the stored status stays the
 *     single fail-closed input of the rules;
 *   - a Cloud Task per suspension: a new queue and a second owner of the end
 *     time (a shortened, lifted or replaced suspension would have to cancel
 *     its task). The sweep reads the current document instead.
 *
 * What is lifted: ONLY the ended timed suspension. For an account bound to a
 * safety identity the store decides (`syncUserRestrictionInTransaction`):
 * another sanction that is still in force is written instead of "active".
 * Otherwise the classifier decides (`normaliseEndedTimedSuspension`): the
 * document is restored only if no other restriction survives. Both re-read
 * the document in a transaction, so a sanction confirmed at the same moment
 * and a concurrent client write are serialised on the users document: the
 * rules read the status either before the commit (write refused, the client
 * retries) or after it.
 *
 * Logs carry counts only.
 */
import { FieldPath, FieldValue, Timestamp, type Firestore } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";

import { isEndedTimedSuspension, normaliseEndedTimedSuspension } from "../accountStatePolicy";
import { SCHEDULER_CHECKPOINT_COLLECTION } from "../goodbyeAutoCompleteSweep";
import {
  effectiveRestriction,
  findIdentityRefsByUid,
  parseIdentityState,
  syncUserRestrictionInTransaction,
} from "./store";

const SAFE_UID = /^[A-Za-z0-9_-]{1,128}$/;

export type EndedSuspensionOutcome = "restored" | "still_restricted" | "unchanged";

/**
 * Normalises one account whose timed suspension has ended. Idempotent; does
 * nothing for an account without an ended timed suspension.
 */
export async function normaliseEndedSuspensionOf(
  db: Firestore,
  uid: string,
  options: { nowMs?: number } = {}
): Promise<EndedSuspensionOutcome> {
  if (!SAFE_UID.test(uid)) return "unchanged";
  const nowMs = options.nowMs ?? Date.now();
  const userRef = db.collection("users").doc(uid);
  // Query: before the transaction; the identity is re-read by id inside it.
  const identityRefs = await findIdentityRefsByUid(db, uid);
  const outcome = await db.runTransaction(async (transaction): Promise<EndedSuspensionOutcome | "no_identity"> => {
    const [user, ...identities] = await transaction.getAll(userRef, ...identityRefs);
    if (!user.exists) return "unchanged";
    const data = (user.data() ?? {}) as Record<string, unknown>;
    if (!isEndedTimedSuspension(data, nowMs)) return "unchanged";
    // The identity whose mailbox THIS account holds now.
    const identity = identities.find((doc) => doc.exists && doc.get("currentUid") === uid);
    if (!identity) return "no_identity";
    const state = parseIdentityState((identity.data() ?? {}) as Record<string, unknown>, nowMs);
    const synced = syncUserRestrictionInTransaction(transaction, userRef, data, state.sanctions, nowMs);
    if (synced === "restored") return "restored";
    if (synced === "applied") return "still_restricted";
    // The store left the document alone. When the identity carries no
    // restriction in force, the ended suspension is one the store does not
    // own (written on the document only): the classifier decides below.
    return effectiveRestriction(state.sanctions, nowMs).state === "none" ? "no_identity" : "unchanged";
  });
  if (outcome !== "no_identity") return outcome;
  // No identity (an account without a verified mailbox), or a suspension the
  // identity does not hold: the classifier decides, exactly as the callable
  // gate does (re-read in a transaction; restored only if nothing else
  // restricts the account).
  const before = (await userRef.get()).data() as Record<string, unknown> | undefined;
  return (await normaliseEndedTimedSuspension(db, uid, before, nowMs)) ? "restored" : "unchanged";
}

export type EndedSuspensionSweepStats = {
  scanned: number;
  restored: number;
  stillRestricted: number;
  failed: number;
};

/** `schedulerCheckpoints/{id}` of the sweep below (Admin SDK only). */
export const ENDED_SUSPENSION_SWEEP_CHECKPOINT_ID = "endedSuspensionSweep";

type SweepCheckpoint = { endsAt: Timestamp; id: string };

/** A stored checkpoint, or null when there is none or it cannot be used. */
function readSweepCheckpoint(data: Record<string, unknown> | undefined): SweepCheckpoint | null {
  const endsAt = data?.cursorEndsAt;
  const id = data?.cursorId;
  if (!(endsAt instanceof Timestamp) || typeof id !== "string" || !SAFE_UID.test(id)) return null;
  return { endsAt, id };
}

/**
 * Every account whose stored suspension end has passed (single-field index on
 * `users.suspensionEndsAt`), at most `limit` accounts per run.
 *
 * OWNER-Q-11: a restored document loses the field and leaves the query, but
 * not every document does: a ban that kept a stale end time, a legacy flag,
 * an account being deleted and an account whose transaction keeps failing
 * stay in it. The run used to read the first `limit` documents every time, so
 * `limit` such documents with the earliest end times hid every later account
 * for good. Now the order is total (end time, then document id), a run that
 * filled its bound stores where it stopped and the next run continues behind
 * that account; a run that reached the end clears the checkpoint, so the next
 * pass starts over and retries whatever failed or stayed. A run that dies
 * before it stored the checkpoint is repeated from the previous one, which is
 * harmless: the lift itself is a transaction that re-reads the document, so
 * an account is restored once whatever is repeated or runs at the same time.
 */
export async function runEndedSuspensionSweep(
  db: Firestore,
  options: {
    nowMs?: number;
    limit?: number;
    /** Test seams. */
    normalise?: typeof normaliseEndedSuspensionOf;
    storeCheckpoint?: (checkpoint: Record<string, unknown>) => Promise<void>;
  } = {}
): Promise<EndedSuspensionSweepStats> {
  const nowMs = options.nowMs ?? Date.now();
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 500);
  const normalise = options.normalise ?? normaliseEndedSuspensionOf;
  const stats: EndedSuspensionSweepStats = { scanned: 0, restored: 0, stillRestricted: 0, failed: 0 };
  const checkpointRef = db.collection(SCHEDULER_CHECKPOINT_COLLECTION).doc(ENDED_SUSPENSION_SWEEP_CHECKPOINT_ID);
  const checkpoint = readSweepCheckpoint((await checkpointRef.get()).data());

  let query = db
    .collection("users")
    .where("suspensionEndsAt", "<=", Timestamp.fromMillis(nowMs))
    .orderBy("suspensionEndsAt", "asc")
    .orderBy(FieldPath.documentId(), "asc")
    .limit(limit)
    .select("suspensionEndsAt");
  if (checkpoint) query = query.startAfter(checkpoint.endsAt, checkpoint.id);
  const due = await query.get();

  for (const doc of due.docs) {
    stats.scanned += 1;
    try {
      const outcome = await normalise(db, doc.id, { nowMs });
      if (outcome === "restored") stats.restored += 1;
      else if (outcome === "still_restricted") stats.stillRestricted += 1;
    } catch (error) {
      stats.failed += 1;
      logger.warn("ended suspension sweep: one account not normalised (a later pass retries)", {
        errorType: error instanceof Error ? error.name : typeof error,
      });
    }
  }

  // A full page: there may be more behind it. Anything less is the end of the
  // pass. Nothing is written when there was no checkpoint and nothing to do.
  const last = due.docs.length === limit ? due.docs[due.docs.length - 1] : null;
  const lastEndsAt = last?.get("suspensionEndsAt");
  const next: Record<string, unknown> | null =
    last && lastEndsAt instanceof Timestamp
      ? { cursorEndsAt: lastEndsAt, cursorId: last.id, updatedAt: Timestamp.now() }
      : checkpoint
        ? { cursorEndsAt: FieldValue.delete(), cursorId: FieldValue.delete(), updatedAt: Timestamp.now() }
        : null;
  if (next) {
    await (options.storeCheckpoint ?? ((value) => checkpointRef.set(value, { merge: true }).then(() => undefined)))(next);
  }
  if (stats.scanned > 0) logger.info("ended suspension sweep", { ...stats, passFinished: last === null });
  return stats;
}
