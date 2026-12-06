/**
 * Resume state of a document-id paged scan (`schedulerCheckpoints/<name>`).
 *
 * `cursor` is the last document id a previous, interrupted run handled; null
 * means "start a new pass from the first id". `retryIds` are ids whose
 * handling FAILED in the previous run: they are handled again first in the
 * next run, so a failure is retried the next day instead of one whole pass
 * later, and never holds the cursor back for the ids behind it.
 */
import { Timestamp, type Firestore } from "firebase-admin/firestore";

import { SCHEDULER_CHECKPOINT_COLLECTION } from "../goodbyeAutoCompleteSweep";

export type IdScanCheckpoint = {
  cursor: string | null;
  retryIds: string[];
};

/** Upper bound of ids remembered for retry; further failures wait for the next pass. */
export const ID_SCAN_MAX_RETRY_IDS = 100;

export async function readIdScanCheckpoint(
  firestore: Firestore,
  name: string
): Promise<IdScanCheckpoint> {
  const snap = await firestore.collection(SCHEDULER_CHECKPOINT_COLLECTION).doc(name).get();
  const cursor = snap.get("cursor");
  const retryIds = snap.get("retryIds");
  return {
    cursor: typeof cursor === "string" && cursor.length > 0 ? cursor : null,
    retryIds: Array.isArray(retryIds)
      ? retryIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [],
  };
}

export async function writeIdScanCheckpoint(
  firestore: Firestore,
  name: string,
  checkpoint: IdScanCheckpoint,
  lastRun: Record<string, unknown> = {}
): Promise<void> {
  await firestore
    .collection(SCHEDULER_CHECKPOINT_COLLECTION)
    .doc(name)
    .set(
      {
        cursor: checkpoint.cursor,
        retryIds: [...new Set(checkpoint.retryIds)].slice(0, ID_SCAN_MAX_RETRY_IDS),
        lastRun,
        updatedAt: Timestamp.now(),
      },
      { merge: true }
    );
}
