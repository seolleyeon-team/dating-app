/**
 * OWNER-Q-11 — how many accounts wait for the ended-suspension sweep
 * (`runEndedSuspensionSweep`, at most 200 accounts per 15-minute run).
 *
 * Read-only. Counts only: no account id, no end time of a single account.
 *
 * `restorable` is judged from the users document alone, the way the callable
 * gate judges it (`isEndedTimedSuspension` and the classifier reading the account as active). For an account bound to a safety identity the
 * sweep asks the safety store, which may still hold another sanction that the
 * document does not show: `restorable` is therefore an upper bound of what the
 * next pass restores. `notRestorable` are the documents that keep a passed
 * end time on purpose or by residue (a ban, a legacy flag, a deletion in
 * progress, an already active account with a stale field): the sweep reads
 * them in every pass and leaves them alone.
 */
import { FieldPath, Timestamp, type Firestore, type QueryDocumentSnapshot } from "firebase-admin/firestore";

import { classifyAccountState, isEndedTimedSuspension } from "../accountStatePolicy";

export type EndedSuspensionBacklog = {
  /** users documents whose `suspensionEndsAt` has passed. */
  endTimePassed: number;
  /** ...of which the document alone says: an ended timed suspension and nothing else. */
  restorable: number;
  notRestorable: number;
  /** Whole hours since the earliest end time among `restorable`; null when there is none. */
  oldestRestorableAgeHours: number | null;
};

export async function countEndedSuspensionBacklog(
  db: Firestore,
  options: { nowMs?: number; pageSize?: number } = {}
): Promise<EndedSuspensionBacklog> {
  const nowMs = options.nowMs ?? Date.now();
  const pageSize = Math.min(Math.max(options.pageSize ?? 300, 1), 500);
  const result: EndedSuspensionBacklog = {
    endTimePassed: 0,
    restorable: 0,
    notRestorable: 0,
    oldestRestorableAgeHours: null,
  };
  let cursor: QueryDocumentSnapshot | null = null;
  for (;;) {
    let query = db
      .collection("users")
      .where("suspensionEndsAt", "<=", Timestamp.fromMillis(nowMs))
      .orderBy("suspensionEndsAt", "asc")
      .orderBy(FieldPath.documentId(), "asc")
      .limit(pageSize);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    for (const doc of page.docs) {
      const data = doc.data() as Record<string, unknown>;
      result.endTimePassed += 1;
      if (
        isEndedTimedSuspension(data, nowMs) &&
        // Same two conditions as normaliseEndedTimedSuspension.
        classifyAccountState(data, nowMs) === "active"
      ) {
        result.restorable += 1;
        if (result.oldestRestorableAgeHours === null) {
          const endsAt = data.suspensionEndsAt;
          if (endsAt instanceof Timestamp) {
            result.oldestRestorableAgeHours = Math.floor((nowMs - endsAt.toMillis()) / 3_600_000);
          }
        }
      } else {
        result.notRestorable += 1;
      }
    }
    if (page.size < pageSize) break;
    cursor = page.docs[page.docs.length - 1];
  }
  return result;
}
