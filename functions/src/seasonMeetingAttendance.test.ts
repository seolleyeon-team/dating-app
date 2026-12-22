/**
 * AUD-04 — pure parts of the season attendance deadline.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  SAFETY_STAMP_CLOCK_SKEW_GRACE_MS,
  SAFETY_STAMP_MEETUP_CLOSE_AFTER_MS,
} from "./safetyStamp";
import {
  NO_SHOW_REASON_NO_VALID_STAMP,
  NO_SHOW_REASON_REPORT,
  buildNoShowReportInput,
  decideSeasonAttendance,
  noShowReportInputId,
  noValidStampInputId,
  type AttendanceAccountState,
} from "./seasonMeetingAttendance";
import {
  SEASON_ATTENDANCE_DEADLINE_AFTER_START_MS,
  SEASON_ATTENDANCE_SETTLE_MS,
  closedAttendanceStartMs,
  expectedAttendanceDueAtMs,
  isSeasonAttendanceClosed,
  seasonAttendanceDueAtMs,
} from "./seasonMeetingAuthority";
import { isOccupyingTeamMatch } from "./teamMeetingRequest";

const P = ["l1", "l2", "l3", "r1", "r2", "r3"];
const active = (uids: string[], overrides: Record<string, AttendanceAccountState> = {}) =>
  Object.fromEntries(uids.map((uid) => [uid, overrides[uid] ?? "active"])) as Record<string, AttendanceAccountState>;

test("the attendance deadline is the last instant an arrival stamp is accepted — not a new policy value", () => {
  assert.equal(
    SEASON_ATTENDANCE_DEADLINE_AFTER_START_MS,
    SAFETY_STAMP_MEETUP_CLOSE_AFTER_MS + SAFETY_STAMP_CLOCK_SKEW_GRACE_MS,
  );
  const start = 1_800_000_000_000;
  assert.equal(seasonAttendanceDueAtMs(start), start + SEASON_ATTENDANCE_DEADLINE_AFTER_START_MS + SEASON_ATTENDANCE_SETTLE_MS);
  assert.ok(SEASON_ATTENDANCE_SETTLE_MS > 0);
});

test("0 / partial / full stamps: who is present, who gets an input, the outcome", () => {
  const none = decideSeasonAttendance({ participants: P, checkedIn: new Set(), accountStates: active(P) });
  assert.equal(none.outcome, "none");
  assert.deepEqual(none.absent, P);
  assert.deepEqual(none.present, []);

  const partial = decideSeasonAttendance({ participants: P, checkedIn: new Set(["l1", "r2"]), accountStates: active(P) });
  assert.equal(partial.outcome, "partial");
  assert.deepEqual(partial.present, ["l1", "r2"]);
  assert.deepEqual(partial.absent, ["l2", "l3", "r1", "r3"]);

  const five = decideSeasonAttendance({ participants: P, checkedIn: new Set(P.slice(0, 5)), accountStates: active(P) });
  assert.equal(five.outcome, "partial");
  assert.deepEqual(five.absent, ["r3"]);

  const full = decideSeasonAttendance({ participants: P, checkedIn: new Set(P), accountStates: active(P) });
  assert.equal(full.outcome, "all_present");
  assert.deepEqual(full.absent, []);
});

test("a stamp of somebody who is not a participant counts for nobody", () => {
  const d = decideSeasonAttendance({ participants: P, checkedIn: new Set(["stranger"]), accountStates: active(P) });
  assert.equal(d.outcome, "none");
  assert.deepEqual(d.present, []);
});

test("withdrawal mid-way: a missing account is absent but gets no input; a restricted one still does", () => {
  const d = decideSeasonAttendance({
    participants: P,
    checkedIn: new Set(["l1"]),
    accountStates: active(P, { l2: "missing", r1: "restricted" }),
  });
  assert.equal(d.outcome, "partial");
  assert.deepEqual(d.absentWithoutAccount, ["l2"]);
  assert.deepEqual(d.absent, ["l3", "r1", "r2", "r3"]);
});

test("input ids are deterministic per (meeting, participant, schedule) and per report", () => {
  const a = noValidStampInputId("m1", "u1", 1000);
  assert.equal(a, noValidStampInputId("m1", "u1", 1000));
  assert.notEqual(a, noValidStampInputId("m1", "u1", 2000), "a new schedule is a new input");
  assert.notEqual(a, noValidStampInputId("m1", "u2", 1000));
  assert.notEqual(a, noValidStampInputId("m2", "u1", 1000));
  assert.match(a, /^st_[A-Za-z0-9_-]+$/);
  const r = noShowReportInputId("m1", "report1");
  assert.equal(r, noShowReportInputId("m1", "report1"));
  assert.notEqual(r, noShowReportInputId("m1", "report2"));
  assert.match(r, /^rp_[A-Za-z0-9_-]+$/);
  assert.notEqual(NO_SHOW_REASON_NO_VALID_STAMP, NO_SHOW_REASON_REPORT);
});

test("the report input is an input: reason code, subject, no sanction / amount / decision field", () => {
  const input = buildNoShowReportInput({
    meetingId: "m1", reportId: "rep1", reporterUid: "l1", accusedUid: "r1", scheduleStartAtMs: 1000, nowMs: 5000,
  });
  assert.equal(input.reasonCode, "no_show_report");
  assert.equal(input.subjectUid, "r1");
  assert.equal(input.reporterUid, "l1");
  assert.equal(input.status, "recorded");
  assert.equal(input.scheduleStartAtMs, 1000);
  assert.deepEqual(
    Object.keys(input).sort(),
    ["evaluatedAtMs", "meetingId", "reasonCode", "recordedAt", "reportId", "reporterUid", "scheduleStartAtMs", "source", "status", "subjectUid"],
  );
});

test("closure marker: read, due time while open, none once that schedule is recorded", () => {
  assert.equal(closedAttendanceStartMs(null), null);
  assert.equal(closedAttendanceStartMs({}), null);
  assert.equal(closedAttendanceStartMs({ attendance: "x" }), null);
  assert.equal(closedAttendanceStartMs({ attendance: { scheduleStartAtMs: 1000 } }), null, "no closedAt: not closed");
  const closed = { attendance: { closedAt: new Date(), scheduleStartAtMs: 1000 } };
  assert.equal(closedAttendanceStartMs(closed), 1000);
  assert.equal(isSeasonAttendanceClosed(closed), true);
  assert.equal(isSeasonAttendanceClosed({}), false);
  assert.equal(expectedAttendanceDueAtMs({}, null), null);
  assert.equal(expectedAttendanceDueAtMs({}, 1000), seasonAttendanceDueAtMs(1000));
  assert.equal(expectedAttendanceDueAtMs(closed, 1000), null);
  assert.equal(expectedAttendanceDueAtMs(closed, 2000), seasonAttendanceDueAtMs(2000));
});

test("a meeting whose attendance is closed no longer occupies its teams; an open one still does", () => {
  const open = { status: "active", seasonPhase: "matched" };
  assert.equal(isOccupyingTeamMatch(open), true);
  assert.equal(isOccupyingTeamMatch({ ...open, seasonPhase: "noshow_review" }), true);
  const closed = { closedAt: new Date(), scheduleStartAtMs: 1000 };
  assert.equal(isOccupyingTeamMatch({ ...open, attendance: closed }), false);
  assert.equal(isOccupyingTeamMatch({ ...open, seasonPhase: "noshow_review", attendance: closed }), false);
  // unchanged conditions
  assert.equal(isOccupyingTeamMatch({ status: "cancelled", seasonPhase: "matched" }), false);
  assert.equal(isOccupyingTeamMatch({ status: "active", seasonPhase: "cancelled" }), false);
  assert.equal(isOccupyingTeamMatch({ status: "active", seasonPhase: "completed" }), false);
});
