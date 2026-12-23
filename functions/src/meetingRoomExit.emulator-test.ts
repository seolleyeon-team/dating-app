/**
 * AUD-02 / AUD-04 — no self-service exit once a (non-blind) meeting chat room
 * is open, on the real Firestore engine.
 *
 *   before the room opens   the present behaviour stays (a pending team
 *                           meeting request can be declined);
 *   after it                cancelSeasonMeeting is refused with the one stable
 *                           code for every participant and writes nothing;
 *                           an unmatch never closes a meeting / support room;
 *   still allowed           the safety report (no-show report), the system's
 *                           normal closure (attendance deadline) — and an
 *                           ordinary 1:1 room keeps its leave behaviour.
 *
 * Run (repo root, JDK 21):
 *   firebase emulators:exec --only firestore --project demo-meetb \
 *     "node --test functions/lib/meetingRoomExit.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { HttpsError, type CallableRequest } from "firebase-functions/v2/https";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
initializeApp({ projectId: "demo-meetb-exit" });

import { MEETING_ROOM_EXIT_FORBIDDEN, closeOrdinaryRoomForUnmatch } from "./meetingRoomExitPolicy";
import { closeSeasonMeetingAttendance } from "./seasonMeetingAttendance";
import { seasonAttendanceDueAtMs } from "./seasonMeetingAuthority";
import { seasonMeetingChatRoomId } from "./seasonMeetingChat";
import {
  createSeasonMeetingCancelFunction,
  createSeasonMeetingReportNoShowFunction,
} from "./seasonMeetingOperations";
import { reconcileSeasonScheduleLock } from "./seasonMeetingScheduleLock";
import {
  createRespondTeamMeetingRequestFunction,
  createTeamMeetingRequestFunction,
  teamMeetingMatchId,
} from "./teamMeetingRequest";

const db = getFirestore();
type Runner = { run: (request: unknown) => Promise<unknown> };
const authed = async (auth: { uid: string } | undefined) => ({ userId: auth?.uid ?? "" });
const cancelFn = createSeasonMeetingCancelFunction(db, authed) as unknown as Runner;
const noShowFn = createSeasonMeetingReportNoShowFunction(db, authed) as unknown as Runner;
const resolveUser = async (request: CallableRequest<unknown>) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "auth required");
  return { userId: uid };
};
const createFn = createTeamMeetingRequestFunction(db, resolveUser);
const respondFn = createRespondTeamMeetingRequestFunction(db, resolveUser);
const callable = (uid: string, data: Record<string, unknown>) =>
  ({ data, auth: { uid, token: {} }, rawRequest: {} }) as unknown as CallableRequest<unknown>;

let seq = 0;
const fresh = (p: string) => `${p}_mexit_${Date.now().toString(36)}_${++seq}`;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const HEARTS = 100;

type TeamSpec = { teamId: string; memberUids: string[] };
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
    leaderUid: team.memberUids[0], captainUid: team.memberUids[0],
    memberUids: team.memberUids, memberCount: 3,
    membersSnapshot: team.memberUids.map((uid) => ({ uid, nickname: uid, campusLifeZones: ["sinchon"] })),
    active: true, status: "open",
  });
  return team;
}
async function seedRequest(a: TeamSpec, b: TeamSpec): Promise<string> {
  const resultId = fresh("spin");
  await db.collection("eventTeamMatches").doc(resultId).set({
    dateKey: "20261222",
    groupIds: [a.teamId, b.teamId],
    participantUids: [...a.memberUids, ...b.memberUids],
    requestingTeamSnapshot: snapshotOf(a),
    matchedTeamSnapshot: snapshotOf(b),
    status: "created",
  });
  const created = (await createFn.run(callable(a.memberUids[0], { sourceResultId: resultId, viewerGroupId: a.teamId }))) as Record<string, unknown>;
  assert.equal(created.status, "pending");
  return String(created.requestId);
}

async function expectExitRefused(promise: Promise<unknown>, label: string) {
  await assert.rejects(promise, (error: HttpsError) => {
    assert.equal(error.code, "failed-precondition", label);
    assert.equal(error.message, MEETING_ROOM_EXIT_FORBIDDEN, label);
    assert.deepEqual(error.details, { reason: MEETING_ROOM_EXIT_FORBIDDEN }, label);
    return true;
  });
}

/** Every document a refused exit could have touched, as plain data. */
async function stateOf(matchId: string, uids: string[]): Promise<Record<string, unknown>> {
  const roomId = seasonMeetingChatRoomId(matchId);
  const match = await db.collection("eventThreeVsThreeMatches").doc(matchId).get();
  const room = await db.collection("chat_rooms").doc(roomId).get();
  const users = await Promise.all(uids.map((uid) => db.collection("users").doc(uid).get()));
  const count = async (name: string) => (await db.collection(name).count().get()).data().count;
  return {
    match: match.data() ?? null,
    room: room.data() ?? null,
    messages: (await db.collection("chat_rooms").doc(roomId).collection("messages").count().get()).data().count,
    hearts: users.map((u) => u.get("heartBalance")),
    audits: await count("seasonMeetingCancelAudit"),
    intents: await count("seasonDepositIntents"),
    heartTransactions: await count("heartTransactions"),
    reports: (await match.ref.collection("noShowReports").count().get()).data().count,
    inputs: (await match.ref.collection("noShowInputs").count().get()).data().count,
    locks: (await db.collection("eventTeamMeetingRequestLocks").count().get()).data().count,
  };
}

test("X1 [before the room opens] a pending request can still be declined: no meeting, no room, nothing charged", async () => {
  const [a, b] = await Promise.all([seedTeam("a"), seedTeam("b")]);
  const requestId = await seedRequest(a, b);
  const matchId = teamMeetingMatchId(requestId);
  // No room exists yet, so there is nothing to "exit": the cancel callable has no meeting to act on.
  await assert.rejects(
    cancelFn.run(callable(a.memberUids[0], { meetingId: matchId })),
    (error: HttpsError) => error.message !== MEETING_ROOM_EXIT_FORBIDDEN,
  );
  const declined = (await respondFn.run(callable(b.memberUids[1], { requestId, accept: false }))) as Record<string, unknown>;
  assert.equal(declined.status, "declined");
  assert.equal((await db.collection("eventTeamMeetingRequests").doc(requestId).get()).get("status"), "declined");
  assert.equal((await db.collection("eventThreeVsThreeMatches").doc(matchId).get()).exists, false);
  assert.equal((await db.collection("chat_rooms").doc(seasonMeetingChatRoomId(matchId)).get()).exists, false);
  for (const uid of [...a.memberUids, ...b.memberUids]) {
    assert.equal((await db.collection("users").doc(uid).get()).get("heartBalance"), HEARTS);
  }
  // Declining did not bind the teams: the pair can be requested and accepted afterwards.
  const second = await seedRequest(a, b);
  const accepted = (await respondFn.run(callable(b.memberUids[0], { requestId: second, accept: true }))) as Record<string, unknown>;
  assert.equal(accepted.status, "accepted");
});

test("X2 [after the room opens] every participant's cancel request gets the one stable refusal and nothing is written, granted or deducted", async () => {
  const [a, b] = await Promise.all([seedTeam("a"), seedTeam("b")]);
  const requestId = await seedRequest(a, b);
  const accepted = (await respondFn.run(callable(b.memberUids[0], { requestId, accept: true }))) as Record<string, unknown>;
  const matchId = String(accepted.matchId);
  const all = [...a.memberUids, ...b.memberUids];
  const room = await db.collection("chat_rooms").doc(seasonMeetingChatRoomId(matchId)).get();
  assert.equal(room.exists, true, "the accept transaction opened the room");

  const before = await stateOf(matchId, all);
  // the requesting leader, the accepting leader, and every ordinary member
  for (const uid of all) {
    await expectExitRefused(cancelFn.run(callable(uid, { meetingId: matchId })), "plain");
    // caller-supplied reasons / windows / flags do not open another path
    await expectExitRefused(
      cancelFn.run(callable(uid, { meetingId: matchId, window: "before_match_confirmed", depositCaptured: true, reason: "emergency", force: true })),
      "forged",
    );
  }
  assert.deepEqual(await stateOf(matchId, all), before);

  // "Decline" on the already accepted request is not an exit either: the
  // answer is the stored outcome and the meeting is untouched.
  const late = (await respondFn.run(callable(b.memberUids[0], { requestId, accept: false }))) as Record<string, unknown>;
  assert.equal(late.status, "accepted");
  assert.equal(late.matchId, matchId);
  // (The replay of an accepted request re-writes the same match / room data
  // and refreshes their `updatedAt` — existing behaviour of the accept path.)
  const withoutTouchTime = (state: Record<string, unknown>) => {
    const strip = (doc: unknown) => {
      const copy = { ...(doc as Record<string, unknown>) };
      delete copy.updatedAt;
      return copy;
    };
    return { ...state, match: strip(state.match), room: strip(state.room) };
  };
  const afterLate = await stateOf(matchId, all);
  assert.deepEqual(withoutTouchTime(afterLate), withoutTouchTime(before));

  // Somebody who is not in the meeting learns nothing but "not a participant".
  await assert.rejects(
    cancelFn.run(callable(fresh("outsider"), { meetingId: matchId })),
    (error: HttpsError) => error.code === "permission-denied" && error.message === "not_meeting_participant",
  );
  assert.deepEqual(await stateOf(matchId, all), afterLate);
});

test("X3 [still allowed after the room opens] the safety report and the system's normal closure work; the refusal does not block them", async () => {
  const [a, b] = await Promise.all([seedTeam("a"), seedTeam("b")]);
  const requestId = await seedRequest(a, b);
  const accepted = (await respondFn.run(callable(b.memberUids[0], { requestId, accept: true }))) as Record<string, unknown>;
  const matchId = String(accepted.matchId);
  const roomId = seasonMeetingChatRoomId(matchId);
  const all = [...a.memberUids, ...b.memberUids];

  // A schedule confirmed two days ago for 20 minutes ago (lock as the trigger wrote it).
  const start = Date.now() - 20 * MIN;
  const promiseId = fresh("p");
  await db.collection("chat_rooms").doc(roomId).collection("promises").doc(promiseId).set({
    promiseId, requestedBy: a.memberUids[0], requestedTo: b.memberUids[0], status: "confirmed",
    dateTime: Timestamp.fromMillis(start),
    safetyStamp: { meetupStampedUserIds: [a.memberUids[0]], stampedForDateTimeMs: start },
  });
  await db.collection("chat_rooms").doc(roomId).set({ activePromise: { promiseId } }, { merge: true });
  await reconcileSeasonScheduleLock(db, roomId, promiseId);
  await db.collection("eventThreeVsThreeMatches").doc(matchId).collection("serverState").doc("schedule")
    .update({ observedAt: Timestamp.fromMillis(start - 2 * DAY) });

  await expectExitRefused(cancelFn.run(callable(a.memberUids[0], { meetingId: matchId })), "before report");
  const reported = (await noShowFn.run(callable(a.memberUids[0], { meetingId: matchId, accusedUid: b.memberUids[2] }))) as Record<string, unknown>;
  assert.equal(reported.status, "no_show_reported");
  // a report is not an exit: the reporter is still in the meeting and still cannot cancel it
  await expectExitRefused(cancelFn.run(callable(a.memberUids[0], { meetingId: matchId })), "after report");
  const match = await db.collection("eventThreeVsThreeMatches").doc(matchId).get();
  assert.deepEqual([...(match.get("participantUids") as string[])].sort(), [...all].sort());
  assert.equal(match.get("seasonPhase"), "noshow_review");

  // normal system closure
  const closed = await closeSeasonMeetingAttendance(db, matchId, seasonAttendanceDueAtMs(start) + 1000);
  assert.equal(closed.status, "closed");
  // … after which the request is still refused (the room stays; there is nothing to cancel)
  await expectExitRefused(cancelFn.run(callable(b.memberUids[1], { meetingId: matchId })), "after closure");
  const room = await db.collection("chat_rooms").doc(roomId).get();
  assert.equal(room.get("status"), "active");
  assert.equal((room.get("participantIds") as string[]).length, 6);
  for (const uid of all) assert.equal((await db.collection("users").doc(uid).get()).get("heartBalance"), HEARTS);
});

// ---------------------------------------------------------------------------
// Unmatch (matches/{id}: active -> unmatched) closes ORDINARY rooms only.
// ---------------------------------------------------------------------------
async function seedRoom(data: Record<string, unknown>): Promise<string> {
  const roomId = fresh("room");
  await db.collection("chat_rooms").doc(roomId).set({ participantIds: [fresh("u"), fresh("u")], status: "active", ...data });
  return roomId;
}
const roomOf = async (id: string) => (await db.collection("chat_rooms").doc(id).get()).data() ?? {};
const messagesOf = async (id: string) => (await db.collection("chat_rooms").doc(id).collection("messages").get()).docs;

test("X4 an ordinary 1:1 room keeps its leave behaviour: the unmatch closes it once and posts one system message", async () => {
  const roomId = await seedRoom({ matchId: "x_y" });
  const matchId = fresh("match");
  assert.equal(await closeOrdinaryRoomForUnmatch(db, { matchId, chatRoomId: roomId }), "closed");
  const room = await roomOf(roomId);
  assert.equal(room.status, "closed");
  assert.ok(room.closedAt instanceof Timestamp);
  let messages = await messagesOf(roomId);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].get("type"), "system");
  assert.equal(messages[0].get("senderId"), "system");

  // redelivered event / concurrent deliveries: still one closure, one message
  const repeats = await Promise.all([1, 2, 3].map(() => closeOrdinaryRoomForUnmatch(db, { matchId, chatRoomId: roomId })));
  assert.deepEqual(repeats, ["already_closed", "already_closed", "already_closed"]);
  messages = await messagesOf(roomId);
  assert.equal(messages.length, 1);
  assert.equal((await roomOf(roomId)).closedAt.toMillis(), (room.closedAt as Timestamp).toMillis());

  // concurrent first deliveries
  const other = await seedRoom({});
  const otherMatch = fresh("match");
  const racing = await Promise.all([1, 2, 3].map(() => closeOrdinaryRoomForUnmatch(db, { matchId: otherMatch, chatRoomId: other })));
  assert.equal(racing.filter((r) => r === "closed").length, 1, JSON.stringify(racing));
  assert.equal((await messagesOf(other)).length, 1);
});

test("X5 a meeting room or a support room is never closed by an unmatch — whichever server-owned marker identifies it", async () => {
  for (const marker of [
    { roomType: "season_meeting_group" },
    { roomType: "event_season_meeting_group" },
    { roomType: "three_vs_three_group" },
    { eventType: "season_meeting" },
    { eventThreeVsThreeMatchId: "m1" },
    { threeVsThreeMatchId: "m1" },
    { seasonMeetingMatchId: "m1" },
    { roomType: "blind_meeting_group" },
    { roomType: "blind_meeting_direct" },
    { roomType: "support" },
  ]) {
    const roomId = await seedRoom(marker);
    const before = await roomOf(roomId);
    const outcome = await closeOrdinaryRoomForUnmatch(db, { matchId: fresh("match"), chatRoomId: roomId });
    assert.equal(outcome, "refused_not_ordinary_room", JSON.stringify(marker));
    assert.deepEqual(await roomOf(roomId), before, JSON.stringify(marker));
    assert.equal((await messagesOf(roomId)).length, 0, JSON.stringify(marker));
  }
});

test("X6 a match that names no room, a missing room or a path-like id changes nothing", async () => {
  assert.equal(await closeOrdinaryRoomForUnmatch(db, { matchId: "m", chatRoomId: "" }), "no_room");
  assert.equal(await closeOrdinaryRoomForUnmatch(db, { matchId: "m", chatRoomId: "   " }), "no_room");
  assert.equal(await closeOrdinaryRoomForUnmatch(db, { matchId: "m", chatRoomId: "a/b" }), "no_room");
  const missing = fresh("room");
  assert.equal(await closeOrdinaryRoomForUnmatch(db, { matchId: "m", chatRoomId: missing }), "room_missing");
  assert.equal((await db.collection("chat_rooms").doc(missing).get()).exists, false, "no room document is created");
});
