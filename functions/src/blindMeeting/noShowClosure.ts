/**
 * 3:3 blind meeting — what happens after the attendance deadline.
 *
 * Owner decision 2026-12-22 (AUD-04): a no-show is never self-declared, and a
 * meeting whose time has passed must not stay "in progress" forever or keep
 * its participants from applying again.
 *
 * Two INDEPENDENT inputs of the no-show procedure are recorded, each with a
 * reason code and the server time. Neither is a finding: nothing here
 * restricts, sanctions, deducts, compensates or refunds. A sanction is an
 * operator's per-person decision (ops `setBlindMeetingRestriction`).
 *
 *  (a) `NO_VALID_STAMP_BY_DEADLINE` — written by the lifecycle tick on the
 *      seat document (`participants/{uid}.noShowInput`) of every seat that has
 *      no valid arrival stamp when the deadline passes. It says nothing the
 *      seat document does not already say (status, missing stamp), so it has
 *      the life of that document: no new record, no new retention.
 *  (b) `NO_SHOW_REPORT_RECEIVED` — a participant's report about another seat,
 *      `blindMeetings/{id}/noShowInputs/{hash}`; server-only (the reporter is
 *      never shown to anybody), retention class `open_case_evidence`
 *      (ledger 09 §2.3: from the receipt until the case is closed). The
 *      operator closes it (ops `closeBlindMeetingNoShowReports`), which
 *      deletes it. A report is recorded whether or not the seat has a stamp,
 *      and a stamp input whether or not anybody reported: neither is derived
 *      from the other.
 *
 * The attendance deadline is the end of the server's own arrival-stamp window
 * (stampProximity.ts: start + 60 min + 5 min clock grace) — after it no
 * arrival stamp can be recorded, so the outcome can no longer change. A
 * larger `urgentReplacementSearchWindowMs` of the policy document still
 * delays it, as before.
 *
 * Closure, by what the seats say at the deadline (lifecycle step `noShow`):
 *  - every seat without a stamp is settled the way a no-show always was
 *    (orchestrator.settleCancellation: seat `no_show`, out of the room,
 *    application detached, statistics counted once) — minus the automatic
 *    restriction, which is gone;
 *  - nobody stamped: the meeting is closed (`cancelled`, reason
 *    `attendance_deadline_no_check_in`), the room becomes read-only, friend
 *    parties are released. Nobody is re-queued, notified, refunded or charged;
 *  - somebody stamped: the meeting starts with the members who are there
 *    (`in_progress`) and ends the normal way when they stamp out. No head
 *    count is required and none is introduced;
 *  - a started meeting whose members never stamp out is completed when the
 *    check-out reminder horizon (24 h after the start) has passed, so the
 *    follow-up opens and its members can apply again.
 * Every step is idempotent: a second run finds nothing left to do.
 */
import { createHash } from "node:crypto";

import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";

import { stopBlindMeetingSessionPrompts } from "../meetingIcebreaker/blindMeetingHooks";
import { openCaseRetention } from "../safety/retentionPolicy";
import { retentionFields } from "../safety/store";
import { completeMeeting, settleCancellation } from "./orchestrator";
import type { BlindMeetingPolicy } from "./policy";
import {
  BLIND_ARRIVAL_STAMP_CLOCK_GRACE_MS,
  BLIND_ARRIVAL_STAMP_CLOSE_AFTER_MS,
} from "./stampProximity";
import {
  type MeetingDoc,
  createOpsReview,
  db,
  deletePublicProfilesOfCancelledMeeting,
  loadMeeting,
  loadParticipants,
  loadPolicy,
  releasePartiesOfEndedMeeting,
  setGroupChatWritable,
  transitionMeetingStatus,
  updateParticipant,
} from "./store";
import { BLIND_MEETING_COLLECTIONS } from "./types";

export const NO_SHOW_INPUT_REASON_CODES = {
  stampMissing: "NO_VALID_STAMP_BY_DEADLINE",
  reportReceived: "NO_SHOW_REPORT_RECEIVED",
} as const;

/** Server-only subcollection of a meeting: the no-show reports about its seats. */
export const NO_SHOW_INPUTS_SUBCOLLECTION = "noShowInputs";

/** Stable codes of the report refusals (`details.code`). */
export const NO_SHOW_REPORT_NOT_OPEN_CODE = "NO_SHOW_REPORT_NOT_OPEN";

export const ATTENDANCE_DEADLINE_CLOSE_REASON = "attendance_deadline_no_check_in";

/** A started meeting is completed this long after its start even without check-outs. */
export const CHECKOUT_DEADLINE_AFTER_START_MS = 24 * 60 * 60 * 1000;

/** Time after the scheduled start at which attendance is final. */
export function attendanceDeadlineOffsetMs(
  policy: Pick<BlindMeetingPolicy, "urgentReplacementSearchWindowMs">
): number {
  return Math.max(
    BLIND_ARRIVAL_STAMP_CLOSE_AFTER_MS + BLIND_ARRIVAL_STAMP_CLOCK_GRACE_MS,
    policy.urgentReplacementSearchWindowMs
  );
}

const seatRef = (meetingId: string, userId: string) =>
  db()
    .collection(BLIND_MEETING_COLLECTIONS.meetings)
    .doc(meetingId)
    .collection(BLIND_MEETING_COLLECTIONS.participants)
    .doc(userId);

/** Uid-free document id of one reporter's report about one seat. */
export function noShowReportId(seatUserId: string, reporterUserId: string): string {
  return createHash("sha256")
    .update(`blind_meeting_no_show_report:${seatUserId}:${reporterUserId}`)
    .digest("hex");
}

/**
 * Input (a): no valid arrival stamp by the deadline. Create-if-absent on the
 * seat document; a seat that stamped in the meantime is left alone.
 */
async function recordStampMissingInput(
  meetingId: string,
  userId: string,
  deadlineMs: number
): Promise<void> {
  const ref = seatRef(meetingId, userId);
  await db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const seat = snap.data() ?? {};
    if (seat.checkInStatus === "completed" || seat.noShowInput != null) return;
    tx.set(
      ref,
      {
        noShowInput: {
          kind: "stamp_missing",
          reasonCode: NO_SHOW_INPUT_REASON_CODES.stampMissing,
          attendanceDeadlineAt: Timestamp.fromMillis(deadlineMs),
          recordedAt: FieldValue.serverTimestamp(),
        },
      },
      { merge: true }
    );
  });
}

/** Seat states that still wait for an arrival stamp. */
const WAITING_SEAT_STATUSES: ReadonlySet<string> = new Set([
  "confirmed",
  "cancel_requested",
  "replacement_pending",
]);

/** Seat states of a member who is (or was) at the meeting, given the stamp. */
const PRESENT_SEAT_STATUSES: ReadonlySet<string> = new Set([
  "confirmed",
  "attended",
  "completed",
]);

/**
 * The closure of one meeting whose attendance deadline has passed. Called by
 * the lifecycle tick for meetings in `schedule_confirmed`, `checkin_open` and
 * `in_progress`; anything else is left alone.
 */
export async function closeMeetingAfterAttendanceDeadline(params: {
  meeting: MeetingDoc;
  nowMs: number;
  deadlineOffsetMs: number;
}): Promise<void> {
  const { meeting, nowMs } = params;
  const meetingId = meeting.meetingId;
  const startAt = meeting.scheduledStartAtMs;
  if (startAt == null) return;
  const deadlineMs = startAt + params.deadlineOffsetMs;
  if (nowMs < deadlineMs) return;
  if (
    meeting.status !== "schedule_confirmed" &&
    meeting.status !== "checkin_open" &&
    meeting.status !== "in_progress"
  ) {
    return;
  }

  // 1. Seats without a stamp, and settlements that started and did not finish
  //    (the seat is already `no_show`; RES-08).
  let failed = false;
  let settled = false;
  const participants = await loadParticipants(meetingId);
  for (const participant of participants) {
    const waiting =
      !participant.checkedIn && WAITING_SEAT_STATUSES.has(participant.status);
    const unfinished = participant.settlementPending === "no_show";
    if (!waiting && !unfinished) continue;
    // 한 참가자의 정산이 실패해도 나머지 참가자·나머지 미팅의 처리를 막으면
    // 안 된다. 실패한 좌석은 다음 tick 에서 다시 만난다.
    try {
      if (waiting) await recordStampMissingInput(meetingId, participant.userId, deadlineMs);
      await settleCancellation({
        meetingId,
        userId: participant.userId,
        replacementFound: false,
        emergency: false,
        // A seat an operator had already put into the replacement flow is
        // released as a cancellation; a seat that simply had no stamp is a
        // no-show seat. Neither carries a sanction.
        isNoShowWithoutContact: unfinished || participant.status === "confirmed",
      });
      settled = true;
      logger.info("blindMeeting no-show finalized", { meetingId });
    } catch (error) {
      failed = true;
      logger.error("blindMeeting no-show finalize failed", { meetingId, error });
    }
  }
  // The meeting itself is only moved once every seat is settled.
  if (failed) return;

  // 2. The meeting. Present = a seat that carries the stamp and was not
  //    given up. (The seats are read again only when this pass changed one.)
  const present = (settled ? await loadParticipants(meetingId) : participants).filter(
    (p) => p.checkedIn && PRESENT_SEAT_STATUSES.has(p.status)
  );
  if (present.length === 0) {
    await closeMeetingWithoutAttendance(meeting);
    return;
  }
  // The stamp writes `attended` together with the stamp itself; a seat that
  // carries the stamp without it is brought to the state the stamp writes.
  for (const participant of present) {
    if (participant.status !== "confirmed") continue;
    await updateParticipant(meetingId, participant.userId, { status: "attended" });
  }
  if (meeting.status !== "in_progress") {
    // Everybody who still holds a seat has stamped. (A first stamp moves the
    // meeting to checkin_open itself; the first transition only repairs a
    // stamp whose follow-up did not run.)
    await transitionMeetingStatus(meetingId, "checkin_open");
    await transitionMeetingStatus(meetingId, "in_progress", {
      startedAt: FieldValue.serverTimestamp(),
      startedAfterAttendanceDeadline: true,
      attendanceDeadlineAt: Timestamp.fromMillis(deadlineMs),
    });
  }
  if (nowMs >= startAt + CHECKOUT_DEADLINE_AFTER_START_MS) {
    const completed = await completeMeeting(meetingId, present, {
      completedBy: "checkout_deadline",
    });
    if (completed) {
      logger.info("blindMeeting completed at the check-out deadline", { meetingId });
    }
  }
}

/**
 * Nobody stamped in. The follow-ups run before the status moves: the tick
 * finds the meeting by its status, so a run that died half-way is repeated
 * from the top (every step is idempotent).
 */
async function closeMeetingWithoutAttendance(meeting: MeetingDoc): Promise<void> {
  const meetingId = meeting.meetingId;
  await releasePartiesOfEndedMeeting(meetingId, ATTENDANCE_DEADLINE_CLOSE_REASON);
  await stopBlindMeetingSessionPrompts({ meetingId, reason: "meeting_cancelled" });
  if (meeting.groupChatId) {
    await setGroupChatWritable(meeting.groupChatId, false, "read_only");
  }
  await transitionMeetingStatus(meetingId, "cancelled", {
    cancelledAt: FieldValue.serverTimestamp(),
    cancelReason: ATTENDANCE_DEADLINE_CLOSE_REASON,
  });
  // FND-BLINDX-7: nobody is shown a team of a meeting that did not happen.
  try {
    await deletePublicProfilesOfCancelledMeeting(meetingId);
  } catch (error) {
    logger.error("blindMeeting cancelled-meeting profile purge failed", { meetingId, error });
  }
  logger.info("blindMeeting closed without attendance", { meetingId });
}

/**
 * Input (b): a participant reports that another seat of the meeting did not
 * show up. Accepted after the attendance deadline from anybody who had a seat
 * (and did not give it up before the meeting), about any other seat of the
 * roster. One record per reporter and seat; a repeated report changes
 * nothing. The response is the same whatever is already known about the
 * seat, and nothing is written on the reported seat or its account.
 */
export async function reportNoShow(params: {
  meetingId: string;
  reporterUserId: string;
  seatUserId: string;
  nowMs?: number;
}): Promise<void> {
  const nowMs = params.nowMs ?? Date.now();
  const meeting = await loadMeeting(params.meetingId);
  if (!meeting.participantIds.includes(params.reporterUserId)) {
    throw new HttpsError("permission-denied", "참가 중인 미팅이 아니에요.");
  }
  if (
    params.seatUserId === params.reporterUserId ||
    !meeting.participantIds.includes(params.seatUserId)
  ) {
    throw new HttpsError("invalid-argument", "신고할 참가자를 확인해주세요.");
  }
  const policy = await loadPolicy();
  const startAt = meeting.scheduledStartAtMs;
  if (
    startAt == null ||
    nowMs < startAt + attendanceDeadlineOffsetMs(policy) ||
    meeting.status === "archived"
  ) {
    throw new HttpsError(
      "failed-precondition",
      `지금은 불참 신고를 접수할 수 없어요. (${NO_SHOW_REPORT_NOT_OPEN_CODE})`,
      { code: NO_SHOW_REPORT_NOT_OPEN_CODE }
    );
  }

  const reporterSeat = seatRef(params.meetingId, params.reporterUserId);
  const reportRef = db()
    .collection(BLIND_MEETING_COLLECTIONS.meetings)
    .doc(params.meetingId)
    .collection(NO_SHOW_INPUTS_SUBCOLLECTION)
    .doc(noShowReportId(params.seatUserId, params.reporterUserId));
  const created = await db().runTransaction(async (tx) => {
    const [seatSnap, reportSnap] = await tx.getAll(reporterSeat, reportRef);
    const status = String(seatSnap.data()?.serverStatus ?? "");
    if (!seatSnap.exists || status === "cancelled" || status === "replaced") {
      throw new HttpsError("permission-denied", "참가 중인 미팅이 아니에요.");
    }
    if (reportSnap.exists) return false;
    tx.create(reportRef, {
      kind: "no_show_report",
      reasonCode: NO_SHOW_INPUT_REASON_CODES.reportReceived,
      meetingId: params.meetingId,
      seatUserId: params.seatUserId,
      reporterUserId: params.reporterUserId,
      status: "open",
      recordedAt: FieldValue.serverTimestamp(),
      ...retentionFields(openCaseRetention(nowMs)),
    });
    return true;
  });
  if (!created) return;
  // The operator's queue (one entry per reporter and meeting). It names
  // nobody but the reporter; the seat is in the server-only report itself.
  await createOpsReview({
    meetingId: params.meetingId,
    userId: params.reporterUserId,
    kind: "no_show_report",
    detail: {},
  });
  logger.info("blindMeeting no-show report received", { meetingId: params.meetingId });
}

export type NoShowInputsView = {
  stampMissing: Array<{ seatUserId: string; reasonCode: string; attendanceDeadlineAtMs: number | null; recordedAtMs: number | null }>;
  reports: Array<{ reportId: string; seatUserId: string; reporterUserId: string; reasonCode: string; recordedAtMs: number | null }>;
};

const millisOf = (value: unknown): number | null =>
  value instanceof Timestamp ? value.toMillis() : null;

/** Both inputs of a meeting, side by side, for the operator view. */
export async function loadNoShowInputs(meetingId: string): Promise<NoShowInputsView> {
  const meetingRef = db().collection(BLIND_MEETING_COLLECTIONS.meetings).doc(meetingId);
  const [seats, reports] = await Promise.all([
    meetingRef.collection(BLIND_MEETING_COLLECTIONS.participants).get(),
    meetingRef.collection(NO_SHOW_INPUTS_SUBCOLLECTION).get(),
  ]);
  return {
    stampMissing: seats.docs
      .filter((doc) => doc.data().noShowInput != null)
      .map((doc) => {
        const input = doc.data().noShowInput as Record<string, unknown>;
        return {
          seatUserId: doc.id,
          reasonCode: String(input.reasonCode ?? ""),
          attendanceDeadlineAtMs: millisOf(input.attendanceDeadlineAt),
          recordedAtMs: millisOf(input.recordedAt),
        };
      }),
    reports: reports.docs.map((doc) => ({
      reportId: doc.id,
      seatUserId: String(doc.data().seatUserId ?? ""),
      reporterUserId: String(doc.data().reporterUserId ?? ""),
      reasonCode: String(doc.data().reasonCode ?? ""),
      recordedAtMs: millisOf(doc.data().recordedAt),
    })),
  };
}

/**
 * The operator closes the no-show case of one seat: the reports about it are
 * deleted (the end of `open_case_evidence`). A finding, if there is one, is
 * recorded separately by the operator's own restriction action; closing
 * writes nothing about the seat's holder.
 */
export async function closeNoShowReports(params: {
  meetingId: string;
  seatUserId: string;
}): Promise<number> {
  const reports = await db()
    .collection(BLIND_MEETING_COLLECTIONS.meetings)
    .doc(params.meetingId)
    .collection(NO_SHOW_INPUTS_SUBCOLLECTION)
    .where("seatUserId", "==", params.seatUserId)
    .get();
  if (reports.empty) return 0;
  const batch = db().batch();
  for (const doc of reports.docs) batch.delete(doc.ref);
  await batch.commit();
  return reports.size;
}
