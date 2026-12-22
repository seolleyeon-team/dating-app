/**
 * AUD-04 — attendance deadline of a 3:3 season meeting: no-show INPUTS and
 * the end of "in progress".
 *
 * Owner decision (2026-12-22). A no-show is never self-declared and never an
 * automatic sanction. After the attendance deadline two independent facts are
 * recorded as inputs of a later no-show procedure:
 *
 *   no_valid_safety_stamp   the participant has no server-recorded arrival
 *                           stamp for the meeting's active schedule (written
 *                           here, once, by the deadline closure);
 *   no_show_report          another participant reported them (written by
 *                           reportSeasonMeetingNoShow in the transaction that
 *                           stores the report).
 *
 * Both live in `eventThreeVsThreeMatches/{id}/noShowInputs/{inputId}`
 * (server-only: the rules' default deny covers the subcollection) with a
 * reason code and the server time. An input is evidence, not a finding:
 * nothing here — and nothing that reads these documents today — sanctions,
 * deducts, refunds, compensates, replaces a participant or cancels a meeting.
 * Compensation and penalty are NOT decided; this module adds none.
 *
 * What the closure does, per meeting, exactly once per active schedule:
 *
 *   - reads the server-observed schedule (the lock, never the request);
 *   - at `start + 65 min` (the last instant an arrival stamp is accepted) plus
 *     a 5-minute settle margin, records one `no_valid_safety_stamp` input for
 *     every participant without a stamp for that schedule whose account still
 *     exists;
 *   - writes `attendance { closedAt, scheduleStartAtMs, deadlineAtMs, outcome,
 *     counts }` on the match and removes `attendanceDueAtMs`.
 *
 * `seasonPhase` is not changed (a `noshow_review` opened by a report stays
 * visible for review), the room is not closed and no member is removed. What
 * changes for the participants: a meeting whose attendance is closed no longer
 * occupies its two teams (teamMeetingRequest.isOccupyingTeamMatch), whatever
 * the head count was — nobody stays bound to a meeting that is over.
 *
 * Existing conditions that are kept as they are (none is added):
 *   - the arrival check-in completes only when EVERY room participant stamped;
 *   - a no-show can be reported from 15 minutes after the start;
 *   - the client may cancel a confirmed promise one hour after its time
 *     (`safety_stamp_timeout`, rules); the schedule lock survives it;
 *   - a promise whose arrival check-in completed is auto-completed 24 hours
 *     later when the goodbye stamps are missing.
 * There is no automatic replacement, no "proceed with five" and no
 * auto-cancel below a head count.
 *
 * Not covered: a match whose teams never confirm a schedule has no deadline
 * (no schedule, no attendance) — see the round's report.
 *
 * The sweep reads `attendanceDueAtMs <= now` ordered by that single field
 * (automatic single-field index), in pages, with a document and time budget.
 * A closed meeting has no such field, so the read set does not grow.
 */
import {
  FieldValue,
  type DocumentReference,
  type Firestore,
  type QueryDocumentSnapshot,
} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { onSchedule } from "firebase-functions/v2/scheduler";

import { isRestrictedAccountData } from "./accountStatePolicy";
import {
  SEASON_ATTENDANCE_DEADLINE_AFTER_START_MS,
  SEASON_ATTENDANCE_DUE_FIELD,
  SEASON_ATTENDANCE_FIELD,
  SEASON_MATCHES,
  SEASON_NO_SHOW_INPUTS,
  SEASON_NO_SHOW_REPORTS,
  SEASON_SCHEDULE_LOCK_DOC,
  SEASON_SERVER_STATE,
  closedAttendanceStartMs,
  evaluateSchedule,
  readScheduleLock,
  resolveSeasonParticipants,
  scopedDocId,
  seasonAttendanceDueAtMs,
} from "./seasonMeetingAuthority";
import { SEASON_MEETING_EVENT_TYPE, seasonMeetingChatRoomId } from "./seasonMeetingChat";
import { reconcileSeasonScheduleLock } from "./seasonMeetingScheduleLock";

export const NO_SHOW_REASON_NO_VALID_STAMP = "no_valid_safety_stamp";
export const NO_SHOW_REASON_REPORT = "no_show_report";

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const REPORT_READ_LIMIT = 60;

export type SeasonAttendanceOutcome = "all_present" | "partial" | "none";

/** Deterministic id of the stamp input of (meeting, participant, schedule). */
export function noValidStampInputId(meetingId: string, uid: string, scheduleStartAtMs: number): string {
  return scopedDocId("st_", ["season_noshow_input_stamp_v1", meetingId, uid, String(scheduleStartAtMs)]);
}

/** Deterministic id of the input that stands for one stored report. */
export function noShowReportInputId(meetingId: string, reportId: string): string {
  return scopedDocId("rp_", ["season_noshow_input_report_v1", meetingId, reportId]);
}

/** The input written next to a no-show report (same transaction). */
export function buildNoShowReportInput(params: {
  meetingId: string;
  reportId: string;
  reporterUid: string;
  accusedUid: string;
  scheduleStartAtMs: number;
  nowMs: number;
}): Record<string, unknown> {
  return {
    meetingId: params.meetingId,
    subjectUid: params.accusedUid,
    reasonCode: NO_SHOW_REASON_REPORT,
    source: "participant_report",
    reportId: params.reportId,
    reporterUid: params.reporterUid,
    scheduleStartAtMs: params.scheduleStartAtMs,
    // An input, not a finding. The later procedure owns every other status.
    status: "recorded",
    evaluatedAtMs: params.nowMs,
    recordedAt: FieldValue.serverTimestamp(),
  };
}

export type AttendanceAccountState = "active" | "restricted" | "missing";

/** Pure: who is present, who gets a stamp input, and the head-count outcome. */
export function decideSeasonAttendance(params: {
  participants: readonly string[];
  checkedIn: ReadonlySet<string>;
  accountStates: Readonly<Record<string, AttendanceAccountState>>;
}): {
  present: string[];
  absent: string[];
  /** Absent participants whose account no longer exists: no input is written. */
  absentWithoutAccount: string[];
  outcome: SeasonAttendanceOutcome;
} {
  const present = params.participants.filter((uid) => params.checkedIn.has(uid));
  const missing = params.participants.filter((uid) => !params.checkedIn.has(uid));
  const absentWithoutAccount = missing.filter((uid) => params.accountStates[uid] === "missing");
  const absent = missing.filter((uid) => params.accountStates[uid] !== "missing");
  const outcome: SeasonAttendanceOutcome =
    present.length === params.participants.length && params.participants.length > 0
      ? "all_present"
      : present.length === 0
        ? "none"
        : "partial";
  return { present, absent, absentWithoutAccount, outcome };
}

export type SeasonAttendanceClosure =
  | { status: "closed"; outcome: SeasonAttendanceOutcome; inputsCreated: number; presentCount: number; absentCount: number }
  | { status: "already_closed" }
  | { status: "not_due" }
  | { status: "not_scheduled" }
  /** A confirmed time the server lock has not observed yet: the next run decides. */
  | { status: "schedule_unsettled" }
  | { status: "invalid_record"; reason: string }
  | { status: "missing" };

async function listReportIds(matchRef: DocumentReference): Promise<string[]> {
  const snap = await matchRef.collection(SEASON_NO_SHOW_REPORTS).limit(REPORT_READ_LIMIT).select().get();
  return snap.docs.map((doc) => doc.id);
}

/**
 * Records the attendance of one meeting if its deadline has passed. Idempotent
 * and safe to run concurrently: every decision is taken on documents read in
 * the transaction, the input ids are deterministic and the closure marker is
 * written with the inputs.
 */
export async function closeSeasonMeetingAttendance(
  firestore: Firestore,
  meetingId: string,
  nowMs: number,
): Promise<SeasonAttendanceClosure> {
  if (!SAFE_ID.test(meetingId)) return { status: "invalid_record", reason: "meeting_id" };
  const matchRef = firestore.collection(SEASON_MATCHES).doc(meetingId);
  const lockRef = matchRef.collection(SEASON_SERVER_STATE).doc(SEASON_SCHEDULE_LOCK_DOC);
  const roomRef = firestore.collection("chat_rooms").doc(seasonMeetingChatRoomId(meetingId));
  // A query, so before the transaction; the ids are re-read inside it. A
  // report stored after this list is still an input of its own (its input
  // document is written with it); only this run's summary count misses it.
  const knownReportIds = await listReportIds(matchRef);

  let unsettledPromiseId: string | null = null;
  const result = await firestore.runTransaction<SeasonAttendanceClosure>(async (tx) => {
    unsettledPromiseId = null;
    const [matchSnap, lockSnap] = await tx.getAll(matchRef, lockRef);
    if (!matchSnap.exists) return { status: "missing" };
    const match = (matchSnap.data() ?? {}) as Record<string, unknown>;
    const storedDue = match[SEASON_ATTENDANCE_DUE_FIELD];
    const dropFromQueue = (reason: string): SeasonAttendanceClosure => {
      // A record the closure can never process must not stay at the head of
      // the sweep's queue. Nothing else about the meeting is changed.
      if (storedDue !== undefined) {
        tx.update(matchRef, {
          [SEASON_ATTENDANCE_DUE_FIELD]: FieldValue.delete(),
          attendanceSweepSkipped: { reason, at: FieldValue.serverTimestamp() },
        });
      }
      return { status: "invalid_record", reason };
    };
    if (match.eventType !== SEASON_MEETING_EVENT_TYPE || match.chatRoomId !== roomRef.id) {
      return dropFromQueue("not_a_season_meeting");
    }
    let participants: string[];
    let left: string[];
    try {
      const resolved = resolveSeasonParticipants(match);
      participants = resolved.participantIds;
      left = resolved.leftMemberIds;
    } catch {
      return dropFromQueue("participants_invalid");
    }

    const lock = readScheduleLock(lockSnap.exists ? (lockSnap.data() as Record<string, unknown>) : undefined);
    if (!lock) {
      if (storedDue !== undefined) tx.update(matchRef, { [SEASON_ATTENDANCE_DUE_FIELD]: FieldValue.delete() });
      return { status: "not_scheduled" };
    }
    const startMs = lock.meetupStartAtMs;
    if (closedAttendanceStartMs(match) === startMs) {
      if (storedDue !== undefined) tx.update(matchRef, { [SEASON_ATTENDANCE_DUE_FIELD]: FieldValue.delete() });
      return { status: "already_closed" };
    }
    const dueAtMs = seasonAttendanceDueAtMs(startMs);
    if (nowMs < dueAtMs) {
      if (storedDue !== dueAtMs) tx.update(matchRef, { [SEASON_ATTENDANCE_DUE_FIELD]: dueAtMs });
      return { status: "not_due" };
    }
    if (!SAFE_ID.test(lock.promiseId)) return dropFromQueue("lock_promise_id");

    const promiseRef = roomRef.collection("promises").doc(lock.promiseId);
    const inputs = matchRef.collection(SEASON_NO_SHOW_INPUTS);
    const inputRefs = participants.map((uid) => inputs.doc(noValidStampInputId(meetingId, uid, startMs)));
    const reportRefs = knownReportIds
      .filter((id) => SAFE_ID.test(id))
      .map((id) => matchRef.collection(SEASON_NO_SHOW_REPORTS).doc(id));
    const userRefs = participants.map((uid) => firestore.collection("users").doc(uid));
    // One batched read (AUD-17: no parallel tx.get, no query in a transaction).
    const snaps = await tx.getAll(promiseRef, ...inputRefs, ...userRefs, ...reportRefs);
    const promiseSnap = snaps[0];
    const inputSnaps = snaps.slice(1, 1 + inputRefs.length);
    const userSnaps = snaps.slice(1 + inputRefs.length, 1 + inputRefs.length + userRefs.length);
    const reportSnaps = snaps.slice(1 + inputRefs.length + userRefs.length);

    const promise = promiseSnap.exists ? ((promiseSnap.data() ?? {}) as Record<string, unknown>) : null;
    // The same evidence the no-show report is judged on.
    let schedule = evaluateSchedule({ promiseId: lock.promiseId, promise, lock, lockPromise: promise });
    if (schedule.state === "unobserved") {
      // The promise is confirmed for another time and the lock trigger has
      // not caught up. The lock will move (and the due time with it); the
      // caller nudges it.
      unsettledPromiseId = lock.promiseId;
      return { status: "schedule_unsettled" };
    }
    if (schedule.state !== "observed") {
      // A confirmed promise whose time cannot be read: the schedule the
      // server observed (the lock) is what counts.
      schedule = evaluateSchedule({ promiseId: null, promise: null, lock, lockPromise: promise });
    }
    if (schedule.state !== "observed" || schedule.startMs !== startMs) return dropFromQueue("schedule_invalid");

    const accountStates: Record<string, AttendanceAccountState> = {};
    participants.forEach((uid, index) => {
      const snap = userSnaps[index];
      accountStates[uid] = !snap?.exists
        ? "missing"
        : isRestrictedAccountData((snap.data() ?? {}) as Record<string, unknown>)
          ? "restricted"
          : "active";
    });
    const decision = decideSeasonAttendance({
      participants,
      // A completed check-in means every participant stamped (stamps recorded
      // before `stampedForDateTimeMs` existed carry no per-time list).
      checkedIn: schedule.meetupCompleted ? new Set(participants) : schedule.checkedIn,
      accountStates,
    });
    const deadlineAtMs = startMs + SEASON_ATTENDANCE_DEADLINE_AFTER_START_MS;

    let inputsCreated = 0;
    participants.forEach((uid, index) => {
      if (!decision.absent.includes(uid) || inputSnaps[index]?.exists) return;
      tx.create(inputRefs[index], {
        meetingId,
        subjectUid: uid,
        reasonCode: NO_SHOW_REASON_NO_VALID_STAMP,
        source: "attendance_deadline",
        side: left.includes(uid) ? "left" : "right",
        accountState: accountStates[uid],
        promiseId: lock.promiseId,
        scheduleStartAtMs: startMs,
        deadlineAtMs,
        status: "recorded",
        evaluatedAtMs: nowMs,
        recordedAt: FieldValue.serverTimestamp(),
      });
      inputsCreated += 1;
    });

    const reportCount = reportSnaps.filter(
      (snap) => snap.exists && snap.get("meetupStartAtMs") === startMs,
    ).length;
    tx.update(matchRef, {
      [SEASON_ATTENDANCE_FIELD]: {
        closedAt: FieldValue.serverTimestamp(),
        scheduleStartAtMs: startMs,
        deadlineAtMs,
        promiseId: lock.promiseId,
        outcome: decision.outcome,
        participantCount: participants.length,
        presentCount: decision.present.length,
        absentCount: decision.absent.length + decision.absentWithoutAccount.length,
        absentWithoutAccountCount: decision.absentWithoutAccount.length,
        noShowReportCount: reportCount,
        evaluatedAtMs: nowMs,
        version: 1,
      },
      [SEASON_ATTENDANCE_DUE_FIELD]: FieldValue.delete(),
      attendanceSweepSkipped: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    return {
      status: "closed",
      outcome: decision.outcome,
      inputsCreated,
      presentCount: decision.present.length,
      absentCount: decision.absent.length + decision.absentWithoutAccount.length,
    };
  });
  if (result.status === "schedule_unsettled" && unsettledPromiseId) {
    // Self-healing: if the promise trigger's event was lost, the lock (and
    // with it the due time) would never move and this meeting would stay in
    // the queue. The reconcile is the trigger's own, idempotent function.
    await reconcileSeasonScheduleLock(firestore, roomRef.id, unsettledPromiseId);
  }
  return result;
}

export type SeasonAttendanceSweepSummary = {
  scanned: number;
  closed: number;
  alreadyClosed: number;
  notDue: number;
  skipped: number;
  failed: number;
  pages: number;
  /** true when no due meeting was left unread. */
  exhausted: boolean;
  durationMs: number;
};

const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_MAX_DOCS = 500;
const DEFAULT_TIME_BUDGET_MS = 120_000;

/**
 * One run of the deadline sweep: bounded pages over `attendanceDueAtMs <= now`.
 * A meeting that fails is left in the queue (the next run retries it) and the
 * run moves on, so one bad record never starves the rest.
 */
export async function sweepOverdueSeasonMeetingAttendance(options: {
  firestore: Firestore;
  nowMs?: () => number;
  pageSize?: number;
  maxDocs?: number;
  timeBudgetMs?: number;
  onFailure?: (error: unknown) => void;
}): Promise<SeasonAttendanceSweepSummary> {
  const { firestore } = options;
  const now = options.nowMs ?? (() => Date.now());
  const startedAt = now();
  const pageSize = Math.max(1, options.pageSize ?? DEFAULT_PAGE_SIZE);
  const maxDocs = Math.max(1, options.maxDocs ?? DEFAULT_MAX_DOCS);
  const timeBudgetMs = options.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS;
  const summary: SeasonAttendanceSweepSummary = {
    scanned: 0, closed: 0, alreadyClosed: 0, notDue: 0, skipped: 0, failed: 0,
    pages: 0, exhausted: false, durationMs: 0,
  };
  let cursor: QueryDocumentSnapshot | null = null;
  for (;;) {
    let query = firestore
      .collection(SEASON_MATCHES)
      .where(SEASON_ATTENDANCE_DUE_FIELD, "<=", startedAt)
      .orderBy(SEASON_ATTENDANCE_DUE_FIELD, "asc")
      .limit(pageSize);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    if (page.empty) {
      summary.exhausted = true;
      break;
    }
    summary.pages += 1;
    let stopped = false;
    for (const doc of page.docs) {
      if (summary.scanned >= maxDocs || now() - startedAt >= timeBudgetMs) {
        stopped = true;
        break;
      }
      summary.scanned += 1;
      try {
        const result = await closeSeasonMeetingAttendance(firestore, doc.id, now());
        if (result.status === "closed") summary.closed += 1;
        else if (result.status === "already_closed") summary.alreadyClosed += 1;
        else if (result.status === "not_due") summary.notDue += 1;
        else summary.skipped += 1;
      } catch (error) {
        summary.failed += 1;
        options.onFailure?.(error);
      }
    }
    if (stopped) break;
    if (page.size < pageSize) {
      summary.exhausted = true;
      break;
    }
    cursor = page.docs[page.docs.length - 1];
  }
  summary.durationMs = now() - startedAt;
  return summary;
}

/** Scheduled entrypoint (export line in index.ts). */
export function createSeasonAttendanceDeadlineSchedule(firestore: Firestore) {
  return onSchedule(
    {
      schedule: "every 15 minutes",
      timeZone: "Asia/Seoul",
      region: "asia-northeast3",
      timeoutSeconds: 300,
    },
    async () => {
      const summary = await sweepOverdueSeasonMeetingAttendance({
        firestore,
        onFailure: (error) => {
          // No meeting id, no uid: the failure is found through the queue.
          logger.error("season attendance closure failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        },
      });
      logger.info("closeOverdueSeasonMeetingAttendance finished", summary);
    },
  );
}
