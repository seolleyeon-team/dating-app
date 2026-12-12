/**
 * FND-STAMP-1 — the blind 3:3 meeting's own safety stamp needs server-checked
 * proximity to a member of the OPPOSING team (Firestore Emulator).
 *
 * Before the fix markSafetyStamp accepted any call of a participant: the
 * "old client" test below drives only that function, so it also runs against
 * a build from before the fix (and fails there: the stamp is recorded). The
 * other tests need the beacons this fix introduces.
 *
 * Run (repo root, JDK 21):
 *   npx tsc -p functions --outDir functions/.p02-lib
 *   firebase emulators:exec --only firestore --project demo-blindx-stamp \
 *     "node --test functions/.p02-lib/blindMeeting/stampProximity.emulator-test.js"
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { FieldValue, Timestamp } from "firebase-admin/firestore";

import {
  dateKeyInWindow,
  firestore,
  isolate,
  matchMeeting,
  meetingData,
  participantData,
  roomData,
  seedUser,
  tagGenerator,
} from "./testing/emulatorFixtures";
import { resolveBlindMeetingHandler } from "./callables";
import { markSafetyStamp, voteSchedule } from "./orchestrator";

// Loaded dynamically so the file still loads against a build without it.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const proximity = (() => { try { return require("./stampProximity"); } catch { return null; } })();

const tagOf = tagGenerator("sp");
let dayOffset = 3;

type Beacon = { serviceUuid: string; token: string };
type Scene = { meetingId: string; teamA: string[]; teamB: string[]; all: string[] };

/** A matched meeting whose schedule is confirmed: the state a stamp is possible in. */
async function scene(): Promise<Scene> {
  const dateKey = dateKeyInWindow(dayOffset++);
  const { meetingId, males, females } = await matchMeeting(tagOf(), dateKey);
  for (const uid of [...males, ...females]) {
    await voteSchedule({ meetingId, userId: uid, preferredSlotIds: [`${dateKey}#evening`], preferredPlaceId: null });
  }
  // FND-BLINDX-12: the arrival stamp is accepted only around the start, by
  // the server clock. These tests are about proximity, so the meeting starts
  // now; the window itself has its own test below.
  await firestore().collection("blindMeetings").doc(meetingId).set({ scheduledStartAt: Timestamp.now() }, { merge: true });
  const meeting = await meetingData(meetingId);
  assert.equal(meeting.serverStatus, "schedule_confirmed");
  const teamA = meeting.teamAUserIds as string[];
  const teamB = meeting.teamBUserIds as string[];
  assert.deepEqual([teamA.length, teamB.length], [3, 3]);
  assert.deepEqual(((await roomData(meetingId)).participantIds as string[]).slice().sort(), [...teamA, ...teamB].sort());
  return { meetingId, teamA, teamB, all: [...teamA, ...teamB] };
}

/** That member's beacon as the server issued it (what a device near them observes). */
async function beaconOf(meetingId: string, uid: string): Promise<Beacon> {
  assert.ok(proximity, "stampProximity module");
  const plan = await proximity.prepareBlindMeetingStampProximity({ meetingId, userId: uid, platform: "android" });
  return { serviceUuid: plan.self.serviceUuid, token: plan.self.token };
}
// `verification` is what a client built before FND-BLINDX-12 still sends: it
// must be ignored (never stored), so the tests keep sending it.
const stamp = (meetingId: string, userId: string, evidence: unknown, phase: "meetup" | "goodbye" = "meetup", verification: Record<string, unknown> | null = null) =>
  (markSafetyStamp as (params: Record<string, unknown>) => Promise<void>)({ meetingId, userId, phase, verification, proximity: evidence });
const refusedWith = (reason: string) => (error: unknown) => {
  const e = error as { code?: string; details?: { reason?: string } };
  assert.equal(e.code, "failed-precondition");
  assert.equal(e.details?.reason, reason);
  return true;
};
const checkedIn = async (meetingId: string, uid: string) => (await participantData(meetingId, uid)).checkInStatus === "completed";
const checkinCount = async (uid: string) =>
  Number((await firestore().collection("blindMeetingStats").doc(uid).get()).get("checkinCompleted") ?? 0);

beforeEach(async () => {
  await isolate();
});

test("old client: a stamp without proximity evidence is refused (update notice), nothing is recorded", async () => {
  const { meetingId, teamA } = await scene();
  const [caller] = teamA;
  // What the installed client sends: meetingId + phase, no evidence.
  await assert.rejects(
    markSafetyStamp({ meetingId, userId: caller, phase: "meetup" }),
    refusedWith("proximity_evidence_required")
  );
  await assert.rejects(
    stamp(meetingId, caller, undefined, "meetup", { source: "self-attested", proximityEvidence: "beacon_token" }),
    /최신 버전으로 업데이트/
  );
  // A malformed claim is no evidence either.
  await assert.rejects(stamp(meetingId, caller, { serviceUuid: "not-a-uuid", token: "zz" }), refusedWith("proximity_evidence_required"));
  assert.equal(await checkedIn(meetingId, caller), false);
  assert.equal(await checkinCount(caller), 0);
  assert.equal((await meetingData(meetingId)).serverStatus, "schedule_confirmed");

  // The same through the callable's action handler (what the app calls).
  const handler = resolveBlindMeetingHandler("markBlindMeetingSafetyStamp");
  assert.ok(handler);
  await assert.rejects(
    handler({ auth: { uid: caller }, data: { action: "markBlindMeetingSafetyStamp", meetingId, phase: "meetup" } } as never),
    refusedWith("proximity_evidence_required")
  );
});

test("teammate only: a teammate's beacon never counts", async () => {
  assert.ok(proximity, "stampProximity module");
  const { meetingId, teamA } = await scene();
  const [caller, teammate, otherTeammate] = teamA;
  for (const mate of [teammate, otherTeammate]) {
    await assert.rejects(stamp(meetingId, caller, await beaconOf(meetingId, mate)), refusedWith("proximity_not_verified"));
  }
  // The caller's own beacon is not evidence either.
  await assert.rejects(stamp(meetingId, caller, await beaconOf(meetingId, caller)), refusedWith("proximity_not_verified"));
  assert.equal(await checkedIn(meetingId, caller), false);
  assert.equal(await checkinCount(caller), 0);
});

test("one opposing member: accepted; attendance is per person; the server's verdict overwrites what the client claims", async () => {
  assert.ok(proximity, "stampProximity module");
  const { meetingId, teamA, teamB } = await scene();
  const [caller, teammate] = teamA;
  const [counterpart] = teamB;
  await stamp(meetingId, caller, await beaconOf(meetingId, counterpart), "meetup", {
    source: "test", verifierUserId: "somebody-else", proximityEvidence: "client-says-so",
  });
  const seat = await participantData(meetingId, caller);
  assert.deepEqual([seat.checkInStatus, seat.serverStatus], ["completed", "attended"]);
  // Server-built record only: nothing of the client's blob is on the seat document.
  assert.deepEqual(seat.checkInVerification, { verifierUserId: caller, proximityEvidence: "beacon_token" });
  assert.equal(await checkinCount(caller), 1);
  // Per person: neither the teammate nor the observed counterpart is stamped by it.
  assert.equal(await checkedIn(meetingId, teammate), false);
  assert.equal(await checkedIn(meetingId, counterpart), false);
  assert.equal((await meetingData(meetingId)).serverStatus, "checkin_open");
});

test("teammate and opposing member nearby: the plan lists only the opposing team, and the opposing sighting is accepted", async () => {
  assert.ok(proximity, "stampProximity module");
  const { meetingId, teamA, teamB } = await scene();
  const [caller, teammate] = teamA;
  const teammateBeacon = await beaconOf(meetingId, teammate);
  const opposingBeacons = [];
  for (const uid of teamB) opposingBeacons.push(await beaconOf(meetingId, uid));

  const plan = await proximity.prepareBlindMeetingStampProximity({ meetingId, userId: caller, platform: "ios" });
  assert.equal(plan.mode, "team");
  assert.deepEqual(plan.targets, opposingBeacons.map((b) => b.serviceUuid).sort(), "exactly the three opposing beacons");
  assert.ok(!plan.targets.includes(teammateBeacon.serviceUuid) && !plan.targets.includes(plan.self.serviceUuid));
  // The answer carries no uid and no team name.
  assert.doesNotMatch(JSON.stringify(plan), new RegExp([...teamA, ...teamB, "teamA", "teamB"].join("|")));

  // Both are on air; the device reports the opposing one.
  await assert.rejects(stamp(meetingId, caller, teammateBeacon), refusedWith("proximity_not_verified"));
  await stamp(meetingId, caller, opposingBeacons[1]);
  assert.equal(await checkedIn(meetingId, caller), true);
});

test("a replaced / cancelled / no-show seat is not a counterpart and cannot stamp; its replacement is a counterpart", async () => {
  assert.ok(proximity, "stampProximity module");
  const { meetingId, teamA, teamB } = await scene();
  const [caller, secondCaller] = teamA;
  const [cancelled, replaced, stays] = teamB;
  const db = firestore();
  const meetingRef = db.collection("blindMeetings").doc(meetingId);
  const beacons = { cancelled: await beaconOf(meetingId, cancelled), replaced: await beaconOf(meetingId, replaced) };

  // A cancelled seat an old lifecycle left in participantIds, and a no-show.
  await meetingRef.collection("participants").doc(cancelled).set({ status: "cancelled", serverStatus: "cancelled" }, { merge: true });
  await assert.rejects(stamp(meetingId, caller, beacons.cancelled), refusedWith("proximity_not_verified"));
  await meetingRef.collection("participants").doc(cancelled).set({ status: "noShow", serverStatus: "no_show" }, { merge: true });
  await assert.rejects(stamp(meetingId, caller, beacons.cancelled), refusedWith("proximity_not_verified"));
  // The vacated member gets no beacon and cannot stamp.
  await assert.rejects(beaconOf(meetingId, cancelled), refusedWith("proximity_sides_unavailable"));
  await assert.rejects(stamp(meetingId, cancelled, await beaconOf(meetingId, caller)), (error: unknown) => (error as { code?: string }).code === "permission-denied");

  // NEW-19: the seat of `replaced` is filled by `newcomer` (what the fill transaction writes).
  const newcomer = `${replaced}_new`;
  await seedUser(newcomer, "female");
  const meeting = await meetingData(meetingId);
  const swap = (ids: string[]) => ids.map((uid) => (uid === replaced ? newcomer : uid));
  await meetingRef.set({ participantIds: swap(meeting.participantIds as string[]), teamBUserIds: swap(meeting.teamBUserIds as string[]) }, { merge: true });
  await meetingRef.collection("participants").doc(replaced).set({ status: "replaced", serverStatus: "replaced" }, { merge: true });
  await meetingRef.collection("participants").doc(newcomer).set({
    ...(await participantData(meetingId, stays)), userId: newcomer, isReplacement: true,
  });
  const room = await roomData(meetingId);
  await db.collection("chat_rooms").doc(String(meeting.groupChatId)).set({ participantIds: swap(room.participantIds as string[]) }, { merge: true });

  await assert.rejects(stamp(meetingId, caller, beacons.replaced), refusedWith("proximity_not_verified"));
  assert.equal(await checkedIn(meetingId, caller), false);
  const plan = await proximity.prepareBlindMeetingStampProximity({ meetingId, userId: caller, platform: "android" });
  assert.equal(plan.targets.length, 2, "the newcomer and the member who stays; not the cancelled or the replaced seat");
  await stamp(meetingId, caller, await beaconOf(meetingId, newcomer));
  assert.equal(await checkedIn(meetingId, caller), true);
  // The newcomer stamps with a member of the other team like anybody else.
  await stamp(meetingId, newcomer, await beaconOf(meetingId, secondCaller));
  assert.equal(await checkedIn(meetingId, newcomer), true);
});

test("a participant of another meeting is not a counterpart: their beacon, and their own attempt, are refused", async () => {
  assert.ok(proximity, "stampProximity module");
  const here = await scene();
  const other = await scene();
  const [caller] = here.teamA;
  const [outsider] = other.teamB;
  // The outsider's real beacon — of the other meeting.
  await assert.rejects(stamp(here.meetingId, caller, await beaconOf(other.meetingId, outsider)), refusedWith("proximity_not_verified"));
  // The outsider cannot get a beacon of this meeting, and cannot stamp it.
  await assert.rejects(beaconOf(here.meetingId, outsider), refusedWith("proximity_sides_unavailable"));
  await assert.rejects(
    stamp(here.meetingId, outsider, await beaconOf(here.meetingId, caller)),
    (error: unknown) => (error as { code?: string }).code === "permission-denied"
  );
  assert.equal(await checkedIn(here.meetingId, caller), false);
});

test("forged input: a team or counterpart named in the request is ignored; a made-up, stale or token-less beacon is refused; a withdrawn counterpart is refused", async () => {
  assert.ok(proximity, "stampProximity module");
  const { meetingId, teamA, teamB } = await scene();
  const [caller, teammate] = teamA;
  const [counterpart, withdrawn] = teamB;
  const mate = await beaconOf(meetingId, teammate);
  const real = await beaconOf(meetingId, counterpart);

  // The request says the teammate is on the other team: the server's teams decide.
  await assert.rejects(
    (markSafetyStamp as (params: Record<string, unknown>) => Promise<void>)({
      meetingId, userId: caller, phase: "meetup",
      team: "teamB", opposingUserIds: [teammate],
      verification: { team: "teamB", counterpartUid: counterpart, proximityEvidence: "beacon_token" },
      proximity: { ...mate, team: "teamB", counterpartUid: counterpart, opposing: true },
    }),
    refusedWith("proximity_not_verified")
  );
  // The right beacon with a wrong token, without a token (outside the nameless window), and a made-up beacon.
  const wrongToken = real.token === "0000000" ? "0000001" : "0000000";
  await assert.rejects(stamp(meetingId, caller, { serviceUuid: real.serviceUuid, token: wrongToken }), refusedWith("proximity_not_verified"));
  await assert.rejects(stamp(meetingId, caller, { serviceUuid: real.serviceUuid }), refusedWith("proximity_not_verified"));
  await assert.rejects(
    stamp(meetingId, caller, { serviceUuid: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f", token: real.token }),
    refusedWith("proximity_not_verified")
  );
  // A token is valid for its slot and the two after it: 20 minutes later it is not.
  await assert.rejects(
    proximity.verifyBlindMeetingStampProximity({ meetingId, userId: caller, phase: "meetup", proximity: real, nowMs: Date.now() + 20 * 60 * 1000 }),
    refusedWith("proximity_not_verified")
  );
  // A counterpart whose account is being deleted.
  const withdrawnBeacon = await beaconOf(meetingId, withdrawn);
  await firestore().collection("users").doc(withdrawn).set({ status: "deleting", isWithdrawn: true }, { merge: true });
  await assert.rejects(stamp(meetingId, caller, withdrawnBeacon), refusedWith("proximity_not_verified"));
  assert.equal(await checkedIn(meetingId, caller), false);

  // The untouched real evidence is accepted.
  await stamp(meetingId, caller, real);
  assert.equal(await checkedIn(meetingId, caller), true);
});

test("duplicate stamp: the second one changes nothing (no second count, the recorded time and verdict stay) and needs no evidence", async () => {
  assert.ok(proximity, "stampProximity module");
  const { meetingId, teamA, teamB } = await scene();
  const [caller] = teamA;
  await stamp(meetingId, caller, await beaconOf(meetingId, teamB[0]), "meetup", { source: "first" });
  const first = await participantData(meetingId, caller);

  await stamp(meetingId, caller, undefined, "meetup", { source: "retry", proximityEvidence: "forged" });
  await stamp(meetingId, caller, await beaconOf(meetingId, teamB[1]), "meetup", { source: "again" });
  const after = await participantData(meetingId, caller);
  assert.equal(await checkinCount(caller), 1);
  assert.deepEqual(after.checkInVerification, first.checkInVerification);
  assert.ok(after.checkInAt.isEqual(first.checkInAt), "the first stamp's time stays");
});

test("the departure stamp follows the same rule; the action handler issues the plan and accepts the evidence", async () => {
  assert.ok(proximity, "stampProximity module");
  const { meetingId, teamA, teamB } = await scene();
  const [caller, teammate] = teamA;
  const [counterpart] = teamB;
  const call = (uid: string, action: string, data: Record<string, unknown>) => {
    const handler = resolveBlindMeetingHandler(action);
    assert.ok(handler, action);
    return handler({ auth: { uid }, data: { action, meetingId, ...data } } as never);
  };
  // The app's path: counterpart advertises, caller scans and submits what it saw.
  const counterpartPlan = (await call(counterpart, "prepareBlindMeetingSafetyStampProximity", { platform: "android" })) as { self: Beacon };
  const callerPlan = (await call(caller, "prepareBlindMeetingSafetyStampProximity", { platform: "ios" })) as { targets: string[]; mode: string };
  assert.ok(callerPlan.targets.includes(counterpartPlan.self.serviceUuid));
  await call(caller, "markBlindMeetingSafetyStamp", { phase: "meetup", proximity: counterpartPlan.self, verification: { rssi: -60 } });
  assert.equal(await checkedIn(meetingId, caller), true);
  await assert.rejects(call(caller, "prepareBlindMeetingSafetyStampProximity", { meetingId: `${meetingId}/participants/${caller}` }), /meetingId/);

  await assert.rejects(stamp(meetingId, caller, undefined, "goodbye"), refusedWith("proximity_evidence_required"));
  await assert.rejects(stamp(meetingId, caller, await beaconOf(meetingId, teammate), "goodbye"), refusedWith("proximity_not_verified"));
  assert.notEqual((await participantData(meetingId, caller)).checkOutStatus, "completed");
  await stamp(meetingId, caller, await beaconOf(meetingId, counterpart), "goodbye", { source: "bye" });
  const seat = await participantData(meetingId, caller);
  assert.equal(seat.checkOutStatus, "completed");
  assert.deepEqual(seat.checkOutVerification, { verifierUserId: caller, proximityEvidence: "beacon_token" });
  // The secret never leaves the server-only state document.
  const state = await firestore().collection("blindMeetings").doc(meetingId).collection("safetyStampState").doc("proximity").get();
  assert.equal(typeof state.get("secret"), "string");
  assert.doesNotMatch(JSON.stringify(state.data()), new RegExp([...teamA, ...teamB].join("|")), "no uid in the state document");
});

test("FND-BLINDX-12: the arrival stamp has a server time window; a time in the request is ignored; no client blob reaches the seat document", async () => {
  assert.ok(proximity, "stampProximity module");
  const { meetingId, teamA, teamB } = await scene();
  const [caller] = teamA;
  const [counterpart] = teamB;
  const meetingRef = firestore().collection("blindMeetings").doc(meetingId);
  const startsIn = (ms: number) => meetingRef.set({ scheduledStartAt: Timestamp.fromMillis(Date.now() + ms) }, { merge: true });
  const HOUR = 60 * 60 * 1000;
  const real = () => beaconOf(meetingId, counterpart);
  const handler = resolveBlindMeetingHandler("markBlindMeetingSafetyStamp");
  assert.ok(handler);

  // Days before the meeting: real evidence is not enough (the old code recorded the stamp).
  await startsIn(3 * 24 * HOUR);
  await assert.rejects(stamp(meetingId, caller, await real()), refusedWith("too_early"));
  // The request's own idea of the time does not move the server clock.
  const startIso = new Date(Date.now() + 3 * 24 * HOUR).toISOString();
  await assert.rejects(
    handler({
      auth: { uid: caller },
      data: {
        action: "markBlindMeetingSafetyStamp", meetingId, phase: "meetup", proximity: await real(),
        now: startIso, clientTime: startIso, verification: { verifiedAt: startIso, location: { latitude: 37.5, longitude: 127.0 } },
      },
    } as never),
    refusedWith("too_early")
  );
  // 21 minutes before: still closed (15 minutes + 5 minutes of clock grace).
  await startsIn(21 * 60 * 1000);
  await assert.rejects(stamp(meetingId, caller, await real()), refusedWith("too_early"));
  // Long after the start, and without a confirmed time.
  await startsIn(-2 * HOUR);
  await assert.rejects(stamp(meetingId, caller, await real()), refusedWith("too_late"));
  await meetingRef.update({ scheduledStartAt: FieldValue.delete() });
  await assert.rejects(stamp(meetingId, caller, await real()), refusedWith("schedule_missing"));
  assert.equal(await checkedIn(meetingId, caller), false);
  assert.equal(await checkinCount(caller), 0);
  assert.equal((await meetingData(meetingId)).serverStatus, "schedule_confirmed");

  // Inside the window (30 minutes late) the same evidence is accepted, and
  // what the device reported about its check is not stored anywhere a
  // participant can read.
  await startsIn(-30 * 60 * 1000);
  await handler({
    auth: { uid: caller },
    data: {
      action: "markBlindMeetingSafetyStamp", meetingId, phase: "meetup", proximity: await real(),
      verification: { rssi: -48, verifiedAt: startIso, location: { latitude: 37.5, longitude: 127.0 }, team: "teamB" },
    },
  } as never);
  const seat = await participantData(meetingId, caller);
  assert.equal(seat.checkInStatus, "completed");
  assert.deepEqual(seat.checkInVerification, { verifierUserId: caller, proximityEvidence: "beacon_token" });
  assert.doesNotMatch(JSON.stringify(seat), /rssi|latitude|longitude|37\.5/);
  // The departure stamp is not bound to the arrival window (own arrival + meeting status).
  await startsIn(-5 * HOUR);
  await stamp(meetingId, caller, await real(), "goodbye");
  assert.equal((await participantData(meetingId, caller)).checkOutStatus, "completed");
});

test("FND-BLINDX-10: a meeting id that is a path is refused by every member action before anything is read", async () => {
  const { meetingId, teamA } = await scene();
  const [caller] = teamA;
  for (const action of ["markBlindMeetingSafetyStamp", "prepareBlindMeetingSafetyStampProximity", "leaveBlindMeeting", "voteBlindMeetingSchedule"]) {
    const handler = resolveBlindMeetingHandler(action);
    if (!handler) continue;
    for (const bad of [`${meetingId}/participants/${caller}`, `${meetingId}/publicProfiles/${teamA[1]}`, "a/b", "..", "a b"]) {
      await assert.rejects(
        handler({ auth: { uid: caller }, data: { action, meetingId: bad, phase: "meetup" } } as never),
        (error: unknown) => (error as { code?: string }).code === "invalid-argument",
        `${action} ${bad}`
      );
    }
  }
});
