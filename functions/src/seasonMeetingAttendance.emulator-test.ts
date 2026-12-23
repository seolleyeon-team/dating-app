/**
 * AUD-04 — the attendance deadline of a 3:3 season meeting on the real
 * Firestore engine: the two independent no-show INPUTS, idempotency, and the
 * end of "in progress" (the teams are free again).
 *
 * Arrival stamps are seeded exactly as submitSafetyStamp writes them
 * (`promise.safetyStamp.meetupStampedUserIds` + `stampedForDateTimeMs`); the
 * stamp callable itself is covered by safetyStamp*.emulator-test.ts.
 *
 * This suite has a Firestore namespace of its own (fixed project id): the
 * deadline sweep reads the whole `eventThreeVsThreeMatches` collection.
 *
 * Run (repo root, JDK 21):
 *   firebase emulators:exec --only firestore --project demo-meetb \
 *     "node --test functions/lib/seasonMeetingAttendance.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { HttpsError, type CallableRequest } from "firebase-functions/v2/https";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
initializeApp({ projectId: "demo-meetb-attendance" });

import {
  closeSeasonMeetingAttendance,
  noShowReportInputId,
  noValidStampInputId,
  sweepOverdueSeasonMeetingAttendance,
} from "./seasonMeetingAttendance";
import { seasonAttendanceDueAtMs } from "./seasonMeetingAuthority";
import { seasonMeetingChatRoomId } from "./seasonMeetingChat";
import { createSeasonMeetingReportNoShowFunction } from "./seasonMeetingOperations";
import { reconcileSeasonScheduleLock } from "./seasonMeetingScheduleLock";
import {
  createRespondTeamMeetingRequestFunction,
  createTeamMeetingRequestFunction,
} from "./teamMeetingRequest";

const db = getFirestore();
type Runner = { run: (request: unknown) => Promise<unknown> };
const noShowFn = createSeasonMeetingReportNoShowFunction(db, async (auth) => ({ userId: auth?.uid ?? "" })) as unknown as Runner;
const report = (uid: string, meetingId: string, accusedUid: string) =>
  noShowFn.run({ data: { meetingId, accusedUid }, auth: { uid, token: {} }, rawRequest: {} }) as Promise<Record<string, unknown>>;

let seq = 0;
const fresh = (p: string) => `${p}_matt_${Date.now().toString(36)}_${++seq}`;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const HEARTS = 100;

type Seed = { matchId: string; roomId: string; promiseId: string; left: string[]; right: string[]; all: string[]; start: number };

/**
 * A matched 3:3 meeting with a confirmed promise at `start`, observed by the
 * server lock before the start (the production order of events).
 */
async function seedMeeting(options: { start: number; stamped?: string[] | "all"; promiseStatus?: string; phase?: string } ): Promise<Seed> {
  const matchId = fresh("m");
  const roomId = `season_${matchId}`;
  const promiseId = fresh("p");
  const left = [fresh("l"), fresh("l"), fresh("l")];
  const right = [fresh("r"), fresh("r"), fresh("r")];
  const all = [...left, ...right].sort();
  for (const uid of all) {
    await db.collection("users").doc(uid).set({
      status: "active", isActive: true, dataPartition: "production", heartBalance: HEARTS,
    });
  }
  await db.collection("eventThreeVsThreeMatches").doc(matchId).set({
    leftMemberUids: left, rightMemberUids: right, participantUids: all,
    leftTeamId: fresh("tl"), rightTeamId: fresh("tr"),
    eventType: "season_meeting", seasonPhase: options.phase ?? "matched", chatRoomId: roomId, status: "active",
  });
  await db.collection("chat_rooms").doc(roomId).set({
    participantIds: all, type: "group", roomType: "season_meeting_group", eventType: "season_meeting",
    status: "active", writable: true, activePromise: { promiseId },
  });
  const stamped = options.stamped === "all" ? all : options.stamped ?? [];
  await db.collection("chat_rooms").doc(roomId).collection("promises").doc(promiseId).set({
    promiseId, requestedBy: left[0], requestedTo: right[0],
    status: options.promiseStatus ?? "confirmed",
    dateTime: Timestamp.fromMillis(options.start),
    safetyStamp: { meetupStampedUserIds: stamped, stampedForDateTimeMs: options.start },
  });
  // The lock as the trigger writes it, observed two days before the start.
  await db.collection("eventThreeVsThreeMatches").doc(matchId).collection("serverState").doc("schedule").set({
    promiseId, meetupStartAtMs: options.start, observedAt: Timestamp.fromMillis(options.start - 2 * DAY), version: 1,
  });
  await db.collection("eventThreeVsThreeMatches").doc(matchId).update({
    activeSchedule: { promiseId, meetupStartAtMs: options.start, pendingPromiseId: null },
    attendanceDueAtMs: seasonAttendanceDueAtMs(options.start),
  });
  return { matchId, roomId, promiseId, left, right, all, start: options.start };
}

const matchRef = (id: string) => db.collection("eventThreeVsThreeMatches").doc(id);
const matchOf = async (id: string) => (await matchRef(id).get()).data() ?? {};
const inputsOf = async (id: string) => (await matchRef(id).collection("noShowInputs").get()).docs;
const afterDeadline = (start: number) => seasonAttendanceDueAtMs(start) + 1000;

/** Everything a refusal / closure must leave alone: hearts, money records, room, membership. */
async function untouched(s: Seed): Promise<Record<string, unknown>> {
  const users = await Promise.all(s.all.map((uid) => db.collection("users").doc(uid).get()));
  const room = (await db.collection("chat_rooms").doc(s.roomId).get()).data() ?? {};
  const audit = await db.collection("seasonMeetingCancelAudit").where("meetingId", "==", s.matchId).get();
  const intents = await db.collection("seasonDepositIntents").where("meetingId", "==", s.matchId).get();
  // Whole-collection counts: this suite has a namespace of its own.
  const count = async (name: string) => (await db.collection(name).count().get()).data().count;
  const m = await matchOf(s.matchId);
  return {
    hearts: users.map((u) => u.get("heartBalance")),
    accountStates: users.map((u) => [u.get("status"), u.get("isActive"), u.get("accountState") ?? null]),
    roomStatus: room.status, roomWritable: room.writable, roomParticipants: room.participantIds,
    audits: audit.size, intents: intents.size,
    heartTransactions: await count("heartTransactions"),
    userSanctions: await count("userSanctions"),
    safetySanctions: await count("safetySanctions"),
    participants: m.participantUids, left: m.leftMemberUids, right: m.rightMemberUids,
    seasonPhase: m.seasonPhase, status: m.status,
    replacementSeats: (await matchRef(s.matchId).collection("replacementSeats").get()).size,
  };
}

test("A1 before the deadline nothing is recorded; the last stamp instant itself is still open", async () => {
  const s = await seedMeeting({ start: Date.now() + 3 * HOUR });
  assert.deepEqual(await closeSeasonMeetingAttendance(db, s.matchId, s.start + 30 * MIN), { status: "not_due" });
  assert.deepEqual(await closeSeasonMeetingAttendance(db, s.matchId, s.start + 65 * MIN), { status: "not_due" });
  assert.deepEqual(await closeSeasonMeetingAttendance(db, s.matchId, seasonAttendanceDueAtMs(s.start) - 1), { status: "not_due" });
  assert.equal((await inputsOf(s.matchId)).length, 0);
  const m = await matchOf(s.matchId);
  assert.equal(m.attendance, undefined);
  assert.equal(m.attendanceDueAtMs, seasonAttendanceDueAtMs(s.start));
});

test("A2 [0 stamps] six independent inputs with reason code and server time; no sanction, heart movement, compensation, replacement or cancellation", async () => {
  const s = await seedMeeting({ start: Date.now() + 3 * HOUR });
  const before = await untouched(s);
  const startedAt = Date.now();
  const result = await closeSeasonMeetingAttendance(db, s.matchId, afterDeadline(s.start));
  assert.deepEqual(result, { status: "closed", outcome: "none", inputsCreated: 6, presentCount: 0, absentCount: 6 });

  const inputs = await inputsOf(s.matchId);
  assert.equal(inputs.length, 6);
  assert.deepEqual(inputs.map((d) => d.get("subjectUid")).sort(), s.all);
  for (const input of inputs) {
    const uid = String(input.get("subjectUid"));
    assert.equal(input.id, noValidStampInputId(s.matchId, uid, s.start));
    assert.equal(input.get("reasonCode"), "no_valid_safety_stamp");
    assert.equal(input.get("source"), "attendance_deadline");
    assert.equal(input.get("status"), "recorded");
    assert.equal(input.get("scheduleStartAtMs"), s.start);
    assert.equal(input.get("deadlineAtMs"), s.start + 65 * MIN);
    assert.equal(input.get("promiseId"), s.promiseId);
    assert.equal(input.get("side"), s.left.includes(uid) ? "left" : "right");
    assert.equal(input.get("accountState"), "active");
    // server time, not a caller's
    assert.ok(input.get("recordedAt") instanceof Timestamp);
    assert.ok((input.get("recordedAt") as Timestamp).toMillis() >= startedAt - 5000);
    // an input carries no decision
    for (const forbidden of ["sanction", "penalty", "amount", "refund", "compensation", "hearts", "decision", "verdict"]) {
      assert.equal(input.get(forbidden), undefined, forbidden);
    }
  }
  const m = await matchOf(s.matchId);
  const attendance = m.attendance as Record<string, unknown>;
  assert.equal(attendance.outcome, "none");
  assert.equal(attendance.scheduleStartAtMs, s.start);
  assert.equal(attendance.participantCount, 6);
  assert.equal(attendance.presentCount, 0);
  assert.equal(attendance.absentCount, 6);
  assert.equal(attendance.noShowReportCount, 0);
  assert.ok(attendance.closedAt instanceof Timestamp);
  assert.equal(m.attendanceDueAtMs, undefined, "a closed meeting leaves the sweep queue");
  assert.deepEqual(await untouched(s), before, "hearts, accounts, room, membership, phase, money records: unchanged");
});

test("A3 [partial stamps] exactly the participants without a stamp for this schedule get an input", async () => {
  const start = Date.now() + 3 * HOUR;
  const s0 = await seedMeeting({ start });
  // re-seed the stamps for two participants, one per side
  const present = [s0.left[1], s0.right[2]];
  await db.collection("chat_rooms").doc(s0.roomId).collection("promises").doc(s0.promiseId)
    .set({ safetyStamp: { meetupStampedUserIds: present, stampedForDateTimeMs: start } }, { merge: true });
  const before = await untouched(s0);
  const result = await closeSeasonMeetingAttendance(db, s0.matchId, afterDeadline(start));
  assert.deepEqual(result, { status: "closed", outcome: "partial", inputsCreated: 4, presentCount: 2, absentCount: 4 });
  const subjects = (await inputsOf(s0.matchId)).map((d) => String(d.get("subjectUid"))).sort();
  assert.deepEqual(subjects, s0.all.filter((uid) => !present.includes(uid)));
  assert.deepEqual(await untouched(s0), before);

  // five of six ("proceed with five" is not a rule: it is the same partial record)
  const five = await seedMeeting({ start });
  const absent = five.right[0];
  await db.collection("chat_rooms").doc(five.roomId).collection("promises").doc(five.promiseId)
    .set({ safetyStamp: { meetupStampedUserIds: five.all.filter((uid) => uid !== absent), stampedForDateTimeMs: start } }, { merge: true });
  const r5 = await closeSeasonMeetingAttendance(db, five.matchId, afterDeadline(start));
  assert.deepEqual(r5, { status: "closed", outcome: "partial", inputsCreated: 1, presentCount: 5, absentCount: 1 });
  assert.deepEqual((await inputsOf(five.matchId)).map((d) => d.get("subjectUid")), [absent]);
  assert.equal((await matchOf(five.matchId)).seasonPhase, "matched");
});

test("A4 [full stamps] no input at all — by the stamp list, and by a completed check-in", async () => {
  const start = Date.now() + 3 * HOUR;
  const byList = await seedMeeting({ start, stamped: "all" });
  assert.deepEqual(
    await closeSeasonMeetingAttendance(db, byList.matchId, afterDeadline(start)),
    { status: "closed", outcome: "all_present", inputsCreated: 0, presentCount: 6, absentCount: 0 },
  );
  assert.equal((await inputsOf(byList.matchId)).length, 0);

  const completed = await seedMeeting({ start, stamped: "all", promiseStatus: "in_progress" });
  const r = await closeSeasonMeetingAttendance(db, completed.matchId, afterDeadline(start));
  assert.equal(r.status === "closed" && r.outcome, "all_present");
  assert.equal((await inputsOf(completed.matchId)).length, 0);
});

test("A5 a stamp recorded for an EARLIER schedule time is not a stamp of this schedule", async () => {
  const start = Date.now() + 3 * HOUR;
  const s = await seedMeeting({ start });
  await db.collection("chat_rooms").doc(s.roomId).collection("promises").doc(s.promiseId)
    .set({ safetyStamp: { meetupStampedUserIds: s.all, stampedForDateTimeMs: start - DAY } }, { merge: true });
  const r = await closeSeasonMeetingAttendance(db, s.matchId, afterDeadline(start));
  assert.deepEqual(r, { status: "closed", outcome: "none", inputsCreated: 6, presentCount: 0, absentCount: 6 });
});

test("A6 [idempotent] repeated and concurrent runs record once", async () => {
  const start = Date.now() + 3 * HOUR;
  const s = await seedMeeting({ start, stamped: [] });
  const runs = await Promise.all([1, 2, 3, 4].map(() => closeSeasonMeetingAttendance(db, s.matchId, afterDeadline(start))));
  assert.equal(runs.filter((r) => r.status === "closed").length, 1, JSON.stringify(runs));
  assert.equal(runs.filter((r) => r.status === "already_closed").length, 3);
  const first = await inputsOf(s.matchId);
  assert.equal(first.length, 6);
  const closedAt = ((await matchOf(s.matchId)).attendance as Record<string, Timestamp>).closedAt.toMillis();
  const recordedAt = Object.fromEntries(first.map((d) => [d.id, (d.get("recordedAt") as Timestamp).toMillis()]));

  for (const later of [afterDeadline(start) + HOUR, afterDeadline(start) + 30 * DAY]) {
    assert.deepEqual(await closeSeasonMeetingAttendance(db, s.matchId, later), { status: "already_closed" });
  }
  const again = await inputsOf(s.matchId);
  assert.equal(again.length, 6);
  assert.deepEqual(Object.fromEntries(again.map((d) => [d.id, (d.get("recordedAt") as Timestamp).toMillis()])), recordedAt);
  assert.equal(((await matchOf(s.matchId)).attendance as Record<string, Timestamp>).closedAt.toMillis(), closedAt);
});

test("A7 [report without a stamp] the report is an input of its own, at once; the deadline adds the stamp input independently", async () => {
  const start = Date.now() - 20 * MIN; // past the 15-minute report grace (existing condition)
  const s = await seedMeeting({ start, stamped: [] });
  const reporter = s.left[1];
  const accused = s.right[2];
  // the reporter is present
  await db.collection("chat_rooms").doc(s.roomId).collection("promises").doc(s.promiseId)
    .set({ safetyStamp: { meetupStampedUserIds: [reporter], stampedForDateTimeMs: start } }, { merge: true });
  const before = await untouched(s);
  const calledAt = Date.now();
  const result = await report(reporter, s.matchId, accused);
  assert.equal(result.status, "no_show_reported");

  // (b) the report input exists before any deadline processing
  let inputs = await inputsOf(s.matchId);
  assert.equal(inputs.length, 1);
  const reportInput = inputs[0];
  assert.equal(reportInput.id, noShowReportInputId(s.matchId, String(result.reportId)));
  assert.equal(reportInput.get("reasonCode"), "no_show_report");
  assert.equal(reportInput.get("source"), "participant_report");
  assert.equal(reportInput.get("subjectUid"), accused);
  assert.equal(reportInput.get("reporterUid"), reporter);
  assert.equal(reportInput.get("reportId"), result.reportId);
  assert.equal(reportInput.get("scheduleStartAtMs"), start);
  assert.equal(reportInput.get("status"), "recorded");
  assert.ok((reportInput.get("recordedAt") as Timestamp).toMillis() >= calledAt - 5000);
  // the report opens a review (existing behaviour) and moves nothing else
  const afterReport = await untouched(s);
  assert.deepEqual({ ...afterReport, seasonPhase: "matched" }, before);
  assert.equal(afterReport.seasonPhase, "noshow_review");

  // a retry of the same report is one report and one input
  assert.equal((await report(reporter, s.matchId, accused)).duplicate, true);
  assert.equal((await inputsOf(s.matchId)).length, 1);

  // (a) the deadline: the accused has no stamp → a second, independent input
  const closed = await closeSeasonMeetingAttendance(db, s.matchId, afterDeadline(start));
  assert.deepEqual(closed, { status: "closed", outcome: "partial", inputsCreated: 5, presentCount: 1, absentCount: 5 });
  inputs = await inputsOf(s.matchId);
  const ofAccused = inputs.filter((d) => d.get("subjectUid") === accused).map((d) => d.get("reasonCode")).sort();
  assert.deepEqual(ofAccused, ["no_show_report", "no_valid_safety_stamp"]);
  assert.equal(inputs.filter((d) => d.get("subjectUid") === reporter).length, 0, "the reporter stamped: no input about them");
  const m = await matchOf(s.matchId);
  assert.equal((m.attendance as Record<string, unknown>).noShowReportCount, 1);
  assert.equal(m.seasonPhase, "noshow_review", "the closure does not decide the review");
  assert.deepEqual({ ...(await untouched(s)), seasonPhase: "matched" }, before);
});

test("A8 [report with a stamp] a participant with a valid stamp cannot be reported (existing condition): no report, no input", async () => {
  const start = Date.now() - 20 * MIN;
  const s = await seedMeeting({ start });
  const accused = s.right[0];
  await db.collection("chat_rooms").doc(s.roomId).collection("promises").doc(s.promiseId)
    .set({ safetyStamp: { meetupStampedUserIds: [accused], stampedForDateTimeMs: start } }, { merge: true });
  await assert.rejects(
    report(s.left[0], s.matchId, accused),
    (error: HttpsError) => error.code === "failed-precondition" && error.message === "accused_checked_in",
  );
  assert.equal((await inputsOf(s.matchId)).length, 0);
  assert.equal((await matchOf(s.matchId)).seasonPhase, "matched");
  // the deadline then records the five others; nothing about the accused
  const closed = await closeSeasonMeetingAttendance(db, s.matchId, afterDeadline(start));
  assert.equal(closed.status === "closed" && closed.inputsCreated, 5);
  assert.equal((await inputsOf(s.matchId)).filter((d) => d.get("subjectUid") === accused).length, 0);
});

test("A9 a report arriving after the deadline is still an input; nothing is reopened or re-recorded", async () => {
  const start = Date.now() - 3 * HOUR;
  const s = await seedMeeting({ start });
  await closeSeasonMeetingAttendance(db, s.matchId, Date.now());
  assert.equal((await inputsOf(s.matchId)).length, 6);
  const result = await report(s.left[0], s.matchId, s.right[1]);
  assert.equal(result.status, "no_show_reported");
  const inputs = await inputsOf(s.matchId);
  assert.equal(inputs.length, 7);
  assert.equal(inputs.filter((d) => d.get("reasonCode") === "no_show_report").length, 1);
  assert.deepEqual(await closeSeasonMeetingAttendance(db, s.matchId, Date.now()), { status: "already_closed" });
  assert.equal((await inputsOf(s.matchId)).length, 7);
});

test("A10 [withdrawal mid-way] a participant whose account is gone is counted absent, without a new record about them; a restricted one is recorded", async () => {
  const start = Date.now() + 3 * HOUR;
  const s = await seedMeeting({ start, stamped: [] });
  const gone = s.left[2];
  const suspended = s.right[1];
  await db.collection("users").doc(gone).delete();
  await db.collection("users").doc(suspended).set({ status: "suspended", isActive: false }, { merge: true });
  const r = await closeSeasonMeetingAttendance(db, s.matchId, afterDeadline(start));
  assert.deepEqual(r, { status: "closed", outcome: "none", inputsCreated: 5, presentCount: 0, absentCount: 6 });
  const inputs = await inputsOf(s.matchId);
  assert.equal(inputs.filter((d) => d.get("subjectUid") === gone).length, 0);
  assert.equal(inputs.find((d) => d.get("subjectUid") === suspended)?.get("accountState"), "restricted");
  const attendance = (await matchOf(s.matchId)).attendance as Record<string, unknown>;
  assert.equal(attendance.absentWithoutAccountCount, 1);
  assert.equal((await db.collection("users").doc(gone).get()).exists, false, "the closure does not recreate an account document");
});

test("A11 the schedule in force after a cancelled / re-requested promise is still the one judged (lock, not the request)", async () => {
  const start = Date.now() + 3 * HOUR;
  for (const promiseStatus of ["cancelled", "requested", "rejected"]) {
    const s = await seedMeeting({ start, promiseStatus });
    await db.collection("chat_rooms").doc(s.roomId).collection("promises").doc(s.promiseId)
      .set({ safetyStamp: { meetupStampedUserIds: [s.left[0]], stampedForDateTimeMs: start } }, { merge: true });
    const r = await closeSeasonMeetingAttendance(db, s.matchId, afterDeadline(start));
    assert.deepEqual(r, { status: "closed", outcome: "partial", inputsCreated: 5, presentCount: 1, absentCount: 5 }, promiseStatus);
  }
});

test("A12 a meeting without a schedule has no deadline; a broken record leaves the queue without being judged", async () => {
  const start = Date.now() + 3 * HOUR;
  const unscheduled = await seedMeeting({ start });
  await matchRef(unscheduled.matchId).collection("serverState").doc("schedule").delete();
  assert.deepEqual(await closeSeasonMeetingAttendance(db, unscheduled.matchId, afterDeadline(start)), { status: "not_scheduled" });
  assert.equal((await matchOf(unscheduled.matchId)).attendanceDueAtMs, undefined);
  assert.equal((await inputsOf(unscheduled.matchId)).length, 0);

  const broken = await seedMeeting({ start });
  await matchRef(broken.matchId).update({ leftMemberUids: [broken.left[0]] });
  const r = await closeSeasonMeetingAttendance(db, broken.matchId, afterDeadline(start));
  assert.deepEqual(r, { status: "invalid_record", reason: "participants_invalid" });
  const m = await matchOf(broken.matchId);
  assert.equal(m.attendanceDueAtMs, undefined);
  assert.equal(m.attendance, undefined);
  assert.equal((await inputsOf(broken.matchId)).length, 0);

  assert.deepEqual(await closeSeasonMeetingAttendance(db, fresh("nope"), Date.now()), { status: "missing" });
  assert.deepEqual(await closeSeasonMeetingAttendance(db, "bad/id", Date.now()), { status: "invalid_record", reason: "meeting_id" });
});

test("A13 the lock trigger keeps attendanceDueAtMs in line with the active schedule", async () => {
  const start = Date.now() + 3 * HOUR;
  const s = await seedMeeting({ start });
  await matchRef(s.matchId).update({ attendanceDueAtMs: 1 }); // drifted value
  assert.equal(await reconcileSeasonScheduleLock(db, s.roomId, s.promiseId), "unchanged");
  assert.equal((await matchOf(s.matchId)).attendanceDueAtMs, seasonAttendanceDueAtMs(start));

  // a new confirmed time moves it
  const promise = db.collection("chat_rooms").doc(s.roomId).collection("promises").doc(s.promiseId);
  await promise.set({ dateTime: Timestamp.fromMillis(start + DAY) }, { merge: true });
  assert.equal(await reconcileSeasonScheduleLock(db, s.roomId, s.promiseId), "observed");
  assert.equal((await matchOf(s.matchId)).attendanceDueAtMs, seasonAttendanceDueAtMs(start + DAY));

  // cancelling the promise keeps the schedule and therefore the deadline
  await promise.set({ status: "cancelled" }, { merge: true });
  assert.equal(await reconcileSeasonScheduleLock(db, s.roomId, s.promiseId), "kept");
  assert.equal((await matchOf(s.matchId)).attendanceDueAtMs, seasonAttendanceDueAtMs(start + DAY));

  // closed for this schedule: the trigger does not put it back
  await closeSeasonMeetingAttendance(db, s.matchId, afterDeadline(start + DAY));
  assert.equal(await reconcileSeasonScheduleLock(db, s.roomId, s.promiseId), "kept");
  assert.equal((await matchOf(s.matchId)).attendanceDueAtMs, undefined);

  // the promise document is deleted (Admin): no schedule, no deadline
  const t = await seedMeeting({ start });
  await db.collection("chat_rooms").doc(t.roomId).collection("promises").doc(t.promiseId).delete();
  assert.equal(await reconcileSeasonScheduleLock(db, t.roomId, t.promiseId), "released");
  assert.equal((await matchOf(t.matchId)).attendanceDueAtMs, undefined);
});

test("A14 a confirmed time the lock has not observed yet is not judged; the closure nudges the lock and the next run decides", async () => {
  const start = Date.now() + 3 * HOUR;
  const s = await seedMeeting({ start });
  // the promise was confirmed for a later time; the trigger event was lost
  await db.collection("chat_rooms").doc(s.roomId).collection("promises").doc(s.promiseId)
    .set({ dateTime: Timestamp.fromMillis(start + DAY) }, { merge: true });
  assert.deepEqual(await closeSeasonMeetingAttendance(db, s.matchId, afterDeadline(start)), { status: "schedule_unsettled" });
  assert.equal((await inputsOf(s.matchId)).length, 0);
  const m = await matchOf(s.matchId);
  assert.equal(m.attendance, undefined);
  assert.equal(m.attendanceDueAtMs, seasonAttendanceDueAtMs(start + DAY), "the lock moved, and the deadline with it");
  assert.deepEqual(await closeSeasonMeetingAttendance(db, s.matchId, afterDeadline(start)), { status: "not_due" });
  const r = await closeSeasonMeetingAttendance(db, s.matchId, afterDeadline(start + DAY));
  assert.equal(r.status, "closed");
});

// ---------------------------------------------------------------------------
// The end of "in progress": the teams are free again, whatever the head count.
// ---------------------------------------------------------------------------
type TeamSpec = { teamId: string; memberUids: string[] };
const resolveUser = async (request: CallableRequest<unknown>) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "auth required");
  return { userId: uid };
};
const callable = (uid: string, data: Record<string, unknown>) =>
  ({ data, auth: { uid }, rawRequest: {} }) as unknown as CallableRequest<unknown>;
const snapshotOf = (team: TeamSpec) => ({
  groupId: team.teamId,
  membersSnapshot: team.memberUids.map((uid) => ({ uid, nickname: uid, displayName: uid })),
});
async function seedTeam(tag: string): Promise<TeamSpec> {
  const team = { teamId: fresh(`team${tag}`), memberUids: [fresh(`${tag}1`), fresh(`${tag}2`), fresh(`${tag}3`)] };
  for (const uid of team.memberUids) {
    await db.collection("users").doc(uid).set({
      status: "active", isActive: true, dataPartition: "production", heartBalance: HEARTS,
      onboarding: { campusLifeZones: ["sinchon"] },
    });
  }
  await db.collection("meetingGroups").doc(team.teamId).set({
    memberUids: team.memberUids, memberCount: 3,
    membersSnapshot: team.memberUids.map((uid) => ({ uid, nickname: uid, campusLifeZones: ["sinchon"] })),
    active: true, status: "open",
  });
  return team;
}
async function seedSpin(requesting: TeamSpec, matched: TeamSpec): Promise<string> {
  const resultId = fresh("spin");
  await db.collection("eventTeamMatches").doc(resultId).set({
    dateKey: "20261222",
    groupIds: [requesting.teamId, matched.teamId],
    participantUids: [...requesting.memberUids, ...matched.memberUids],
    requestingTeamSnapshot: snapshotOf(requesting),
    matchedTeamSnapshot: snapshotOf(matched),
    status: "created",
  });
  return resultId;
}

test("A15 [no meeting stays in progress] a team is bound to its open meeting, and free to match again once the attendance deadline has been processed", async () => {
  const createFn = createTeamMeetingRequestFunction(db, resolveUser);
  const respondFn = createRespondTeamMeetingRequestFunction(db, resolveUser);
  const [a, b, c] = await Promise.all([seedTeam("a"), seedTeam("b"), seedTeam("c")]);

  // A and B match: the room opens.
  const ab = (await createFn.run(callable(a.memberUids[0], { sourceResultId: await seedSpin(a, b), viewerGroupId: a.teamId }))) as Record<string, unknown>;
  const accepted = (await respondFn.run(callable(b.memberUids[0], { requestId: ab.requestId, accept: true }))) as Record<string, unknown>;
  const matchId = String(accepted.matchId);
  const roomId = seasonMeetingChatRoomId(matchId);

  // While that meeting is open, A cannot be matched with C.
  const ac = (await createFn.run(callable(a.memberUids[0], { sourceResultId: await seedSpin(a, c), viewerGroupId: a.teamId }))) as Record<string, unknown>;
  await assert.rejects(
    respondFn.run(callable(c.memberUids[0], { requestId: ac.requestId, accept: true })),
    (error: HttpsError) => error.code === "failed-precondition",
  );

  // The meeting gets a schedule, and its deadline passes with two no-shows.
  const start = Date.now() + 3 * HOUR;
  const promiseId = fresh("p");
  const all = [...a.memberUids, ...b.memberUids];
  await db.collection("chat_rooms").doc(roomId).collection("promises").doc(promiseId).set({
    promiseId, requestedBy: a.memberUids[0], requestedTo: b.memberUids[0], status: "confirmed",
    dateTime: Timestamp.fromMillis(start),
    safetyStamp: { meetupStampedUserIds: all.slice(0, 4), stampedForDateTimeMs: start },
  });
  await db.collection("chat_rooms").doc(roomId).set({ activePromise: { promiseId } }, { merge: true });
  assert.equal(await reconcileSeasonScheduleLock(db, roomId, promiseId), "observed");
  assert.equal((await matchOf(matchId)).attendanceDueAtMs, seasonAttendanceDueAtMs(start));
  const closed = await closeSeasonMeetingAttendance(db, matchId, afterDeadline(start));
  assert.deepEqual(closed, { status: "closed", outcome: "partial", inputsCreated: 2, presentCount: 4, absentCount: 2 });

  // The meeting is over for its teams: the room and the record stay …
  const m = await matchOf(matchId);
  assert.equal(m.seasonPhase, "matched");
  assert.equal(m.status, "active");
  assert.equal((await db.collection("chat_rooms").doc(roomId).get()).get("status"), "active");
  // … the very request that was refused can now be accepted (A is free) …
  const second = (await respondFn.run(callable(c.memberUids[0], { requestId: ac.requestId, accept: true }))) as Record<string, unknown>;
  assert.equal(second.status, "accepted");
  assert.notEqual(second.matchId, matchId);
  // … and so is B.
  const d = await seedTeam("d");
  const bd = (await createFn.run(callable(b.memberUids[0], { sourceResultId: await seedSpin(b, d), viewerGroupId: b.teamId }))) as Record<string, unknown>;
  const third = (await respondFn.run(callable(d.memberUids[0], { requestId: bd.requestId, accept: true }))) as Record<string, unknown>;
  assert.equal(third.status, "accepted");
});

test("A15b the same two teams may meet again after a closed meeting; not while it is open", async () => {
  const createFn = createTeamMeetingRequestFunction(db, resolveUser);
  const respondFn = createRespondTeamMeetingRequestFunction(db, resolveUser);
  const [e, f] = await Promise.all([seedTeam("e"), seedTeam("f")]);
  const first = (await createFn.run(callable(e.memberUids[0], { sourceResultId: await seedSpin(e, f), viewerGroupId: e.teamId }))) as Record<string, unknown>;
  const accepted = (await respondFn.run(callable(f.memberUids[0], { requestId: first.requestId, accept: true }))) as Record<string, unknown>;
  const matchId = String(accepted.matchId);
  const roomId = seasonMeetingChatRoomId(matchId);
  // open meeting: a new request for the pair is refused (existing condition)
  await assert.rejects(
    createFn.run(callable(e.memberUids[0], { sourceResultId: await seedSpin(e, f), viewerGroupId: e.teamId })),
    (error: HttpsError) => error.code === "failed-precondition",
  );
  const start = Date.now() + 3 * HOUR;
  const promiseId = fresh("p");
  await db.collection("chat_rooms").doc(roomId).collection("promises").doc(promiseId).set({
    promiseId, requestedBy: e.memberUids[0], requestedTo: f.memberUids[0], status: "confirmed",
    dateTime: Timestamp.fromMillis(start),
    safetyStamp: { meetupStampedUserIds: [...e.memberUids, ...f.memberUids], stampedForDateTimeMs: start },
  });
  await db.collection("chat_rooms").doc(roomId).set({ activePromise: { promiseId } }, { merge: true });
  assert.equal(await reconcileSeasonScheduleLock(db, roomId, promiseId), "observed");
  const closed = await closeSeasonMeetingAttendance(db, matchId, afterDeadline(start));
  assert.equal(closed.status === "closed" && closed.outcome, "all_present");
  const again = (await createFn.run(callable(f.memberUids[1], { sourceResultId: await seedSpin(f, e), viewerGroupId: f.teamId }))) as Record<string, unknown>;
  const reAccepted = (await respondFn.run(callable(e.memberUids[2], { requestId: again.requestId, accept: true }))) as Record<string, unknown>;
  assert.equal(reAccepted.status, "accepted");
  assert.notEqual(reAccepted.matchId, matchId, "a new meeting with a room of its own");
  assert.equal((await db.collection("chat_rooms").doc(roomId).get()).exists, true, "the first room is untouched");
});

// ---------------------------------------------------------------------------
// The scheduled sweep (last: it processes every due meeting of this namespace).
// ---------------------------------------------------------------------------
test("A16 [sweep] bounded pages over due meetings only; a second run finds nothing; one bad record does not starve the rest", async () => {
  // Drain whatever earlier tests left due, so the counts below are this test's.
  const base = Date.now() + 400 * DAY;
  await sweepOverdueSeasonMeetingAttendance({ firestore: db, nowMs: () => base, pageSize: 50 });

  const start = base + HOUR;
  const due = await Promise.all([0, 1, 2, 3, 4].map(() => seedMeeting({ start, stamped: [] })));
  const notDue = await seedMeeting({ start: start + 10 * DAY });
  const broken = await seedMeeting({ start });
  await matchRef(broken.matchId).update({ rightMemberUids: [] });
  const now = afterDeadline(start);

  // a document budget smaller than the queue: the run stops and says so
  const bounded = await sweepOverdueSeasonMeetingAttendance({ firestore: db, nowMs: () => now, pageSize: 2, maxDocs: 3 });
  assert.equal(bounded.scanned, 3);
  assert.equal(bounded.exhausted, false);

  const failures: unknown[] = [];
  const rest = await sweepOverdueSeasonMeetingAttendance({ firestore: db, nowMs: () => now, pageSize: 2, onFailure: (e) => failures.push(e) });
  assert.equal(rest.exhausted, true);
  assert.equal(failures.length, 0);
  assert.equal(bounded.closed + rest.closed, 5);
  assert.equal(bounded.skipped + rest.skipped, 1, "the broken record was taken out of the queue, not judged");
  for (const s of due) {
    assert.equal(((await matchOf(s.matchId)).attendance as Record<string, unknown>).outcome, "none");
    assert.equal((await inputsOf(s.matchId)).length, 6);
  }
  assert.equal((await matchOf(notDue.matchId)).attendance, undefined);
  assert.equal((await inputsOf(notDue.matchId)).length, 0);
  assert.equal((await matchOf(broken.matchId)).attendance, undefined);

  const again = await sweepOverdueSeasonMeetingAttendance({ firestore: db, nowMs: () => now });
  assert.deepEqual(
    { scanned: again.scanned, closed: again.closed, pages: again.pages, exhausted: again.exhausted },
    { scanned: 0, closed: 0, pages: 0, exhausted: true },
  );
  for (const s of due) assert.equal((await inputsOf(s.matchId)).length, 6);
});
