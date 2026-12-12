/**
 * FND-SCHED2-1 / -2 / -3 — the push dispatch log (Firestore Emulator only).
 *
 *  -1 the ops view returns one meeting's dispatches however many newer
 *     records of other kinds exist (it used to filter the newest 200 records
 *     of the whole log in memory);
 *  -2 a Bamboo push record names no uid — not in its id, not in a field —
 *     and a record written under the old uid-bearing key still suppresses;
 *  -3 account deletion removes the deleted uid from every record: in place
 *     when the id does not carry it, by moving the record otherwise; nothing
 *     is dropped and the people who stay are still de-duplicated.
 *
 * The suite counts the whole collection: give it an emulator session of its
 * own.
 *
 * Run (repo root, JDK 21):
 *   npx tsc -p functions --outDir functions/.p02-lib
 *   firebase emulators:exec --only firestore --project demo-blindx-dispatch \
 *     "node --test functions/.p02-lib/notificationDispatchLogPrivacy.emulator-test.js"
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
if (getApps().length === 0) {
  initializeApp({ projectId: process.env.GCLOUD_PROJECT ?? "demo-blindx-dispatch" });
}

import { resolveBlindMeetingOpsHandler } from "./blindMeeting/ops";
import * as notify from "./shared/notify";

// Loaded dynamically so the file still loads against a build without them.
const optional = (path: string) => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  try { return require(path); } catch { return null; }
};
const deletion = optional("./notificationDispatchLogAccountDeletion");
const cleanup = optional("./avatarCleanup");
const blindNotifications = optional("./blindMeeting/notifications");

const db = getFirestore();
const log = db.collection("notificationDispatchLog");
let seq = 0;
const fresh = (p: string) => `${p}ndlp${Date.now().toString(36)}${++seq}`;
const payload = (type: string) => ({ title: "t", body: "b", data: { type } });

const allRecords = async () => (await log.get()).docs;
const namesUid = (doc: { id: string; data(): unknown }, uid: string) =>
  `${doc.id} ${JSON.stringify(doc.data())}`.includes(uid);
/** A record exactly as builds before this change wrote it. */
const seedLegacy = (id: string, type: string, userIds: string[], ageMs = 0) =>
  log.doc(id).set({ key: id, type, userIds, createdAt: Timestamp.fromMillis(Date.now() - ageMs) });

const opsView = async (meetingId: string) => {
  const handler = resolveBlindMeetingOpsHandler("listBlindMeetingNotificationDispatches");
  assert.ok(handler);
  const result = (await handler({ auth: { uid: "ops", token: { admin: true } }, data: { meetingId } } as never)) as {
    dispatches: { key: string; type: string }[];
    truncated?: boolean;
  };
  return result;
};

beforeEach(async () => {
  await db.recursiveDelete(log);
});

test("FND-SCHED2-1: the ops view finds a meeting's dispatches behind 250 newer records of other kinds (old and new record shapes)", async () => {
  const meetingId = fresh("meet").padEnd(20, "0").slice(0, 20);
  const a = fresh("ua"), b = fresh("ub");
  // Written before `meetingId` existed (the production shape, legacy kind included).
  await seedLegacy(`blind_meeting_push_matched_${meetingId}_${a}-${b}`, "blind_meeting_matched", [a, b], 9 * 86_400_000);
  await seedLegacy(`blind_meeting_push_acceptance_request_${meetingId}_${a}-${b}_1234567890`, "blind_meeting_acceptance_request", [a, b], 8 * 86_400_000);
  // Another meeting whose id merely starts with this one's.
  await seedLegacy(`blind_meeting_push_matched_${meetingId}x_${a}-${b}`, "blind_meeting_matched", [a, b], 7 * 86_400_000);
  // 250 newer records of another kind.
  for (let i = 0; i < 250; i += 125) {
    const batch = db.batch();
    for (let j = i; j < i + 125; j++) {
      const id = `chat_${fresh("room")}_${j}`;
      batch.set(log.doc(id), { key: id, type: "chat_message", userIds: [a], createdAt: Timestamp.now() });
    }
    await batch.commit();
  }

  const view = await opsView(meetingId);
  assert.deepEqual(
    view.dispatches.map((d) => d.type).sort(),
    ["blind_meeting_acceptance_request", "blind_meeting_matched"],
    "both records of the meeting, and not the other meeting's"
  );

  // A dispatch written now carries the meeting id and is found by it.
  if (blindNotifications) {
    await blindNotifications.notifyBlindMeeting({ userIds: [a, b], meetingId, kind: "checkin", dedupeSuffix: "d1" });
    const after = await opsView(meetingId);
    assert.equal(after.dispatches.length, 3);
    assert.equal(after.truncated, false);
    const written = (await allRecords()).find((doc) => doc.get("type") === "blind_meeting_checkin");
    assert.equal(written?.get("meetingId"), meetingId);
  }
});

test("FND-SCHED2-2: a Bamboo push record names no uid; it de-duplicates; a record under the old uid-bearing key still suppresses", async () => {
  assert.equal(typeof notify.sendBambooPushOnce, "function", "sendBambooPushOnce");
  const author = fresh("author"), postId = fresh("post"), commentId = fresh("comment");
  const key = notify.buildNotificationIdempotencyKey(["push_community_comment", postId, commentId]);
  const legacyKey = `push_community_comment_${postId}_${commentId}_${author}`;

  assert.equal(await notify.sendBambooPushOnce(author, payload("community_comment"), { key, legacyKey }), true);
  const record = await log.doc(key).get();
  assert.deepEqual(Object.keys(record.data() ?? {}).sort(), ["createdAt", "expireAt", "key", "recipientCount", "type", "userIds"]);
  assert.deepEqual([record.get("userIds"), record.get("recipientCount")], [[], 1]);
  for (const doc of await allRecords()) assert.equal(namesUid(doc, author), false, "no author uid anywhere in the log");
  assert.equal(await notify.sendBambooPushOnce(author, payload("community_comment"), { key, legacyKey }), false, "de-duplicated");
  assert.equal((await allRecords()).length, 1);

  // An event pushed by the previous build and redelivered after the deploy.
  const author2 = fresh("author"), comment2 = fresh("comment");
  const key2 = notify.buildNotificationIdempotencyKey(["push_community_reply", postId, comment2]);
  const legacy2 = `push_community_reply_${postId}_${comment2}_${author2}`;
  await seedLegacy(legacy2, "community_reply", [author2]);
  assert.equal(await notify.sendBambooPushOnce(author2, payload("community_reply"), { key: key2, legacyKey: legacy2 }), false, "the old key suppresses");
  assert.equal((await log.doc(key2).get()).exists, false, "and nothing new is written");
  assert.equal((await log.doc(legacy2).get()).exists, true, "the old record is not touched");
});

test("FND-SCHED2-3: deletion removes the uid from every record — in place or by moving — drops nothing, and the people who stay are still de-duplicated", async () => {
  assert.ok(deletion, "notificationDispatchLogAccountDeletion module");
  const gone = fresh("gone"), stay = fresh("stay"), other = fresh("other");
  const meetingId = fresh("meet");

  // (a) the id does not carry the uid: a group-room chat push.
  const chatKey = `chat_${fresh("grouproom")}_${fresh("msg")}`;
  assert.equal(await notify.sendPushOnce([gone, stay], payload("chat_message"), chatKey), true);
  // (b) the id lists the recipients: blind-meeting push, written as now.
  const matchedKey = `blind_meeting_push_matched_${meetingId}_${[gone, stay].sort().join("-")}`;
  assert.equal(await notify.sendPushOnce([gone, stay], payload("blind_meeting_matched"), matchedKey, { meetingId }), true);
  // (c) the only recipient is the deleted account and the id carries it.
  const digestKey = `chat_digest_2026-12-04_${gone}`;
  assert.equal(await notify.sendPushOnce([gone], payload("chat_digest"), digestKey), true);
  // (d) the uid is in the key without being a recipient (de-dup suffix).
  const cancelledKey = `blind_meeting_push_cancelled_${meetingId}_${[other, stay].sort().join("-")}_${gone}`;
  assert.equal(await notify.sendPushOnce([other, stay], payload("blind_meeting_cancelled"), cancelledKey, { meetingId, relatedUserIds: [gone] }), true);
  // (e) a like BY the deleted account (old shape: the liker is only in the id).
  await seedLegacy(`profile_like_${gone}_${stay}`, "profile_like", [stay]);
  // (f) a direct chat room: the room id is made of both uids.
  const directKey = `chat_${[gone, stay].sort().join("_")}_${fresh("msg")}`;
  assert.equal(await notify.sendPushOnce([stay], payload("chat_message"), directKey, { relatedUserIds: [gone] }), true);
  // (g) a Bamboo record of the previous build: the key ends in the author's uid.
  const bambooLegacy = `push_community_comment_${fresh("post")}_${fresh("comment")}_${gone}`;
  await seedLegacy(bambooLegacy, "community_comment", [gone]);
  // Not this account's: another liker whose uid starts with this uid + "_", and an unrelated record.
  const neighbourLike = `profile_like_${gone}_x_${stay}`;
  await seedLegacy(neighbourLike, "profile_like", [stay]);
  const unrelated = `chat_${fresh("room")}_${fresh("msg")}`;
  assert.equal(await notify.sendPushOnce([stay, other], payload("chat_message"), unrelated), true);

  const before = await allRecords();
  assert.equal(before.length, 9);
  const typesBefore = before.map((doc) => doc.get("type")).sort();
  assert.ok(before.filter((doc) => namesUid(doc, gone)).length >= 7);

  const result = await deletion.neutraliseNotificationDispatchLogForDeletedUser(db, gone, { pageSize: 2 });
  assert.deepEqual([result.complete, result.recipientRemoved, result.moved], [true, 1, 6]);

  const after = await allRecords();
  assert.equal(after.length, 9, "no record is dropped");
  assert.deepEqual(after.map((doc) => doc.get("type")).sort(), typesBefore, "every record keeps its type");
  // The neighbour's key contains the uid as a prefix of ANOTHER uid: untouched on purpose.
  const stillNaming = after.filter((doc) => namesUid(doc, gone)).map((doc) => doc.id);
  assert.deepEqual(stillNaming, [neighbourLike], "the deleted uid is in no id and no field of its own records");
  assert.deepEqual((await log.doc(unrelated).get()).get("userIds"), [stay, other]);

  // (a) in place: same id, same de-duplication.
  assert.deepEqual((await log.doc(chatKey).get()).get("userIds"), [stay]);
  assert.equal(await notify.sendPushOnce([gone, stay], payload("chat_message"), chatKey), false);
  // (b) moved to the digest id: keeps the meeting id and the remaining recipient; still suppresses.
  const moved = await log.doc(notify.redactedDispatchLogId(matchedKey)).get();
  assert.deepEqual([moved.get("userIds"), moved.get("meetingId"), moved.get("type")], [[stay], meetingId, "blind_meeting_matched"]);
  assert.ok(moved.get("redactedAt") instanceof Timestamp);
  assert.ok(moved.get("createdAt") instanceof Timestamp);
  assert.equal(await notify.sendPushOnce([gone, stay], payload("blind_meeting_matched"), matchedKey, { meetingId }), false, "a re-run for the member who stays is suppressed");
  assert.equal((await log.doc(matchedKey).get()).exists, false, "and does not re-create the uid-bearing id");
  // (d) related uid: moved, the field is gone, still suppresses.
  const movedCancelled = await log.doc(notify.redactedDispatchLogId(cancelledKey)).get();
  assert.deepEqual([(movedCancelled.get("userIds") as string[]).slice().sort(), movedCancelled.get("relatedUserIds")], [[other, stay].sort(), undefined]);
  assert.equal(await notify.sendPushOnce([other, stay], payload("blind_meeting_cancelled"), cancelledKey, { meetingId, relatedUserIds: [gone] }), false);
  // (f) direct chat: a redelivered message event does not push the peer again.
  assert.equal(await notify.sendPushOnce([stay], payload("chat_message"), directKey), false);
  // (c) + (g) nobody remains: a random id, no digest of the uid-bearing key is kept.
  for (const key of [digestKey, bambooLegacy]) {
    assert.equal((await log.doc(notify.redactedDispatchLogId(key)).get()).exists, false, "no digest of a single-recipient key");
  }
  const emptied = after.filter((doc) => (doc.get("userIds") as string[]).length === 0);
  assert.deepEqual(emptied.map((doc) => doc.get("type")).sort(), ["chat_digest", "community_comment"]);
  for (const doc of emptied) assert.match(doc.id, /^rd_[0-9a-f]{48}$/);
  // The ops view of the meeting still shows both of its dispatches.
  assert.deepEqual((await opsView(meetingId)).dispatches.map((d) => d.type).sort(), ["blind_meeting_cancelled", "blind_meeting_matched"]);

  // Idempotent; concurrent runs change nothing.
  const again = await Promise.all([
    deletion.neutraliseNotificationDispatchLogForDeletedUser(db, gone),
    deletion.neutraliseNotificationDispatchLogForDeletedUser(db, gone),
  ]);
  for (const run of again) assert.deepEqual([run.complete, run.recipientRemoved, run.moved], [true, 0, 0]);
  assert.equal((await allRecords()).length, 9);
});

test("FND-SCHED2-3: bounded and resumable — an exhausted budget reports incomplete, the next run finishes; an invalid uid is refused", async () => {
  assert.ok(deletion, "notificationDispatchLogAccountDeletion module");
  const gone = fresh("gone"), stay = fresh("stay");
  for (let i = 0; i < 5; i++) {
    assert.equal(await notify.sendPushOnce([gone, stay], payload("chat_message"), `chat_${fresh("room")}_${i}`), true);
  }
  let clock = 0;
  const first = await deletion.neutraliseNotificationDispatchLogForDeletedUser(db, gone, {
    pageSize: 2, budgetMs: 10, now: () => (clock += 6),
  });
  assert.equal(first.complete, false);
  assert.ok(first.recipientRemoved >= 2 && first.recipientRemoved < 5, `handled ${first.recipientRemoved}`);
  const second = await deletion.neutraliseNotificationDispatchLogForDeletedUser(db, gone, { pageSize: 2 });
  assert.deepEqual([second.complete, second.recipientRemoved], [true, 5 - first.recipientRemoved]);
  assert.equal((await log.where("userIds", "array-contains", gone).get()).size, 0);
  assert.equal((await allRecords()).length, 5);

  const refused = await deletion.neutraliseNotificationDispatchLogForDeletedUser(db, "../x");
  assert.deepEqual([refused.complete, refused.recipientRemoved, refused.moved], [true, 0, 0]);
});

test("FND-SCHED2-3: the account-deletion executor runs it (deletePublicProfile step), also for pushes written during the cleanup itself", async () => {
  assert.ok(cleanup, "avatarCleanup module");
  const gone = fresh("gone"), stay = fresh("stay"), meetingId = fresh("meet");
  await db.collection("users").doc(gone).set({ status: "deleting", isActive: false });
  await db.collection("publicProfiles").doc(gone).set({ nickname: "x" });
  assert.ok(blindNotifications, "blindMeeting/notifications module");
  // What the seat release of the cleanup pushes to the members who stay.
  await blindNotifications.notifyBlindMeeting({
    userIds: [stay], meetingId, kind: "cancelled", dedupeSuffix: gone,
  });
  await blindNotifications.notifyBlindMeeting({ userIds: [gone, stay], meetingId, kind: "matched" });
  // FND-BLINDX-8: a record written now names nobody to begin with. One left by
  // the previous build (uid in the id and in `userIds`) is what the cleanup moves.
  assert.equal((await allRecords()).filter((doc) => namesUid(doc, gone)).length, 0);
  const oldShape = `blind_meeting_push_checkin_${meetingId}_${[gone, stay].sort().join("-")}`;
  await seedLegacy(oldShape, "blind_meeting_checkin", [gone, stay]);
  assert.equal((await allRecords()).filter((doc) => namesUid(doc, gone)).length, 1);

  const executor = cleanup.createAvatarCleanupFirestoreExecutor(db, gone);
  await executor.apply({ kind: "deletePublicProfile" });
  await executor.apply({ kind: "deletePublicProfile" });

  assert.equal((await db.collection("publicProfiles").doc(gone).get()).exists, false);
  const records = await allRecords();
  assert.equal(records.length, 3, "all three records are still there");
  assert.deepEqual(records.filter((doc) => namesUid(doc, gone)), []);
  // The remaining member is not pushed twice by a re-run of either notification.
  const pushesBefore = records.length;
  await blindNotifications.notifyBlindMeeting({
    userIds: [stay], meetingId, kind: "cancelled", dedupeSuffix: gone,
  });
  await blindNotifications.notifyBlindMeeting({ userIds: [gone, stay], meetingId, kind: "matched" });
  // ... nor by the notification whose old-shape record the cleanup moved.
  await blindNotifications.notifyBlindMeeting({ userIds: [gone, stay], meetingId, kind: "checkin" });
  assert.equal((await allRecords()).length, pushesBefore, "no new dispatch record: all were suppressed");
});

test("FND-BLINDX-8: a blind-meeting / party push record names no uid anywhere, de-duplication stays exact, and the previous build's record still suppresses", async () => {
  assert.ok(blindNotifications, "blindMeeting/notifications module");
  const a = fresh("ua"), b = fresh("ub"), left = fresh("left");
  const meetingId = fresh("meet").padEnd(20, "0").slice(0, 20), partyId = fresh("party");
  const count = async () => (await allRecords()).length;

  await blindNotifications.notifyBlindMeeting({ userIds: [a, b], meetingId, kind: "cancelled", dedupeSuffix: left });
  assert.equal(await count(), 1);
  const [record] = await allRecords();
  assert.deepEqual(Object.keys(record.data() ?? {}).sort(), ["createdAt", "expireAt", "key", "meetingId", "recipientCount", "type", "userIds"]);
  assert.deepEqual([record.get("userIds"), record.get("recipientCount"), record.get("meetingId")], [[], 2, meetingId]);
  assert.match(record.id, new RegExp(`^blind_meeting_push_cancelled_${meetingId}_r[0-9a-f]{32}$`));
  for (const uid of [a, b, left]) assert.equal(namesUid(record, uid), false, "no recipient and no suffix uid in the id or the fields");

  // Exact: the same dispatch again (recipient order does not matter) is suppressed ...
  await blindNotifications.notifyBlindMeeting({ userIds: [b, a], meetingId, kind: "cancelled", dedupeSuffix: left });
  assert.equal(await count(), 1);
  // ... another recipient set, another suffix, another kind and another meeting are not.
  await blindNotifications.notifyBlindMeeting({ userIds: [a], meetingId, kind: "cancelled", dedupeSuffix: left });
  await blindNotifications.notifyBlindMeeting({ userIds: [a, b], meetingId, kind: "cancelled", dedupeSuffix: "other" });
  await blindNotifications.notifyBlindMeeting({ userIds: [a, b], meetingId, kind: "cancelled" });
  await blindNotifications.notifyBlindMeeting({ userIds: [a, b], meetingId, kind: "checkin", dedupeSuffix: left });
  await blindNotifications.notifyBlindMeeting({ userIds: [a, b], meetingId: `${meetingId}x`, kind: "cancelled", dedupeSuffix: left });
  assert.equal(await count(), 6);

  // The record the previous build wrote for a dispatch (uids in the id), and
  // the id the account deletion moves such a record to, still suppress it.
  const oldKey = `blind_meeting_push_matched_${meetingId}_${[a, b].sort().join("-")}`;
  await seedLegacy(oldKey, "blind_meeting_matched", [a, b]);
  await blindNotifications.notifyBlindMeeting({ userIds: [a, b], meetingId, kind: "matched" });
  const oldMoved = notify.redactedDispatchLogId(`blind_meeting_push_checkout_${meetingId}_${[a, b].sort().join("-")}`);
  await log.doc(oldMoved).set({ key: oldMoved, type: "blind_meeting_checkout", userIds: [a], createdAt: Timestamp.now() });
  await blindNotifications.notifyBlindMeeting({ userIds: [a, b], meetingId, kind: "checkout" });
  assert.equal(await count(), 8, "only the two seeded records were added");

  // Party pushes: same shape (no meeting id).
  await blindNotifications.notifyBlindMeetingParty({ userIds: [a, b], partyId, kind: "party_ready" });
  await blindNotifications.notifyBlindMeetingParty({ userIds: [b, a], partyId, kind: "party_ready" });
  const party = (await allRecords()).filter((doc) => doc.id.startsWith("blind_meeting_party_push_"));
  assert.equal(party.length, 1);
  assert.match(party[0].id, new RegExp(`^blind_meeting_party_push_party_ready_${partyId}_r[0-9a-f]{32}$`));
  assert.deepEqual([party[0].get("userIds"), party[0].get("recipientCount")], [[], 2]);
  for (const uid of [a, b]) assert.equal(namesUid(party[0], uid), false);

  // The ops view still finds the meeting's dispatches (field query + id prefix).
  const view = await opsView(meetingId);
  assert.equal(view.dispatches.length, 6, "5 new-shape records of this meeting + the seeded old-shape one");
  const newShape = view.dispatches.filter((d) => /_r[0-9a-f]{32}$/.test(d.key));
  assert.equal(newShape.length, 5);
  for (const uid of [a, b, left]) assert.equal(JSON.stringify(newShape).includes(uid), false, "the view shows no uid for them");
});
