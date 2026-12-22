/**
 * Safety stamp — opposing-side proximity, on the real Firestore engine.
 *
 * Owner policy: a participant may stamp when at least one participant of the
 * OTHER side is nearby (the counterpart in 1:1, an opposing-team member in a
 * team meeting). Same-team proximity never counts; attendance is per person.
 *
 * "Nearby" is simulated here the only way a server test can: the caller sends
 * the beacon the server issued to another participant, as a phone that
 * observed it would. Nothing in this file is a radio or a real device.
 *
 * Run (repo root, JDK 21):
 *   ./functions/node_modules/.bin/tsc -p functions --outDir functions/.audit-lib
 *   npx firebase-tools@15.30.2 emulators:exec --only firestore --project demo-stamp \
 *     "node --test functions/.audit-lib/safetyStampProximity.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
if (getApps().length === 0) {
  initializeApp({ projectId: process.env.GCLOUD_PROJECT ?? "demo-stamp" });
}

import { submitSafetyStamp } from "./safetyStamp";
import {
  SAFETY_STAMP_BEACON_ACCEPTED_PAST_SLOTS,
  beaconSlot,
  beaconToken,
  prepareSafetyStampProximity,
  proximityStateRef,
  readProximitySecret,
} from "./safetyStampProximity";
import { reconcileSeasonScheduleLock } from "./seasonMeetingScheduleLock";

type Runnable = { run: (request: unknown) => Promise<unknown> };
type StampResult = { ok: true; alreadyStamped: boolean; phase: string; phaseCompleted: boolean };
type Beacon = { serviceUuid: string; token: string };
type Preparation = { ok: true; mode: string; self: Beacon; targets: string[]; refreshAfterMs: number };

const db = getFirestore();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
let seq = 0;
const fresh = (p: string) => `${p}_prox_${Date.now().toString(36)}_${++seq}`;

function prepare(uid: string, roomId: string, promiseId: string, platform = "android") {
  return (prepareSafetyStampProximity as unknown as Runnable).run({
    data: { roomId, promiseId, platform },
    auth: { uid, token: {} },
    rawRequest: {},
  }) as Promise<Preparation>;
}

function stamp(uid: string, data: Record<string, unknown>) {
  return (submitSafetyStamp as unknown as Runnable).run({
    data,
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

const NOT_VERIFIED = { code: "failed-precondition", reason: "proximity_not_verified" };
const EVIDENCE_REQUIRED = { code: "failed-precondition", reason: "proximity_evidence_required" };

async function seedUsers(uids: string[]) {
  await Promise.all(uids.map((uid) =>
    // OWNER-Q-07: an account in good standing has the server-written verified school mailbox.
    db.collection("users").doc(uid).set({ status: "active", isActive: true, dataPartition: "production", isStudentVerified: true, studentEmail: `${uid}@yonsei.ac.kr` })));
}

async function seedPromiseIn(roomId: string, by: string, to: string, startOffsetMs = 2 * MINUTE, status = "confirmed") {
  const promiseId = fresh("p");
  const dateTime = Timestamp.fromMillis(Date.now() + startOffsetMs);
  const room = db.collection("chat_rooms").doc(roomId);
  await room.set({ activePromise: { promiseId, dateTime, place: "신촌", status } }, { merge: true });
  await room.collection("promises").doc(promiseId).set({ promiseId, requestedBy: by, requestedTo: to, dateTime, place: "신촌", status });
  return { promiseId, dateTime, ref: room.collection("promises").doc(promiseId) };
}

/** A two-person room with a confirmed promise starting in two minutes. */
async function seedDirect() {
  const a = fresh("ua");
  const b = fresh("ub");
  const roomId = fresh("dm");
  await seedUsers([a, b]);
  await db.collection("chat_rooms").doc(roomId).set({ roomId, participantIds: [a, b] });
  const promise = await seedPromiseIn(roomId, a, b);
  return { a, b, roomId, ...promise };
}

/** A 3:3 season meeting room with a confirmed, server-observed promise. */
async function seedSeason(startOffsetMs = 2 * MINUTE) {
  const matchId = fresh("sm");
  const roomId = `season_${matchId}`;
  const left = [fresh("l"), fresh("l"), fresh("l")];
  const right = [fresh("r"), fresh("r"), fresh("r")];
  const all = [...left, ...right].sort();
  await seedUsers(all);
  await db.collection("eventThreeVsThreeMatches").doc(matchId).set({
    leftMemberUids: left, rightMemberUids: right, participantUids: all,
    eventType: "season_meeting", seasonPhase: "matched", chatRoomId: roomId, status: "active",
  });
  await db.collection("chat_rooms").doc(roomId).set({ roomId, type: "group", roomType: "season_meeting_group", participantIds: all });
  const promise = await seedPromiseIn(roomId, left[0], right[0], startOffsetMs);
  assert.equal(await reconcileSeasonScheduleLock(db, roomId, promise.promiseId), "observed");
  return { matchId, roomId, left, right, all, ...promise };
}

const stampRecord = async (ref: FirebaseFirestore.DocumentReference, phase: "meetup" | "goodbye", uid: string) =>
  (((await ref.get()).get("safetyStamp") ?? {})[`${phase}VerificationByUserId`] ?? {})[uid] as Record<string, unknown> | undefined;

test("P1 1:1 — the counterpart nearby stamps; an unrelated user nearby, the caller's own signal and no evidence do not", async () => {
  const s = await seedDirect();
  const other = await seedDirect(); // another meeting altogether
  const mine = await prepare(s.a, s.roomId, s.promiseId);
  const partner = await prepare(s.b, s.roomId, s.promiseId);
  const stranger = await prepare(other.b, other.roomId, other.promiseId);
  assert.equal(mine.mode, "one_to_one");
  assert.deepEqual(mine.targets, [partner.self.serviceUuid], "only the counterpart is a scan target");

  const base = { roomId: s.roomId, promiseId: s.promiseId, phase: "meetup" };
  assert.deepEqual(await failure(stamp(s.a, { ...base, proximity: stranger.self })), NOT_VERIFIED, "a participant of another meeting");
  assert.deepEqual(await failure(stamp(s.a, { ...base, proximity: mine.self })), NOT_VERIFIED, "own signal");
  assert.deepEqual(await failure(stamp(s.a, { ...base, proximity: { serviceUuid: partner.self.serviceUuid, token: "0000000" } })), NOT_VERIFIED, "forged token");
  assert.deepEqual(await failure(stamp(s.a, base)), EVIDENCE_REQUIRED, "an old client sends no evidence");
  assert.deepEqual(await failure(stamp(s.a, { ...base, proximity: true, nearby: true, partnerNearby: true })), EVIDENCE_REQUIRED, "a bare boolean decides nothing");
  assert.equal((await s.ref.get()).get("safetyStamp"), undefined, "no refusal wrote anything");

  // What a client built before FND-BLINDX-12 sends along: its own verdict,
  // signal strength, clock and location. None of it is read or stored — the
  // promise document and the room mirror are readable by every participant.
  const before = Date.now();
  const result = await stamp(s.a, {
    ...base,
    proximity: partner.self,
    verification: {
      rssi: -60, proximityEvidence: "forged", verifierUserId: s.b, verifiedAt: "2020-01-01T00:00:00.000Z",
      location: { latitude: 37.5, longitude: 127.25, accuracyMeters: 5 },
    },
  });
  assert.deepEqual({ ...result }, { ok: true, alreadyStamped: false, phase: "meetup", phaseCompleted: false });
  const record = await stampRecord(s.ref, "meetup", s.a);
  assert.equal(record?.proximityEvidence, "beacon_token", "the server's verdict, not the client's field");
  assert.equal(record?.verifierUserId, s.a);
  assert.deepEqual(Object.keys(record ?? {}).sort(), ["proximityEvidence", "verifiedAtMs", "verifierUserId"]);
  assert.ok(Number(record?.verifiedAtMs) >= before && Number(record?.verifiedAtMs) <= Date.now(), "server clock");
  const roomDoc = (await s.ref.parent.parent!.get()).data() ?? {};
  for (const stored of [JSON.stringify((await s.ref.get()).data()), JSON.stringify(roomDoc)]) {
    assert.doesNotMatch(stored, /rssi|latitude|longitude|127\.25|accuracyMeters|2020-01-01|forged/);
  }
  // attendance is per person: the partner is not stamped by A's evidence
  assert.deepEqual((await s.ref.get()).get("safetyStamp").meetupStampedUserIds, [s.a]);

  // the state document holds no uid (deletion residue) and is not the promise
  const state = (await proximityStateRef(s.roomId, s.promiseId).get()).data() ?? {};
  const serialized = JSON.stringify({ ...state, secret: "x" });
  assert.equal(serialized.includes(s.a) || serialized.includes(s.b), false);
});

test("P2 3:3 — same-team proximity never counts; one opposing member is enough; a forged team id changes nothing", async () => {
  const s = await seedSeason();
  const beacons = new Map<string, Preparation>();
  for (const uid of s.all) beacons.set(uid, await prepare(uid, s.roomId, s.promiseId));
  const of = (uid: string) => (beacons.get(uid) as Preparation).self;
  const caller = s.left[0];
  const mine = beacons.get(caller) as Preparation;
  assert.equal(mine.mode, "team");
  assert.deepEqual(mine.targets, s.right.map((uid) => of(uid).serviceUuid).sort(), "scan targets are the opposing team only");
  for (const teammate of s.left) assert.equal(mine.targets.includes(of(teammate).serviceUuid), false);

  const base = { roomId: s.roomId, promiseId: s.promiseId, phase: "meetup" };
  // one same-team member nearby, then the other one: refused both times
  assert.deepEqual(await failure(stamp(caller, { ...base, proximity: of(s.left[1]) })), NOT_VERIFIED);
  assert.deepEqual(await failure(stamp(caller, { ...base, proximity: of(s.left[2]) })), NOT_VERIFIED);
  // forged team id / side / counterpart in the request: ignored, still refused
  assert.deepEqual(
    await failure(stamp(caller, { ...base, proximity: { ...of(s.left[1]), teamId: "right", side: "right" }, teamId: "right", side: "right", myTeam: "right", counterpartUid: s.right[0] })),
    NOT_VERIFIED,
  );
  assert.equal((await s.ref.get()).get("safetyStamp"), undefined);

  // same-team AND opposing nearby: the opposing evidence is what passes
  const ok = await stamp(caller, { ...base, proximity: of(s.right[1]) });
  assert.equal(ok.alreadyStamped, false);
  // one opposing member nearby / any of several
  assert.equal((await stamp(s.left[1], { ...base, proximity: of(s.right[0]) })).ok, true);
  assert.equal((await stamp(s.right[2], { ...base, proximity: of(s.left[2]) })).ok, true);
  // per person: nobody else of the team was stamped
  assert.deepEqual(
    (await s.ref.get()).get("safetyStamp").meetupStampedUserIds,
    [caller, s.left[1], s.right[2]].sort(),
  );
  // a duplicate stamp for the same promise: no side effect, no evidence needed
  const before = (await s.ref.get()).data();
  assert.equal((await stamp(caller, base)).alreadyStamped, true);
  assert.deepEqual((await s.ref.get()).data(), before);
});

test("P3 a withdrawn or suspended counterpart is not a valid counterpart; a non-participant gets no beacon", async () => {
  const s = await seedSeason();
  const base = { roomId: s.roomId, promiseId: s.promiseId, phase: "meetup" };
  const gone = await prepare(s.right[0], s.roomId, s.promiseId);
  await db.collection("users").doc(s.right[0]).set({ status: "withdrawn", isActive: false }, { merge: true });
  assert.deepEqual(await failure(stamp(s.left[0], { ...base, proximity: gone.self })), NOT_VERIFIED, "withdrawn after it advertised");
  const suspended = await prepare(s.right[1], s.roomId, s.promiseId);
  await db.collection("users").doc(s.right[1]).set({ status: "suspended" }, { merge: true });
  assert.deepEqual(await failure(stamp(s.left[0], { ...base, proximity: suspended.self })), NOT_VERIFIED);
  // a withdrawn account cannot obtain a beacon any more
  assert.equal((await failure(prepare(s.right[0], s.roomId, s.promiseId))).code, "permission-denied");
  // an eligible opposing member still works
  assert.equal((await stamp(s.left[0], { ...base, proximity: (await prepare(s.right[2], s.roomId, s.promiseId)).self })).ok, true);

  const outsider = fresh("out");
  await seedUsers([outsider]);
  assert.equal((await failure(prepare(outsider, s.roomId, s.promiseId))).code, "permission-denied");
  // a season room whose match no longer links to it: fail closed for everybody
  const broken = await seedSeason();
  const evidence = (await prepare(broken.right[0], broken.roomId, broken.promiseId)).self;
  await db.collection("eventThreeVsThreeMatches").doc(broken.matchId).update({ chatRoomId: "season_elsewhere" });
  assert.deepEqual(
    await failure(prepare(broken.left[0], broken.roomId, broken.promiseId)),
    { code: "failed-precondition", reason: "proximity_sides_unavailable" },
  );
  assert.deepEqual(
    await failure(stamp(broken.left[0], { roomId: broken.roomId, promiseId: broken.promiseId, phase: "meetup", proximity: evidence })),
    { code: "failed-precondition", reason: "proximity_sides_unavailable" },
  );
});

test("P4 blind 3:3 room — teamA / teamB decide the sides; a replaced seat (NEW-19) is not a counterpart", async () => {
  const meetingId = fresh("bm");
  const roomId = `blind_${meetingId}`;
  const teamA = [fresh("ma"), fresh("ma"), fresh("ma")];
  const teamB = [fresh("fb"), fresh("fb"), fresh("fb")];
  const all = [...teamA, ...teamB];
  await seedUsers(all);
  const meeting = db.collection("blindMeetings").doc(meetingId);
  await meeting.set({ groupChatId: roomId, teamAUserIds: teamA, teamBUserIds: teamB, participantIds: all, status: "schedule_confirmed" });
  for (const uid of all) {
    await meeting.collection("participants").doc(uid).set({ userId: uid, team: teamA.includes(uid) ? "teamA" : "teamB", serverStatus: "attendance_confirmed" });
  }
  await db.collection("chat_rooms").doc(roomId).set({ roomId, roomType: "blind_meeting_group", meetingId, participantIds: all, writable: true });
  const p = await seedPromiseIn(roomId, teamA[0], teamB[0]);
  const base = { roomId, promiseId: p.promiseId, phase: "meetup" };

  const caller = await prepare(teamA[0], roomId, p.promiseId);
  assert.equal(caller.targets.length, 3);
  const teammate = await prepare(teamA[1], roomId, p.promiseId);
  const opponent = await prepare(teamB[1], roomId, p.promiseId);
  const leaving = await prepare(teamB[2], roomId, p.promiseId);
  assert.deepEqual(await failure(stamp(teamA[0], { ...base, proximity: teammate.self })), NOT_VERIFIED);

  // teamB[2] is replaced: seat marked, a replacement takes the place in the team
  const replacement = fresh("fb");
  await seedUsers([replacement]);
  await meeting.collection("participants").doc(teamB[2]).update({ serverStatus: "replaced" });
  assert.deepEqual(await failure(stamp(teamA[0], { ...base, proximity: leaving.self })), NOT_VERIFIED, "seat marked replaced");
  const nextB = [teamB[0], teamB[1], replacement];
  await meeting.update({ teamBUserIds: nextB, participantIds: [...teamA, ...nextB] });
  await db.collection("chat_rooms").doc(roomId).update({ participantIds: [...teamA, ...nextB] });
  assert.deepEqual(await failure(stamp(teamA[0], { ...base, proximity: leaving.self })), NOT_VERIFIED, "no longer in the team");
  assert.equal((await failure(prepare(teamB[2], roomId, p.promiseId))).code, "permission-denied", "the replaced account gets no beacon");
  await meeting.collection("participants").doc(replacement).set({ userId: replacement, team: "teamB", serverStatus: "attendance_confirmed", isReplacement: true });
  assert.equal((await stamp(teamA[0], { ...base, proximity: (await prepare(replacement, roomId, p.promiseId)).self })).ok, true, "the replacement is a counterpart");
  assert.equal((await stamp(teamA[2], { ...base, proximity: opponent.self })).ok, true);
});

test("P5 evidence is bound to the promise and to server time — an earlier promise's beacon, an old slot and a changed device clock do not pass", async () => {
  const s = await seedDirect();
  const earlier = await prepare(s.b, s.roomId, s.promiseId);
  // the pair makes a NEW promise in the same room
  const next = await seedPromiseIn(s.roomId, s.a, s.b);
  const base = { roomId: s.roomId, promiseId: next.promiseId, phase: "meetup" };
  await prepare(s.a, s.roomId, next.promiseId);
  assert.deepEqual(await failure(stamp(s.a, { ...base, proximity: earlier.self })), NOT_VERIFIED, "evidence of the earlier promise reused");

  const current = await prepare(s.b, s.roomId, next.promiseId);
  const secret = readProximitySecret((await proximityStateRef(s.roomId, next.promiseId).get()).data() ?? null) as Buffer;
  const scope = { roomId: s.roomId, promiseId: next.promiseId };
  const slot = beaconSlot(Date.now());
  const tooOld = beaconToken(secret, scope, s.b, slot - SAFETY_STAMP_BEACON_ACCEPTED_PAST_SLOTS - 2);
  const future = beaconToken(secret, scope, s.b, slot + 3);
  // whatever the device says about time is ignored; an old or future slot's token is not accepted
  const clock = { clientNowMs: Date.now() - 6 * HOUR, now: new Date(0).toISOString(), slot: slot - 5 };
  assert.deepEqual(await failure(stamp(s.a, { ...base, ...clock, proximity: { serviceUuid: current.self.serviceUuid, token: tooOld } })), NOT_VERIFIED);
  assert.deepEqual(await failure(stamp(s.a, { ...base, ...clock, proximity: { serviceUuid: current.self.serviceUuid, token: future } })), NOT_VERIFIED);
  assert.equal((await stamp(s.a, { ...base, ...clock, proximity: current.self })).ok, true, "a wrong device clock does not break an honest stamp");

  // the arrival evidence is not a goodbye evidence hours later: both stamp, then goodbye needs a fresh token
  assert.equal((await stamp(s.b, { ...base, proximity: (await prepare(s.a, s.roomId, next.promiseId)).self })).phaseCompleted, true);
  const goodbye = { ...base, phase: "goodbye" };
  assert.deepEqual(await failure(stamp(s.a, { ...goodbye, proximity: { serviceUuid: current.self.serviceUuid, token: tooOld } })), NOT_VERIFIED);
  assert.deepEqual(await failure(stamp(s.a, goodbye)), EVIDENCE_REQUIRED);
  assert.equal((await stamp(s.a, { ...goodbye, proximity: (await prepare(s.b, s.roomId, next.promiseId)).self })).ok, true);
  assert.equal((await stampRecord(next.ref, "goodbye", s.a))?.proximityEvidence, "beacon_token");
});

test("P6 nameless sighting (iOS background): accepted only near the promise time for an iOS presence; Android and other times are refused", async () => {
  const near = await seedDirect(); // starts in 2 minutes
  await prepare(near.a, near.roomId, near.promiseId);
  const ios = await prepare(near.b, near.roomId, near.promiseId, "ios");
  const base = { roomId: near.roomId, promiseId: near.promiseId, phase: "meetup" };
  assert.equal((await stamp(near.a, { ...base, proximity: { serviceUuid: ios.self.serviceUuid } })).ok, true);
  assert.equal((await stampRecord(near.ref, "meetup", near.a))?.proximityEvidence, "beacon_nameless");

  const android = await seedDirect();
  const droid = await prepare(android.b, android.roomId, android.promiseId, "android");
  assert.deepEqual(
    await failure(stamp(android.a, { roomId: android.roomId, promiseId: android.promiseId, phase: "meetup", proximity: { serviceUuid: droid.self.serviceUuid } })),
    NOT_VERIFIED,
    "an Android advertisement always carries its token",
  );
  // inside the attendance window (T+40 min) but outside promise time ± 10 minutes
  const late = await seedDirect();
  await late.ref.update({ dateTime: Timestamp.fromMillis(Date.now() - 40 * MINUTE) });
  const lateIos = await prepare(late.b, late.roomId, late.promiseId, "ios");
  assert.deepEqual(
    await failure(stamp(late.a, { roomId: late.roomId, promiseId: late.promiseId, phase: "meetup", proximity: { serviceUuid: lateIos.self.serviceUuid } })),
    NOT_VERIFIED,
  );
  assert.equal((await stamp(late.a, { roomId: late.roomId, promiseId: late.promiseId, phase: "meetup", proximity: lateIos.self })).ok, true, "with the token the wider attendance window applies");
});

test("P7 season schedule lock — old schedule while a change is pending, the goodbye stamp on it, and a newly confirmed schedule", async () => {
  // the meeting started 20 minutes ago and was observed an hour before
  const s = await seedSeason(3 * HOUR);
  const lockRef = db.collection("eventThreeVsThreeMatches").doc(s.matchId).collection("serverState").doc("schedule");
  const activeStartMs = Date.now() - 20 * MINUTE;
  await s.ref.update({ dateTime: Timestamp.fromMillis(activeStartMs) });
  await lockRef.update({ meetupStartAtMs: activeStartMs, observedAt: Timestamp.fromMillis(activeStartMs - HOUR) });
  // one party re-requests for next week: the confirmed schedule stays locked
  await s.ref.update({ status: "requested", requestedBy: s.right[0], requestedTo: s.left[0], dateTime: Timestamp.fromMillis(Date.now() + 7 * 24 * HOUR) });
  await db.collection("chat_rooms").doc(s.roomId).update({ activePromise: null });
  assert.equal(await reconcileSeasonScheduleLock(db, s.roomId, s.promiseId), "pending");

  const base = { roomId: s.roomId, promiseId: s.promiseId };
  const opposite = (uid: string) => (s.left.includes(uid) ? s.right[0] : s.left[0]);
  const near = async (uid: string) => (await prepare(opposite(uid), s.roomId, s.promiseId)).self;
  // goodbye before everybody arrived: refused
  assert.equal((await failure(stamp(s.left[0], { ...base, phase: "goodbye", proximity: await near(s.left[0]) }))).code, "failed-precondition");
  // a same-team beacon is refused on the lock path as well
  assert.deepEqual(
    await failure(stamp(s.left[0], { ...base, phase: "meetup", proximity: (await prepare(s.left[1], s.roomId, s.promiseId)).self })),
    NOT_VERIFIED,
  );
  let last: StampResult | null = null;
  for (const uid of s.all) last = await stamp(uid, { ...base, phase: "meetup", proximity: await near(uid) });
  assert.equal(last?.phaseCompleted, true);
  assert.equal((await s.ref.get()).get("status"), "requested");

  // goodbye dead end: the replacement is never answered, the meeting can still be closed
  for (const uid of s.all) last = await stamp(uid, { ...base, phase: "goodbye", proximity: await near(uid) });
  assert.equal(last?.phaseCompleted, true);
  const done = (await s.ref.get()).data() ?? {};
  assert.equal(done.status, "requested", "the unconfirmed promise is not advanced");
  assert.equal(done.completedAt, undefined);
  const stampState = done.safetyStamp as Record<string, unknown>;
  assert.equal(stampState.stampedForDateTimeMs, activeStartMs);
  assert.deepEqual(stampState.goodbyeStampedUserIds, [...s.all].sort());
  assert.ok(stampState.meetupCompletedAt && stampState.completedAt, "both completions are recorded on the stamp of the active schedule");
  assert.equal((await stamp(s.left[0], { ...base, phase: "goodbye" })).alreadyStamped, true);

  // the replacement is accepted afterwards: a NEW schedule, the old stamps do not carry over
  const nextStart = Date.now() + 5 * MINUTE;
  await s.ref.update({ status: "confirmed", dateTime: Timestamp.fromMillis(nextStart) });
  await db.collection("chat_rooms").doc(s.roomId).update({ activePromise: { promiseId: s.promiseId, status: "confirmed", dateTime: Timestamp.fromMillis(nextStart) } });
  assert.equal(await reconcileSeasonScheduleLock(db, s.roomId, s.promiseId), "observed");
  assert.deepEqual(await failure(stamp(s.left[0], { ...base, phase: "meetup" })), EVIDENCE_REQUIRED, "not 'already stamped': the old schedule's stamp is not this one's");
  const fresh1 = await stamp(s.left[0], { ...base, phase: "meetup", proximity: await near(s.left[0]) });
  assert.equal(fresh1.alreadyStamped, false);
  const after = (await s.ref.get()).get("safetyStamp") as Record<string, unknown>;
  assert.equal(after.stampedForDateTimeMs, nextStart);
  assert.deepEqual(after.meetupStampedUserIds, [s.left[0]]);
});

test("P8 FND-ZONE-7 — after the confirmed promise is cancelled outright the locked schedule can still be stamped", async () => {
  const s = await seedSeason(3 * HOUR);
  const lockRef = db.collection("eventThreeVsThreeMatches").doc(s.matchId).collection("serverState").doc("schedule");
  const activeStartMs = Date.now() - 5 * MINUTE;
  await s.ref.update({ dateTime: Timestamp.fromMillis(activeStartMs) });
  await lockRef.update({ meetupStartAtMs: activeStartMs, observedAt: Timestamp.fromMillis(activeStartMs - HOUR) });
  await s.ref.update({ status: "cancelled" });
  await db.collection("chat_rooms").doc(s.roomId).update({ activePromise: null });
  assert.equal(await reconcileSeasonScheduleLock(db, s.roomId, s.promiseId), "kept");
  assert.equal((await lockRef.get()).get("meetupStartAtMs"), activeStartMs);
  const evidence = (await prepare(s.right[1], s.roomId, s.promiseId)).self;
  const result = await stamp(s.left[2], { roomId: s.roomId, promiseId: s.promiseId, phase: "meetup", proximity: evidence });
  assert.equal(result.ok, true);
  assert.equal(((await s.ref.get()).get("safetyStamp") as Record<string, unknown>).stampedForDateTimeMs, activeStartMs);
});

// §5.3 (2026-12-22): the invariants that had unit coverage only, on the
// deployed callable in the two TEAM room kinds.
test("P9 team rooms (season, blind) — no evidence, the caller's own signal, a web-style request and a request-chosen stage never stamp; nothing is written", async () => {
  // season 3:3
  const s = await seedSeason();
  const seasonBase = { roomId: s.roomId, promiseId: s.promiseId, phase: "meetup" };
  const seasonSelf = await prepare(s.left[0], s.roomId, s.promiseId);
  assert.deepEqual(await failure(stamp(s.left[0], seasonBase)), EVIDENCE_REQUIRED, "season: no evidence");
  assert.deepEqual(await failure(stamp(s.left[0], { ...seasonBase, proximity: seasonSelf.self })), NOT_VERIFIED, "season: own signal");
  // a platform flag or a self-declared verification is not evidence (no web-only path)
  assert.deepEqual(
    await failure(stamp(s.left[0], { ...seasonBase, platform: "web", verified: true, verification: { method: "web", ok: true } })),
    EVIDENCE_REQUIRED,
    "season: web-style request",
  );
  // the stage is the server's: goodbye before the server-recorded arrival is refused even with valid opposing evidence
  const opposing = await prepare(s.right[0], s.roomId, s.promiseId);
  const early = await failure(stamp(s.left[0], { ...seasonBase, phase: "goodbye", proximity: opposing.self }));
  assert.equal(early.code, "failed-precondition", "season: goodbye before arrival");
  assert.equal((await s.ref.get()).get("safetyStamp"), undefined, "season: nothing written");

  // blind 3:3
  const meetingId = fresh("bm");
  const roomId = `blind_${meetingId}`;
  const teamA = [fresh("ma"), fresh("ma"), fresh("ma")];
  const teamB = [fresh("fb"), fresh("fb"), fresh("fb")];
  const all = [...teamA, ...teamB];
  await seedUsers(all);
  const meeting = db.collection("blindMeetings").doc(meetingId);
  await meeting.set({ groupChatId: roomId, teamAUserIds: teamA, teamBUserIds: teamB, participantIds: all, status: "schedule_confirmed" });
  for (const uid of all) {
    await meeting.collection("participants").doc(uid).set({ userId: uid, team: teamA.includes(uid) ? "teamA" : "teamB", serverStatus: "attendance_confirmed" });
  }
  await db.collection("chat_rooms").doc(roomId).set({ roomId, roomType: "blind_meeting_group", meetingId, participantIds: all, writable: true });
  const p = await seedPromiseIn(roomId, teamA[0], teamB[0]);
  const blindBase = { roomId, promiseId: p.promiseId, phase: "meetup" };
  const blindSelf = await prepare(teamA[0], roomId, p.promiseId);
  assert.deepEqual(await failure(stamp(teamA[0], blindBase)), EVIDENCE_REQUIRED, "blind: no evidence");
  assert.deepEqual(await failure(stamp(teamA[0], { ...blindBase, proximity: blindSelf.self })), NOT_VERIFIED, "blind: own signal");
  assert.deepEqual(await failure(stamp(teamA[0], { ...blindBase, platform: "web", verified: true })), EVIDENCE_REQUIRED, "blind: web-style request");
  assert.equal((await p.ref.get()).get("safetyStamp"), undefined, "blind: nothing written");
  // an account that is in neither team cannot stamp, whatever it sends
  const outsider = fresh("out");
  await seedUsers([outsider]);
  const opponent = await prepare(teamB[1], roomId, p.promiseId);
  assert.equal((await failure(stamp(outsider, { ...blindBase, proximity: opponent.self }))).code, "permission-denied", "blind: non-participant");
  assert.equal((await p.ref.get()).get("safetyStamp"), undefined);
});
