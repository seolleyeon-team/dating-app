/**
 * D-G (AUD-02 / AUD-04) — once the meeting chat room is open a participant
 * can neither cancel the application, nor leave the meeting or the room, nor
 * declare absence. Firestore emulator, real entry points (the action
 * dispatcher the app calls, the operator dispatcher, the lifecycle tick, the
 * account-deletion cleanup).
 *
 *  - before the room opens: the application cancel and its one-time heart
 *    refund are exactly what they were;
 *  - after it opens: every exit request is refused with ONE stable code
 *    (`CANNOT_CANCEL_ALREADY_MATCHED`, the code the app already recovers
 *    from), nothing is written and no heart moves;
 *  - the legacy replacement-offer flow cannot be entered by a user request,
 *    and the attendance tick no longer vacates the seat of a member who did
 *    not answer the reminder;
 *  - still possible after the room opens: confirming attendance, a safety
 *    report, the operator cancel, account withdrawal (the seat is released as
 *    before).
 *
 * This suite runs the lifecycle tick, which reads whole collections: it needs
 * an emulator session of its own.
 *
 *   bash .tmp/lead-tools/bin/emu.sh firestore demo-meeta \
 *     "node --test functions/.audit-lib-meeta/blindMeeting/exitAfterRoomOpen.emulator-test.js"
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { Timestamp } from "firebase-admin/firestore";

import {
  applicationData,
  dateKeyInWindow,
  deleteAccount,
  dnaPayload,
  firestore,
  heartBalanceOf,
  heartTransactionsOf,
  isolate,
  matchMeeting,
  meetingData,
  participantData,
  refundsOf,
  roomData,
  seedUser,
  tagGenerator,
} from "./testing/emulatorFixtures";
import { BLIND_MEETING_ACTIONS, resolveBlindMeetingHandler } from "./callables";
import { resolveBlindMeetingOpsHandler } from "./ops";
import { runBlindMeetingLifecycleTick } from "./scheduled";
import { CANCEL_ALREADY_MATCHED_CODE } from "./types";

const tagOf = tagGenerator("exit");
const HOUR = 60 * 60 * 1000;

beforeEach(async () => {
  await isolate();
});

function call(uid: string, action: string, data: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const handler = resolveBlindMeetingHandler(action);
  assert.ok(handler, `action ${action} exists`);
  return handler({ auth: { uid }, data: { action, ...data } } as never);
}

/** The one refusal of an exit request after the room is open. */
async function assertExitRefused(run: () => Promise<unknown>, label: string): Promise<void> {
  await assert.rejects(
    run,
    (error: unknown) => {
      const e = error as { code?: string; details?: { code?: string }; message?: string };
      assert.equal(e.code, "failed-precondition", `${label}: https code`);
      assert.equal(e.details?.code, CANCEL_ALREADY_MATCHED_CODE, `${label}: stable details.code`);
      assert.match(String(e.message), new RegExp(CANCEL_ALREADY_MATCHED_CODE), `${label}: code in the message`);
      return true;
    },
    label
  );
}

/** Everything an exit request could have changed. */
async function footprint(meetingId: string, uids: string[]) {
  const meeting = await meetingData(meetingId);
  const room = await roomData(meetingId);
  const offers = await firestore().collection("blindMeetingReplacementOffers").where("meetingId", "==", meetingId).get();
  const seats: Record<string, unknown> = {};
  const applications: Record<string, unknown> = {};
  const hearts: Record<string, unknown> = {};
  const ledger: Record<string, number> = {};
  for (const uid of uids) {
    const seat = await participantData(meetingId, uid);
    seats[uid] = [seat.serverStatus, seat.cancelReason ?? null, seat.attendanceConfirmation24h ?? null, seat.attendanceConfirmation3h ?? null];
    const application = await applicationData(uid);
    applications[uid] = [application.serverStatus, application.meetingId ?? null, application.open === true];
    hearts[uid] = await heartBalanceOf(uid);
    ledger[uid] = (await heartTransactionsOf(uid)).length;
  }
  return {
    meetingStatus: meeting.serverStatus,
    participantIds: [...(meeting.participantIds as string[])].sort(),
    replacementSearchActive: meeting.replacementSearchActive === true,
    fivePersonVoteOpen: meeting.fivePersonVoteOpen === true,
    roomMembers: [...((room.participantIds as string[]) ?? [])].sort(),
    offers: offers.size,
    seats,
    applications,
    hearts,
    ledger,
  };
}

test("before the room opens: the application cancel and its one-time heart refund are unchanged", async () => {
  const uid = `${tagOf()}_solo`;
  await seedUser(uid, "male", { heartBalance: 100 });
  const dateKey = dateKeyInWindow(9);
  await call(uid, "startBlindMeetingDna");
  await firestore().collection("users").doc(uid).set(
    { onboarding: { interests: ["커피", "영화"], mbti: "ENFP" } },
    { merge: true }
  );
  const dna = dnaPayload(uid, [dateKey]);
  // No other applicant on this date: the application stays in the open pool.
  await call(uid, "submitBlindMeetingApplication", { dna });
  assert.equal(await heartBalanceOf(uid), 70, "charged once");
  assert.equal((await applicationData(uid)).meetingId ?? null, null, "not matched: no room exists");

  const cancelled = await call(uid, "cancelBlindMeetingApplication");
  assert.equal(cancelled.outcome, "cancelled");
  assert.equal(cancelled.heartRefunded, 30);
  assert.equal(await heartBalanceOf(uid), 100);
  const again = await call(uid, "cancelBlindMeetingApplication");
  assert.equal(again.heartRefunded, 0, "a repeated cancel refunds nothing");
  assert.equal(await heartBalanceOf(uid), 100);
  assert.equal((await refundsOf(uid)).length, 1, "exactly one refund entry");
});

test("after the room opens: cancel, cancellation request, leave and declared absence are refused with one stable code; nothing is written and no heart moves", async () => {
  const { meetingId, males, females } = await matchMeeting(tagOf(), dateKeyInWindow(10));
  const everyone = [...males, ...females];
  const meeting = await meetingData(meetingId);
  assert.ok(String(meeting.groupChatId ?? "").length > 0, "the room is opened by the matching transaction");
  assert.deepEqual([...((await roomData(meetingId)).participantIds as string[])].sort(), [...everyone].sort());
  const before = await footprint(meetingId, everyone);

  const member = males[0];
  await assertExitRefused(() => call(member, "cancelBlindMeetingApplication"), "application cancel");
  await assertExitRefused(
    () => call(member, "requestBlindMeetingCancellation", { meetingId, reason: "schedule", emergency: false }),
    "cancellation request"
  );
  await assertExitRefused(
    () => call(member, "requestBlindMeetingCancellation", { meetingId, reason: "sick", emergency: true }),
    "emergency cancellation request"
  );
  await assertExitRefused(() => call(member, "leaveBlindMeeting", { meetingId }), "leave the meeting / room");
  await assertExitRefused(
    () => call(member, "confirmBlindMeetingAttendance", { meetingId, phase: "24h", attending: false }),
    "declared absence (24h)"
  );
  await assertExitRefused(
    () => call(females[0], "confirmBlindMeetingAttendance", { meetingId, phase: "3h", attending: false }),
    "declared absence (3h)"
  );

  assert.deepEqual(await footprint(meetingId, everyone), before, "no seat, application, room, offer, search, vote or heart changed");

  // Somebody who is not in the meeting learns nothing about it.
  const outsider = `${tagOf()}_out`;
  await seedUser(outsider, "male");
  for (const action of ["requestBlindMeetingCancellation", "leaveBlindMeeting"]) {
    await assert.rejects(
      call(outsider, action, { meetingId, reason: "x" }),
      (error: unknown) => (error as { code?: string }).code === "permission-denied",
      `${action} by an outsider`
    );
  }
});

test("the legacy replacement-offer flow has no user entry: the offer response is not an action any more", () => {
  assert.equal(resolveBlindMeetingHandler("respondBlindMeetingReplacementOffer"), null);
  assert.equal(BLIND_MEETING_ACTIONS.includes("respondBlindMeetingReplacementOffer"), false);
});

test("the attendance tick reminds a member who did not answer but does not vacate the seat or open an offer", async () => {
  const { meetingId, males, females } = await matchMeeting(tagOf(), dateKeyInWindow(11));
  const everyone = [...males, ...females];
  // 21 hours before the start: the 24h reminder is out and its answer window (2h) has passed.
  await firestore().collection("blindMeetings").doc(meetingId).set(
    {
      status: "scheduleConfirmed",
      serverStatus: "schedule_confirmed",
      scheduledStartAt: Timestamp.fromMillis(Date.now() + 21 * HOUR),
    },
    { merge: true }
  );
  for (const uid of everyone) {
    await firestore().collection("blindMeetings").doc(meetingId).collection("participants").doc(uid).set(
      { attendanceConfirmation24h: "pending", attendanceConfirmation3h: "pending" },
      { merge: true }
    );
  }
  const before = await footprint(meetingId, everyone);

  await runBlindMeetingLifecycleTick();
  await runBlindMeetingLifecycleTick();

  const after = await footprint(meetingId, everyone);
  assert.deepEqual(after, before, "every seat is still confirmed, nobody left the room, no offer, no vote, no heart");
  for (const uid of everyone) {
    assert.equal((await participantData(meetingId, uid)).serverStatus, "confirmed", "seat kept");
  }
});

test("still possible after the room opens: confirming attendance, a safety report, the operator cancel", async () => {
  const { meetingId, males, females } = await matchMeeting(tagOf(), dateKeyInWindow(12));
  const everyone = [...males, ...females];

  await call(males[0], "confirmBlindMeetingAttendance", { meetingId, phase: "24h", attending: true });
  assert.equal((await participantData(meetingId, males[0])).attendanceConfirmation24h, "attending");
  assert.equal((await participantData(meetingId, males[0])).serverStatus, "confirmed");

  await call(females[0], "submitBlindMeetingFeedback", {
    meetingId,
    ratings: { ownTeamComfort: 1, opponentConversation: 1, venueAndAlcohol: 3, wouldJoinAgain: 1 },
    reasons: ["unsafe"],
    safetyConcernReported: true,
  });
  const review = await firestore().collection("blindMeetingOpsReviews").doc(`${meetingId}_${females[0]}_safety_concern`).get();
  assert.equal(review.exists, true, "the safety report is accepted");

  const ops = resolveBlindMeetingOpsHandler("forceBlindMeetingRematch");
  assert.ok(ops);
  const hearts = Object.fromEntries(await Promise.all(everyone.map(async (uid) => [uid, await heartBalanceOf(uid)])));
  await ops({ auth: { uid: "ops_admin", token: { admin: true } }, data: { action: "forceBlindMeetingRematch", meetingId } } as never);
  assert.equal((await meetingData(meetingId)).serverStatus, "cancelled", "the operator can cancel the meeting");
  for (const uid of everyone) {
    assert.equal(await heartBalanceOf(uid), hearts[uid], "the operator cancel moves no heart");
  }
});

test("still possible after the room opens: account withdrawal releases the seat as before", async () => {
  const { meetingId, males, females } = await matchMeeting(tagOf(), dateKeyInWindow(13));
  const leaver = females[1];
  await deleteAccount(leaver);
  const seat = await participantData(meetingId, leaver);
  assert.equal(seat.serverStatus, "cancelled");
  assert.equal(seat.replacementSearchActive, true, "the deletion opens the replacement search for the seat");
  assert.equal(((await roomData(meetingId)).participantIds as string[]).includes(leaver), false, "the withdrawn member is out of the room");
  for (const uid of [...males, ...females].filter((id) => id !== leaver)) {
    assert.equal((await participantData(meetingId, uid)).serverStatus, "confirmed");
  }
});
