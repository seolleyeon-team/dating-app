/**
 * OWNER-Q-06 — recommendation exclusions applied on the server.
 *
 * `recommendationExclusions/{viewer}/targets/{target}` is how a Kakao friend
 * (or any other server-decided pair) is kept out of a member's 1:1
 * recommendations. A client must never read those documents: a target id IS
 * the answer to "which account is my Kakao friend's". So the client cannot
 * filter its own feed, and every document a client can read has to be
 * filtered already:
 *
 *   modelRecs/{uid}/daily/{YYYYMMDD}/sources/{algo}     items[].uid
 *   dailyRecs/{uid}/days/{YYYYMMDD}                     items[].uid
 *   users/{uid}/recommendationRefreshes/{YYYYMMDD}      displayCandidateUids[]
 *
 * Two events can put an excluded account into one of them, and each has its
 * own entry point here:
 *
 *   1. an exclusion becomes active after the documents were written
 *      -> [removeExcludedPairFromFeeds] (called by the Kakao callables before
 *         they answer, and by the trigger on every exclusion edge);
 *   2. the daily batch writes a document from a policy snapshot it loaded
 *      before the exclusion existed
 *      -> [applyExclusionsToFeedDocument] (trigger on every feed document).
 *
 * Whichever of the two commits last, one of the two handlers reads both.
 *
 * Nothing here logs a uid or a per-account count that could be joined to an
 * account: the single log line of each trigger carries a document count only.
 */
import type {
  DocumentReference,
  DocumentSnapshot,
  Firestore,
} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { onDocumentWritten } from "firebase-functions/v2/firestore";

import { kstDateKeyCompact } from "./shared/kstDate";

export const RECOMMENDATION_EXCLUSIONS_COLLECTION = "recommendationExclusions";

const FEED_UID = /^[A-Za-z0-9_-]{1,200}$/;
const FEED_DATE_KEY = /^[0-9]{8}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Attempts per document when a concurrent writer wins the precondition. */
const REWRITE_ATTEMPTS = 4;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isFeedUid(value: unknown): value is string {
  return typeof value === "string" && FEED_UID.test(value);
}

/**
 * Whether an exclusion document excludes its pair. The same rule as the batch
 * (`_is_active_exclusion`, seolleyeon_recommendation_privacy.py) and the paid
 * refresh (`isExclusionActive`, recommendationRefresh.ts): `active: true`, or
 * the legacy shape where any member switched the avoidance on.
 */
export function isActiveRecommendationExclusion(
  data: Record<string, unknown> | null | undefined
): boolean {
  if (!data) return false;
  if (data.active === true) return true;
  const enabledBy = data.enabledBy;
  return (
    isRecord(enabledBy) &&
    Object.values(enabledBy).some((value) => value === true)
  );
}

/** `items` without the entries whose uid is in `excluded`. */
export function withoutExcludedItems(
  items: unknown,
  excluded: ReadonlySet<string>
): { kept: unknown[]; removed: number } | null {
  if (!Array.isArray(items)) return null;
  const kept = items.filter(
    (item) =>
      !(
        isRecord(item) &&
        typeof item.uid === "string" &&
        excluded.has(item.uid.trim())
      )
  );
  return { kept, removed: items.length - kept.length };
}

/**
 * The paid-refresh record keeps the three purchased accounts as two parallel
 * arrays (uid, rank). Both lose the same positions.
 */
export function withoutExcludedRefreshCandidates(
  data: Record<string, unknown>,
  excluded: ReadonlySet<string>
): { displayCandidateUids: unknown[]; displayCandidateRanks?: unknown[] } | null {
  const uids = data.displayCandidateUids;
  if (!Array.isArray(uids)) return null;
  const keep = uids.map(
    (uid) => !(typeof uid === "string" && excluded.has(uid.trim()))
  );
  if (keep.every(Boolean)) return null;
  const ranks = data.displayCandidateRanks;
  return {
    displayCandidateUids: uids.filter((_uid, index) => keep[index]),
    ...(Array.isArray(ranks) && ranks.length === uids.length
      ? { displayCandidateRanks: ranks.filter((_rank, index) => keep[index]) }
      : {}),
  };
}

/** Target ids of the viewer's ACTIVE exclusions (server read; Admin SDK). */
export async function loadActiveExcludedTargetUids(
  db: Firestore,
  viewerUid: string
): Promise<Set<string>> {
  const snapshot = await db
    .collection(RECOMMENDATION_EXCLUSIONS_COLLECTION)
    .doc(viewerUid)
    .collection("targets")
    .get();
  const excluded = new Set<string>();
  for (const doc of snapshot.docs) {
    if (
      isActiveRecommendationExclusion(doc.data() as Record<string, unknown>)
    ) {
      excluded.add(doc.id);
    }
  }
  return excluded;
}

/**
 * Of `uids`, those the viewer must not be shown now: an active exclusion or a
 * block edge of the viewer. For the answer of a callable that returns stored
 * uids (the replay of a paid refresh).
 */
export async function filterUidsVisibleToViewer(
  db: Firestore,
  viewerUid: string,
  uids: readonly string[]
): Promise<string[]> {
  const candidates = uids.filter(isFeedUid);
  if (candidates.length === 0) return [];
  const exclusions = db
    .collection(RECOMMENDATION_EXCLUSIONS_COLLECTION)
    .doc(viewerUid)
    .collection("targets");
  const blocks = db.collection("blocks").doc(viewerUid).collection("targets");
  const snapshots = await db.getAll(
    ...candidates.map((uid) => exclusions.doc(uid)),
    ...candidates.map((uid) => blocks.doc(uid))
  );
  return candidates.filter((_uid, index) => {
    const exclusion = snapshots[index];
    const block = snapshots[candidates.length + index];
    return !(
      block.exists ||
      (exclusion.exists &&
        isActiveRecommendationExclusion(
          exclusion.data() as Record<string, unknown>
        ))
    );
  });
}

/** TEST-ONLY: runs between the read and the conditional write. */
export type FeedRewriteHooks = {
  beforeWrite?: (ref: DocumentReference, attempt: number) => Promise<void>;
};

/** Precondition failure of a conditional update (gRPC FAILED_PRECONDITION). */
function isLostPrecondition(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 9 || code === "failed-precondition";
}

/**
 * Rewrites one document through `change` until the write is based on the
 * version that was read. A document rewritten in between (the daily batch) is
 * read again, never skipped: the batch may have written it from a policy
 * snapshot older than the exclusion.
 */
async function rewriteDocument(
  ref: DocumentReference,
  change: (data: Record<string, unknown>) => Record<string, unknown> | null,
  first?: DocumentSnapshot,
  hooks?: FeedRewriteHooks
): Promise<boolean> {
  let snapshot = first ?? (await ref.get());
  for (let attempt = 0; attempt < REWRITE_ATTEMPTS; attempt++) {
    if (!snapshot.exists) return false;
    const update = change((snapshot.data() ?? {}) as Record<string, unknown>);
    if (update === null) return false;
    try {
      if (hooks?.beforeWrite) await hooks.beforeWrite(ref, attempt);
      await ref.update(update, { lastUpdateTime: snapshot.updateTime });
      return true;
    } catch (error) {
      if (!isLostPrecondition(error)) throw error;
      snapshot = await ref.get();
    }
  }
  // Still losing after several rounds: fail the caller so that a callable
  // reports failure and a trigger is retried, instead of leaving the pair in.
  throw new Error("recommendation_feed_rewrite_contended");
}

function itemsChange(excluded: ReadonlySet<string>) {
  return (data: Record<string, unknown>) => {
    const result = withoutExcludedItems(data.items, excluded);
    return result === null || result.removed === 0
      ? null
      : { items: result.kept };
  };
}

function feedDateKeys(now: Date): string[] {
  // Today and yesterday (KST): the two days a client reads.
  return [
    kstDateKeyCompact(now),
    kstDateKeyCompact(new Date(now.getTime() - DAY_MS)),
  ];
}

/**
 * Removes `targetUids` from everything the viewer's client can read of its
 * feed (today and yesterday). Returns the number of documents changed.
 */
export async function removeTargetsFromViewerFeed(
  db: Firestore,
  viewerUid: string,
  targetUids: Iterable<string>,
  now: Date = new Date(),
  hooks?: FeedRewriteHooks
): Promise<number> {
  const excluded = new Set([...targetUids].filter(isFeedUid));
  excluded.delete(viewerUid);
  if (!isFeedUid(viewerUid) || excluded.size === 0) return 0;
  let changed = 0;
  for (const dateKey of feedDateKeys(now)) {
    const sources = await db
      .collection("modelRecs")
      .doc(viewerUid)
      .collection("daily")
      .doc(dateKey)
      .collection("sources")
      .get();
    for (const doc of sources.docs) {
      if (await rewriteDocument(doc.ref, itemsChange(excluded), doc, hooks)) {
        changed++;
      }
    }
    const daily = db
      .collection("dailyRecs")
      .doc(viewerUid)
      .collection("days")
      .doc(dateKey);
    if (await rewriteDocument(daily, itemsChange(excluded), undefined, hooks)) {
      changed++;
    }
    const refresh = db
      .collection("users")
      .doc(viewerUid)
      .collection("recommendationRefreshes")
      .doc(dateKey);
    if (
      await rewriteDocument(
        refresh,
        (data) => withoutExcludedRefreshCandidates(data, excluded),
        undefined,
        hooks
      )
    ) {
      changed++;
    }
  }
  return changed;
}

/** Both directions of every pair. Pairs are `[uid, uid]`. */
export async function removeExcludedPairsFromFeeds(
  db: Firestore,
  pairs: readonly (readonly [string, string])[],
  now: Date = new Date()
): Promise<number> {
  const byViewer = new Map<string, Set<string>>();
  for (const [left, right] of pairs) {
    if (!isFeedUid(left) || !isFeedUid(right) || left === right) continue;
    byViewer.set(left, (byViewer.get(left) ?? new Set()).add(right));
    byViewer.set(right, (byViewer.get(right) ?? new Set()).add(left));
  }
  let changed = 0;
  for (const [viewerUid, targets] of byViewer) {
    changed += await removeTargetsFromViewerFeed(db, viewerUid, targets, now);
  }
  return changed;
}

/**
 * Filters ONE feed document against the viewer's current exclusions. For the
 * trigger on feed documents; safe to run on every write (it writes only when
 * an excluded account is in the document, so its own write ends the loop).
 */
export async function applyExclusionsToFeedDocument(
  db: Firestore,
  viewerUid: string,
  ref: DocumentReference
): Promise<boolean> {
  if (!isFeedUid(viewerUid)) return false;
  const snapshot = await ref.get();
  if (!snapshot.exists) return false;
  const items = snapshot.get("items");
  if (!Array.isArray(items) || items.length === 0) return false;
  const excluded = await loadActiveExcludedTargetUids(db, viewerUid);
  if (excluded.size === 0) return false;
  return rewriteDocument(ref, itemsChange(excluded), snapshot);
}

/**
 * Every exclusion edge, whoever wrote it (the one-time Kakao snapshot, the
 * avoidance toggle, the legacy sync): once it is active, the pair leaves the
 * feed documents of both members.
 */
export function createRecommendationExclusionEdgeTrigger(db: Firestore) {
  return onDocumentWritten(
    {
      document: `${RECOMMENDATION_EXCLUSIONS_COLLECTION}/{viewerUid}/targets/{targetUid}`,
      // A lost event would leave the pair visible until the next batch; the
      // removal is idempotent, so a retry is safe.
      retry: true,
    },
    async (event) => {
      const viewerUid = String(event.params.viewerUid ?? "");
      const targetUid = String(event.params.targetUid ?? "");
      if (!isFeedUid(viewerUid) || !isFeedUid(targetUid)) return;
      const after = event.data?.after;
      if (
        !after?.exists ||
        !isActiveRecommendationExclusion(
          after.data() as Record<string, unknown>
        )
      ) {
        return; // removed or switched off: the next batch may list the pair again
      }
      const changedDocuments = await removeExcludedPairsFromFeeds(db, [
        [viewerUid, targetUid],
      ]);
      logger.info("recommendation exclusion applied to feed documents", {
        changedDocuments,
      });
    }
  );
}

function feedDocumentTrigger(
  db: Firestore,
  document: string,
  refOf: (viewerUid: string, params: Record<string, string>) => DocumentReference
) {
  return onDocumentWritten({ document, retry: true }, async (event) => {
    const params = event.params as Record<string, string>;
    const viewerUid = String(params.userId ?? "");
    const dateKey = String(params.dateKey ?? "");
    if (!isFeedUid(viewerUid) || !FEED_DATE_KEY.test(dateKey)) return;
    if (!event.data?.after?.exists) return;
    const changed = await applyExclusionsToFeedDocument(
      db,
      viewerUid,
      refOf(viewerUid, params)
    );
    if (changed) {
      logger.info("recommendation feed document filtered after write", {
        changedDocuments: 1,
      });
    }
  });
}

/** `modelRecs/{userId}/daily/{dateKey}/sources/{algo}` */
export function createModelRecSourceExclusionTrigger(db: Firestore) {
  return feedDocumentTrigger(
    db,
    "modelRecs/{userId}/daily/{dateKey}/sources/{algo}",
    (viewerUid, params) =>
      db
        .collection("modelRecs")
        .doc(viewerUid)
        .collection("daily")
        .doc(String(params.dateKey))
        .collection("sources")
        .doc(String(params.algo))
  );
}

/** `dailyRecs/{userId}/days/{dateKey}` */
export function createDailyRecExclusionTrigger(db: Firestore) {
  return feedDocumentTrigger(
    db,
    "dailyRecs/{userId}/days/{dateKey}",
    (viewerUid, params) =>
      db
        .collection("dailyRecs")
        .doc(viewerUid)
        .collection("days")
        .doc(String(params.dateKey))
  );
}
