/**
 * FND-AUTHX-7 — the residue of a sign-in mail request.
 *
 * `sendPrimaryStudentEmailLink` (primaryEmailAuth.ts) writes two server-only
 * documents per request, both derived from the mailbox:
 *
 *   studentVerificationEmailRequests/{id}    the idempotency reservation of one
 *                                            request id; carries a hash of the
 *                                            mailbox, the token id and, while a
 *                                            delivery is unfinished, the link.
 *                                            Stamped with `purgeAt`.
 *   studentVerificationEmailRateLimits/{id}  the per-mailbox rate windows
 *                                            (one minute, one day).
 *
 * Nothing ever deleted either of them: `purgeAt` was written and never read,
 * so every mailbox that once asked for a link - registered or not, withdrawn
 * or not - stayed in the database.
 *
 * This purge removes a reservation once its own `purgeAt` has passed (the
 * period the writer already chose; no new period is introduced here) and a
 * rate document once both of its windows have ended, i.e. as soon as deleting
 * it cannot change the next decision. A document that a concurrent request
 * renewed between the read and the delete is left alone (update-time
 * precondition).
 *
 * Counts only in the result and the log line: never an id, a hash or a
 * mailbox.
 */
import { Timestamp, type Firestore } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";

import { runWithConcurrency } from "./shared/boundedConcurrency";
import {
  STUDENT_VERIFICATION_DAY_WINDOW_MS,
  STUDENT_VERIFICATION_MINUTE_WINDOW_MS,
} from "./studentVerificationEmail";

export const PRIMARY_AUTH_REQUESTS_COLLECTION = "studentVerificationEmailRequests";
export const PRIMARY_AUTH_RATE_LIMITS_COLLECTION =
  "studentVerificationEmailRateLimits";

const DEFAULT_PAGE_SIZE = 300;
const DEFAULT_MAX_DOCS = 20_000;
const DELETE_CONCURRENCY = 20;

export type PrimaryAuthRequestPurgeResult = {
  requestsDeleted: number;
  rateLimitsDeleted: number;
  /** Read as expired but renewed (or already gone) before the delete. */
  skipped: number;
  /** False when the work budget ended the run; the next run continues. */
  exhausted: boolean;
};

function millisOf(value: unknown): number | null {
  if (value instanceof Date) return value.getTime();
  if (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { toMillis?: unknown }).toMillis === "function"
  ) {
    const millis = (value as { toMillis: () => unknown }).toMillis();
    return typeof millis === "number" && Number.isFinite(millis) ? millis : null;
  }
  return null;
}

/** A reservation may go once the `purgeAt` its writer stamped has passed. */
export function isPrimaryAuthRequestPurgeable(
  data: Record<string, unknown> | undefined,
  nowMs: number
): boolean {
  const purgeAtMs = millisOf(data?.purgeAt);
  return purgeAtMs !== null && purgeAtMs <= nowMs;
}

/**
 * A rate document may go once neither window can still count against a
 * request: `decideStudentVerificationRateLimit` then treats the stored state
 * exactly like a missing document. A malformed window is NOT expired.
 */
export function isPrimaryAuthRateLimitExpired(
  data: Record<string, unknown> | undefined,
  nowMs: number
): boolean {
  const dayStartedAtMs = millisOf(data?.dayWindowStartedAt);
  const minuteStartedAtMs = millisOf(data?.minuteWindowStartedAt);
  if (dayStartedAtMs === null || minuteStartedAtMs === null) return false;
  return (
    nowMs - dayStartedAtMs >= STUDENT_VERIFICATION_DAY_WINDOW_MS &&
    nowMs - minuteStartedAtMs >= STUDENT_VERIFICATION_MINUTE_WINDOW_MS
  );
}

type PurgePass = {
  collection: string;
  /** The timestamp field the expiry is ordered by. */
  field: string;
  /** Documents whose `field` is at or before this are candidates. */
  cutoffMs: number;
  isExpired: (data: Record<string, unknown> | undefined) => boolean;
};

export async function purgeExpiredPrimaryAuthRequests(
  db: Firestore,
  options: {
    now?: Date;
    pageSize?: number;
    maxDocs?: number;
    /** Test seam: runs after a page of `collection` is read, before its deletes. */
    beforeDelete?: (collection: string) => Promise<void>;
  } = {}
): Promise<PrimaryAuthRequestPurgeResult> {
  const nowMs = (options.now ?? new Date()).getTime();
  const pageSize = Math.max(1, options.pageSize ?? DEFAULT_PAGE_SIZE);
  const maxDocs = Math.max(1, options.maxDocs ?? DEFAULT_MAX_DOCS);
  const result: PrimaryAuthRequestPurgeResult = {
    requestsDeleted: 0,
    rateLimitsDeleted: 0,
    skipped: 0,
    exhausted: true,
  };
  let handled = 0;

  const run = async (pass: PurgePass): Promise<number> => {
    let deleted = 0;
    let cursor: FirebaseFirestore.QueryDocumentSnapshot | null = null;
    for (;;) {
      if (handled >= maxDocs) {
        result.exhausted = false;
        break;
      }
      let query = db
        .collection(pass.collection)
        .where(pass.field, "<=", Timestamp.fromMillis(pass.cutoffMs))
        .orderBy(pass.field)
        .limit(Math.min(pageSize, maxDocs - handled));
      // The cursor moves past documents that were kept, so a page of kept
      // documents can never be read twice in one run.
      if (cursor) query = query.startAfter(cursor);
      const page = await query.get();
      if (page.empty) break;
      cursor = page.docs[page.docs.length - 1];
      handled += page.size;
      await options.beforeDelete?.(pass.collection);
      await runWithConcurrency(page.docs, DELETE_CONCURRENCY, async (doc) => {
        if (!pass.isExpired(doc.data() as Record<string, unknown>)) {
          result.skipped += 1;
          return;
        }
        try {
          // Refused when the document was written again after this read.
          await doc.ref.delete({ lastUpdateTime: doc.updateTime });
          deleted += 1;
        } catch {
          result.skipped += 1;
        }
      });
      if (page.size < pageSize) break;
    }
    return deleted;
  };

  result.requestsDeleted = await run({
    collection: PRIMARY_AUTH_REQUESTS_COLLECTION,
    field: "purgeAt",
    cutoffMs: nowMs,
    isExpired: (data) => isPrimaryAuthRequestPurgeable(data, nowMs),
  });
  result.rateLimitsDeleted = await run({
    collection: PRIMARY_AUTH_RATE_LIMITS_COLLECTION,
    field: "dayWindowStartedAt",
    cutoffMs: nowMs - STUDENT_VERIFICATION_DAY_WINDOW_MS,
    isExpired: (data) => isPrimaryAuthRateLimitExpired(data, nowMs),
  });
  return result;
}

/**
 * One step of the nightly token purge schedule (emailLinkTokenPurge.ts). It is
 * not a function of its own on purpose: a second schedule would add a Cloud
 * Scheduler job and a service for a few deletes a night.
 */
export async function runPrimaryAuthRequestPurgeStep(db: Firestore): Promise<void> {
  const result = await purgeExpiredPrimaryAuthRequests(db);
  logger.info("purgeExpiredPrimaryAuthRequests completed", result);
}
