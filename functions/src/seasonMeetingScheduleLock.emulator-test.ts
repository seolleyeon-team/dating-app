/**
 * P1-13 — the server-observed season schedule (onSeasonMeetingPromiseWritten)
 * on the real Firestore engine, and the no-show path end to end through it.
 *
 * Run (repo root, JDK 21):
 *   ./functions/node_modules/.bin/tsc -p functions --outDir functions/.p113-lib
 *   npx firebase-tools@15.30.2 emulators:exec --only firestore --project demo-p113-lock \
 *     "node --test functions/.p113-lib/seasonMeetingScheduleLock.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
initializeApp({ projectId: process.env.GCLOUD_PROJECT ?? "demo-p113-lock" });

import { createSeasonMeetingCancelFunction, createSeasonMeetingReportNoShowFunction } from "./seasonMeetingOperations";
import { createSeasonScheduleLockTrigger, reconcileSeasonScheduleLock } from "./seasonMeetingScheduleLock";

const db = getFirestore();
type Runner = { run: (request: unknown) => Promise<unknown> };
const noShowFn = createSeasonMeetingReportNoShowFunction(db, async (auth) => ({ userId: auth?.uid ?? "" })) as unknown as Runner;
const trigger = createSeasonScheduleLockTrigger(db) as unknown as Runner;
let seq = 0;
const fresh = (p: string) => `${p}${Date.now().toString(36)}${++seq}`;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY_MS = 24 * HOUR;

async function seed() {
  const matchId = fresh("m");
  const roomId = `season_${matchId}`;
  const promiseId = fresh("p");
  const left = [fresh("l"), fresh("l"), fresh("l")];
  const right = [fresh("r"), fresh("r"), fresh("r")];
  const all = [...left, ...right].sort();
  for (const uid of all) await db.collection("users").doc(uid).set({ dataPartition: "production" });
  await db.collection("eventThreeVsThreeMatches").doc(matchId).set({
    leftMemberUids: left, rightMemberUids: right, participantUids: all,
    eventType: "season_meeting", seasonPhase: "matched", chatRoomId: roomId, status: "active",
  });
  await db.collection("chat_rooms").doc(roomId).set({ participantIds: all, activePromise: { promiseId } });
  return { matchId, roomId, promiseId, left, right };
}
const promiseRef = (s: { roomId: string; promiseId: string }) => db.collection("chat_rooms").doc(s.roomId).collection("promises").doc(s.promiseId);
const lockOf = async (matchId: string) => (await db.collection("eventThreeVsThreeMatches").doc(matchId).collection("serverState").doc("schedule").get()).data();
const fire = (roomId: string, promiseId: string) => trigger.run({ params: { roomId, promiseId }, data: {}, time: new Date().toISOString() });

test("L1 only a confirmed time is observed, with the server's clock", async () => {
  const s = await seed();
  await promiseRef(s).set({ status: "requested", dateTime: Timestamp.fromMillis(Date.now() + 3 * HOUR) });
  assert.equal(await reconcileSeasonScheduleLock(db, s.roomId, s.promiseId), "noop");
  assert.equal(await lockOf(s.matchId), undefined);
  const before = Date.now();
  await promiseRef(s).set({ status: "confirmed" }, { merge: true });
  assert.equal(await reconcileSeasonScheduleLock(db, s.roomId, s.promiseId), "observed");
  const lock = await lockOf(s.matchId);
  assert.equal(lock?.promiseId, s.promiseId);
  assert.ok((lock?.observedAt as Timestamp).toMillis() >= before - 5000);
  assert.equal(lock?.version, 1);
});

// "cancelling releases it": a GENUINE cancellation (cancelled while confirmed).
// RES-06 changed what a re-request / rejected / withdrawn replacement does: R1-R8.
test("L2 stamps / repeats keep the first observation; a moved time is a new one; cancelling releases it", async () => {
  const s = await seed();
  const start = Date.now() + 3 * HOUR;
  await promiseRef(s).set({ status: "confirmed", dateTime: Timestamp.fromMillis(start) });
  await fire(s.roomId, s.promiseId);
  const first = await lockOf(s.matchId);
  await promiseRef(s).set({ safetyStamp: { meetupStampedUserIds: [s.left[0]], stampedForDateTimeMs: start } }, { merge: true });
  assert.equal(await reconcileSeasonScheduleLock(db, s.roomId, s.promiseId), "unchanged");
  assert.deepEqual(await lockOf(s.matchId), first);
  await promiseRef(s).set({ dateTime: Timestamp.fromMillis(start + HOUR) }, { merge: true });
  assert.equal(await reconcileSeasonScheduleLock(db, s.roomId, s.promiseId), "observed");
  const moved = await lockOf(s.matchId);
  assert.equal(moved?.version, 2);
  assert.equal(moved?.meetupStartAtMs, start + HOUR);
  await promiseRef(s).set({ status: "cancelled" }, { merge: true });
  assert.equal(await reconcileSeasonScheduleLock(db, s.roomId, s.promiseId), "released");
  assert.equal(await lockOf(s.matchId), undefined);
});

test("L3 non-season rooms, unlinked matches and inactive promises are ignored", async () => {
  assert.equal(await reconcileSeasonScheduleLock(db, "dm_a_b", "p1"), "not_season_room");
  const s = await seed();
  await db.collection("eventThreeVsThreeMatches").doc(s.matchId).update({ chatRoomId: "season_elsewhere" });
  await promiseRef(s).set({ status: "confirmed", dateTime: Timestamp.fromMillis(Date.now() + HOUR) });
  assert.equal(await reconcileSeasonScheduleLock(db, s.roomId, s.promiseId), "not_linked");
  const t = await seed();
  const other = fresh("p");
  await db.collection("chat_rooms").doc(t.roomId).collection("promises").doc(other).set({ status: "confirmed", dateTime: Timestamp.fromMillis(Date.now() + HOUR) });
  assert.equal(await reconcileSeasonScheduleLock(db, t.roomId, other), "not_active_promise");
  assert.equal(await lockOf(t.matchId), undefined);
});

test("L4 [attack, end to end] a schedule confirmed or moved into the past cannot support a no-show report", async () => {
  const s = await seed();
  await promiseRef(s).set({ status: "confirmed", dateTime: Timestamp.fromMillis(Date.now() - 2 * HOUR) });
  await fire(s.roomId, s.promiseId);
  await assert.rejects(
    noShowFn.run({ data: { meetingId: s.matchId, accusedUid: s.right[0] }, auth: { uid: s.left[1], token: {} }, rawRequest: {} }),
    (e: { code?: string; message?: string }) => e.code === "failed-precondition" && /schedule_fixed_after_start/.test(e.message ?? ""),
  );
});

test("L5 a schedule observed before the meeting supports a report after the grace period", async () => {
  const s = await seed();
  const start = Date.now() + 2 * MIN;
  await promiseRef(s).set({ status: "confirmed", dateTime: Timestamp.fromMillis(start) });
  await fire(s.roomId, s.promiseId);
  // Time passes: the meeting started 16 minutes ago (lock observed before it).
  const lockRef = db.collection("eventThreeVsThreeMatches").doc(s.matchId).collection("serverState").doc("schedule");
  const shifted = start - 18 * MIN;
  await promiseRef(s).set({ dateTime: Timestamp.fromMillis(shifted) }, { merge: true });
  await lockRef.update({ meetupStartAtMs: shifted, observedAt: Timestamp.fromMillis(shifted - HOUR) });
  const result = (await noShowFn.run({ data: { meetingId: s.matchId, accusedUid: s.right[0] }, auth: { uid: s.left[1], token: {} }, rawRequest: {} })) as Record<string, unknown>;
  assert.equal(result.status, "no_show_reported");
});

// ---------------------------------------------------------------------------
// RES-06 — the active schedule survives a re-request; a pending replacement
// takes over only when it is confirmed.
// ---------------------------------------------------------------------------
const lockDocRef = (matchId: string) => db.collection("eventThreeVsThreeMatches").doc(matchId).collection("serverState").doc("schedule");
const micros = (snap: FirebaseFirestore.DocumentSnapshot) => (snap.updateTime ? snap.updateTime.seconds * 1_000_000 + Math.floor(snap.updateTime.nanoseconds / 1_000) : null);
/** Fires the trigger the way the platform does: with the event's before/after snapshots. */
async function write(s: { roomId: string; promiseId: string }, data: Record<string, unknown>, options: { merge?: boolean } = { merge: true }) {
  const ref = promiseRef(s);
  const before = await ref.get();
  await ref.set(data, options);
  const after = await ref.get();
  const event = { params: { roomId: s.roomId, promiseId: s.promiseId }, data: { before, after }, time: new Date().toISOString() };
  await trigger.run(event);
  return event;
}
async function confirmedSeed(start: number) {
  const s = await seed();
  await write(s, { status: "confirmed", dateTime: Timestamp.fromMillis(start) }, {});
  return s;
}

test("R1 a re-request keeps the active schedule and records the replacement as pending", async () => {
  const start = Date.now() + 3 * HOUR;
  const s = await confirmedSeed(start);
  const first = await lockOf(s.matchId);
  assert.equal(first?.meetupStartAtMs, start);
  assert.equal(first?.version, 1);

  await write(s, { status: "requested", dateTime: Timestamp.fromMillis(start + 2 * HOUR) });
  const during = await lockOf(s.matchId);
  assert.ok(during, "the lock must NOT be released by a re-request");
  assert.equal(during?.promiseId, s.promiseId);
  assert.equal(during?.meetupStartAtMs, start, "the active schedule is unchanged");
  assert.deepEqual(during?.observedAt, first?.observedAt, "and so is the server's observation");
  assert.equal(during?.version, 1);
  assert.equal((during?.pending as Record<string, unknown>).promiseId, s.promiseId);
  assert.equal((during?.pending as Record<string, unknown>).proposedStartAtMs, start + 2 * HOUR);
  // idempotent
  assert.equal(await reconcileSeasonScheduleLock(db, s.roomId, s.promiseId), "pending");
  assert.deepEqual(await lockOf(s.matchId), during);
});

test("R2 the new schedule replaces the active one exactly once, when it is confirmed", async () => {
  const start = Date.now() + 3 * HOUR;
  const next = start + 26 * HOUR;
  const s = await confirmedSeed(start);
  await write(s, { status: "requested", dateTime: Timestamp.fromMillis(next) });
  const before = Date.now();
  const confirmEvent = await write(s, { status: "confirmed" });
  const replaced = await lockOf(s.matchId);
  assert.equal(replaced?.meetupStartAtMs, next);
  assert.equal(replaced?.version, 2);
  assert.equal(replaced?.pending, undefined);
  assert.equal(replaced?.detached, undefined);
  assert.ok((replaced?.observedAt as Timestamp).toMillis() >= before - 5000, "observed with the server clock at confirmation");
  // re-delivery of the confirming event, and a plain reconcile: no second replacement
  await trigger.run(confirmEvent);
  assert.equal(await reconcileSeasonScheduleLock(db, s.roomId, s.promiseId), "unchanged");
  assert.deepEqual(await lockOf(s.matchId), replaced);
});

test("R3 a rejected replacement leaves the old schedule in force", async () => {
  const start = Date.now() + 3 * HOUR;
  const s = await confirmedSeed(start);
  const first = await lockOf(s.matchId);
  await write(s, { status: "requested", dateTime: Timestamp.fromMillis(start + 5 * HOUR) });
  const rejectEvent = await write(s, { status: "rejected" });
  const after = await lockOf(s.matchId);
  assert.equal(after?.meetupStartAtMs, start);
  assert.deepEqual(after?.observedAt, first?.observedAt);
  assert.equal(after?.version, 1);
  assert.equal(after?.pending, undefined);
  await trigger.run(rejectEvent); // re-delivered
  assert.equal(await reconcileSeasonScheduleLock(db, s.roomId, s.promiseId), "kept");
  assert.deepEqual(await lockOf(s.matchId), after);

  // a NEW proposal on another promise: pending, then confirmed -> replaces
  const p2 = { roomId: s.roomId, promiseId: fresh("p") };
  await write(p2, { status: "requested", dateTime: Timestamp.fromMillis(start + DAY_MS) }, {});
  const pendingP2 = await lockOf(s.matchId);
  assert.equal(pendingP2?.promiseId, s.promiseId, "still the old schedule");
  assert.equal((pendingP2?.pending as Record<string, unknown>).promiseId, p2.promiseId);
  // confirmed, but the room does not point at it yet: not the active promise
  await promiseRef(p2).set({ status: "confirmed" }, { merge: true });
  assert.equal(await reconcileSeasonScheduleLock(db, p2.roomId, p2.promiseId), "not_active_promise");
  assert.equal((await lockOf(s.matchId))?.meetupStartAtMs, start);
  await db.collection("chat_rooms").doc(s.roomId).update({ activePromise: { promiseId: p2.promiseId } });
  assert.equal(await reconcileSeasonScheduleLock(db, p2.roomId, p2.promiseId), "observed");
  const taken = await lockOf(s.matchId);
  assert.equal(taken?.promiseId, p2.promiseId);
  assert.equal(taken?.meetupStartAtMs, start + DAY_MS);
  assert.equal(taken?.version, 2);
  // a late event of the OLD promise cannot touch the new schedule
  await trigger.run(rejectEvent);
  assert.equal(await reconcileSeasonScheduleLock(db, s.roomId, s.promiseId), "noop");
  assert.deepEqual(await lockOf(s.matchId), taken);
});

test("R4 a withdrawn replacement (cancelled while pending) keeps the old schedule; a genuine cancellation releases it", async () => {
  const start = Date.now() + 3 * HOUR;
  const withdrawn = await confirmedSeed(start);
  await write(withdrawn, { status: "requested", dateTime: Timestamp.fromMillis(start + HOUR) });
  const cancelEvent = await write(withdrawn, { status: "cancelled" });
  const kept = await lockOf(withdrawn.matchId);
  assert.equal(kept?.meetupStartAtMs, start, "withdrawing the replacement is not cancelling the schedule");
  assert.equal(kept?.pending, undefined);
  // re-delivered / replayed without a hint: must not regress into a release
  await trigger.run(cancelEvent);
  assert.equal(await reconcileSeasonScheduleLock(db, withdrawn.roomId, withdrawn.promiseId), "kept");
  assert.deepEqual(await lockOf(withdrawn.matchId), kept);

  // genuine: cancelled while confirmed -> released (the P1-13 behaviour, kept)
  const genuine = await confirmedSeed(start);
  await write(genuine, { status: "cancelled" });
  assert.equal(await lockOf(genuine.matchId), undefined);
  // a replacement that was accepted and THEN genuinely cancelled also releases
  const cycled = await confirmedSeed(start);
  await write(cycled, { status: "requested", dateTime: Timestamp.fromMillis(start + HOUR) });
  await write(cycled, { status: "confirmed" });
  await write(cycled, { status: "cancelled" });
  assert.equal(await lockOf(cycled.matchId), undefined);
});

test("R5 the trigger never saw the requested state: the event's own transition decides", async () => {
  const start = Date.now() + 3 * HOUR;
  // re-request and withdrawal land before the first trigger run
  const s = await confirmedSeed(start);
  const ref = promiseRef(s);
  const v1 = await ref.get();
  await ref.set({ status: "requested", dateTime: Timestamp.fromMillis(start + HOUR) }, { merge: true });
  const v2 = await ref.get();
  await ref.set({ status: "cancelled" }, { merge: true });
  const v3 = await ref.get();
  const reRequestEvent = { params: { roomId: s.roomId, promiseId: s.promiseId }, data: { before: v1, after: v2 }, time: new Date().toISOString() };
  const cancelEvent = { params: { roomId: s.roomId, promiseId: s.promiseId }, data: { before: v2, after: v3 }, time: new Date().toISOString() };
  // delivered OUT OF ORDER: the cancel first
  await trigger.run(cancelEvent);
  assert.equal((await lockOf(s.matchId))?.meetupStartAtMs, start, "cancelled from requested = withdrawn replacement");
  await trigger.run(reRequestEvent);
  await trigger.run(cancelEvent);
  assert.equal((await lockOf(s.matchId))?.meetupStartAtMs, start);

  // the other order, same result
  const t = await confirmedSeed(start);
  const tRef = promiseRef(t);
  const t1 = await tRef.get();
  await tRef.set({ status: "requested", dateTime: Timestamp.fromMillis(start + HOUR) }, { merge: true });
  const t2 = await tRef.get();
  await tRef.set({ status: "cancelled" }, { merge: true });
  await trigger.run({ params: { roomId: t.roomId, promiseId: t.promiseId }, data: { before: t1, after: t2 }, time: new Date().toISOString() });
  assert.equal((await lockOf(t.matchId))?.meetupStartAtMs, start);
});

test("R6 a stale event from an earlier cycle cannot turn a genuine cancellation into a kept lock, nor regress a newer schedule", async () => {
  const start = Date.now() + 3 * HOUR;
  const next = start + 30 * HOUR;
  const s = await confirmedSeed(start);
  const staleReRequest = await write(s, { status: "requested", dateTime: Timestamp.fromMillis(next) });
  const staleConfirmOfOld = { params: staleReRequest.params, data: { before: staleReRequest.data.before, after: staleReRequest.data.before }, time: staleReRequest.time };
  await write(s, { status: "confirmed" });
  const current = await lockOf(s.matchId);
  assert.equal(current?.meetupStartAtMs, next);
  assert.ok(typeof current?.promiseUpdateTimeMicros === "number");
  assert.ok((micros(staleReRequest.data.after) ?? 0) < (current?.promiseUpdateTimeMicros as number));

  // stale events re-delivered now: the newer schedule stays exactly as it is
  await trigger.run(staleReRequest);
  await trigger.run(staleConfirmOfOld);
  assert.deepEqual(await lockOf(s.matchId), current);

  // genuine cancellation, but the stale re-request event is delivered first
  await promiseRef(s).set({ status: "cancelled" }, { merge: true });
  await trigger.run(staleReRequest);
  assert.equal(await lockOf(s.matchId), undefined, "a hint older than the active schedule is ignored");
});

test("R7 concurrent schedule changes converge on the promise's final state", async () => {
  const start = Date.now() + 3 * HOUR;
  const next = start + 28 * HOUR;
  // final state: replacement confirmed
  const a = await confirmedSeed(start);
  const aRef = promiseRef(a);
  const a1 = await aRef.get();
  await aRef.set({ status: "requested", dateTime: Timestamp.fromMillis(next) }, { merge: true });
  const a2 = await aRef.get();
  await aRef.set({ status: "confirmed" }, { merge: true });
  const a3 = await aRef.get();
  const events = [
    { before: a1, after: a2 }, { before: a2, after: a3 }, { before: a1, after: a2 }, { before: a2, after: a3 },
  ].map((data) => ({ params: { roomId: a.roomId, promiseId: a.promiseId }, data, time: new Date().toISOString() }));
  await Promise.all([
    ...events.map((event) => trigger.run(event)),
    reconcileSeasonScheduleLock(db, a.roomId, a.promiseId),
    reconcileSeasonScheduleLock(db, a.roomId, a.promiseId),
  ]);
  const aLock = await lockOf(a.matchId);
  assert.equal(aLock?.meetupStartAtMs, next);
  assert.equal(aLock?.version, 2, "replaced once, however many deliveries raced");
  assert.equal(aLock?.pending, undefined);

  // final state: replacement still pending
  const b = await confirmedSeed(start);
  const bRef = promiseRef(b);
  const b1 = await bRef.get();
  await bRef.set({ status: "requested", dateTime: Timestamp.fromMillis(next) }, { merge: true });
  const b2 = await bRef.get();
  await Promise.all(Array.from({ length: 6 }, () => trigger.run({ params: { roomId: b.roomId, promiseId: b.promiseId }, data: { before: b1, after: b2 }, time: new Date().toISOString() })));
  const bLock = await lockOf(b.matchId);
  assert.equal(bLock?.meetupStartAtMs, start);
  assert.equal(bLock?.version, 1);
  assert.equal((bLock?.pending as Record<string, unknown>).proposedStartAtMs, next);
});

test("R8 [end to end] no-show and cancel during a re-request are judged against the active schedule", async () => {
  const cancelFn = createSeasonMeetingCancelFunction(db, async (auth) => ({ userId: auth?.uid ?? "" })) as unknown as Runner;
  const start = Date.now() + 2 * MIN;
  const s = await confirmedSeed(start);
  // time passes: the meeting started 18 minutes ago, observed an hour before it
  const shifted = start - 20 * MIN;
  await promiseRef(s).set({ dateTime: Timestamp.fromMillis(shifted) }, { merge: true });
  await lockDocRef(s.matchId).update({ meetupStartAtMs: shifted, observedAt: Timestamp.fromMillis(shifted - HOUR) });
  // on the day, one party re-requests for next week (the defect's trigger)
  await write(s, { status: "requested", dateTime: Timestamp.fromMillis(Date.now() + 7 * DAY_MS) });
  assert.equal((await lockOf(s.matchId))?.meetupStartAtMs, shifted);

  const result = (await noShowFn.run({ data: { meetingId: s.matchId, accusedUid: s.right[0] }, auth: { uid: s.left[1], token: {} }, rawRequest: {} })) as Record<string, unknown>;
  assert.equal(result.status, "no_show_reported", "the report is possible and uses the active schedule");
  const reports = await db.collection("eventThreeVsThreeMatches").doc(s.matchId).collection("noShowReports").get();
  assert.equal(reports.size, 1);
  assert.equal(reports.docs[0].get("meetupStartAtMs"), shifted);

  // cancel window during a re-request (fresh meeting, still `matched`)
  const c = await confirmedSeed(Date.now() + 2 * MIN);
  const cStart = Date.now() - 3 * MIN;
  await promiseRef(c).set({ dateTime: Timestamp.fromMillis(cStart) }, { merge: true });
  await lockDocRef(c.matchId).update({ meetupStartAtMs: cStart, observedAt: Timestamp.fromMillis(cStart - HOUR) });
  await write(c, { status: "requested", dateTime: Timestamp.fromMillis(Date.now() + 7 * DAY_MS) });
  for (const [teamId, leader, members] of [["tl" + c.matchId, c.left[0], c.left], ["tr" + c.matchId, c.right[0], c.right]] as const) {
    await db.collection("meetingGroups").doc(teamId).set({ leaderUid: leader, memberUids: members });
  }
  await db.collection("eventThreeVsThreeMatches").doc(c.matchId).update({ leftTeamId: "tl" + c.matchId, rightTeamId: "tr" + c.matchId });
  await cancelFn.run({ data: { meetingId: c.matchId }, auth: { uid: c.left[0], token: {} }, rawRequest: {} });
  const audit = await db.collection("seasonMeetingCancelAudit").where("meetingId", "==", c.matchId).get();
  assert.equal(audit.size, 1);
  assert.equal(audit.docs[0].get("window"), "day_of_meetup");
});
