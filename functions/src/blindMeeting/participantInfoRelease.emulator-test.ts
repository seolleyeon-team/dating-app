/**
 * RES-21 (part 1) — the group room's `participantInfo[uid]` when a member
 * leaves, is replaced, or deletes the account (Firestore Emulator).
 *
 * Before the fix the seat release and the replacement fill removed the key
 * from a local copy of the map and wrote the copy with set({merge:true}); a
 * merge with a map that lacks a key removes nothing, so the departed member's
 * nickname / avatar seed stayed in the room document for ever.
 *
 * What the room needs for old messages: the client (chat_room_screen.dart)
 * resolves a blind-meeting sender name from participantInfo and falls back to
 * "참여자" when the sender has no entry, so the history stays readable without
 * the snapshot.
 *
 * The suite reads whole collections (matcher, isolate): give it an emulator
 * session of its own.
 *
 * Run (repo root, JDK 21):
 *   npx tsc -p functions --outDir functions/.p02-lib
 *   firebase emulators:exec --only firestore --project demo-blind-room \
 *     "node --test functions/.p02-lib/blindMeeting/participantInfoRelease.emulator-test.js"
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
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
  tagGenerator,
} from "./testing/emulatorFixtures";
import { DELETED_USER_DISPLAY_NAME } from "../accountDeletionConstants";
import { applySocialCleanupOperation } from "../accountDeletionSocialCleanup";
import {
  fillBlindMeetingVacancies,
  leaveBlindMeeting,
} from "./automaticReplacement";

const tagOf = tagGenerator("pi");

beforeEach(async () => {
  await isolate();
});

type Info = Record<string, Record<string, unknown>>;

const infoOf = async (meetingId: string): Promise<Info> =>
  ((await roomData(meetingId)).participantInfo ?? {}) as Info;

async function sendMessage(meetingId: string, senderId: string, text: string): Promise<string> {
  const ref = firestore().collection("chat_rooms").doc(`blind_${meetingId}`).collection("messages").doc();
  await ref.set({ senderId, text, type: "text", createdAt: new Date() });
  return ref.id;
}

function assertNoDottedKey(room: Record<string, unknown>): void {
  assert.equal(
    Object.keys(room).some((key) => key.includes(".")),
    false,
    "no literal dotted top-level key (the P1-5 defect)"
  );
}

test("leave: the leaver's entry is removed, the other five entries are untouched, and the leaver's old messages are still there", async () => {
  const { meetingId, males, females } = await matchMeeting(tagOf(), dateKeyInWindow(4));
  const leaver = males[1];
  const others = [...males, ...females].filter((uid) => uid !== leaver);
  const before = await infoOf(meetingId);
  assert.equal(Object.keys(before).length, 6);
  assert.equal(typeof before[leaver].nickname, "string");
  const messageId = await sendMessage(meetingId, leaver, "안녕하세요");

  await leaveBlindMeeting({ meetingId, userId: leaver });

  const room = await roomData(meetingId);
  const after = (room.participantInfo ?? {}) as Info;
  assert.equal(leaver in after, false, "the departed member's snapshot left the room document");
  assert.deepEqual(Object.keys(after).sort(), [...others].sort());
  for (const uid of others) assert.deepEqual(after[uid], before[uid], `${uid}: entry untouched`);
  assert.equal((room.participantIds as string[]).includes(leaver), false);
  assertNoDottedKey(room);
  // History: the message document is unchanged; the sender simply has no entry any more.
  const message = await firestore().collection("chat_rooms").doc(`blind_${meetingId}`).collection("messages").doc(messageId).get();
  assert.deepEqual([message.data()?.senderId, message.data()?.text], [leaver, "안녕하세요"]);
});

test("client contract: a blind-meeting sender without a participantInfo entry is rendered with the neutral placeholder", () => {
  // <repo>/functions/<outDir>/blindMeeting -> <repo>
  const screen = path.resolve(__dirname, "../../../lib/features/chat/screens/chat_room_screen.dart");
  assert.equal(existsSync(screen), true, `client source not found at ${screen}`);
  const source = readFileSync(screen, "utf8").replace(/\s+/g, " ");
  assert.match(
    source,
    /blindMemberNames\[senderId\] \?\? \(senderId == 'system' \? '설레연' : '참여자'\)/,
    "the chat room falls back to '참여자' for a sender missing from participantInfo"
  );
});

test("replacement: the departed entry is gone, the replacement's entry is added, the rest is untouched", async () => {
  const dateKey = dateKeyInWindow(5);
  const tag = tagOf();
  const { meetingId, males, females } = await matchMeeting(tag, dateKey);
  const leaver = females[0];
  const others = [...males, ...females].filter((uid) => uid !== leaver);
  const before = await infoOf(meetingId);
  await leaveBlindMeeting({ meetingId, userId: leaver });
  const replacement = `${tag}_f9`;
  await seedApplicant(replacement, "female", [dateKey]);

  assert.equal(await fillBlindMeetingVacancies(meetingId), 1);

  const room = await roomData(meetingId);
  const after = (room.participantInfo ?? {}) as Info;
  assert.deepEqual(Object.keys(after).sort(), [...others, replacement].sort());
  assert.equal(leaver in after, false);
  assert.deepEqual(Object.keys(after[replacement]).sort(), ["avatarSeed", "avatarUrl", "nickname"]);
  for (const uid of others) assert.deepEqual(after[uid], before[uid], `${uid}: entry untouched`);
  assert.deepEqual([...(room.participantIds as string[])].sort(), [...others, replacement].sort());
  assertNoDottedKey(room);
});

test("replacement into a room written before the fix: an entry the old leave left behind is cleared by the fill", async () => {
  const dateKey = dateKeyInWindow(6);
  const tag = tagOf();
  const { meetingId, males } = await matchMeeting(tag, dateKey);
  const leaver = males[2];
  const before = await infoOf(meetingId);
  await leaveBlindMeeting({ meetingId, userId: leaver });
  // The pre-fix state: the leaver's snapshot is still in the room document.
  await firestore().collection("chat_rooms").doc(`blind_${meetingId}`).set(
    { participantInfo: { [leaver]: before[leaver] } },
    { merge: true }
  );
  assert.equal(leaver in (await infoOf(meetingId)), true);
  const replacement = `${tag}_m9`;
  await seedApplicant(replacement, "male", [dateKey]);

  assert.equal(await fillBlindMeetingVacancies(meetingId), 1);

  const after = await infoOf(meetingId);
  assert.equal(leaver in after, false);
  assert.equal(replacement in after, true);
  assert.equal(Object.keys(after).length, 6);
});

test("two seats filled by concurrent fills: exactly the six current members have an entry", async () => {
  const dateKey = dateKeyInWindow(7);
  const tag = tagOf();
  const { meetingId, males, females } = await matchMeeting(tag, dateKey);
  await leaveBlindMeeting({ meetingId, userId: males[0] });
  await leaveBlindMeeting({ meetingId, userId: females[0] });
  await seedApplicant(`${tag}_m9`, "male", [dateKey]);
  await seedApplicant(`${tag}_f9`, "female", [dateKey]);

  await Promise.allSettled([
    fillBlindMeetingVacancies(meetingId),
    fillBlindMeetingVacancies(meetingId),
    fillBlindMeetingVacancies(meetingId),
  ]);
  // A fill that lost the race returns 0 (or gives up after its retries); the
  // next run completes the roster.
  await fillBlindMeetingVacancies(meetingId);

  const meeting = await meetingData(meetingId);
  const ids = [...(meeting.participantIds as string[])].sort();
  assert.deepEqual(ids, [males[1], males[2], females[1], females[2], `${tag}_m9`, `${tag}_f9`].sort());
  const room = await roomData(meetingId);
  assert.deepEqual(Object.keys((room.participantInfo ?? {}) as Info).sort(), ids);
  assert.deepEqual([...(room.participantIds as string[])].sort(), ids);
  assertNoDottedKey(room);
});

test("deleted account: a confirmed member's entry is gone after the cleanup; a member who had already left leaves no personal snapshot", async () => {
  const dateKey = dateKeyInWindow(8);
  const { meetingId, males, females } = await matchMeeting(tagOf(), dateKey);
  const deleted = females[2];
  const before = await infoOf(meetingId);

  await deleteAccount(deleted);

  const room = await roomData(meetingId);
  const after = (room.participantInfo ?? {}) as Info;
  assert.equal(deleted in after, false, "the deleted member's entry is removed with the seat");
  for (const uid of [...males, ...females].filter((id) => id !== deleted)) {
    assert.deepEqual(after[uid], before[uid], `${uid}: entry untouched`);
  }
  assertNoDottedKey(room);

  // A member who left first and deletes the account afterwards.
  const leaver = males[0];
  await leaveBlindMeeting({ meetingId, userId: leaver });
  await deleteAccount(leaver);
  const entry = (await infoOf(meetingId))[leaver];
  // Either no entry, or the deletion tombstone (no personal data) — never the snapshot.
  if (entry !== undefined) {
    assert.equal(entry.nickname, DELETED_USER_DISPLAY_NAME);
    assert.equal("avatarSeed" in entry, false);
  }
});

test("FND-BLINDX-1: a resumed deletion cleanup (the plan applied twice) does not put a participantInfo key back for the released seat", async () => {
  const dateKey = dateKeyInWindow(9);
  const { meetingId, males, females } = await matchMeeting(tagOf(), dateKey);
  const deleted = males[1];
  const before = await infoOf(meetingId);
  assert.ok(deleted in before);

  // First pass: detach (placeholder while still a member) -> seat release
  // (member and entry removed). Second pass: the same detach step again,
  // now for a uid that is no longer in participantIds.
  await deleteAccount(deleted, { rerun: true });

  const room = await roomData(meetingId);
  const after = (room.participantInfo ?? {}) as Info;
  assert.equal((room.participantIds as string[]).includes(deleted), false);
  assert.equal(deleted in after, false, "no placeholder key for a uid that is not a member");
  assert.deepEqual(Object.keys(after).sort(), (room.participantIds as string[]).slice().sort(), "participant state == room membership");
  for (const uid of [...males, ...females].filter((id) => id !== deleted)) {
    assert.deepEqual(after[uid], before[uid], `${uid}: entry untouched`);
  }
  assertNoDottedKey(room);

  // A third, isolated replay of the step (a stored plan resumed much later).
  await applySocialCleanupOperation(firestore(), deleted, { kind: "detachGroupChatMember", id: String((await meetingData(meetingId)).groupChatId) });
  assert.equal(deleted in ((await infoOf(meetingId)) as Info), false);
  // A room that does not exist is not created by the step.
  const ghost = `ghost_${meetingId}`;
  await applySocialCleanupOperation(firestore(), deleted, { kind: "detachGroupChatMember", id: ghost });
  assert.equal((await firestore().collection("chat_rooms").doc(ghost).get()).exists, false);
});

