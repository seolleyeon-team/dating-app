/**
 * D-H (AUD-03) — friend parties after a meeting is over, and the eligibility
 * of a re-application. Firestore emulator; the real paid application path,
 * the real party handlers, the real lifecycle tick and operator dispatcher.
 *
 *  - after the normal end, the operator's cancel and the closure after the
 *    attendance deadline, no party stays matched to that meeting and no
 *    membership of it stays active;
 *  - a member applies again alone and as a new party, and is charged exactly
 *    once for it;
 *  - eligibility comes BEFORE the deduction: a member who still holds a seat
 *    in a running meeting is refused with nothing charged; a member bound to
 *    a party of a meeting that is over is released and charged once — never
 *    charged and then refused; concurrency and retries do not charge twice.
 *
 * The suite runs the lifecycle tick (whole collections): an emulator session
 * of its own.
 *
 *   bash .tmp/lead-tools/bin/emu.sh firestore demo-meeta \
 *     "node --test functions/.audit-lib-meeta/blindMeeting/partyRelease.emulator-test.js"
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { Timestamp } from "firebase-admin/firestore";

import {
  applicationData,
  dateKeyInWindow,
  dnaPayload,
  firestore,
  formParty,
  heartBalanceOf,
  heartTransactionsOf,
  isolate,
  meetingData,
  membershipSnap,
  partyData,
  payAndApply,
  seedApplicant,
  seedUser,
  tagGenerator,
  vacateSeat,
} from "./testing/emulatorFixtures";
import { resolveBlindMeetingHandler } from "./callables";
import { resolveBlindMeetingOpsHandler } from "./ops";
import { completeMeeting, runMatchingForDate } from "./orchestrator";
import { cancelBlindMeetingParty, ensureBlindMeetingParty } from "./party";
import { runBlindMeetingLifecycleTick } from "./scheduled";
import {
  REAPPLICATION_BLOCKED_ACTIVE_MEETING_CODE,
  createPaidBlindMeetingApplication,
  startPaidBlindMeetingDna,
} from "./store";
import { MEETING_STATUS_TO_APP, PARTICIPANT_STATUS_TO_APP } from "./types";

const tagOf = tagGenerator("prl");
const HOUR = 60 * 60 * 1000;

beforeEach(async () => {
  await isolate();
});

/** A ready party of three (who each paid 30) matched with three solo members. */
async function matchedParty(day: number) {
  const dateKey = dateKeyInWindow(day);
  const tag = tagOf();
  const members = [1, 2, 3].map((i) => `${tag}_f${i}`);
  const partyId = await formParty(members, "female", "ready", [dateKey]);
  const solos = [1, 2, 3].map((i) => `${tag}_m${i}`);
  for (const uid of solos) await seedApplicant(uid, "male", [dateKey]);
  const [meetingId] = await runMatchingForDate(dateKey);
  assert.ok(meetingId, "the party is matched");
  const party = await partyData(partyId);
  assert.deepEqual([party.status, party.meetingId], ["matched", meetingId]);
  return { tag, dateKey, partyId, members, solos, meetingId, everyone: [...solos, ...members] };
}

const spendsOf = async (uid: string) =>
  (await heartTransactionsOf(uid)).filter((entry) => entry.feature === "blind_meeting" && Number(entry.amount) > 0 && entry.type !== "heart_refund" && entry.type !== "meeting_cancel_refund");

async function assertNoPartyOfMeeting(meetingId: string, partyId: string, members: string[], label: string): Promise<void> {
  const bound = await firestore().collection("blindMeetingParties").where("meetingId", "==", meetingId).get();
  assert.equal(bound.size, 0, `${label}: no party points at the meeting`);
  const party = await partyData(partyId);
  assert.notEqual(party.status, "matched", `${label}: the party is not matched any more`);
  assert.equal(party.meetingId ?? null, null);
  if (party.status === "cancelled") {
    for (const uid of members) {
      assert.equal((await membershipSnap(uid)).data()?.active, false, `${label}: membership of ${uid} released`);
    }
    assert.equal((await firestore().collection("blindMeetingPartyMatching").doc(partyId).get()).exists, false, `${label}: out of the matching index`);
  }
}

/** One more application by `uid` alone: exactly one new deduction of 30. */
async function assertAppliesAloneChargedOnce(uid: string, dateKey: string, label: string): Promise<void> {
  const spendsBefore = (await spendsOf(uid)).length;
  const ledgerBefore = (await heartTransactionsOf(uid)).length;
  const balanceBefore = Number(await heartBalanceOf(uid));
  await payAndApply(uid, [dateKey]);
  assert.equal(await heartBalanceOf(uid), balanceBefore - 30, `${label}: charged 30 once`);
  assert.equal((await spendsOf(uid)).length, spendsBefore + 1, `${label}: exactly one new deduction in the ledger`);
  assert.equal((await heartTransactionsOf(uid)).length, ledgerBefore + 1, `${label}: no other ledger entry`);
  const application = await applicationData(uid);
  assert.deepEqual(
    [application.serverStatus, application.open, application.meetingId ?? null, application.partyId ?? null],
    ["applied", true, null, null],
    `${label}: a solo application in the open pool`
  );
}

/** A NEW party of `uid` with a friend who never applied: both charged once. */
async function assertAppliesAsNewPartyChargedOnce(uid: string, oldPartyId: string, dateKey: string, label: string): Promise<void> {
  const friend = `${tagOf()}_nf`;
  const spendsBefore = (await spendsOf(uid)).length;
  // formParty seeds both members with 100 hearts.
  const newPartyId = await formParty([uid, friend], "female", "ready", [dateKey]);
  assert.notEqual(newPartyId, oldPartyId, `${label}: a new party, not the released one`);
  assert.equal(await heartBalanceOf(uid), 70, `${label}: charged 30 once`);
  assert.equal(await heartBalanceOf(friend), 70);
  assert.equal((await spendsOf(uid)).length, spendsBefore + 1, `${label}: exactly one new deduction in the ledger`);
  const party = await partyData(newPartyId);
  assert.equal(party.status, "ready");
  assert.deepEqual([...(party.acceptedUserIds as string[])].sort(), [uid, friend].sort());
  assert.deepEqual([(await membershipSnap(uid)).data()?.active, (await membershipSnap(uid)).data()?.partyId], [true, newPartyId]);
}

async function seatsStampedIn(meetingId: string, uids: string[], startedAgoMs: number): Promise<void> {
  const meetingRef = firestore().collection("blindMeetings").doc(meetingId);
  await meetingRef.set(
    {
      status: MEETING_STATUS_TO_APP.in_progress,
      serverStatus: "in_progress",
      scheduledStartAt: Timestamp.fromMillis(Date.now() - startedAgoMs),
    },
    { merge: true }
  );
  for (const uid of uids) {
    await meetingRef.collection("participants").doc(uid).set(
      { status: PARTICIPANT_STATUS_TO_APP.attended, serverStatus: "attended", checkInStatus: "completed" },
      { merge: true }
    );
  }
}

test("normal end: the party is released with the meeting; a member applies again alone and another as a new party, each charged exactly once", async () => {
  const { partyId, members, meetingId, everyone, dateKey } = await matchedParty(4);
  await seatsStampedIn(meetingId, everyone, 3 * HOUR);
  for (const uid of members) assert.equal(await heartBalanceOf(uid), 70, "paid 30 for the first application");

  assert.equal(await completeMeeting(meetingId, everyone.map((userId) => ({ userId }))), true);

  assert.equal((await meetingData(meetingId)).serverStatus, "completed");
  await assertNoPartyOfMeeting(meetingId, partyId, members, "after the end");
  const party = await partyData(partyId);
  assert.deepEqual([party.status, party.releasedFromMeetingId, party.cancelReason], ["cancelled", meetingId, "meeting_completed"]);
  for (const uid of members) {
    assert.equal(await heartBalanceOf(uid), 70, "the release moves no heart");
    assert.equal((await applicationData(uid)).serverStatus, "completed");
  }
  // Repeated: nothing more happens.
  assert.equal(await completeMeeting(meetingId, everyone.map((userId) => ({ userId }))), false);

  await assertAppliesAloneChargedOnce(members[0], dateKey, "solo after the end");
  await assertAppliesAsNewPartyChargedOnce(members[1], partyId, dateKey, "new party after the end");
});

test("closure after the attendance deadline (nobody stamped): the party is released; the members apply again alone and as a new party", async () => {
  const { partyId, members, meetingId, dateKey } = await matchedParty(5);
  await firestore().collection("blindMeetings").doc(meetingId).set(
    {
      status: MEETING_STATUS_TO_APP.schedule_confirmed,
      serverStatus: "schedule_confirmed",
      scheduledStartAt: Timestamp.fromMillis(Date.now() - 2 * HOUR),
    },
    { merge: true }
  );

  await runBlindMeetingLifecycleTick();
  await runBlindMeetingLifecycleTick();

  assert.equal((await meetingData(meetingId)).serverStatus, "cancelled");
  await assertNoPartyOfMeeting(meetingId, partyId, members, "after the closure");
  assert.equal((await partyData(partyId)).status, "cancelled");
  for (const uid of members) assert.equal(await heartBalanceOf(uid), 70, "the closure moves no heart");

  await assertAppliesAloneChargedOnce(members[0], dateKey, "solo after the closure");
  await assertAppliesAsNewPartyChargedOnce(members[1], partyId, dateKey, "new party after the closure");
});

test("operator cancel: no party stays matched to the cancelled meeting; the re-queued members are not charged again, and one who withdraws applies again alone / as a new party charged once", async () => {
  const { partyId, members, meetingId, solos, dateKey } = await matchedParty(6);
  // Take the solo members out of the pool so the operator's re-match finds no
  // six: what is asserted here is the state right after the cancel.
  for (const uid of solos) {
    await firestore().collection("blindMeetingDna").doc(uid).delete();
  }
  const handler = resolveBlindMeetingOpsHandler("forceBlindMeetingRematch");
  assert.ok(handler);
  await handler({ auth: { uid: "ops_admin", token: { admin: true } }, data: { action: "forceBlindMeetingRematch", meetingId } } as never);

  assert.equal((await meetingData(meetingId)).serverStatus, "cancelled");
  await assertNoPartyOfMeeting(meetingId, partyId, members, "after the operator cancel");
  // Existing behaviour, kept: the party goes back to the pool as it was.
  const party = await partyData(partyId);
  if (party.status === "ready") {
    for (const uid of members) {
      assert.equal(await heartBalanceOf(uid), 70, "re-queued without a second charge");
      assert.equal((await spendsOf(uid)).length, 1);
      assert.equal((await applicationData(uid)).open, true);
    }
    // A member who does not want the re-match withdraws the party: the
    // existing pre-match cancel, one refund each.
    const results = await cancelBlindMeetingParty(members[0], partyId);
    assert.deepEqual(results.map((entry) => entry.heartRefunded), [30, 30, 30]);
    for (const uid of members) assert.equal(await heartBalanceOf(uid), 100);
  }
  await assertAppliesAloneChargedOnce(members[0], dateKey, "solo after the operator cancel");
  await assertAppliesAsNewPartyChargedOnce(members[1], partyId, dateKey, "new party after the operator cancel");
});

test("eligibility before the deduction: a member who still holds a seat in a running meeting is refused with nothing charged (party member and solo member)", async () => {
  const { partyId, members, solos, meetingId, dateKey } = await matchedParty(7);
  const refused = (error: unknown) => {
    const e = error as { code?: string; details?: { code?: string; meetingId?: string } };
    return e.code === "failed-precondition" && e.details?.code === REAPPLICATION_BLOCKED_ACTIVE_MEETING_CODE && e.details?.meetingId === meetingId;
  };
  // A solo member's seeded application carries no completed-DNA mark: this is
  // the application that used to be charged for the DNA start and refused at
  // the submit.
  for (const uid of [members[0], solos[0]]) {
    await firestore().collection("users").doc(uid).set({ heartBalance: 100 }, { merge: true });
    const ledgerBefore = (await heartTransactionsOf(uid)).length;
    const applicationBefore = await applicationData(uid);
    await assert.rejects(startPaidBlindMeetingDna(uid), refused, `${uid}: DNA start refused`);
    await assert.rejects(
      createPaidBlindMeetingApplication({
        userId: uid,
        dnaPayload: dnaPayload(uid, [dateKey]),
        requestedDateKeys: [dateKey],
        prefersAlcoholFree: false,
        waitlistOptIn: true,
        partyId: null,
        partyMemberIds: [uid],
      }),
      (error: unknown) => (error as { code?: string }).code === "failed-precondition",
      `${uid}: submit refused`
    );
    assert.equal(await heartBalanceOf(uid), 100, `${uid}: nothing charged`);
    assert.equal((await heartTransactionsOf(uid)).length, ledgerBefore, `${uid}: no ledger entry`);
    assert.deepEqual(await applicationData(uid), applicationBefore, `${uid}: application untouched`);
    assert.equal((await firestore().collection("blindMeetingDnaDrafts").doc(uid).get()).exists, false, `${uid}: no paid draft`);
  }
  // The party of the running meeting is still what it was.
  const party = await partyData(partyId);
  assert.deepEqual([party.status, party.meetingId], ["matched", meetingId]);
  for (const uid of members) assert.equal((await membershipSnap(uid)).data()?.active, true);
  assert.equal((await ensureBlindMeetingParty(members[0])).partyId, partyId, "no second party next to a running meeting");
});

test("a party left matched to a meeting that is already over (state from before this change): the member is released and charged once — never charged and then refused; concurrent and repeated requests charge once", async () => {
  const { partyId, members, meetingId, everyone, dateKey } = await matchedParty(8);
  // The state the old code left behind: the meeting and the applications are
  // closed, the party and the memberships are not.
  const db = firestore();
  await db.collection("blindMeetings").doc(meetingId).set(
    { status: MEETING_STATUS_TO_APP.completed, serverStatus: "completed" },
    { merge: true }
  );
  for (const uid of everyone) {
    await db.collection("blindMeetingApplications").doc(uid).set(
      { status: PARTICIPANT_STATUS_TO_APP.completed, serverStatus: "completed", open: false, meetingId: null },
      { merge: true }
    );
  }
  assert.equal((await partyData(partyId)).status, "matched");
  for (const uid of members) await db.collection("users").doc(uid).set({ heartBalance: 100 }, { merge: true });
  const spendsBefore = Object.fromEntries(await Promise.all(members.map(async (uid) => [uid, (await spendsOf(uid)).length] as const)));

  // Two members at the same time, one of them sending the request twice.
  const settled = await Promise.allSettled([
    startPaidBlindMeetingDna(members[0]),
    startPaidBlindMeetingDna(members[0]),
    startPaidBlindMeetingDna(members[1]),
  ]);
  assert.ok(settled.filter((entry) => entry.status === "fulfilled").length >= 2, "both members get through");
  // Retry after the race.
  await startPaidBlindMeetingDna(members[0]);
  await startPaidBlindMeetingDna(members[1]);
  for (const uid of [members[0], members[1]]) {
    assert.equal(await heartBalanceOf(uid), 70, `${uid}: charged exactly once`);
    assert.equal((await spendsOf(uid)).length, spendsBefore[uid] + 1, `${uid}: exactly one new deduction`);
  }
  const party = await partyData(partyId);
  assert.deepEqual([party.status, party.meetingId ?? null, party.releasedFromMeetingId, party.cancelReason], ["cancelled", null, meetingId, "meeting_ended"]);
  for (const uid of members) assert.equal((await membershipSnap(uid)).data()?.active, false);

  // The submit of the paid draft goes through the real action (the server
  // resolves the caller's party itself): a solo application.
  const submit = resolveBlindMeetingHandler("submitBlindMeetingApplication");
  assert.ok(submit);
  for (const uid of [members[0], members[1]]) {
    await db.collection("users").doc(uid).set({ onboarding: { interests: ["커피", "영화"], mbti: "ENFP" } }, { merge: true });
    await submit({ auth: { uid }, data: { action: "submitBlindMeetingApplication", dna: dnaPayload(uid, [dateKey]) } } as never);
    const application = await applicationData(uid);
    assert.deepEqual([application.serverStatus, application.open, application.partyId ?? null], ["applied", true, null]);
    assert.equal(await heartBalanceOf(uid), 70, `${uid}: the submit charges nothing more`);
    assert.equal((await spendsOf(uid)).length, spendsBefore[uid] + 1);
  }

  // The third member starts a party: a new one, not the released one.
  const fresh = await ensureBlindMeetingParty(members[2]);
  assert.notEqual(fresh.partyId, partyId);
  assert.equal(fresh.status, "forming");
});

test("a member whose seat was vacated in a running meeting applies again alone, charged once; the other members keep the party of the running meeting", async () => {
  const { partyId, members, meetingId, dateKey } = await matchedParty(9);
  const [gone, ...staying] = members;
  await vacateSeat({ meetingId, userId: gone });
  await firestore().collection("users").doc(gone).set({ heartBalance: 100 }, { merge: true });

  await assertAppliesAloneChargedOnce(gone, dateKey, "after the seat was vacated");

  assert.notEqual((await membershipSnap(gone)).data()?.active, true, "not bound to the party of the running meeting any more");
  const party = await partyData(partyId);
  if (party.status === "matched") {
    assert.equal(party.meetingId, meetingId);
    for (const uid of staying) assert.equal((await membershipSnap(uid)).data()?.active, true);
  }
});

test("a new member with no history is unaffected: one charge for the DNA start, none for a repeated start or the submit", async () => {
  const uid = `${tagOf()}_new`;
  await seedUser(uid, "male");
  const dateKey = dateKeyInWindow(10);
  await Promise.allSettled([startPaidBlindMeetingDna(uid), startPaidBlindMeetingDna(uid)]);
  await startPaidBlindMeetingDna(uid);
  await payAndApply(uid, [dateKey]);
  assert.equal(await heartBalanceOf(uid), 70);
  assert.equal((await spendsOf(uid)).length, 1);
});
