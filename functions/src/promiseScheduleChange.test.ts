/**
 * AUD-07 — pure parts of the schedule-change proposal.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { Timestamp } from "firebase-admin/firestore";

import {
  SCHEDULE_CHANGE_LOCK_BEFORE_START_MS,
  SCHEDULE_CHANGE_MESSAGE_TYPE,
  SCHEDULE_CHANGE_TTL_MS,
  evaluateScheduleChangeLock,
  isPendingProposalExpired,
  parseProposedSchedule,
  placeDiffers,
  scheduleChangeExpiresAtMs,
  scheduleChangeProposalId,
} from "./promiseScheduleChange";
import {
  SAFETY_STAMP_CLOCK_SKEW_GRACE_MS,
  SAFETY_STAMP_MEETUP_OPEN_BEFORE_MS,
} from "./safetyStamp";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const NOW = 1_800_000_000_000;
const confirmed = (startMs: number, extra: Record<string, unknown> = {}) => ({
  status: "confirmed",
  dateTime: Timestamp.fromMillis(startMs),
  place: "cafe",
  placeCategory: "cafe",
  ...extra,
});

test("the schedule locks exactly when the server starts accepting arrival stamps", () => {
  assert.equal(
    SCHEDULE_CHANGE_LOCK_BEFORE_START_MS,
    SAFETY_STAMP_MEETUP_OPEN_BEFORE_MS + SAFETY_STAMP_CLOCK_SKEW_GRACE_MS,
  );
});

test("the proposal card type is not a promise_* type (clients may update promise_* cards)", () => {
  assert.equal(SCHEDULE_CHANGE_MESSAGE_TYPE, "schedule_change_request");
  assert.equal(/^promise_/.test(SCHEDULE_CHANGE_MESSAGE_TYPE), false);
});

test("lock: only a confirmed promise with a readable time, before the stamp window", () => {
  const start = NOW + 3 * HOUR;
  assert.deepEqual(evaluateScheduleChangeLock({ nowMs: NOW, promise: confirmed(start), seasonMatch: null }), { locked: false, baseDateTimeMs: start });
  for (const status of ["requested", "in_progress", "completed", "cancelled", "rejected", ""]) {
    const r = evaluateScheduleChangeLock({ nowMs: NOW, promise: confirmed(start, { status }), seasonMatch: null });
    assert.deepEqual(r, { locked: true, reason: "promise_not_confirmed" }, status);
  }
  assert.deepEqual(
    evaluateScheduleChangeLock({ nowMs: NOW, promise: { status: "confirmed", dateTime: "soon" }, seasonMatch: null }),
    { locked: true, reason: "time_missing" },
  );
  // boundary: one millisecond before the window is still open, the instant itself is locked
  const edge = start - SCHEDULE_CHANGE_LOCK_BEFORE_START_MS;
  assert.equal(evaluateScheduleChangeLock({ nowMs: edge - 1, promise: confirmed(start), seasonMatch: null }).locked, false);
  assert.deepEqual(evaluateScheduleChangeLock({ nowMs: edge, promise: confirmed(start), seasonMatch: null }), { locked: true, reason: "window_open" });
  // started / past
  assert.deepEqual(evaluateScheduleChangeLock({ nowMs: start + 1, promise: confirmed(start), seasonMatch: null }), { locked: true, reason: "window_open" });
  assert.deepEqual(evaluateScheduleChangeLock({ nowMs: start + 30 * 24 * HOUR, promise: confirmed(start), seasonMatch: null }), { locked: true, reason: "window_open" });
});

test("lock: an arrival stamp for this schedule locks it; a stamp for an older time does not; an unmarked one does", () => {
  const start = NOW + 3 * HOUR;
  const withStamp = (stamp: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    evaluateScheduleChangeLock({ nowMs: NOW, promise: confirmed(start, { safetyStamp: stamp, ...extra }), seasonMatch: null });
  assert.deepEqual(withStamp({ meetupStampedUserIds: ["a"], stampedForDateTimeMs: start }), { locked: true, reason: "stamped" });
  assert.equal(withStamp({ meetupStampedUserIds: ["a"], stampedForDateTimeMs: start - HOUR }).locked, false);
  assert.deepEqual(withStamp({ meetupStampedUserIds: ["a"] }), { locked: true, reason: "stamped" });
  assert.deepEqual(withStamp({ stampedUserIds: ["a"] }), { locked: true, reason: "stamped" });
  assert.equal(withStamp({ meetupStampedUserIds: [] }).locked, false);
  assert.deepEqual(withStamp({}, { meetupCompletedAt: Timestamp.fromMillis(NOW) }), { locked: true, reason: "stamped" });
});

test("lock: a season meeting that is cancelled, completed or past its attendance deadline", () => {
  const start = NOW + 3 * HOUR;
  const check = (seasonMatch: Record<string, unknown>) => evaluateScheduleChangeLock({ nowMs: NOW, promise: confirmed(start), seasonMatch });
  assert.equal(check({ status: "active", seasonPhase: "matched" }).locked, false);
  assert.equal(check({ status: "active", seasonPhase: "noshow_review" }).locked, false);
  for (const match of [
    { status: "active", seasonPhase: "cancelled" },
    { status: "active", seasonPhase: "completed" },
    { status: "cancelled", seasonPhase: "matched" },
    { status: "expired", seasonPhase: "matched" },
    { status: "active", seasonPhase: "matched", attendance: { closedAt: new Date(), scheduleStartAtMs: 1 } },
  ]) {
    assert.deepEqual(check(match), { locked: true, reason: "season_meeting_closed" }, JSON.stringify(match));
  }
});

test("expiry: 24 hours, or the lock of the confirmed schedule, whichever is first — server clock only", () => {
  const far = NOW + 10 * 24 * HOUR;
  assert.equal(scheduleChangeExpiresAtMs(NOW, far), NOW + SCHEDULE_CHANGE_TTL_MS);
  const near = NOW + 2 * HOUR;
  assert.equal(scheduleChangeExpiresAtMs(NOW, near), near - SCHEDULE_CHANGE_LOCK_BEFORE_START_MS);

  const lock = evaluateScheduleChangeLock({ nowMs: NOW, promise: confirmed(far), seasonMatch: null });
  const proposal = { baseDateTimeMs: far, expiresAtMs: NOW + HOUR, dateTimeMs: far + HOUR };
  assert.equal(isPendingProposalExpired({ nowMs: NOW, proposal, lock }), false);
  assert.equal(isPendingProposalExpired({ nowMs: NOW + HOUR, proposal, lock }), true, "at the expiry instant");
  assert.equal(isPendingProposalExpired({ nowMs: NOW, proposal: { ...proposal, expiresAtMs: null }, lock }), true);
  assert.equal(isPendingProposalExpired({ nowMs: NOW, proposal: { ...proposal, baseDateTimeMs: far - 1 }, lock }), true, "made against another schedule");
  assert.equal(isPendingProposalExpired({ nowMs: NOW, proposal: { ...proposal, dateTimeMs: NOW }, lock }), true, "the proposed time has passed");
  assert.equal(isPendingProposalExpired({ nowMs: NOW, proposal: { ...proposal, dateTimeMs: null }, lock }), true);
  assert.equal(isPendingProposalExpired({ nowMs: NOW, proposal, lock: { locked: true, reason: "window_open" } }), true);
});

test("request parsing: bounds of the promise card, nothing else read", () => {
  const ok = parseProposedSchedule({ dateTimeMs: NOW + HOUR, place: "  new place ", placeCategory: "cafe", placeLat: 37.5, placeLng: 126.9 });
  assert.deepEqual(ok, {
    dateTimeMs: NOW + HOUR, place: "new place", placeCategory: "cafe",
    placeId: null, placeAddress: null, placeLat: 37.5, placeLng: 126.9,
  });
  assert.equal(parseProposedSchedule({ dateTimeMs: NOW, place: "p" }).placeCategory, "");
  for (const bad of [
    { place: "p" },
    { dateTimeMs: "1", place: "p" },
    { dateTimeMs: 1.5, place: "p" },
    { dateTimeMs: -1, place: "p" },
    { dateTimeMs: NOW, place: "" },
    { dateTimeMs: NOW, place: "   " },
    { dateTimeMs: NOW, place: "x".repeat(201) },
    { dateTimeMs: NOW, place: 3 },
    { dateTimeMs: NOW, place: "p", placeCategory: "x".repeat(51) },
    { dateTimeMs: NOW, place: "p", placeCategory: 1 },
    { dateTimeMs: NOW, place: "p", placeLat: 91 },
    { dateTimeMs: NOW, place: "p", placeLng: "126" },
    { dateTimeMs: NOW, place: "p", placeId: "x".repeat(201) },
    { dateTimeMs: NOW, place: "p", placeAddress: 5 },
  ]) {
    assert.throws(
      () => parseProposedSchedule(bad as Record<string, unknown>),
      (error: Error & { code?: string }) => error.code === "invalid-argument" && error.message === "schedule_change_args_invalid",
      JSON.stringify(bad),
    );
  }
});

test("place comparison and proposal ids", () => {
  const promise = { place: "cafe", placeCategory: "cafe", placeLat: 1, placeLng: 2 };
  const same = { dateTimeMs: 1, place: "cafe", placeCategory: "cafe", placeId: null, placeAddress: null, placeLat: 1, placeLng: 2 };
  assert.equal(placeDiffers(promise, same), false);
  assert.equal(placeDiffers(promise, { ...same, place: "bar" }), true);
  assert.equal(placeDiffers(promise, { ...same, placeLat: null }), true);
  const id = scheduleChangeProposalId("room", "promise", "uid", "request-1");
  assert.equal(id, scheduleChangeProposalId("room", "promise", "uid", "request-1"));
  assert.notEqual(id, scheduleChangeProposalId("room", "promise", "uid2", "request-1"));
  assert.notEqual(id, scheduleChangeProposalId("room", "promise", "uid", "request-2"));
  assert.match(id, /^pc_[0-9a-f]{40}$/);
});
