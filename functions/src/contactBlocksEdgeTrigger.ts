/**
 * G11 / AUD-05 — the recommendation effect of a block edge, on the server.
 *
 * Kept apart from contactBlocks.ts, which must stay free of any log call (a
 * per-account match count in a log would be the oracle that module removes).
 * The one log line here carries a document count and nothing else.
 */
import type { Firestore } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { onDocumentCreated } from "firebase-functions/v2/firestore";

import { removePairFromDailyRecommendations } from "./contactBlocks";

const BLOCK_EDGE_UID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * G11 / AUD-05: the recommendation effect of EVERY block edge, whoever wrote
 * it (reportAndBlockUser, a contact match, a block carried over to a
 * re-registered account).
 *
 * A client can read only the edges its user chose (`ownerVisible`, see
 * firestore.rules), so it cannot filter the other kinds out of the daily
 * recommendation documents that already exist: the reported side of a report,
 * a contact match, a carried-over block. This trigger removes the pair from
 * those documents on the server, so no client needs to know that such an edge
 * exists. The next daily batch reads `blocks` itself.
 *
 * Both directions are written together and both events arrive; the work is
 * idempotent. Counts only in the log line: never a uid.
 */
export function createBlockEdgeRecommendationTrigger(db: Firestore) {
  return onDocumentCreated(
    {
      document: "blocks/{ownerUid}/targets/{targetUid}",
      // A lost event would leave the pair in today's recommendations until
      // the next batch; the removal is idempotent, so a retry is safe.
      retry: true,
    },
    async (event) => {
      const ownerUid = String(event.params.ownerUid ?? "");
      const targetUid = String(event.params.targetUid ?? "");
      if (
        !BLOCK_EDGE_UID.test(ownerUid) ||
        !BLOCK_EDGE_UID.test(targetUid) ||
        ownerUid === targetUid
      ) {
        return;
      }
      const changedDocuments = await removePairFromDailyRecommendations(
        db,
        ownerUid,
        targetUid
      );
      logger.info("block edge applied to daily recommendations", {
        changedDocuments,
      });
    }
  );
}
