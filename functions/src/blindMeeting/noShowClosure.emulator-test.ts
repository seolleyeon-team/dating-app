/**
 * D-G (AUD-04) — after the attendance deadline. Firestore emulator; the real
 * lifecycle tick, the real action / operator dispatchers.
 *
 *  - a no-show is recorded as two INDEPENDENT inputs with a reason code and
 *    the server time: (a) no valid stamp by the deadline (the tick), (b) a
 *    participant's report (reporter never shown); neither is a finding:
 *    nobody is restricted, nothing is deducted, granted or refunded;
 *  - a meeting whose deadline passed does not stay `schedule_confirmed` /
 *    `checkin_open`: closed when nobody stamped, started with the members who
 *    are there otherwise, completed at the check-out deadline;
 *  - repeated ticks change nothing; every participant can apply again.
 *
 * The suite runs the lifecycle tick (whole collections): an emulator session
 * of its own.
 *
 *   bash .tmp/lead-tools/bin/emu.sh firestore demo-meeta \
 *     "node --test functions/.audit-lib-meeta/blindMeeting/noShowClosure.emulator-test.js"
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { Timestamp } from "firebase-admin/firestore";

import {
  applicationData,
  dateKeyInWindow,
  firestore,
  heartBalanceOf,
  heartTransactionsOf,
  isolate,
  matchMeeting,
  meetingData,
  participantData,
  payAndApply,
  roomData,
  seedUser,
  tagGenerator,
} from "./testing/emulatorFixtures";
import { resolveBlindMeetingHandler } from "./callables";
import {
  ATTENDANCE_DEADLINE_CLOSE_REASON,
  NO_SHOW_INPUTS_SUBCOLLECTION,
  NO_SHOW_INPUT_REASON_CODES,
  NO_SHOW_REPORT_NOT_OPEN_CODE,
  attendanceDeadlineOffsetMs,
  noShowReportId,
} from "./noShowClosure";
import { resolveBlindMeetingOpsHandler } from "./ops";
import { DEFAULT_POLICY } from "./policy";
import { runBlindMeetingLifecycleTick } from "./scheduled";
import { MEETING_STATUS_TO_APP, PARTICIPANT_STATUS_TO_APP } from "./types";

const tagOf = tagGenerator("nsc");
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

beforeEach(async () => {
  await isolate();
});

function call(uid: string, action: string, data: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const handler = resolveBlindMeetingHandler(action);
  assert.ok(handler, `action ${action} exists`);
  return handler({ auth: { uid }, data: { action, ...data } } as never);
}

function ops(action: string, data: Record<string, unknown>): Promise<Record<string, unknown>> {
  const handler = resolveBlindMeetingOpsHandler(action);
  assert.ok(handler, `ops action ${action} exists`);
  return handler({ auth: { uid: "ops_admin", token: { admin: true } }, data: { action, ...data } } as never) as Promise<Record<string, unknown>>;
}

/**
 * A matched meeting whose start was `startedAgoMs` ago, with the given seats
 * stamped in (what the arrival stamp writes on a seat, and the
 * `checkin_open` a first stamp moves the meeting to).
 */
async function meetingAfterStart(options: { day: number; startedAgoMs: number; arrived: number[] }) {
  const { meetingId, males, females } = await matchMeeting(tagOf(), dateKeyInWindow(options.day));
  const everyone = [...males, ...females];
  const arrived = options.arrived.map((index) => everyone[index]);
  const status = arrived.length > 0 ? "checkin_open" : "schedule_confirmed";
  const meetingRef = firestore().collection("blindMeetings").doc(meetingId);
  await meetingRef.set(
    {
      status: MEETING_STATUS_TO_APP[status],
      serverStatus: status,
      scheduledStartAt: Timestamp.fromMillis(Date.now() - options.startedAgoMs),
    },
    { merge: true }
  );
  for (const uid of arrived) {
    await meetingRef.collection("participants").doc(uid).set(
      {
        status: PARTICIPANT_STATUS_TO_APP.attended,
        serverStatus: "attended",
        checkInStatus: "completed",
        checkInAt: Timestamp.fromMillis(Date.now() - options.startedAgoMs + 5 * MINUTE),
      },
      { merge: true }
    );
  }
  return { meetingId, everyone, arrived, absent: everyone.filter((uid) => !arrived.includes(uid)) };
}

/** Everything a sanction, a compensation or a deduction would have touched. */
async function moneyAndSanctions(uids: string[]) {
  const out: Record<string, unknown> = {};
  for (const uid of uids) {
    out[uid] = {
      hearts: await heartBalanceOf(uid),
      ledger: (await heartTransactionsOf(uid)).length,
      restricted: (await firestore().doc(`blindMeetingRestrictions/${uid}`).get()).exists,
      noShowRecords: (await firestore().collection(`blindMeetingStats/${uid}/noShows`).get()).size,
    };
  }
  return out;
}

async function assertStampInput(meetingId: string, uid: string, startedAgoMs: number): Promise<Timestamp> {
  const seat = await participantData(meetingId, uid);
  const input = seat.noShowInput as Record<string, unknown> | undefined;
  assert.ok(input, "the seat carries the stamp input");
  assert.equal(input.kind, "stamp_missing");
  assert.equal(input.reasonCode, NO_SHOW_INPUT_REASON_CODES.stampMissing);
  assert.ok(input.recordedAt instanceof Timestamp, "server time of the record");
  assert.ok(input.attendanceDeadlineAt instanceof Timestamp);
  const expectedDeadline = Date.now() - startedAgoMs + attendanceDeadlineOffsetMs(DEFAULT_POLICY);
  assert.ok(Math.abs((input.attendanceDeadlineAt as Timestamp).toMillis() - expectedDeadline) < MINUTE, "deadline = end of the arrival-stamp window");
  return input.recordedAt as Timestamp;
}

/** The paid application path works again for this member; exactly one new deduction. */
async function assertCanApplyAgain(uid: string, day: number): Promise<void> {
  await firestore().collection("users").doc(uid).set({ heartBalance: 100 }, { merge: true });
  const before = (await heartTransactionsOf(uid)).length;
  await payAndApply(uid, [dateKeyInWindow(day)]);
  assert.equal(await heartBalanceOf(uid), 70, "charged once for the new application");
  assert.equal((await heartTransactionsOf(uid)).length, before + 1, "exactly one new ledger entry");
  const application = await applicationData(uid);
  assert.deepEqual([application.serverStatus, application.open, application.meetingId ?? null], ["applied", true, null]);
}

test("the deadline is the end of the server's arrival-stamp window (65 minutes after the start)", () => {
  assert.equal(attendanceDeadlineOffsetMs(DEFAULT_POLICY), 65 * MINUTE);
  assert.equal(attendanceDeadlineOffsetMs({ urgentReplacementSearchWindowMs: 3 * HOUR }), 3 * HOUR, "a longer policy window still delays it");
});

test("before the deadline nothing is recorded and nothing moves", async () => {
  const { meetingId, everyone } = await meetingAfterStart({ day: 4, startedAgoMs: 50 * MINUTE, arrived: [] });
  await runBlindMeetingLifecycleTick();
  assert.equal((await meetingData(meetingId)).serverStatus, "schedule_confirmed");
  for (const uid of everyone) {
    const seat = await participantData(meetingId, uid);
    assert.equal(seat.serverStatus, "confirmed");
    assert.equal(seat.noShowInput, undefined);
  }
});

test("zero check-ins: six stamp inputs, the meeting is closed, no sanction and no heart movement; repeated ticks change nothing; everybody can apply again", async () => {
  const startedAgoMs = 2 * HOUR;
  const { meetingId, everyone } = await meetingAfterStart({ day: 5, startedAgoMs, arrived: [] });
  const before = await moneyAndSanctions(everyone);

  await runBlindMeetingLifecycleTick();

  const meeting = await meetingData(meetingId);
  assert.equal(meeting.serverStatus, "cancelled", "the meeting does not stay schedule_confirmed");
  assert.equal(meeting.cancelReason, ATTENDANCE_DEADLINE_CLOSE_REASON);
  const room = await roomData(meetingId);
  assert.deepEqual([room.writable, room.status], [false, "read_only"]);
  assert.deepEqual(room.participantIds, [], "nobody is left in the room");
  const recordedAt: Record<string, number> = {};
  for (const uid of everyone) {
    assert.equal((await participantData(meetingId, uid)).serverStatus, "no_show");
    recordedAt[uid] = (await assertStampInput(meetingId, uid, startedAgoMs)).toMillis();
    const application = await applicationData(uid);
    assert.deepEqual([application.serverStatus, application.open, application.meetingId ?? null], ["no_show", false, null], "application detached, not re-queued");
    assert.equal((await firestore().doc(`blindMeetingStats/${uid}`).get()).data()?.noShowCount, 1);
  }
  assert.deepEqual(await moneyAndSanctions(everyone), before, "no restriction, no no-show record, no heart, no ledger entry");
  const reports = await firestore().collection(`blindMeetings/${meetingId}/${NO_SHOW_INPUTS_SUBCOLLECTION}`).get();
  assert.equal(reports.size, 0, "no report is invented by the stamp input");

  await runBlindMeetingLifecycleTick();
  await Promise.all([runBlindMeetingLifecycleTick(), runBlindMeetingLifecycleTick()]);
  assert.equal((await meetingData(meetingId)).serverStatus, "cancelled");
  for (const uid of everyone) {
    const seat = await participantData(meetingId, uid);
    assert.equal((seat.noShowInput as { recordedAt: Timestamp }).recordedAt.toMillis(), recordedAt[uid], "the input is written once");
    assert.equal((await firestore().doc(`blindMeetingStats/${uid}`).get()).data()?.noShowCount, 1, "counted once");
  }
  assert.deepEqual(await moneyAndSanctions(everyone), before);

  await assertCanApplyAgain(everyone[0], 20);
  await assertCanApplyAgain(everyone[5], 21);
});

test("one no-show: one stamp input, the meeting starts with the five who came, the attendees give feedback, the absent member can apply again", async () => {
  const startedAgoMs = 2 * HOUR;
  const { meetingId, everyone, arrived, absent } = await meetingAfterStart({ day: 6, startedAgoMs, arrived: [0, 1, 3, 4, 5] });
  const [noShow] = absent;
  const before = await moneyAndSanctions(everyone);

  await runBlindMeetingLifecycleTick();

  assert.equal((await participantData(meetingId, noShow)).serverStatus, "no_show");
  const recordedAt = (await assertStampInput(meetingId, noShow, startedAgoMs)).toMillis();
  let meeting = await meetingData(meetingId);
  assert.equal(meeting.serverStatus, "in_progress", "the meeting does not stay checkin_open");
  assert.equal(meeting.startedAfterAttendanceDeadline, true);
  assert.equal(((await roomData(meetingId)).participantIds as string[]).includes(noShow), false);
  for (const uid of arrived) {
    const seat = await participantData(meetingId, uid);
    assert.equal(seat.serverStatus, "attended");
    assert.equal(seat.noShowInput, undefined, "a seat with a stamp gets no stamp input");
  }
  assert.deepEqual(await moneyAndSanctions(everyone), before);

  await runBlindMeetingLifecycleTick();
  await runBlindMeetingLifecycleTick();
  meeting = await meetingData(meetingId);
  assert.equal(meeting.serverStatus, "in_progress");
  assert.equal(((await participantData(meetingId, noShow)).noShowInput as { recordedAt: Timestamp }).recordedAt.toMillis(), recordedAt);
  assert.equal((await firestore().doc(`blindMeetingStats/${noShow}`).get()).data()?.noShowCount, 1);
  assert.deepEqual(await moneyAndSanctions(everyone), before);

  await call(arrived[0], "submitBlindMeetingFeedback", {
    meetingId,
    ratings: { ownTeamComfort: 4, opponentConversation: 4, venueAndAlcohol: 3, wouldJoinAgain: 4 },
    reasons: [],
    safetyConcernReported: false,
  });
  assert.equal((await firestore().doc(`blindMeetings/${meetingId}/feedback/${arrived[0]}`).get()).exists, true, "an attendee's feedback is accepted");

  await assertCanApplyAgain(noShow, 22);
});

test("a started meeting whose members never stamp out is completed at the check-out deadline; the follow-up opens and the attendees can apply again", async () => {
  const { meetingId, everyone, arrived, absent } = await meetingAfterStart({ day: 7, startedAgoMs: 25 * HOUR, arrived: [0, 1, 2, 3, 4] });
  const before = await moneyAndSanctions(everyone);

  await runBlindMeetingLifecycleTick();
  let meeting = await meetingData(meetingId);
  assert.ok(["completed", "followup_open"].includes(String(meeting.serverStatus)), `closed, got ${meeting.serverStatus}`);
  assert.equal(meeting.completedBy, "checkout_deadline");
  for (const uid of arrived) {
    assert.equal((await participantData(meetingId, uid)).serverStatus, "completed");
    assert.equal((await applicationData(uid)).serverStatus, "completed");
  }
  assert.equal((await participantData(meetingId, absent[0])).serverStatus, "no_show");
  assert.deepEqual(await moneyAndSanctions(everyone), before);

  // The follow-up opens `followUpPushDelayMs` after the completion.
  await firestore().collection("blindMeetings").doc(meetingId).set(
    { completedAt: Timestamp.fromMillis(Date.now() - HOUR) },
    { merge: true }
  );
  await runBlindMeetingLifecycleTick();
  meeting = await meetingData(meetingId);
  assert.equal(meeting.serverStatus, "followup_open");
  await runBlindMeetingLifecycleTick();
  assert.equal((await meetingData(meetingId)).serverStatus, "followup_open", "repeated ticks do not move it again");

  await assertCanApplyAgain(arrived[0], 23);
});

test("all present: no input, no seat changes; the meeting that started normally is left to its check-outs", async () => {
  const { meetingId, everyone } = await meetingAfterStart({ day: 8, startedAgoMs: 2 * HOUR, arrived: [0, 1, 2, 3, 4, 5] });
  await firestore().collection("blindMeetings").doc(meetingId).set(
    { status: MEETING_STATUS_TO_APP.in_progress, serverStatus: "in_progress" },
    { merge: true }
  );
  const before = await moneyAndSanctions(everyone);
  await runBlindMeetingLifecycleTick();
  await runBlindMeetingLifecycleTick();
  const meeting = await meetingData(meetingId);
  assert.equal(meeting.serverStatus, "in_progress");
  assert.equal(meeting.startedAfterAttendanceDeadline, undefined);
  for (const uid of everyone) {
    const seat = await participantData(meetingId, uid);
    assert.equal(seat.serverStatus, "attended");
    assert.equal(seat.noShowInput, undefined);
    assert.equal((await firestore().doc(`blindMeetingStats/${uid}`).get()).data()?.noShowCount, undefined);
  }
  assert.deepEqual(await moneyAndSanctions(everyone), before);
});

test("a no-show report is its own input: recorded with and without a stamp on the seat, once per reporter, reporter never shown, nothing decided", async () => {
  const { meetingId, everyone, arrived, absent } = await meetingAfterStart({ day: 9, startedAgoMs: 2 * HOUR, arrived: [0, 1, 3, 4] });
  const [reporter, stampedSeat] = arrived;
  const [unstampedSeat, otherAbsent] = absent;
  const reportsRef = firestore().collection(`blindMeetings/${meetingId}/${NO_SHOW_INPUTS_SUBCOLLECTION}`);
  const before = await moneyAndSanctions(everyone);

  // Before the tick has looked at the meeting: the report does not need the stamp input.
  const first = await call(reporter, "reportBlindMeetingNoShow", { meetingId, targetUserId: unstampedSeat });
  assert.deepEqual(first, { ok: true });
  assert.equal((await participantData(meetingId, unstampedSeat)).noShowInput, undefined, "a report does not write the stamp input");
  assert.equal((await participantData(meetingId, unstampedSeat)).serverStatus, "confirmed", "a report decides nothing about the seat");

  // A seat WITH a valid stamp can be reported too; the response is the same.
  const second = await call(reporter, "reportBlindMeetingNoShow", { meetingId, targetUserId: stampedSeat });
  assert.deepEqual(second, first, "the response says nothing about the seat");
  const stampedSeatAfter = await participantData(meetingId, stampedSeat);
  assert.deepEqual([stampedSeatAfter.serverStatus, stampedSeatAfter.checkInStatus, stampedSeatAfter.noShowInput], ["attended", "completed", undefined]);

  for (const seat of [unstampedSeat, stampedSeat]) {
    const report = (await reportsRef.doc(noShowReportId(seat, reporter)).get()).data() ?? {};
    assert.equal(report.kind, "no_show_report");
    assert.equal(report.reasonCode, NO_SHOW_INPUT_REASON_CODES.reportReceived);
    assert.deepEqual([report.seatUserId, report.reporterUserId, report.meetingId, report.status], [seat, reporter, meetingId, "open"]);
    assert.ok(report.recordedAt instanceof Timestamp, "server time of the receipt");
    assert.deepEqual([report.retentionCategory, report.expiresAt, report.legalHold], ["open_case_evidence", null, false], "retention class of an open case");
    assert.ok(report.retentionStartedAt instanceof Timestamp);
  }

  // Idempotent per reporter and seat.
  const receivedAt = ((await reportsRef.doc(noShowReportId(unstampedSeat, reporter)).get()).data()?.recordedAt as Timestamp).toMillis();
  await call(reporter, "reportBlindMeetingNoShow", { meetingId, targetUserId: unstampedSeat });
  assert.equal((await reportsRef.get()).size, 2);
  assert.equal(((await reportsRef.doc(noShowReportId(unstampedSeat, reporter)).get()).data()?.recordedAt as Timestamp).toMillis(), receivedAt);
  // A second reporter about the same seat is a second record.
  await call(arrived[2], "reportBlindMeetingNoShow", { meetingId, targetUserId: unstampedSeat });
  assert.equal((await reportsRef.get()).size, 3);

  // Nothing about the reporter is on a document the participants can read.
  for (const uid of everyone) {
    const seat = JSON.stringify(await participantData(meetingId, uid));
    assert.equal(seat.includes("reporterUserId"), false);
    assert.equal(seat.includes("no_show_report"), false);
  }
  assert.equal(JSON.stringify(await meetingData(meetingId)).includes("reporterUserId"), false);
  assert.deepEqual(await moneyAndSanctions(everyone), before, "a report restricts nobody and moves no heart");

  // The tick records the stamp input on its own, for both seats without a stamp
  // — reported or not — and for no seat with one.
  await runBlindMeetingLifecycleTick();
  await assertStampInput(meetingId, unstampedSeat, 2 * HOUR);
  await assertStampInput(meetingId, otherAbsent, 2 * HOUR);
  assert.equal((await participantData(meetingId, stampedSeat)).noShowInput, undefined, "a reported seat with a stamp gets no stamp input");
  assert.equal((await participantData(meetingId, stampedSeat)).serverStatus, "attended");
  assert.equal((await reportsRef.get()).size, 3, "the tick neither adds nor removes reports");
  assert.deepEqual(await moneyAndSanctions(everyone), before);

  // The operator sees both inputs side by side and closes the case of one seat.
  const detail = await ops("getBlindMeetingOpsDetail", { meetingId });
  const inputs = detail.noShowInputs as { stampMissing: Array<{ seatUserId: string; reasonCode: string }>; reports: Array<{ seatUserId: string; reporterUserId: string }> };
  assert.deepEqual(inputs.stampMissing.map((entry) => entry.seatUserId).sort(), [unstampedSeat, otherAbsent].sort());
  assert.equal(inputs.reports.length, 3);
  const closed = await ops("closeBlindMeetingNoShowReports", { meetingId, userId: unstampedSeat });
  assert.equal(closed.closed, 2);
  const left = await reportsRef.get();
  assert.deepEqual(left.docs.map((doc) => doc.data().seatUserId), [stampedSeat], "only that seat's reports are deleted");
  assert.equal((await ops("closeBlindMeetingNoShowReports", { meetingId, userId: unstampedSeat })).closed, 0, "closing again changes nothing");
  assert.deepEqual(await moneyAndSanctions(everyone), before, "closing a case is not a finding");
});

test("a no-show report is refused before the deadline, from an outsider, about oneself and about somebody outside the meeting", async () => {
  const early = await meetingAfterStart({ day: 10, startedAgoMs: 30 * MINUTE, arrived: [0] });
  await assert.rejects(
    call(early.everyone[0], "reportBlindMeetingNoShow", { meetingId: early.meetingId, targetUserId: early.everyone[1] }),
    (error: unknown) => {
      const e = error as { code?: string; details?: { code?: string } };
      return e.code === "failed-precondition" && e.details?.code === NO_SHOW_REPORT_NOT_OPEN_CODE;
    }
  );

  const { meetingId, everyone } = await meetingAfterStart({ day: 11, startedAgoMs: 2 * HOUR, arrived: [0, 3] });
  const outsider = `${tagOf()}_out`;
  await seedUser(outsider, "male");
  await assert.rejects(
    call(outsider, "reportBlindMeetingNoShow", { meetingId, targetUserId: everyone[1] }),
    (error: unknown) => (error as { code?: string }).code === "permission-denied"
  );
  for (const target of [everyone[0], outsider, "a/b", ""]) {
    await assert.rejects(
      call(everyone[0], "reportBlindMeetingNoShow", { meetingId, targetUserId: target }),
      (error: unknown) => (error as { code?: string }).code === "invalid-argument",
      `target ${target}`
    );
  }
  const reports = await firestore().collection(`blindMeetings/${meetingId}/${NO_SHOW_INPUTS_SUBCOLLECTION}`).get();
  assert.equal(reports.size, 0);
});
