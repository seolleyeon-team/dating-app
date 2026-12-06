/**
 * RES-10 — a friend party that loses a member to account deletion (Firestore
 * Emulator, real handlers).
 *
 * Before the fix the deletion closed the member's application and scrubbed the
 * member snapshot, but the party stayed `forming` / `locked` / `ready`: the
 * matcher's claim and the replacement fill take a party only as its complete
 * declared roster, so the remaining members waited forever (having paid) until
 * one of them cancelled the party by hand.
 *
 * Now the deletion cleanup dissolves such a party in the manual-cancel
 * transaction: the remaining members are refunded exactly what
 * cancelBlindMeetingParty gives them, once, and can apply again. A matched
 * party is left to the seat release; if its meeting is later cancelled and the
 * party is handed back to the queue, it is dissolved there.
 *
 * The suite reads whole collections (matcher, isolate): give it an emulator
 * session of its own.
 *
 * Run (repo root, JDK 21):
 *   npx tsc -p functions --outDir functions/.p02-lib
 *   firebase emulators:exec --only firestore --project demo-blind-party \
 *     "node --test functions/.p02-lib/blindMeeting/partyDissolution.emulator-test.js"
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import {
  applicationData,
  dateKeyInWindow,
  deleteAccount,
  firestore,
  formParty,
  heartBalanceOf,
  isolate,
  matchMeeting,
  meetingData,
  membershipSnap,
  participantData,
  partyData,
  payAndApply,
  refundsOf,
  seedApplicant,
  tagGenerator,
} from "./testing/emulatorFixtures";
import {
  fillBlindMeetingVacancies,
  leaveBlindMeeting,
} from "./automaticReplacement";
import { cancelMeeting, runMatchingForDate } from "./orchestrator";
import { cancelBlindMeetingParty, ensureBlindMeetingParty } from "./party";

const tagOf = tagGenerator("pd");

beforeEach(async () => {
  await isolate();
});

/** What a manual party cancel leaves on a member who had paid and applied. */
async function assertCancelledAndRefundedOnce(uid: string, label: string): Promise<void> {
  const app = await applicationData(uid);
  assert.deepEqual(
    [app.open, app.status, app.serverStatus, app.stage, app.meetingId, app.dnaApplicationCompleted],
    [false, "cancelled", "cancelled", "cancelled", null, false],
    `${label}: application reset like a manual party cancel`
  );
  assert.equal(app.heartRefundedAmount, 30, `${label}: refund recorded on the application`);
  const refunds = await refundsOf(uid);
  assert.equal(refunds.length, 1, `${label}: exactly one refund ledger entry`);
  assert.deepEqual([refunds[0].type, refunds[0].amount], ["heart_refund", 30]);
  assert.equal(await heartBalanceOf(uid), 100, `${label}: 100 - 30 (application) + 30 (refund)`);
  const membership = await membershipSnap(uid);
  assert.equal(membership.data()?.active, false, `${label}: party membership released`);
}

async function assertDeletedMemberClean(uid: string): Promise<void> {
  assert.deepEqual(await refundsOf(uid), [], "the deleted member is not refunded");
  const app = await applicationData(uid);
  assert.deepEqual([app.open, app.serverStatus, app.accountDeleted], [false, "cancelled", true]);
  assert.equal((await membershipSnap(uid)).exists, false, "the deleted member's membership document is gone");
  assert.equal((await firestore().collection("users").doc(uid).get()).exists, false);
}

test("ready party, one member deleted: dissolved, the remaining members get the manual-cancel refund once and can apply again; another party is untouched", async () => {
  const dateKey = dateKeyInWindow(4);
  const tag = tagOf();
  const members = [1, 2, 3].map((i) => `${tag}_m${i}`);
  const partyId = await formParty(members, "male", "ready", [dateKey]);
  const otherMembers = [1, 2].map((i) => `${tag}_o${i}`);
  const otherPartyId = await formParty(otherMembers, "female", "ready", [dateKey]);
  // Control: what the manual cancel gives a member of a ready party.
  const controlMembers = [1, 2].map((i) => `${tag}_c${i}`);
  const controlPartyId = await formParty(controlMembers, "male", "ready", [dateKey]);
  const control = await cancelBlindMeetingParty(controlMembers[0], controlPartyId);
  assert.deepEqual(control.map((entry) => entry.heartRefunded), [30, 30]);
  for (const uid of members) assert.equal(await heartBalanceOf(uid), 70, "each member paid 30");

  const [deleted, ...remaining] = [members[1], members[0], members[2]];
  await deleteAccount(deleted);

  const party = await partyData(partyId);
  assert.deepEqual([party.status, party.meetingId, party.cancelReason], ["cancelled", null, "member_account_deleted"]);
  assert.equal("cancelledByUserId" in party, false, "no member is recorded as having cancelled it");
  assert.equal(
    (await firestore().collection("blindMeetingPartyMatching").doc(partyId).get()).exists,
    false,
    "the party is out of the matching index"
  );
  for (const uid of remaining) await assertCancelledAndRefundedOnce(uid, uid);
  await assertDeletedMemberClean(deleted);
  // Same amounts as the manual cancel control.
  for (const uid of controlMembers) await assertCancelledAndRefundedOnce(uid, `control ${uid}`);

  // The other party is untouched.
  const other = await partyData(otherPartyId);
  assert.equal(other.status, "ready");
  for (const uid of otherMembers) {
    const app = await applicationData(uid);
    assert.deepEqual([app.open, app.serverStatus, app.partyReady], [true, "applied", true]);
    assert.deepEqual(await refundsOf(uid), []);
    assert.equal((await membershipSnap(uid)).data()?.active, true);
  }

  // The remaining members can apply again: solo, and as a new party.
  await payAndApply(remaining[0], [dateKey]);
  const again = await applicationData(remaining[0]);
  assert.deepEqual([again.open, again.serverStatus, again.heartChargeCount], [true, "applied", 2]);
  assert.equal(await heartBalanceOf(remaining[0]), 70, "a new application is a new 30H charge");
  assert.equal((await refundsOf(remaining[0])).length, 1, "the old refund is not repeated");
  const newParty = await ensureBlindMeetingParty(remaining[1]);
  assert.notEqual(newParty.partyId, partyId);
  assert.equal(newParty.status, "forming");
});

test("the cleanup run twice (resumed deletion): one dissolution, one refund per remaining member", async () => {
  const dateKey = dateKeyInWindow(5);
  const tag = tagOf();
  const members = [1, 2].map((i) => `${tag}_f${i}`);
  const partyId = await formParty(members, "female", "ready", [dateKey]);

  await deleteAccount(members[0], { rerun: true });

  assert.equal((await partyData(partyId)).status, "cancelled");
  await assertCancelledAndRefundedOnce(members[1], "remaining");
  await assertDeletedMemberClean(members[0]);
});

test("two of three members deleted at the same time: one dissolution, the remaining member refunded once, nobody refunded twice", async () => {
  const dateKey = dateKeyInWindow(6);
  const tag = tagOf();
  const members = [1, 2, 3].map((i) => `${tag}_m${i}`);
  const partyId = await formParty(members, "male", "ready", [dateKey]);

  await Promise.all([deleteAccount(members[0]), deleteAccount(members[2])]);

  assert.equal((await partyData(partyId)).status, "cancelled");
  await assertCancelledAndRefundedOnce(members[1], "remaining");
  for (const uid of [members[0], members[2]]) {
    // A member whose own deletion had not locked the account yet when the
    // other deletion dissolved the party was still a live member then, and is
    // refunded like one — never more than once.
    assert.ok((await refundsOf(uid)).length <= 1, `${uid}: at most one refund`);
    assert.equal((await firestore().collection("users").doc(uid).get()).exists, false);
    assert.equal((await membershipSnap(uid)).exists, false);
    assert.equal((await applicationData(uid)).open, false);
  }
});

test("party already cancelled by hand: the deletion changes nothing and refunds nobody again", async () => {
  const dateKey = dateKeyInWindow(7);
  const tag = tagOf();
  const members = [1, 2, 3].map((i) => `${tag}_f${i}`);
  const partyId = await formParty(members, "female", "ready", [dateKey]);
  await cancelBlindMeetingParty(members[2], partyId);
  const before = await partyData(partyId);
  assert.equal(before.cancelledByUserId, members[2]);

  await deleteAccount(members[0]);

  const after = await partyData(partyId);
  assert.deepEqual([after.status, after.cancelledByUserId, "cancelReason" in after], ["cancelled", members[2], false]);
  for (const uid of members.slice(1)) await assertCancelledAndRefundedOnce(uid, uid);
  // The deleted member was refunded by the manual cancel (a live member then), not again.
  assert.equal((await refundsOf(members[0])).length, 1);
});

test("deletion racing a manual cancel by a remaining member: the party ends once and every remaining member is refunded exactly once", async () => {
  const dateKey = dateKeyInWindow(8);
  for (let round = 0; round < 3; round++) {
    const tag = tagOf();
    const members = [1, 2, 3].map((i) => `${tag}_m${i}`);
    const partyId = await formParty(members, "male", "ready", [dateKey]);

    await Promise.all([
      deleteAccount(members[0]),
      cancelBlindMeetingParty(members[1], partyId),
    ]);

    assert.equal((await partyData(partyId)).status, "cancelled");
    for (const uid of members.slice(1)) await assertCancelledAndRefundedOnce(uid, `round ${round} ${uid}`);
    assert.ok((await refundsOf(members[0])).length <= 1);
    assert.equal((await membershipSnap(members[0])).exists, false);
  }
});

test("forming and locked parties: a deleted leader or member dissolves the party; a member who had not applied has nothing to refund", async () => {
  const dateKey = dateKeyInWindow(9);
  const tag = tagOf();
  // forming, leader deleted
  const forming = [1, 2].map((i) => `${tag}_fm${i}`);
  const formingId = await formParty(forming, "male", "forming", [dateKey]);
  await deleteAccount(forming[0]);
  assert.deepEqual([(await partyData(formingId)).status, (await partyData(formingId)).cancelReason], ["cancelled", "member_account_deleted"]);
  assert.equal((await membershipSnap(forming[1])).data()?.active, false);
  assert.deepEqual(await refundsOf(forming[1]), []);
  assert.equal(await heartBalanceOf(forming[1]), 100, "nothing was charged, nothing is refunded");
  const next = await ensureBlindMeetingParty(forming[1]);
  assert.notEqual(next.partyId, formingId, "the remaining member can start a new party");

  // locked, one member applied (paid), the other not yet; a third is deleted
  const locked = [1, 2, 3].map((i) => `${tag}_lk${i}`);
  const lockedId = await formParty(locked, "female", "locked", [dateKey]);
  await payAndApply(locked[0], [dateKey], { partyId: lockedId, memberIds: locked });
  assert.equal(await heartBalanceOf(locked[0]), 70);
  await deleteAccount(locked[2]);
  assert.equal((await partyData(lockedId)).status, "cancelled");
  await assertCancelledAndRefundedOnce(locked[0], "locked member who had applied");
  assert.deepEqual(await refundsOf(locked[1]), []);
  assert.equal(await heartBalanceOf(locked[1]), 100);
  assert.equal((await membershipSnap(locked[1])).data()?.active, false);
});

test("deletion after matching: the party stays matched and the seat is released; when the meeting is cancelled the party is dissolved instead of re-queued", async () => {
  const dateKey = dateKeyInWindow(10);
  const tag = tagOf();
  const members = [1, 2, 3].map((i) => `${tag}_m${i}`);
  const partyId = await formParty(members, "male", "ready", [dateKey]);
  const females = [1, 2, 3].map((i) => `${tag}_f${i}`);
  for (const uid of females) await seedApplicant(uid, "female", [dateKey]);
  // A second matched party that keeps all its members (control for cancelMeeting).
  const created = await runMatchingForDate(dateKey);
  assert.equal(created.length, 1);
  const meetingId = created[0];
  assert.deepEqual([(await partyData(partyId)).status, (await partyData(partyId)).meetingId], ["matched", meetingId]);

  const [deleted, ...remaining] = members;
  await deleteAccount(deleted);

  const matched = await partyData(partyId);
  assert.deepEqual([matched.status, matched.meetingId], ["matched", meetingId], "a matched party is not dissolved by the deletion");
  const seat = await participantData(meetingId, deleted);
  assert.deepEqual([seat.serverStatus, seat.replacementSearchActive], ["cancelled", true], "the seat is released like a leave");
  for (const uid of remaining) {
    assert.equal((await participantData(meetingId, uid)).serverStatus, "confirmed");
    assert.deepEqual(await refundsOf(uid), [], `${uid}: no refund while the meeting goes on`);
    assert.equal((await membershipSnap(uid)).data()?.active, true);
  }
  assert.equal((await membershipSnap(deleted)).exists, false);

  // The meeting is cancelled through the ordinary path: the party would go
  // back to `ready` with a member who no longer exists.
  await cancelMeeting(meetingId, "res10_test");

  const dissolved = await partyData(partyId);
  assert.deepEqual([dissolved.status, dissolved.cancelReason], ["cancelled", "member_account_deleted"]);
  for (const uid of remaining) await assertCancelledAndRefundedOnce(uid, `after cancel ${uid}`);
  assert.deepEqual(await refundsOf(deleted), []);
  // The solo members of the cancelled meeting are re-queued as before.
  for (const uid of females) {
    const app = await applicationData(uid);
    assert.deepEqual([app.open, app.serverStatus, app.meetingId], [true, "applied", null]);
  }
});

test("a matched party that keeps all its members goes back to ready when its meeting is cancelled (unchanged)", async () => {
  const dateKey = dateKeyInWindow(11);
  const tag = tagOf();
  const members = [1, 2, 3].map((i) => `${tag}_f${i}`);
  const partyId = await formParty(members, "female", "ready", [dateKey]);
  for (const i of [1, 2, 3]) await seedApplicant(`${tag}_m${i}`, "male", [dateKey]);
  const [meetingId] = await runMatchingForDate(dateKey);
  assert.ok(meetingId);

  await cancelMeeting(meetingId, "res10_control");

  const party = await partyData(partyId);
  assert.deepEqual([party.status, party.meetingId], ["ready", null]);
  for (const uid of members) {
    assert.deepEqual(await refundsOf(uid), []);
    assert.equal((await applicationData(uid)).open, true);
    assert.equal((await membershipSnap(uid)).data()?.active, true);
  }
});

test("deletion racing the replacement fill: a remaining member is either seated or refunded, never both, and the deleted member never keeps a seat", async () => {
  const dateKey = dateKeyInWindow(12);
  for (let round = 0; round < 3; round++) {
    await isolate();
    const tag = tagOf();
    const { meetingId, males } = await matchMeeting(tag, dateKey);
    // Two male seats open; nobody is waiting, so the search stays open.
    await leaveBlindMeeting({ meetingId, userId: males[0] });
    await leaveBlindMeeting({ meetingId, userId: males[1] });
    assert.equal((await meetingData(meetingId)).replacementSearchActive, true);
    const members = [1, 2].map((i) => `${tag}_p${i}`);
    const partyId = await formParty(members, "male", "ready", [dateKey]);

    await Promise.all([
      fillBlindMeetingVacancies(meetingId),
      deleteAccount(members[0]),
    ]);

    const meeting = await meetingData(meetingId);
    const ids = meeting.participantIds as string[];
    const remainingApp = await applicationData(members[1]);
    const remainingRefunds = await refundsOf(members[1]);
    if (ids.includes(members[1])) {
      // The fill won: the member holds a seat and was not refunded.
      assert.deepEqual([remainingApp.serverStatus, remainingApp.meetingId], ["confirmed", meetingId], `round ${round}`);
      assert.equal((await participantData(meetingId, members[1])).serverStatus, "confirmed");
      assert.deepEqual(remainingRefunds, [], `round ${round}: seated members are not refunded`);
    } else {
      // The dissolution won: refunded once, not seated.
      await assertCancelledAndRefundedOnce(members[1], `round ${round}`);
      assert.equal((await participantData(meetingId, members[1])).serverStatus, undefined);
    }
    // The deleted member holds no confirmed seat either way.
    assert.notEqual((await participantData(meetingId, members[0])).serverStatus, "confirmed");
    assert.deepEqual(await refundsOf(members[0]), []);
    assert.equal((await partyData(partyId)).status, "cancelled", `round ${round}: the party does not stay half alive`);
    assert.equal(new Set(ids).size, ids.length);
  }
});
