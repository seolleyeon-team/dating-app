/**
 * 3:3 meeting icebreaker — recovery of lost prompt schedules
 * (body of meetingIcebreakerReconcileTick).
 *
 * RES-09: the tick used to read ONE fixed window — the `reconcileBatchLimit`
 * (200) active participants with the oldest `nextPromptAt` — and handle it one
 * row at a time on the default 60 s timeout. A row that never changes state
 * keeps its place at the front of that window forever:
 *   - a document readPromptParticipantDoc cannot parse (no sessionId /
 *     meetingId / meetingType) was skipped before any write,
 *   - a document whose `sessionId` field differs from the session it is
 *     stored under was looked up at the wrong path and skipped,
 *   - an opted-out participant that is still `isActive` was refused by
 *     reschedulePrompt and left as it was.
 * 200 of those starved every valid participant behind them.
 *
 * Now
 *   - the run pages through the whole overdue set (same query, so the same
 *     `(isActive, nextPromptAt)` collection-group index serves it) until it
 *     ends or a work / time budget is spent; a row that fails is walked past,
 *     counted and met again by the next tick,
 *   - rows are addressed by where they ARE (document path), not by what
 *     their fields claim,
 *   - the three stuck shapes are taken out of the window with a recorded
 *     reason: malformed rows are quarantined (`reconcileQuarantineReason`),
 *     an opted-out active row is brought to the regular opted-out state, from
 *     which opting back in resumes as usual. No row that a prompt could be
 *     sent for is ever stopped here,
 *   - rows are handled with bounded parallelism, and a row another run has
 *     already re-scheduled is left alone (overlapping runs do not stack
 *     tasks).
 *
 * No checkpoint is stored between ticks: every handled row leaves the query
 * (re-scheduled -> `nextPromptAt` is now; stopped / quarantined -> not
 * active), so the next tick's first page is new work plus the rows that
 * failed, which is exactly the retry that is wanted.
 */
import {
  FieldValue,
  Timestamp,
  type DocumentReference,
  type Query,
  type QueryDocumentSnapshot,
} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";

import { runWithConcurrency } from "../shared/boundedConcurrency";
import { computeExpiresAtMs, type MeetingIcebreakerPolicy } from "./policy";
import { reschedulePrompt, stopMeetingIcebreakerPrompts } from "./session";
import { db, readPromptParticipantDoc } from "./store";
import { MEETING_ICEBREAKER_COLLECTIONS } from "./types";

export type ReconcileQuarantineReason = "unparseable" | "session_id_mismatch";

export type MeetingIcebreakerReconcileSummary = {
  /** Overdue rows read. */
  scanned: number;
  rescheduled: number;
  /** Stopped because the maximum duration has passed. */
  expired: number;
  /** Malformed rows taken out of the schedule with a recorded reason. */
  quarantined: number;
  /** Opted-out rows that were still active, brought to the opted-out state. */
  optOutNormalized: number;
  /** Rows that needed nothing (already handled by another run, not ours). */
  skipped: number;
  /** Rows whose handling threw; the next tick meets them again. */
  failed: number;
  pages: number;
  /** true when the run reached the end of the overdue set. */
  exhausted: boolean;
  durationMs: number;
};

export type MeetingIcebreakerReconcileOptions = {
  nowMs: number;
  policy: MeetingIcebreakerPolicy;
  /** Rows per query; defaults to policy.reconcileBatchLimit. */
  pageSize?: number;
  /** Upper bound of rows read per run. */
  maxDocs?: number;
  concurrency?: number;
  timeBudgetMs?: number;
  /** Wall clock for the time budget (injectable for tests). */
  clock?: () => number;
  /** Test seams; production uses the session.ts implementations. */
  reschedule?: typeof reschedulePrompt;
  stop?: typeof stopMeetingIcebreakerPrompts;
};

const DEFAULT_MAX_DOCS = 2000;
const DEFAULT_CONCURRENCY = 8;
const DEFAULT_TIME_BUDGET_MS = 200_000;

/** The session a participant document is stored under, or null if it is not one of ours. */
function sessionIdFromPath(ref: DocumentReference): string | null {
  const session = ref.parent.parent;
  if (!session || session.parent.id !== MEETING_ICEBREAKER_COLLECTIONS.sessions) {
    return null;
  }
  return session.id;
}

function quarantineReasonFor(
  pathSessionId: string,
  uid: string,
  data: unknown
): ReconcileQuarantineReason | null {
  const parsed = readPromptParticipantDoc(uid, data);
  if (parsed == null) return "unparseable";
  if (parsed.sessionId !== pathSessionId) return "session_id_mismatch";
  return null;
}

/**
 * Takes a malformed row out of the schedule. Re-checked on a fresh read: a
 * row that is no longer active, or no longer malformed, is left untouched.
 * Nothing else is rewritten (no stop reason is invented for it).
 */
export async function quarantineMalformedPromptParticipant(
  ref: DocumentReference
): Promise<ReconcileQuarantineReason | null> {
  const pathSessionId = sessionIdFromPath(ref);
  if (pathSessionId == null) return null;
  return db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || snap.get("isActive") !== true) return null;
    const reason = quarantineReasonFor(pathSessionId, ref.id, snap.data());
    if (reason == null) return null;
    tx.set(
      ref,
      {
        isActive: false,
        nextPromptAt: null,
        taskToken: null,
        reconcileQuarantineReason: reason,
        reconcileQuarantinedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return reason;
  });
}

/**
 * An opted-out participant must not be active. Brings such a row to the state
 * the opt-out path itself writes (stopped, reason "opted_out" unless an
 * earlier reason exists), so that opting back in resumes as usual. Re-checked
 * on a fresh read: a participant who opted back in meanwhile is not touched.
 */
export async function normalizeOptedOutActivePromptParticipant(
  ref: DocumentReference
): Promise<boolean> {
  return db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return false;
    const existing = readPromptParticipantDoc(ref.id, snap.data());
    if (existing == null || !existing.isActive || !existing.optedOut) return false;
    const patch: Record<string, unknown> = {
      isActive: false,
      nextPromptAt: null,
      taskToken: null,
      scheduleVersion: existing.scheduleVersion + 1,
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (existing.stopReason == null) {
      patch.stopReason = "opted_out";
      patch.endedAt = FieldValue.serverTimestamp();
    }
    tx.set(ref, patch, { merge: true });
    return true;
  });
}

export async function reconcileOverdueMeetingIcebreakerPrompts(
  options: MeetingIcebreakerReconcileOptions
): Promise<MeetingIcebreakerReconcileSummary> {
  const { nowMs, policy } = options;
  const clock = options.clock ?? (() => Date.now());
  const startedAt = clock();
  const pageSize = Math.max(1, options.pageSize ?? policy.reconcileBatchLimit);
  const maxDocs = Math.max(1, options.maxDocs ?? DEFAULT_MAX_DOCS);
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
  const timeBudgetMs = options.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS;
  const outOfTime = () => clock() - startedAt >= timeBudgetMs;
  const reschedule = options.reschedule ?? reschedulePrompt;
  const stop = options.stop ?? stopMeetingIcebreakerPrompts;
  const cutoffMs = nowMs - policy.reconcileGraceMinutes * 60 * 1000;
  const cutoff = Timestamp.fromMillis(cutoffMs);

  const summary: MeetingIcebreakerReconcileSummary = {
    scanned: 0,
    rescheduled: 0,
    expired: 0,
    quarantined: 0,
    optOutNormalized: 0,
    skipped: 0,
    failed: 0,
    pages: 0,
    exhausted: false,
    durationMs: 0,
  };

  const handleRow = async (doc: QueryDocumentSnapshot): Promise<void> => {
    const uid = doc.id;
    const sessionId = sessionIdFromPath(doc.ref);
    if (sessionId == null) {
      // A `promptParticipants` subcollection of something else: not ours.
      summary.skipped += 1;
      return;
    }
    const problem = quarantineReasonFor(sessionId, uid, doc.data());
    if (problem != null) {
      const reason = await quarantineMalformedPromptParticipant(doc.ref);
      if (reason == null) {
        summary.skipped += 1;
        return;
      }
      summary.quarantined += 1;
      logger.warn("meetingIcebreaker reconcile quarantined a malformed participant", {
        sessionId,
        reason,
      });
      return;
    }

    const participant = readPromptParticipantDoc(uid, doc.data());
    if (participant == null || !participant.isActive) {
      summary.skipped += 1;
      return;
    }

    const expiresAtMs =
      participant.expiresAtMs ??
      computeExpiresAtMs(participant.startedAtMs ?? nowMs, policy);
    if (nowMs >= expiresAtMs) {
      await stop({ sessionId, uid, reason: "max_duration_reached" });
      summary.expired += 1;
      return;
    }

    if (participant.optedOut) {
      if (await normalizeOptedOutActivePromptParticipant(doc.ref)) {
        summary.optOutNormalized += 1;
      } else {
        summary.skipped += 1;
      }
      return;
    }

    // The schedule was lost: create a task that runs now. The dispatch side
    // sends one prompt only, however late it is.
    const ok = await reschedule({
      sessionId,
      uid,
      nextPromptAtMs: nowMs,
      policy,
      nowMs,
      onlyIfNextPromptAtOrBeforeMs: cutoffMs,
    });
    if (ok) summary.rescheduled += 1;
    else summary.skipped += 1;
  };

  let cursor: QueryDocumentSnapshot | null = null;
  for (;;) {
    if (outOfTime()) break;
    let query: Query = db()
      .collectionGroup(MEETING_ICEBREAKER_COLLECTIONS.promptParticipants)
      .where("isActive", "==", true)
      .where("nextPromptAt", "<=", cutoff)
      .orderBy("nextPromptAt", "asc")
      .limit(pageSize);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    if (page.empty) {
      summary.exhausted = true;
      break;
    }
    summary.pages += 1;

    const started = await runWithConcurrency(
      page.docs,
      concurrency,
      async (doc) => {
        try {
          await handleRow(doc);
        } catch (error) {
          summary.failed += 1;
          logger.error("meetingIcebreaker reconcile item failed", {
            sessionId: sessionIdFromPath(doc.ref),
            error,
          });
        }
      },
      outOfTime
    );
    summary.scanned += started;
    if (started < page.size) break;

    cursor = page.docs[page.docs.length - 1];
    if (page.size < pageSize) {
      summary.exhausted = true;
      break;
    }
    if (summary.scanned >= maxDocs) break;
  }

  summary.durationMs = clock() - startedAt;
  return summary;
}
