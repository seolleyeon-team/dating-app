/**
 * B-12 — submitSafetyStamp decides the stamp window with the SERVER clock, on
 * the real Firestore engine.
 *
 * The window (10 minutes before the promise time to 1 hour after; the goodbye
 * stamp within 24 hours of the server-recorded meetup completion) used to be
 * checked only by the client with the device clock. A caller could stamp
 * "arrived" days before the meeting, and that stamp is what the season
 * meeting no-show decision trusts.
 *
 * Run (repo root, JDK 21):
 *   ./functions/node_modules/.bin/tsc -p functions --outDir functions/.audit-lib
 *   npx firebase-tools@15.30.2 emulators:exec --only firestore --project demo-b12 \
 *     "node --test functions/.audit-lib/safetyStamp.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
if (getApps().length === 0) {
  initializeApp({ projectId: process.env.GCLOUD_PROJECT ?? "demo-b12" });
}

import { submitSafetyStamp } from "./safetyStamp";
import { prepareSafetyStampProximity } from "./safetyStampProximity";
import { createSeasonMeetingReportNoShowFunction } from "./seasonMeetingOperations";
import { reconcileSeasonScheduleLock } from "./seasonMeetingScheduleLock";

type Runnable = { run: (request: unknown) => Promise<unknown> };
type StampResult = { ok: true; alreadyStamped: boolean; phase: string; phaseCompleted: boolean };

const db = getFirestore();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
let seq = 0;
const fresh = (p: string) => `${p}_b12_${Date.now().toString(36)}_${++seq}`;

const A = "b12_a";
const B = "b12_b";
const OUTSIDER = "b12_outsider";

type Beacon = { serviceUuid: string; token: string };
type Preparation = { self: Beacon; targets: string[] };

function prepare(uid: string, roomId: string, promiseId: string) {
  return (prepareSafetyStampProximity as unknown as Runnable).run({
    data: { roomId, promiseId, platform: "android" },
    auth: { uid, token: {} },
    rawRequest: {},
  }) as Promise<Preparation>;
}

/**
 * What an honest phone standing next to an opposing-side participant reports:
 * that participant's server-issued beacon. Undefined when there is nothing to
 * observe (the caller or everybody else cannot get a beacon) — the stamp is
 * then sent without evidence, as an old client would.
 */
async function observedOpposingBeacon(uid: string, roomId: string, promiseId: string): Promise<Beacon | undefined> {
  try {
    const mine = await prepare(uid, roomId, promiseId);
    const room = await db.collection("chat_rooms").doc(roomId).get();
    for (const other of (room.get("participantIds") ?? []) as string[]) {
      if (other === uid) continue;
      try {
        const theirs = await prepare(other, roomId, promiseId);
        if (mine.targets.includes(theirs.self.serviceUuid)) return theirs.self;
      } catch {
        // not somebody who can advertise
      }
    }
  } catch {
    // the caller cannot prepare: the stamp itself says why
  }
  return undefined;
}

async function stamp(uid: string, data: Record<string, unknown>) {
  const proximity = "proximity" in data
    ? data.proximity
    : await observedOpposingBeacon(uid, String(data.roomId), String(data.promiseId));
  return (submitSafetyStamp as unknown as Runnable).run({
    data: { ...data, ...(proximity ? { proximity } : {}) },
    auth: { uid, token: {} },
    rawRequest: {},
  }) as Promise<StampResult>;
}

async function failure(promise: Promise<unknown>): Promise<{ code: string; reason: string }> {
  try {
    await promise;
  } catch (error) {
    const e = error as { code?: string; details?: { reason?: string } };
    return { code: String(e.code), reason: String(e.details?.reason ?? "") };
  }
  return { code: "ok", reason: "" };
}

async function seedPromise(params: {
  startOffsetMs: number;
  status?: string;
  safetyStamp?: Record<string, unknown>;
  extra?: Record<string, unknown>;
  active?: boolean;
}) {
  const roomId = fresh("room");
  const promiseId = fresh("promise");
  const dateTime = Timestamp.fromMillis(Date.now() + params.startOffsetMs);
  const status = params.status ?? "confirmed";
  const room = db.collection("chat_rooms").doc(roomId);
  // NEW-24: the callable reads the caller's account state on every call.
  await Promise.all(
    // OWNER-Q-07: an account in good standing has the server-written verified school mailbox.
    [A, B, OUTSIDER].map((uid) => db.collection("users").doc(uid).set({ status: "active", isActive: true, isStudentVerified: true, studentEmail: `${uid}@yonsei.ac.kr` })),
  );
  await room.set({
    roomId,
    participantIds: [A, B],
    ...(params.active === false
      ? {}
      : { activePromise: { promiseId, dateTime, place: "신촌", placeCategory: "cafe", status } }),
  });
  await room.collection("promises").doc(promiseId).set({
    promiseId,
    requestedBy: A,
    requestedTo: B,
    dateTime,
    place: "신촌",
    placeCategory: "cafe",
    status,
    ...(params.safetyStamp ? { safetyStamp: params.safetyStamp } : {}),
    ...(params.extra ?? {}),
  });
  return { roomId, promiseId, dateTime, ref: room.collection("promises").doc(promiseId), room };
}

test("B-12: inside the window both participants stamp and the server records the meetup with its own clock", async () => {
  const p = await seedPromise({ startOffsetMs: 5 * MINUTE });
  const first = await stamp(A, { roomId: p.roomId, promiseId: p.promiseId, phase: "meetup" });
  assert.deepEqual({ ...first }, { ok: true, alreadyStamped: false, phase: "meetup", phaseCompleted: false });
  const before = Date.now();
  const second = await stamp(B, { roomId: p.roomId, promiseId: p.promiseId, phase: "meetup" });
  assert.equal(second.phaseCompleted, true);
  const data = (await p.ref.get()).data() ?? {};
  assert.equal(data.status, "in_progress");
  const completedMs = (data.meetupCompletedAt as Timestamp).toMillis();
  assert.ok(Math.abs(completedMs - before) < MINUTE, "meetupCompletedAt is the server time of the write");
  assert.equal(data.safetyStamp.stampedForDateTimeMs, p.dateTime.toMillis());
});

test("B-12: device clock in the future — an arrival stamp days or hours before the meeting is refused and nothing is written", async () => {
  for (const startOffsetMs of [3 * DAY, 2 * HOUR, 20 * MINUTE]) {
    const p = await seedPromise({ startOffsetMs });
    // Whatever the client claims about time is ignored.
    const refused = await failure(stamp(A, {
      roomId: p.roomId,
      promiseId: p.promiseId,
      phase: "meetup",
      clientNowMs: p.dateTime.toMillis(),
      now: new Date(p.dateTime.toMillis()).toISOString(),
      verification: { verifiedAt: new Date(p.dateTime.toMillis()).toISOString(), method: "ble" },
    }));
    assert.deepEqual(refused, { code: "failed-precondition", reason: "too_early" });
    const data = (await p.ref.get()).data() ?? {};
    assert.equal(data.safetyStamp, undefined);
    assert.equal(data.status, "confirmed");
    assert.equal(((await p.room.get()).data() ?? {}).activePromise.safetyStamp, undefined);
  }
});

test("B-12: device clock in the past / safety stamp expiry — an arrival stamp after promise time + 1 hour is refused", async () => {
  for (const startOffsetMs of [-(HOUR + 10 * MINUTE), -5 * HOUR, -3 * DAY]) {
    const p = await seedPromise({ startOffsetMs });
    assert.deepEqual(
      await failure(stamp(A, { roomId: p.roomId, promiseId: p.promiseId, phase: "meetup" })),
      { code: "failed-precondition", reason: "too_late" },
    );
    assert.equal(((await p.ref.get()).data() ?? {}).safetyStamp, undefined);
  }
  // Still open 50 minutes after the promise time.
  const open = await seedPromise({ startOffsetMs: -50 * MINUTE });
  assert.equal((await stamp(A, { roomId: open.roomId, promiseId: open.promiseId, phase: "meetup" })).ok, true);
});

test("B-12: a retry of a stamp that was already recorded returns the same answer after the window closed", async () => {
  const startMs = Date.now() - 3 * HOUR;
  const p = await seedPromise({
    startOffsetMs: -3 * HOUR,
    safetyStamp: { meetupStampedUserIds: [A], goodbyeStampedUserIds: [], stampedForDateTimeMs: 0 },
  });
  await p.ref.update({ "safetyStamp.stampedForDateTimeMs": (await p.ref.get()).get("dateTime").toMillis() });
  assert.ok(startMs < Date.now());
  const again = await stamp(A, { roomId: p.roomId, promiseId: p.promiseId, phase: "meetup" });
  assert.equal(again.alreadyStamped, true);
  // The other participant, who never stamped, is too late.
  assert.equal((await failure(stamp(B, { roomId: p.roomId, promiseId: p.promiseId, phase: "meetup" }))).reason, "too_late");
});

test("B-12: promise time change — stamps for the old time do not carry over and the new time's window applies", async () => {
  const p = await seedPromise({ startOffsetMs: 5 * MINUTE });
  await stamp(A, { roomId: p.roomId, promiseId: p.promiseId, phase: "meetup" });
  // The promise is re-requested for next week and accepted again (server-side
  // equivalent of chat_service updatePromise + acceptPromise).
  const moved = Timestamp.fromMillis(Date.now() + 7 * DAY);
  await p.ref.update({ dateTime: moved, status: "confirmed" });
  await p.room.update({ "activePromise.dateTime": moved });
  assert.deepEqual(
    await failure(stamp(B, { roomId: p.roomId, promiseId: p.promiseId, phase: "meetup" })),
    { code: "failed-precondition", reason: "too_early" },
  );
  // A's stamp was for the old time: re-sending it is not "already stamped".
  assert.deepEqual(
    await failure(stamp(A, { roomId: p.roomId, promiseId: p.promiseId, phase: "meetup" })),
    { code: "failed-precondition", reason: "too_early" },
  );
});

test("B-12: an unconfirmed, cancelled or time-less promise accepts no stamp", async () => {
  const requested = await seedPromise({ startOffsetMs: 5 * MINUTE, status: "requested" });
  assert.equal((await failure(stamp(A, { roomId: requested.roomId, promiseId: requested.promiseId, phase: "meetup" }))).code, "failed-precondition");
  const cancelled = await seedPromise({ startOffsetMs: 5 * MINUTE, status: "cancelled" });
  assert.equal((await failure(stamp(A, { roomId: cancelled.roomId, promiseId: cancelled.promiseId, phase: "meetup" }))).code, "failed-precondition");
  const noTime = await seedPromise({ startOffsetMs: 5 * MINUTE });
  await noTime.ref.update({ dateTime: "2026-11-22T10:00:00Z" });
  assert.deepEqual(
    await failure(stamp(A, { roomId: noTime.roomId, promiseId: noTime.promiseId, phase: "meetup" })),
    { code: "failed-precondition", reason: "promise_time_missing" },
  );
  for (const p of [requested, cancelled, noTime]) {
    assert.equal(((await p.ref.get()).data() ?? {}).safetyStamp, undefined);
  }
});

test("B-12: goodbye stamp — accepted within 24 hours of the server-recorded meetup, refused afterwards", async () => {
  const completedStamp = (completedMs: number, startMs: number) => ({
    meetupStampedUserIds: [A, B],
    goodbyeStampedUserIds: [],
    stampedForDateTimeMs: startMs,
    meetupCompletedAt: Timestamp.fromMillis(completedMs),
  });
  const now = Date.now();
  const recent = await seedPromise({ startOffsetMs: -2 * HOUR, status: "in_progress" });
  await recent.ref.update({
    safetyStamp: completedStamp(now - 2 * HOUR, recent.dateTime.toMillis()),
    meetupCompletedAt: Timestamp.fromMillis(now - 2 * HOUR),
  });
  assert.equal((await stamp(A, { roomId: recent.roomId, promiseId: recent.promiseId, phase: "goodbye" })).ok, true);
  const done = await stamp(B, { roomId: recent.roomId, promiseId: recent.promiseId, phase: "goodbye" });
  assert.equal(done.phaseCompleted, true);
  assert.equal(((await recent.ref.get()).data() ?? {}).status, "completed");

  const expired = await seedPromise({ startOffsetMs: -30 * HOUR, status: "in_progress" });
  await expired.ref.update({
    safetyStamp: completedStamp(now - 25 * HOUR, expired.dateTime.toMillis()),
    meetupCompletedAt: Timestamp.fromMillis(now - 25 * HOUR),
  });
  assert.deepEqual(
    await failure(stamp(A, { roomId: expired.roomId, promiseId: expired.promiseId, phase: "goodbye" })),
    { code: "failed-precondition", reason: "too_late" },
  );
  assert.deepEqual(((await expired.ref.get()).data() ?? {}).safetyStamp.goodbyeStampedUserIds, []);
});

test("B-12: existing guards still hold (non-participant, wrong active promise, goodbye before meetup)", async () => {
  const p = await seedPromise({ startOffsetMs: 5 * MINUTE });
  assert.equal((await failure(stamp(OUTSIDER, { roomId: p.roomId, promiseId: p.promiseId, phase: "meetup" }))).code, "permission-denied");
  assert.equal((await failure(stamp(A, { roomId: p.roomId, promiseId: p.promiseId, phase: "goodbye" }))).code, "failed-precondition");
  const inactive = await seedPromise({ startOffsetMs: 5 * MINUTE, active: false });
  assert.equal((await failure(stamp(A, { roomId: inactive.roomId, promiseId: inactive.promiseId, phase: "meetup" }))).code, "failed-precondition");
  assert.equal((await failure(stamp("", { roomId: p.roomId, promiseId: p.promiseId, phase: "meetup" }))).code, "unauthenticated");
});

test("NEW-24: a suspended, banned or withdrawn participant cannot stamp, even inside the window, and an account without a document is refused", async () => {
  const p = await seedPromise({ startOffsetMs: 5 * MINUTE });
  const restricted: Array<[Record<string, unknown>, string]> = [
    [{ status: "suspended", loginDisabled: true, isActive: false }, "account_suspended"],
    [{ status: "banned", loginDisabled: true, isActive: false }, "account_banned"],
    [{ status: "deleting", isWithdrawn: true, loginDisabled: true }, "account_withdrawn"],
  ];
  for (const [state, detail] of restricted) {
    await db.collection("users").doc(A).set(state);
    try {
      await stamp(A, { roomId: p.roomId, promiseId: p.promiseId, phase: "meetup" });
      assert.fail(`${detail} was allowed to stamp`);
    } catch (error) {
      const e = error as { code?: string; details?: { detail?: string } };
      assert.equal(e.code, "permission-denied");
      assert.equal(e.details?.detail, detail);
    }
  }
  assert.equal(((await p.ref.get()).data() ?? {}).safetyStamp, undefined, "a refused stamp wrote nothing");

  // The state is read per call: restoring the account restores the callable.
  await db.collection("users").doc(A).set({ status: "active", isActive: true, isStudentVerified: true, studentEmail: `${A}@yonsei.ac.kr` });
  assert.equal((await stamp(A, { roomId: p.roomId, promiseId: p.promiseId, phase: "meetup" })).ok, true);

  await db.collection("users").doc(B).delete();
  assert.equal(
    (await failure(stamp(B, { roomId: p.roomId, promiseId: p.promiseId, phase: "meetup" }))).code,
    "failed-precondition",
  );
});

// ---------------------------------------------------------------------------
// RES-06 follow-up — season meeting, replacement pending.
//
// A re-request puts the promise back to `requested` with the proposed time
// while the server lock keeps the confirmed (active) schedule, and a no-show
// report is judged against that active schedule. Without the active-lock
// stamp path an attendee who really arrived could not check in (B-12 refuses
// a stamp on an unconfirmed promise) and could then be reported.
// ---------------------------------------------------------------------------
const noShowFn = createSeasonMeetingReportNoShowFunction(
  getFirestore(),
  async (auth) => ({ userId: auth?.uid ?? "" }),
) as unknown as Runnable;
const reportNoShow = (reporter: string, meetingId: string, accusedUid: string) =>
  noShowFn.run({ data: { meetingId, accusedUid }, auth: { uid: reporter, token: {} }, rawRequest: {} });

/**
 * A season meeting whose schedule (activeStartMs) the server observed an hour
 * before it, and whose promise is then moved to `status` with a proposed time.
 */
async function seedSeasonPending(params: {
  activeOffsetMs: number;
  status?: string;
  proposedOffsetMs?: number;
  withLock?: boolean;
}) {
  const matchId = fresh("sm");
  const roomId = `season_${matchId}`;
  const promiseId = fresh("sp");
  const left = [fresh("sl"), fresh("sl"), fresh("sl")];
  const right = [fresh("sr"), fresh("sr"), fresh("sr")];
  const all = [...left, ...right].sort();
  await Promise.all([...all, OUTSIDER].map((uid) => db.collection("users").doc(uid).set({ status: "active", isActive: true, dataPartition: "production", isStudentVerified: true, studentEmail: `${uid}@yonsei.ac.kr` })));
  await db.collection("eventThreeVsThreeMatches").doc(matchId).set({
    leftMemberUids: left, rightMemberUids: right, participantUids: all,
    eventType: "season_meeting", seasonPhase: "matched", chatRoomId: roomId, status: "active",
  });
  const room = db.collection("chat_rooms").doc(roomId);
  await room.set({ roomId, participantIds: all, activePromise: { promiseId, status: "confirmed" } });
  const ref = room.collection("promises").doc(promiseId);
  const activeStartMs = Date.now() + params.activeOffsetMs;
  const lockRef = db.collection("eventThreeVsThreeMatches").doc(matchId).collection("serverState").doc("schedule");
  if (params.withLock !== false) {
    // confirmed first: the trigger observes it ...
    await ref.set({ promiseId, requestedBy: left[0], requestedTo: right[0], status: "confirmed", dateTime: Timestamp.fromMillis(activeStartMs), place: "신촌" });
    assert.equal(await reconcileSeasonScheduleLock(db, roomId, promiseId), "observed");
    // ... an hour before the meeting (the server clock cannot be moved in a test)
    await lockRef.update({ observedAt: Timestamp.fromMillis(activeStartMs - HOUR) });
  }
  // then one party re-requests: the SAME document now carries the proposed time
  const status = params.status ?? "requested";
  await ref.set({
    promiseId, requestedBy: right[0], requestedTo: left[0], status,
    dateTime: Timestamp.fromMillis(Date.now() + (params.proposedOffsetMs ?? 3 * DAY)), place: "신촌",
  }, { merge: true });
  if (params.withLock !== false) {
    await reconcileSeasonScheduleLock(db, roomId, promiseId, { beforeStatus: "confirmed", afterStatus: "requested", afterUpdateTimeMicros: Number.MAX_SAFE_INTEGER });
    if (status !== "requested") {
      await reconcileSeasonScheduleLock(db, roomId, promiseId, { beforeStatus: "requested", afterStatus: status, afterUpdateTimeMicros: Number.MAX_SAFE_INTEGER });
    }
    assert.equal((await lockRef.get()).get("meetupStartAtMs"), activeStartMs, "the active schedule is still in force");
  }
  return { matchId, roomId, promiseId, left, right, all, ref, room, lockRef, activeStartMs };
}

test("RES-06: during a pending replacement an attendee can stamp arrival for the ACTIVE time, and cannot then be reported", async () => {
  // the meeting started 20 minutes ago; a replacement for +3 days is pending
  const s = await seedSeasonPending({ activeOffsetMs: -20 * MINUTE });
  const attendee = s.left[1];
  const absent = s.right[2];

  const result = await stamp(attendee, { roomId: s.roomId, promiseId: s.promiseId, phase: "meetup" });
  assert.equal(result.ok, true);
  assert.equal(result.alreadyStamped, false);
  assert.equal(result.phaseCompleted, false);
  const after = (await s.ref.get()).data() ?? {};
  assert.equal(after.status, "requested", "the promise is not advanced by a stamp");
  assert.deepEqual((after.safetyStamp as Record<string, unknown>).meetupStampedUserIds, [attendee]);
  assert.equal((after.safetyStamp as Record<string, unknown>).stampedForDateTimeMs, s.activeStartMs, "recorded for the active time, not the proposed one");
  assert.equal((await s.lockRef.get()).get("meetupStartAtMs"), s.activeStartMs);
  // retry: same answer, no double count
  assert.equal((await stamp(attendee, { roomId: s.roomId, promiseId: s.promiseId, phase: "meetup" })).alreadyStamped, true);

  // the attendee who stamped cannot be reported ...
  await assert.rejects(
    reportNoShow(s.left[0], s.matchId, attendee),
    (e: { code?: string; message?: string }) => e.code === "failed-precondition" && /accused_checked_in/.test(e.message ?? ""),
  );
  // ... and a report against somebody who did not come still works
  const report = (await reportNoShow(attendee, s.matchId, absent)) as Record<string, unknown>;
  assert.equal(report.status, "no_show_reported");
});

test("RES-06: the stamp window follows the server lock, never the proposed time", async () => {
  // active schedule in 3 days; the re-request proposes "right now"
  const future = await seedSeasonPending({ activeOffsetMs: 3 * DAY, proposedOffsetMs: 0 });
  assert.deepEqual(
    await failure(stamp(future.left[0], { roomId: future.roomId, promiseId: future.promiseId, phase: "meetup" })),
    { code: "failed-precondition", reason: "too_early" },
  );
  // active schedule ended more than an hour ago; proposed time is now
  const past = await seedSeasonPending({ activeOffsetMs: -(HOUR + 10 * MINUTE), proposedOffsetMs: 0 });
  assert.deepEqual(
    await failure(stamp(past.left[0], { roomId: past.roomId, promiseId: past.promiseId, phase: "meetup" })),
    { code: "failed-precondition", reason: "too_late" },
  );
  assert.equal(((await past.ref.get()).data() ?? {}).safetyStamp, undefined, "nothing is written");
});

test("RES-06: a requested season promise that was never confirmed (no lock) accepts no stamp; goodbye and outsiders stay refused", async () => {
  const never = await seedSeasonPending({ activeOffsetMs: -5 * MINUTE, withLock: false });
  assert.equal((await failure(stamp(never.left[0], { roomId: never.roomId, promiseId: never.promiseId, phase: "meetup" }))).code, "failed-precondition");
  assert.equal(((await never.ref.get()).data() ?? {}).safetyStamp, undefined);

  const s = await seedSeasonPending({ activeOffsetMs: -5 * MINUTE });
  assert.equal((await failure(stamp(s.left[0], { roomId: s.roomId, promiseId: s.promiseId, phase: "goodbye" }))).code, "failed-precondition");
  assert.equal((await failure(stamp(OUTSIDER, { roomId: s.roomId, promiseId: s.promiseId, phase: "meetup" }))).code, "permission-denied");
  // a lock that names another promise authorises nothing for this one
  await s.lockRef.update({ promiseId: "some_other_promise" });
  assert.equal((await failure(stamp(s.left[0], { roomId: s.roomId, promiseId: s.promiseId, phase: "meetup" }))).code, "failed-precondition");
});

test("RES-06: a rejected or withdrawn replacement keeps the active schedule stampable; everyone arriving completes the check-in without advancing the promise", async () => {
  for (const status of ["rejected", "cancelled"]) {
    const s = await seedSeasonPending({ activeOffsetMs: -20 * MINUTE, status });
    // the room no longer points at the ended promise
    await s.room.update({ activePromise: null });
    const result = await stamp(s.right[1], { roomId: s.roomId, promiseId: s.promiseId, phase: "meetup" });
    assert.equal(result.ok, true, status);
    assert.equal(((await s.ref.get()).data() ?? {}).status, status);
    assert.equal((await s.room.get()).get("activePromise"), null, "a mirror of another state is not rewritten");
    await assert.rejects(
      reportNoShow(s.left[0], s.matchId, s.right[1]),
      (e: { message?: string }) => /accused_checked_in/.test(e.message ?? ""),
    );
  }

  const all = await seedSeasonPending({ activeOffsetMs: -20 * MINUTE });
  let last: StampResult | null = null;
  for (const uid of all.all) last = await stamp(uid, { roomId: all.roomId, promiseId: all.promiseId, phase: "meetup" });
  assert.equal(last?.phaseCompleted, true);
  const done = (await all.ref.get()).data() ?? {};
  assert.equal(done.status, "requested", "not advanced to in_progress: it is not confirmed");
  assert.equal(done.meetupCompletedAt, undefined);
  assert.ok((done.safetyStamp as Record<string, unknown>).meetupCompletedAt, "completion is recorded on the stamp for the active time");
  await assert.rejects(
    reportNoShow(all.left[0], all.matchId, all.right[0]),
    (e: { message?: string }) => /everyone_checked_in/.test(e.message ?? ""),
  );
});

test("RES-06: a confirmed season promise and an ordinary promise are unchanged by the lock path", async () => {
  // season room, promise still confirmed: B-12 on the promise's own time
  const s = await seedSeasonPending({ activeOffsetMs: -5 * MINUTE });
  await s.ref.set({ status: "confirmed", dateTime: Timestamp.fromMillis(s.activeStartMs) }, { merge: true });
  const ok = await stamp(s.left[0], { roomId: s.roomId, promiseId: s.promiseId, phase: "meetup" });
  assert.equal(ok.ok, true);
  const confirmed = (await s.ref.get()).data() ?? {};
  assert.equal(confirmed.status, "confirmed");
  assert.equal((confirmed.safetyStamp as Record<string, unknown>).stampedForDateTimeMs, s.activeStartMs);
  // ordinary room: a requested promise is refused even if a look-alike lock exists
  const ordinary = await seedPromise({ startOffsetMs: -5 * MINUTE, status: "requested" });
  await db.collection("eventThreeVsThreeMatches").doc(ordinary.roomId).collection("serverState").doc("schedule")
    .set({ promiseId: ordinary.promiseId, meetupStartAtMs: Date.now() - 5 * MINUTE, observedAt: Timestamp.fromMillis(Date.now() - HOUR), version: 1 });
  assert.equal((await failure(stamp(A, { roomId: ordinary.roomId, promiseId: ordinary.promiseId, phase: "meetup" }))).code, "failed-precondition");
  assert.equal(((await ordinary.ref.get()).data() ?? {}).safetyStamp, undefined);
});
