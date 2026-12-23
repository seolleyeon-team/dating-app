/**
 * AUD-02 / AUD-04 — how the server tells a meeting room from an ordinary
 * one, and the one stable refusal of an exit after the room opened.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MEETING_ROOM_EXIT_FORBIDDEN,
  classifyChatRoomKind,
  isMeetingChatRoom,
  meetingRoomExitForbiddenError,
} from "./meetingRoomExitPolicy";
import { buildSeasonMeetingChatPlan } from "./seasonMeetingChat";

test("the refusal is one stable code: failed-precondition, message and details.reason", () => {
  const error = meetingRoomExitForbiddenError();
  assert.equal(MEETING_ROOM_EXIT_FORBIDDEN, "meeting_room_open_exit_forbidden");
  assert.equal(error.code, "failed-precondition");
  assert.equal(error.message, MEETING_ROOM_EXIT_FORBIDDEN);
  assert.deepEqual(error.details, { reason: MEETING_ROOM_EXIT_FORBIDDEN });
});

test("season / team meeting rooms are recognised by any server-owned marker", () => {
  for (const room of [
    { roomType: "season_meeting_group" },
    { roomType: "event_season_meeting_group" },
    { roomType: "three_vs_three_group" },
    { eventType: "season_meeting" },
    { threeVsThreeMatchId: "m1" },
    { seasonMeetingMatchId: "m1" },
    { eventThreeVsThreeMatchId: "m1" },
    { type: "group", roomType: " season_meeting_group " },
  ]) {
    assert.equal(classifyChatRoomKind(room), "season_meeting", JSON.stringify(room));
    assert.equal(isMeetingChatRoom(room), true);
  }
});

test("the room the accept transaction writes is a season meeting room", () => {
  const left = ["xp_a1", "xp_a2", "xp_a3"];
  const right = ["xp_b1", "xp_b2", "xp_b3"];
  const snapshot = (uids: string[]) => ({ membersSnapshot: uids.map((uid) => ({ uid, displayName: uid })) });
  const plan = buildSeasonMeetingChatPlan({
    matchId: "m_exitpolicy_1",
    matchData: {
      leftMemberUids: left,
      rightMemberUids: right,
      participantUids: [...left, ...right],
      leftTeamSnapshot: snapshot(left),
      rightTeamSnapshot: snapshot(right),
    },
  });
  assert.equal(classifyChatRoomKind(plan.roomPayload), "season_meeting");
  assert.equal(isMeetingChatRoom(plan.roomPayload), true);
});

test("blind meeting rooms and support rooms are their own kinds", () => {
  assert.equal(classifyChatRoomKind({ roomType: "blind_meeting_group" }), "blind_meeting");
  assert.equal(classifyChatRoomKind({ roomType: "blind_meeting_direct" }), "blind_meeting");
  assert.equal(isMeetingChatRoom({ roomType: "blind_meeting_direct" }), true);
  assert.equal(classifyChatRoomKind({ roomType: "support" }), "support");
  assert.equal(isMeetingChatRoom({ roomType: "support" }), false);
});

test("an ordinary 1:1 room is never a meeting room — including look-alike client-style fields", () => {
  for (const room of [
    null,
    undefined,
    {},
    { participantIds: ["a", "b"], matchId: "a_b" },
    { roomType: "direct" },
    { roomType: "paid_direct" },
    { type: "group" },
    { eventType: "other" },
    { threeVsThreeMatchId: "" },
    { threeVsThreeMatchId: 7 },
    { roomType: 3 },
  ]) {
    assert.equal(classifyChatRoomKind(room as never), "ordinary", JSON.stringify(room));
    assert.equal(isMeetingChatRoom(room as never), false);
  }
});
