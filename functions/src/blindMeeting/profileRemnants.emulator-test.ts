/**
 * RES-21 residue — the copies of a departed member's profile that every
 * leave / cancel / no-show / replacement / withdrawal path must remove
 * (Firestore Emulator):
 *
 *   chat_rooms/blind_{meetingId}.participantInfo[uid]   nickname, avatar seed
 *   blindMeetings/{meetingId}/publicProfiles/{uid}      nickname, department,
 *                                                       MBTI, interests, intro
 *
 * Before this fix
 *  - the legacy cancel / no-show settlement and the legacy replacement accept
 *    (store.syncGroupChatMembership) rewrote `participantIds` only;
 *  - no path removed `publicProfiles/{uid}` of a vacated seat, and once the
 *    replacement fill had dropped the member from the meeting's
 *    `participantIds` the account-deletion loader could not find it either.
 *
 * What must NOT change: the entries of the members who stay, their access
 * (`participantIds`), and the messages the departed member wrote.
 *
 * Every test drives handlers that exist before the fix as well, so the file
 * runs against a pre-fix build (where the remnant assertions fail).
 *
 * The suite reads whole collections (matcher, isolate): give it an emulator
 * session of its own.
 *
 * Run (repo root, JDK 21):
 *   npx tsc -p functions --outDir functions/.p02-lib
 *   firebase emulators:exec --only firestore --project demo-blindx-remnants \
 *     "node --test functions/.p02-lib/blindMeeting/profileRemnants.emulator-test.js"
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import {
  dateKeyInWindow,
  deleteAccount,
  firestore,
  heartBalanceOf,
  isolate,
  matchMeeting,
  meetingData,
  recordPaidSeat,
  roomData,
  seedApplicant,
  seedUser,
  tagGenerator,
  vacateSeat,
} from "./testing/emulatorFixtures";
import { DELETED_USER_DISPLAY_NAME } from "../accountDeletionConstants";
import {
  fillBlindMeetingVacancies,
  processBlindMeetingReplacementSearches,
} from "./automaticReplacement";
import { cancelMeeting, settleCancellation } from "./orchestrator";
import { ensureGroupChat, readParticipantDoc, syncGroupChatMembership } from "./store";
import { holdsChatMembership } from "./types";

const tagOf = tagGenerator("pr");

beforeEach(async () => {
  await isolate();
});

type Info = Record<string, Record<string, unknown>>;
const infoOf = async (meetingId: string): Promise<Info> =>
  ((await roomData(meetingId)).participantInfo ?? {}) as Info;
const profilesOf = async (meetingId: string): Promise<Record<string, Record<string, unknown>>> => {
  const snap = await firestore().collection("blindMeetings").doc(meetingId).collection("publicProfiles").get();
  return Object.fromEntries(snap.docs.map((doc) => [doc.id, doc.data()]));
};
const seat = (meetingId: string, uid: string) =>
  firestore().collection("blindMeetings").doc(meetingId).collection("participants").doc(uid);

async function sendMessage(meetingId: string, senderId: string, text: string): Promise<string> {
  const ref = firestore().collection("chat_rooms").doc(`blind_${meetingId}`).collection("messages").doc();
  await ref.set({ senderId, text, type: "text", createdAt: new Date() });
  return ref.id;
}
async function assertMessageIntact(meetingId: string, messageId: string, senderId: string, text: string): Promise<void> {
  const message = await firestore().collection("chat_rooms").doc(`blind_${meetingId}`).collection("messages").doc(messageId).get();
  assert.deepEqual([message.data()?.senderId, message.data()?.text], [senderId, text], "the departed member's message is unchanged");
}

/** The five who stay: room entry, profile snapshot and room membership exactly as before. */
async function assertOthersUntouched(
  meetingId: string,
  others: string[],
  before: { info: Info; profiles: Record<string, Record<string, unknown>> }
): Promise<void> {
  const room = await roomData(meetingId);
  const info = (room.participantInfo ?? {}) as Info;
  const profiles = await profilesOf(meetingId);
  for (const uid of others) {
    assert.deepEqual(info[uid], before.info[uid], `${uid}: room entry untouched`);
    assert.deepEqual(profiles[uid], before.profiles[uid], `${uid}: profile snapshot untouched`);
    assert.ok((room.participantIds as string[]).includes(uid), `${uid}: still a room member`);
  }
  assert.equal(Object.keys(room).some((key) => key.includes(".")), false, "no literal dotted top-level key");
}

test("leave: the leaver's publicProfiles snapshot is deleted with the seat; the other five and the leaver's messages are untouched", async () => {
  const { meetingId, males, females } = await matchMeeting(tagOf(), dateKeyInWindow(4));
  const leaver = males[0];
  const others = [...males, ...females].filter((uid) => uid !== leaver);
  const before = { info: await infoOf(meetingId), profiles: await profilesOf(meetingId) };
  assert.equal(Object.keys(before.profiles).length, 6);
  const messageId = await sendMessage(meetingId, leaver, "먼저 갈게요");

  await vacateSeat({ meetingId, userId: leaver });

  assert.equal(leaver in (await profilesOf(meetingId)), false, "no profile snapshot of the member who left");
  assert.equal(leaver in (await infoOf(meetingId)), false);
  await assertOthersUntouched(meetingId, others, before);
  await assertMessageIntact(meetingId, messageId, leaver, "먼저 갈게요");
});

test("replacement fill: the departed snapshot is gone, the replacement's is added — also when the release that vacated the seat ran before the fix", async () => {
  const dateKey = dateKeyInWindow(5);
  const tag = tagOf();
  const { meetingId, males, females } = await matchMeeting(tag, dateKey);
  const leaver = females[1];
  const others = [...males, ...females].filter((uid) => uid !== leaver);
  const before = { info: await infoOf(meetingId), profiles: await profilesOf(meetingId) };
  await vacateSeat({ meetingId, userId: leaver });
  // What a pre-fix release left behind: the snapshot is still there.
  await firestore().collection("blindMeetings").doc(meetingId).collection("publicProfiles").doc(leaver).set(before.profiles[leaver]);
  const replacement = `${tag}_f9`;
  await seedApplicant(replacement, "female", [dateKey]);

  assert.equal(await fillBlindMeetingVacancies(meetingId), 1);

  const profiles = await profilesOf(meetingId);
  assert.deepEqual(Object.keys(profiles).sort(), [...others, replacement].sort());
  assert.equal((await meetingData(meetingId)).participantIds.includes(leaver), false);
  await assertOthersUntouched(meetingId, others, before);
});

test("legacy cancel settlement (syncGroupChatMembership): the cancelled member's room entry and snapshot are removed", async () => {
  const { meetingId, males, females } = await matchMeeting(tagOf(), dateKeyInWindow(6));
  const cancelled = females[2];
  const others = [...males, ...females].filter((uid) => uid !== cancelled);
  const before = { info: await infoOf(meetingId), profiles: await profilesOf(meetingId) };
  const messageId = await sendMessage(meetingId, cancelled, "죄송해요");

  await settleCancellation({ meetingId, userId: cancelled, replacementFound: false, emergency: false });

  assert.equal((await seat(meetingId, cancelled).get()).data()?.serverStatus, "cancelled");
  const room = await roomData(meetingId);
  assert.equal((room.participantIds as string[]).includes(cancelled), false);
  assert.equal(cancelled in ((room.participantInfo ?? {}) as Info), false, "the room entry left with the member");
  assert.equal(cancelled in (await profilesOf(meetingId)), false, "the profile snapshot left with the member");
  await assertOthersUntouched(meetingId, others, before);
  await assertMessageIntact(meetingId, messageId, cancelled, "죄송해요");
});

test("final no-show settlement: the same removal", async () => {
  const { meetingId, males, females } = await matchMeeting(tagOf(), dateKeyInWindow(7));
  const absent = males[2];
  const others = [...males, ...females].filter((uid) => uid !== absent);
  const before = { info: await infoOf(meetingId), profiles: await profilesOf(meetingId) };

  await settleCancellation({ meetingId, userId: absent, replacementFound: false, emergency: false, isNoShowWithoutContact: true });

  assert.equal((await seat(meetingId, absent).get()).data()?.serverStatus, "no_show");
  assert.equal(absent in (await infoOf(meetingId)), false);
  assert.equal(absent in (await profilesOf(meetingId)), false);
  await assertOthersUntouched(meetingId, others, before);
});

test("legacy replacement accept shape (replaced seat + new confirmed seat): sync removes the replaced member's copies and gives the joiner a room entry", async () => {
  const tag = tagOf();
  const { meetingId, males, females } = await matchMeeting(tag, dateKeyInWindow(8));
  const replaced = males[1];
  const joiner = `${tag}_m9`;
  await seedUser(joiner, "male");
  const others = [...males, ...females].filter((uid) => uid !== replaced);
  const before = { info: await infoOf(meetingId), profiles: await profilesOf(meetingId) };
  // The state respondReplacementOffer commits before it calls the sync.
  await seat(meetingId, replaced).set({ status: "replaced", serverStatus: "replaced", replacementUserId: joiner }, { merge: true });
  await seat(meetingId, joiner).set({ userId: joiner, team: "teamA", gender: "male", status: "confirmed", serverStatus: "confirmed", isReplacement: true });

  await syncGroupChatMembership(meetingId);
  await syncGroupChatMembership(meetingId); // idempotent

  const room = await roomData(meetingId);
  const info = (room.participantInfo ?? {}) as Info;
  assert.deepEqual(Object.keys(info).sort(), [...others, joiner].sort());
  assert.deepEqual(Object.keys(info[joiner]).sort(), ["avatarSeed", "avatarUrl", "nickname"]);
  assert.equal(info[joiner].avatarUrl, "", "no face photo in a blind room");
  assert.deepEqual([...(room.participantIds as string[])].sort(), [...others, joiner].sort());
  assert.equal(replaced in (await profilesOf(meetingId)), false);
  await assertOthersUntouched(meetingId, others, before);
});

test("account deletion of a seated member: no stub snapshot comes back under the meeting; a member who left, was replaced and then deletes the account leaves nothing either", async () => {
  const dateKey = dateKeyInWindow(9);
  const tag = tagOf();
  const { meetingId, males, females } = await matchMeeting(tag, dateKey);
  const deleted = males[0];
  const leaver = females[0];
  const before = { info: await infoOf(meetingId), profiles: await profilesOf(meetingId) };

  await deleteAccount(deleted, { rerun: true });
  assert.equal(deleted in (await profilesOf(meetingId)), false, "the released seat's snapshot is deleted, not re-created as a stub");
  // A resumed cleanup (rerun) applies the chat operation again after the
  // seat release removed the entry: what comes back is the fixed "deleted
  // user" placeholder, never profile content. The replacement fill below
  // removes it.
  const afterDeletion = (await infoOf(meetingId))[deleted];
  assert.ok(afterDeletion === undefined || afterDeletion.nickname === DELETED_USER_DISPLAY_NAME);

  // Leave -> replaced -> account deletion: the loader finds meetings by
  // participantIds, which no longer names this member.
  await vacateSeat({ meetingId, userId: leaver });
  const replacementF = `${tag}_f9`;
  const replacementM = `${tag}_m9`;
  await seedApplicant(replacementF, "female", [dateKey]);
  await seedApplicant(replacementM, "male", [dateKey]);
  assert.equal(await fillBlindMeetingVacancies(meetingId), 2);
  assert.equal((await meetingData(meetingId)).participantIds.includes(leaver), false);
  assert.equal(deleted in (await infoOf(meetingId)), false, "the fill cleared the placeholder entry");
  await deleteAccount(leaver);

  const profiles = await profilesOf(meetingId);
  assert.equal(leaver in profiles, false, "nothing of the replaced, deleted member is left under the meeting");
  const staying = [...males, ...females].filter((uid) => uid !== deleted && uid !== leaver);
  assert.deepEqual(Object.keys(profiles).sort(), [...staying, replacementF, replacementM].sort());
  await assertOthersUntouched(meetingId, staying, before);
});

test("account deletion of a member whose seat is not released (completed meeting): the snapshot is anonymised in place, as before", async () => {
  const { meetingId, males } = await matchMeeting(tagOf(), dateKeyInWindow(10));
  const deleted = males[2];
  await seat(meetingId, deleted).set({ status: "completed", serverStatus: "completed" }, { merge: true });

  await deleteAccount(deleted);

  const profile = (await profilesOf(meetingId))[deleted];
  assert.ok(profile, "the snapshot keeps its place for the other members' result screen");
  assert.equal(profile.nickname, DELETED_USER_DISPLAY_NAME);
  assert.deepEqual([profile.department, profile.mbti, profile.oneLineIntro, profile.topInterestIds], [null, null, null, []]);
});

test("ensureGroupChat on an existing room: an entry of somebody who is not a member any more is removed, the six current ones are kept", async () => {
  const { meetingId, males, females } = await matchMeeting(tagOf(), dateKeyInWindow(11));
  const members = [...males, ...females];
  await firestore().collection("chat_rooms").doc(`blind_${meetingId}`).set(
    { participantInfo: { old_member_x: { nickname: "예전 참가자", avatarUrl: "", avatarSeed: "seed" } } },
    { merge: true }
  );

  await ensureGroupChat({ meetingId, memberIds: members, isAlcoholFree: false });

  assert.deepEqual(Object.keys(await infoOf(meetingId)).sort(), [...members].sort());
});

test("FND-BLINDX-3: ensureGroupChat repair while a seat is vacated does not put the vacated member back (existing room and re-created room)", async () => {
  const { meetingId, males, females } = await matchMeeting(tagOf(), dateKeyInWindow(12));
  const roster = [...males, ...females];
  const leaver = females[1];
  const staying = roster.filter((uid) => uid !== leaver);
  await vacateSeat({ meetingId, userId: leaver });
  // The meeting's roster still names the open seat (it waits for a replacement).
  assert.ok(((await meetingData(meetingId)).participantIds as string[]).includes(leaver));
  const room = firestore().collection("chat_rooms").doc(`blind_${meetingId}`);
  const before = (await room.get()).data() ?? {};
  assert.equal((before.participantIds as string[]).includes(leaver), false);

  // The repair step hands the meeting's roster to ensureGroupChat.
  await ensureGroupChat({ meetingId, memberIds: roster, isAlcoholFree: false });
  const repaired = (await room.get()).data() ?? {};
  assert.deepEqual((repaired.participantIds as string[]).slice().sort(), [...staying].sort(), "the vacated seat is not a room member again");
  assert.deepEqual(Object.keys((repaired.participantInfo ?? {}) as Info).sort(), [...staying].sort(), "and gets no profile entry");
  assert.equal(leaver in (await profilesOf(meetingId)), false);

  // Same when the room has to be created again.
  await room.delete();
  await ensureGroupChat({ meetingId, memberIds: roster, isAlcoholFree: false });
  const recreated = (await room.get()).data() ?? {};
  assert.deepEqual((recreated.participantIds as string[]).slice().sort(), [...staying].sort());
  assert.deepEqual(Object.keys((recreated.participantInfo ?? {}) as Info).sort(), [...staying].sort());
  assert.equal(JSON.stringify(recreated).includes(leaver), false, "the vacated uid is nowhere in the new room document");
});

test("FND-BLINDX-7: a cancelled meeting keeps no publicProfiles snapshot (cancelMeeting and the replacement-deadline cancel); another meeting's are untouched", async () => {
  const first = await matchMeeting(tagOf(), dateKeyInWindow(13));
  const other = await matchMeeting(tagOf(), dateKeyInWindow(14));
  assert.equal(Object.keys(await profilesOf(first.meetingId)).length, 6);
  const otherBefore = await profilesOf(other.meetingId);

  await cancelMeeting(first.meetingId, "ops_cancel");
  assert.equal((await meetingData(first.meetingId)).serverStatus, "cancelled");
  assert.deepEqual(await profilesOf(first.meetingId), {}, "no team snapshot under a cancelled meeting");
  // Idempotent: a second cancel finds nothing to delete and throws nothing.
  await cancelMeeting(first.meetingId, "ops_cancel");
  assert.deepEqual(await profilesOf(first.meetingId), {});
  assert.deepEqual(await profilesOf(other.meetingId), otherBefore, "the other meeting is untouched");

  // The replacement search that found nobody: cancelled by the deadline.
  await vacateSeat({ meetingId: other.meetingId, userId: other.males[0] });
  assert.equal(Object.keys(await profilesOf(other.meetingId)).length, 5);
  await firestore().collection("blindMeetings").doc(other.meetingId).set(
    { replacementSearchDeadlineAt: new Date(Date.now() - 1_000) },
    { merge: true }
  );
  await processBlindMeetingReplacementSearches();
  assert.equal((await meetingData(other.meetingId)).serverStatus, "cancelled");
  assert.deepEqual(await profilesOf(other.meetingId), {});
});

// ---------------------------------------------------------------------------
// E — the invariants of the blind-meeting lifecycle, checked after every step
// of one meeting's life (leave, repair, fill, account deletion, repair,
// deadline cancel):
//   - seat status and room membership agree: the room's members are exactly
//     the seats that hold chat membership;
//   - a withdrawn / replaced member's seat, room entry and profile snapshot
//     never come back;
//   - the members who stay keep their membership and their own entries;
//   - one room entry and one profile snapshot per current member, none for
//     anybody else (minimal retention);
//   - the settlement refunds each remaining member once.
// ---------------------------------------------------------------------------

/** Seats that hold chat membership, by the server's own seat parser. */
async function seatsHoldingMembership(meetingId: string): Promise<string[]> {
  const seats = await firestore().collection("blindMeetings").doc(meetingId).collection("participants").get();
  return seats.docs
    .filter((doc) => {
      const parsed = readParticipantDoc(doc.id, doc.data());
      return parsed != null && holdsChatMembership(parsed.status);
    })
    .map((doc) => doc.id)
    .sort();
}

async function assertRoomAgreesWithSeats(meetingId: string, expected: string[], departed: string[], label: string): Promise<void> {
  const holding = await seatsHoldingMembership(meetingId);
  assert.deepEqual(holding, [...expected].sort(), `${label}: the seats that hold membership`);
  const room = await roomData(meetingId);
  assert.deepEqual((room.participantIds as string[]).slice().sort(), holding, `${label}: room members = seats holding membership`);
  assert.deepEqual(Object.keys((room.participantInfo ?? {}) as Info).sort(), holding, `${label}: one room entry per current member, none for anybody else`);
  assert.deepEqual(Object.keys(await profilesOf(meetingId)).sort(), holding, `${label}: one profile snapshot per current member, none for anybody else`);
  assert.notEqual(room.writable, false, `${label}: the current members can still write`);
  for (const uid of departed) {
    assert.equal((room.participantIds as string[]).includes(uid), false, `${label}: ${uid} is not a member again`);
  }
}

test("E: seat status and room membership agree after every step (leave, repair, fill, account deletion, repair); a departed member never comes back; the deadline cancel refunds each remaining member once", async () => {
  const dateKey = dateKeyInWindow(11);
  const tag = tagOf();
  const { meetingId, males, females } = await matchMeeting(tag, dateKey);
  const roster = [...males, ...females];
  const repair = async () =>
    ensureGroupChat({ meetingId, memberIds: (await meetingData(meetingId)).participantIds as string[], isAlcoholFree: false });
  await assertRoomAgreesWithSeats(meetingId, roster, [], "matched");
  const entriesAtStart = await infoOf(meetingId);

  // A member leaves: the seat is vacated, the meeting's roster still names it.
  const leaver = males[0];
  await vacateSeat({ meetingId, userId: leaver });
  let current = roster.filter((uid) => uid !== leaver);
  await assertRoomAgreesWithSeats(meetingId, current, [leaver], "after the leave");
  await repair();
  await assertRoomAgreesWithSeats(meetingId, current, [leaver], "repair with a vacated seat");

  // The seat is filled: the newcomer is a member, the leaver is not on the roster any more.
  const newcomer = `${tag}_m9`;
  await seedApplicant(newcomer, "male", [dateKey]);
  assert.equal(await fillBlindMeetingVacancies(meetingId), 1);
  current = [...current, newcomer];
  await assertRoomAgreesWithSeats(meetingId, current, [leaver], "after the fill");
  assert.equal(((await meetingData(meetingId)).participantIds as string[]).includes(leaver), false);
  // The leaver cannot be seated again by a later fill or repair: there is no vacancy and no application.
  assert.equal(await fillBlindMeetingVacancies(meetingId), 0);
  await repair();
  await assertRoomAgreesWithSeats(meetingId, current, [leaver], "repair after the fill");

  // A seated member deletes the account: the seat is released, nothing of it stays in the room.
  const deleted = females[0];
  await deleteAccount(deleted);
  current = current.filter((uid) => uid !== deleted);
  await assertRoomAgreesWithSeats(meetingId, current, [leaver, deleted], "after the account deletion");
  await repair();
  await assertRoomAgreesWithSeats(meetingId, current, [leaver, deleted], "repair after the account deletion");
  // The members who stayed all along kept their own entry, untouched.
  const entries = await infoOf(meetingId);
  for (const uid of current.filter((id) => id !== newcomer)) {
    assert.deepEqual(entries[uid], entriesAtStart[uid], `${uid}: own room entry untouched from the match to here`);
  }

  // Nobody is found for the open seat: the deadline cancels the meeting and refunds the five once.
  // D-I (AUD-10): the refund is the seat's actual deduction, so the seats of
  // this fixture are seats that were paid for (30 each).
  for (const uid of current) await recordPaidSeat(uid);
  const balances = await Promise.all(current.map((uid) => heartBalanceOf(uid)));
  const leaverBalance = await heartBalanceOf(leaver);
  await firestore().collection("blindMeetings").doc(meetingId).set({ replacementSearchDeadlineAt: new Date(Date.now() - 1_000) }, { merge: true });
  await processBlindMeetingReplacementSearches();
  assert.equal((await meetingData(meetingId)).serverStatus, "cancelled");
  const closedRoom = await roomData(meetingId);
  assert.deepEqual([closedRoom.participantIds, closedRoom.writable], [[], false], "a cancelled meeting has no room member");
  assert.deepEqual(await seatsHoldingMembership(meetingId), [], "and no seat holds membership");
  assert.deepEqual(await profilesOf(meetingId), {}, "and no profile snapshot");
  const refunded = await Promise.all(current.map((uid) => heartBalanceOf(uid)));
  refunded.forEach((balance, i) => assert.equal(balance, balances[i] + 30, `${current[i]}: refunded once`));
  // A second and a concurrent settlement refund nobody again; the leaver and the deleted account got nothing.
  await Promise.all([processBlindMeetingReplacementSearches(), processBlindMeetingReplacementSearches()]);
  const again = await Promise.all(current.map((uid) => heartBalanceOf(uid)));
  assert.deepEqual(again, refunded, "no second refund");
  assert.equal(await heartBalanceOf(leaver), leaverBalance, "the member who left is not refunded");
  assert.equal((await firestore().collection("users").doc(deleted).get()).exists, false, "the deleted account has no document to refund");
});
