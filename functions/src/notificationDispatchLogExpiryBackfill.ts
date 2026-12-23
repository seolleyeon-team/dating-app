/**
 * OWNER-Q-09 (a) — `notificationDispatchLog` records written before the
 * `expireAt` field existed.
 *
 * sendPushOnce writes `expireAt = creation + 90 days` on every new record
 * (shared/notify.ts). A Firestore TTL policy on that field never deletes a
 * record that has no such field, so the records of earlier builds would stay
 * for ever. This module counts them and — only when asked — gives each one
 * the expiry it would have had: `createdAt + 90 days` (the record's OWN
 * creation time; a record without `createdAt` counts from the run).
 *
 * What it never does: delete a record, change a record that already has a
 * Timestamp `expireAt`, shorten the period, or touch any field other than
 * `expireAt`. Deletion is the TTL policy's job; a record whose back-filled
 * expiry is already in the past is removed by the policy after the apply
 * (reported as `expiresOnApply` before anything is written).
 *
 * Reading: the whole collection in id order, two fields per record
 * (`createdAt`, `expireAt`), paged and budgeted. No uid, key or id leaves
 * this module: the result is counts and one calendar day.
 */
import {
  FieldPath,
  Timestamp,
  type Firestore,
  type Query,
  type QueryDocumentSnapshot,
} from "firebase-admin/firestore";

import {
  NOTIFICATION_DISPATCH_LOG_COLLECTION,
  NOTIFICATION_DISPATCH_LOG_RETENTION_MS,
} from "./shared/notify";

const PAGE_SIZE = 400;
const DEFAULT_BUDGET_MS = 8 * 60 * 1000;

export type DispatchLogExpiryReport = {
  /** Records read. */
  scanned: number;
  /** Records that already carry a Timestamp `expireAt`. */
  withExpireAt: number;
  /** Records without a usable `expireAt`: the back-fill candidates. */
  withoutExpireAt: number;
  /** Candidates without a Timestamp `createdAt` (their expiry counts from the run). */
  withoutCreatedAt: number;
  /** Candidates whose `createdAt + 90 days` is already past: the TTL policy removes them after the apply. */
  expiresOnApply: number;
  /**
   * Records whose `expireAt` is more than three days past and that still
   * exist. With an ACTIVE TTL policy this must be 0 (Firestore removes
   * expired documents within about a day, 72 h at the outside); a non-zero
   * value means the policy is missing, still being built, or lagging.
   */
  overdueStillPresent: number;
  /** UTC calendar day of the earliest `expireAt` in the collection, or null. */
  earliestExpireAtDay: string | null;
  /** Records given an `expireAt` by this run (0 in a dry run). */
  updated: number;
  /** False when the time budget ended first: run it again (idempotent). */
  complete: boolean;
};

export const DISPATCH_LOG_TTL_GRACE_MS = 72 * 60 * 60 * 1000;

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The expiry a record without the field gets: its own creation + the retention. */
export function backfilledExpireAtMs(createdAt: unknown, nowMs: number): number {
  const base = createdAt instanceof Timestamp ? createdAt.toMillis() : nowMs;
  return base + NOTIFICATION_DISPATCH_LOG_RETENTION_MS;
}

export async function backfillNotificationDispatchLogExpiry(
  firestore: Firestore,
  options: {
    apply?: boolean;
    /** Apply only: refuse unless exactly this many candidates are found (counted in a first, read-only pass). */
    expect?: number | null;
    budgetMs?: number;
    pageSize?: number;
    now?: () => number;
  } = {}
): Promise<DispatchLogExpiryReport> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const deadline = startedAt + (options.budgetMs ?? DEFAULT_BUDGET_MS);
  const pageSize = Math.max(1, Math.floor(options.pageSize ?? PAGE_SIZE));
  const log = firestore.collection(NOTIFICATION_DISPATCH_LOG_COLLECTION);

  const scan = async (write: boolean): Promise<DispatchLogExpiryReport> => {
    const report: DispatchLogExpiryReport = {
      scanned: 0,
      withExpireAt: 0,
      withoutExpireAt: 0,
      withoutCreatedAt: 0,
      expiresOnApply: 0,
      overdueStillPresent: 0,
      earliestExpireAtDay: null,
      updated: 0,
      complete: true,
    };
    let earliest: number | null = null;
    let cursor: QueryDocumentSnapshot | null = null;
    for (;;) {
      if (now() >= deadline) {
        report.complete = false;
        break;
      }
      let query: Query = log
        .orderBy(FieldPath.documentId())
        .select("createdAt", "expireAt")
        .limit(pageSize);
      if (cursor) query = query.startAfter(cursor);
      const page = await query.get();
      if (page.empty) break;
      const candidates: QueryDocumentSnapshot[] = [];
      for (const doc of page.docs) {
        report.scanned += 1;
        const expireAt = doc.get("expireAt");
        if (expireAt instanceof Timestamp) {
          report.withExpireAt += 1;
          const ms = expireAt.toMillis();
          if (earliest === null || ms < earliest) earliest = ms;
          if (ms + DISPATCH_LOG_TTL_GRACE_MS < startedAt) report.overdueStillPresent += 1;
          continue;
        }
        report.withoutExpireAt += 1;
        const createdAt = doc.get("createdAt");
        if (!(createdAt instanceof Timestamp)) report.withoutCreatedAt += 1;
        if (backfilledExpireAtMs(createdAt, startedAt) <= startedAt) report.expiresOnApply += 1;
        candidates.push(doc);
      }
      if (write && candidates.length > 0) {
        const batch = firestore.batch();
        for (const doc of candidates) {
          // The precondition makes a concurrent change of the record (the
          // account deletion moving or editing it) fail this batch instead
          // of being overwritten; the next run handles what is left.
          batch.update(
            doc.ref,
            {
              expireAt: Timestamp.fromMillis(
                backfilledExpireAtMs(doc.get("createdAt"), startedAt)
              ),
            },
            { lastUpdateTime: doc.updateTime }
          );
        }
        await batch.commit();
        report.updated += candidates.length;
      }
      cursor = page.docs[page.docs.length - 1];
      if (page.docs.length < pageSize) break;
    }
    report.earliestExpireAtDay = earliest === null ? null : utcDay(earliest);
    return report;
  };

  if (options.apply !== true) return scan(false);

  if (options.expect != null) {
    const before = await scan(false);
    if (!before.complete) {
      throw new Error("dispatch_log_expiry_backfill_count_incomplete");
    }
    if (before.withoutExpireAt !== options.expect) {
      throw new Error("dispatch_log_expiry_backfill_expectation_mismatch");
    }
  }
  return scan(true);
}
