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
  isolate,
  matchMeeting,
  meetingData,
  roomData,
  seedApplicant,
  seedUser,
  tagGenerator,
} from "./testing/emulatorFixtures";
import { DELETED_USER_DISPLAY_NAME } from "../accountDeletionConstants";
import { fillBlindMeetingVacancies, leaveBlindMeeting } from "./automaticReplacement";
import { settleCancellation } from "./orchestrator";
import { ensureGroupChat, syncGroupChatMembership } from "./store";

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

  await leaveBlindMeeting({ meetingId, userId: leaver });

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
  await leaveBlindMeeting({ meetingId, userId: leaver });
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
  await leaveBlindMeeting({ meetingId, userId: leaver });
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
