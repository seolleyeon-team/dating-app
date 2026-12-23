/**
 * AUD-25 (notificationDispatchLog retention) — unit pins, no Firestore.
 *
 * A Firestore TTL policy on `expireAt` (owner decision; not configured from
 * source) may delete a record 90 days after its push. That is only safe while
 *   1. the record holds what this test says it holds (no notification text,
 *      no device token), and
 *   2. nothing reads the collection in a way that needs a record older than
 *      the retention.
 * Both are pinned here: a new field or a new reader fails this test and forces
 * the retention policy to be looked at again.
 *
 * FND-SCHED2-1/2/3 added: an optional `meetingId` (ops view query),
 * `relatedUserIds` (uids in a key that are not recipients), records without
 * any uid for Bamboo pushes, and a third module that removes a deleted
 * account's uid. None of them reads a record older than the retention for a
 * decision: the pins below say what each of them may do.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

import {
  NOTIFICATION_DISPATCH_LOG_COLLECTION,
  NOTIFICATION_DISPATCH_LOG_RETENTION_MS,
  buildDispatchLogRecord,
  redactedDispatchLogId,
} from "./shared/notify";

const SRC = join(__dirname, "..", "src");
const DAY = 24 * 60 * 60 * 1000;

function read(rel: string): string {
  return readFileSync(join(SRC, rel), "utf8").replace(/\r\n/g, "\n");
}

function productionSources(dir: string = SRC): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      out.push(...productionSources(full));
    } else if (
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".emulator-test.ts") &&
      !entry.name.endsWith(".d.ts")
    ) {
      out.push(relative(SRC, full).replace(/\\/g, "/"));
    }
  }
  return out.sort();
}

test("the retention is 90 days", () => {
  assert.equal(NOTIFICATION_DISPATCH_LOG_RETENTION_MS, 90 * DAY);
});

const COLLECTION_USE = /collection\(\s*(?:"notificationDispatchLog"|NOTIFICATION_DISPATCH_LOG_COLLECTION)\s*\)/g;

function sendPushOnceSource(): string {
  const notify = read("shared/notify.ts");
  const start = notify.indexOf("export async function sendPushOnce(");
  assert.notEqual(start, -1);
  const end = notify.indexOf("\n}\n", start);
  assert.notEqual(end, -1);
  return notify.slice(start, end);
}

test("a dispatch record stores key, type, recipient uids and two timestamps — nothing else", () => {
  const nowMs = Date.UTC(2026, 11, 4);
  const record = buildDispatchLogRecord({ key: "k", type: "chat_message", userIds: ["u1", "u2"], nowMs });
  assert.deepEqual(Object.keys(record).sort(), ["createdAt", "expireAt", "key", "type", "userIds"]);
  assert.deepEqual([record.key, record.type, record.userIds], ["k", "chat_message", ["u1", "u2"]]);
  assert.equal(
    (record.expireAt as { toMillis(): number }).toMillis(),
    nowMs + NOTIFICATION_DISPATCH_LOG_RETENTION_MS
  );

  // The record is built in one place and sendPushOnce stores exactly that.
  const notify = read("shared/notify.ts");
  const start = notify.indexOf("export function buildDispatchLogRecord(");
  const builder = notify.slice(start, notify.indexOf("\n}\n", start));
  // No notification text and no device token ever reaches the log.
  assert.doesNotMatch(builder, /payload|title|body|token/i);
  const send = sendPushOnceSource();
  assert.match(send, /tx\.set\(\s*ref,\s*buildDispatchLogRecord\(\{/);
  assert.equal((send.match(/tx\.(set|update|create|delete)\(/g) ?? []).length, 1, "one write, the record itself");
});

test("optional record fields: meetingId and relatedUserIds; an anonymous-recipient record names no uid at all", () => {
  const nowMs = 1_800_000_000_000;
  const meeting = buildDispatchLogRecord({
    key: "k", type: "blind_meeting_cancelled", userIds: ["u1"], nowMs,
    options: { meetingId: "m1", relatedUserIds: ["gone", "gone", ""], checkRedactedAlias: true, legacyKeys: ["old"] },
  });
  assert.deepEqual(Object.keys(meeting).sort(), ["createdAt", "expireAt", "key", "meetingId", "relatedUserIds", "type", "userIds"]);
  assert.deepEqual([meeting.meetingId, meeting.relatedUserIds], ["m1", ["gone"]]);

  const anonymous = buildDispatchLogRecord({
    key: "push_community_comment_p1_c1", type: "community_comment", userIds: ["author_uid"], nowMs,
    options: { anonymousRecipients: true, relatedUserIds: ["author_uid"] },
  });
  assert.deepEqual(Object.keys(anonymous).sort(), ["createdAt", "expireAt", "key", "recipientCount", "type", "userIds"]);
  assert.deepEqual([anonymous.userIds, anonymous.recipientCount], [[], 1]);
  assert.doesNotMatch(JSON.stringify({ ...anonymous, createdAt: null, expireAt: null }), /author_uid/);
});

test("FND-SCHED2-2: every Bamboo push goes through sendBambooPushOnce with a key that names no uid", () => {
  const index = read("index.ts");
  const calls = [...index.matchAll(/await sendBambooPushOnce\(\s*(\w+),/g)].map((match) => match[1]);
  assert.deepEqual(calls, ["postOwnerUid", "parentOwnerUid", "postOwnerUid"]);
  assert.match(index, /key: buildNotificationIdempotencyKey\(\["push_community_comment", postId, commentId\]\)/);
  assert.match(index, /key: buildNotificationIdempotencyKey\(\["push_community_reply", postId, commentId\]\)/);
  assert.match(index, /\{ key: likeEventKey \}/);
  // No Bamboo owner uid is handed to the uid-recording sendPushOnce any more.
  assert.doesNotMatch(index, /sendPushOnce\(\s*\[(postOwnerUid|parentOwnerUid)\]/);
  const notify = read("shared/notify.ts");
  const start = notify.indexOf("export async function sendBambooPushOnce(");
  assert.match(notify.slice(start, notify.indexOf("\n}\n", start)), /anonymousRecipients: true/);
});

test("the redacted alias is a fixed-length digest that does not contain the key", () => {
  const key = "blind_meeting_push_cancelled_meeting0000000000001_uidA-uidB_uidGone";
  const id = redactedDispatchLogId(key);
  assert.match(id, /^rd_[0-9a-f]{64}$/);
  assert.equal(id, redactedDispatchLogId(key));
  assert.notEqual(id, redactedDispatchLogId(`${key}x`));
  assert.ok(!id.includes("uid"));
});

test("the collection is touched by exactly four production modules", () => {
  assert.equal(NOTIFICATION_DISPATCH_LOG_COLLECTION, "notificationDispatchLog");
  const users = productionSources().filter((rel) => (read(rel).match(COLLECTION_USE) ?? []).length > 0);
  assert.deepEqual(users, [
    "blindMeeting/ops.ts",
    "notificationDispatchLogAccountDeletion.ts",
    // OWNER-Q-09: the one-off back-fill of `expireAt` on records written
    // before the field existed (pinned below).
    "notificationDispatchLogExpiryBackfill.ts",
    "shared/notify.ts",
  ]);
  // The name is spelled once (the constant); nothing reaches the collection around it.
  const literal = productionSources().filter((rel) => read(rel).includes('"notificationDispatchLog"'));
  assert.deepEqual(literal, ["shared/notify.ts"]);
});

test("the only writer of new records / dedupe reader is a point lookup by key inside sendPushOnce", () => {
  const notify = read("shared/notify.ts");
  assert.equal((notify.match(COLLECTION_USE) ?? []).length, 1);
  const fn = sendPushOnceSource();
  assert.match(fn, /const log = db\(\)\.collection\(NOTIFICATION_DISPATCH_LOG_COLLECTION\);/);
  assert.match(fn, /const ref = log\.doc\(idempotencyKey\);/);
  // Other ids (a legacy key, the redacted alias) are point lookups too, read
  // with the key in one getAll; no query runs in the transaction.
  assert.match(fn, /await tx\.getAll\(ref, \.\.\.alsoSuppressedBy\)/);
  assert.doesNotMatch(fn, /\.where\(|\.orderBy\(|tx\.get\(/);
  // Dedupe asks "does the record exist": a record removed after the retention
  // simply makes the key usable again; no code compares against its age.
  assert.match(fn, /if \(snap\.exists\) return false;/);
  assert.match(fn, /if \(others\.some\(\(other\) => other\.exists\)\) return false;/);
  assert.doesNotMatch(fn, /snap\.get\(|snap\.data\(|other\.data\(|other\.get\(/);
});

test("FND-SCHED2-1: the ops view queries one meeting's records in bounded pages; it never reads the newest N of everything", () => {
  const ops = read("blindMeeting/ops.ts");
  assert.equal((ops.match(COLLECTION_USE) ?? []).length, 1);
  const start = ops.indexOf("export async function loadBlindMeetingDispatches(");
  assert.notEqual(start, -1);
  const fn = ops.slice(start, ops.indexOf("\n}\n", start));
  assert.match(fn, /\.where\("meetingId", "==", meetingId\)\s*\.orderBy\(FieldPath\.documentId\(\)\)\s*\.limit\(DISPATCH_VIEW_PAGE_SIZE\)/);
  assert.match(fn, /\.orderBy\(FieldPath\.documentId\(\)\)\s*\.startAt\(base\)\s*\.endAt\(`\$\{base\}\\uf8ff`\)\s*\.limit\(DISPATCH_VIEW_PAGE_SIZE\)/);
  assert.doesNotMatch(fn, /orderBy\(\s*"createdAt"/);
  assert.doesNotMatch(ops, /doc\.id\.includes\(meetingId\)/);
  assert.match(fn, /DISPATCH_VIEW_MAX_RECORDS/);
});

test("FND-SCHED2-3: the deletion module finds records by uid (two array-contains queries and one id range) and never drops one", () => {
  const source = read("notificationDispatchLogAccountDeletion.ts");
  assert.equal((source.match(COLLECTION_USE) ?? []).length, 2);
  assert.match(source, /for \(const field of \["userIds", "relatedUserIds"\] as const\)/);
  assert.match(source, /log\.where\(field, "array-contains", uid\)\.limit\(pageSize\)\.get\(\)/);
  assert.match(source, /\.startAt\(likePrefix\)\s*\.endAt\(`\$\{likePrefix\}\\uf8ff`\)\s*\.limit\(pageSize\)/);
  // Only these ways of reading: no unfiltered read of the log.
  assert.equal((source.match(/\.get\(\)/g) ?? []).length, 2);
  // A delete only ever follows the set of the same record under its new id.
  const deletes = [...source.matchAll(/tx\.delete\(ref\)/g)].length;
  assert.equal(deletes, 1);
  assert.match(source, /tx\.set\(log\.doc\(targetId\), record\);\s*tx\.delete\(ref\);/);
  assert.doesNotMatch(source, /batch\.delete\(|\.recursiveDelete\(|expireAt/);
  // Called from exactly one place: the account-deletion executor.
  const callers = productionSources().filter(
    (rel) => rel !== "notificationDispatchLogAccountDeletion.ts" && read(rel).includes("neutraliseNotificationDispatchLogOrThrow(")
  );
  assert.deepEqual(callers, ["avatarCleanup.ts"]);
});

test("FND-BLINDX-8: a blind-meeting dispatch key carries a digest instead of uids, is exact, and names the old key only as a lookup", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { blindMeetingPushDispatch } = require("./blindMeeting/notifications") as typeof import("./blindMeeting/notifications");
  const base = { scope: "blind_meeting_push" as const, kind: "cancelled", id: "meeting0000000000001" };
  const one = blindMeetingPushDispatch({ ...base, userIds: ["uidB", "uidA"], dedupeSuffix: "uidGone" });
  assert.match(one.key, /^blind_meeting_push_cancelled_meeting0000000000001_r[0-9a-f]{32}$/);
  assert.ok(!/uidA|uidB|uidGone/.test(one.key));
  // A function of exactly the old key's inputs.
  assert.equal(one.key, blindMeetingPushDispatch({ ...base, userIds: ["uidA", "uidB"], dedupeSuffix: "uidGone" }).key);
  const others = [
    blindMeetingPushDispatch({ ...base, userIds: ["uidA"], dedupeSuffix: "uidGone" }),
    blindMeetingPushDispatch({ ...base, userIds: ["uidA", "uidB"] }),
    blindMeetingPushDispatch({ ...base, userIds: ["uidA", "uidB"], dedupeSuffix: "uidOther" }),
    // "a-b" + no suffix vs "a" + suffix "b": the old joined key could not tell some of these apart.
    blindMeetingPushDispatch({ ...base, userIds: ["uidA"], dedupeSuffix: "uidB" }),
    blindMeetingPushDispatch({ ...base, kind: "checkin", userIds: ["uidA", "uidB"], dedupeSuffix: "uidGone" }),
    blindMeetingPushDispatch({ ...base, id: "meeting0000000000002", userIds: ["uidA", "uidB"], dedupeSuffix: "uidGone" }),
    blindMeetingPushDispatch({ ...base, scope: "blind_meeting_party_push", userIds: ["uidA", "uidB"], dedupeSuffix: "uidGone" }),
  ].map((d) => d.key);
  assert.equal(new Set([one.key, ...others]).size, others.length + 1);

  const oldKey = "blind_meeting_push_cancelled_meeting0000000000001_uidA-uidB_uidGone";
  assert.deepEqual(one.options, {
    anonymousRecipients: true,
    legacyKeys: [oldKey, redactedDispatchLogId(oldKey)],
    checkRedactedAlias: false,
  });
  // The stored record: a count, no uid.
  const record = buildDispatchLogRecord({
    key: one.key, type: "blind_meeting_cancelled", userIds: ["uidA", "uidB"], nowMs: 1_800_000_000_000,
    options: { ...one.options, meetingId: base.id, relatedUserIds: ["uidGone"] },
  });
  assert.deepEqual(Object.keys(record).sort(), ["createdAt", "expireAt", "key", "meetingId", "recipientCount", "type", "userIds"]);
  assert.deepEqual([record.userIds, record.recipientCount], [[], 2]);
  assert.ok(!/uidA|uidB|uidGone/.test(JSON.stringify({ ...record, createdAt: null, expireAt: null })));

  // No blind-meeting push is recorded any other way.
  const source = read("blindMeeting/notifications.ts");
  assert.equal([...source.matchAll(/await sendPushOnce\(/g)].length, 2);
  assert.equal([...source.matchAll(/blindMeetingPushDispatch\(\{/g)].length, 2);
  assert.doesNotMatch(source, /userIds\.slice\(\)\.sort\(\)\.join\("-"\),\s*params\.dedupeSuffix,\s*\]\),\s*\{ checkRedactedAlias/);
});


test("OWNER-Q-09: the expiry back-fill only ever sets expireAt on a record that has none, from the record's own creation time", () => {
  const source = read("notificationDispatchLogExpiryBackfill.ts");
  assert.equal((source.match(COLLECTION_USE) ?? []).length, 1);
  // Reads two fields in id order; one kind of write: `expireAt`, guarded by the read version.
  assert.match(source, /\.orderBy\(FieldPath\.documentId\(\)\)\s*\.select\("createdAt", "expireAt"\)\s*\.limit\(pageSize\)/);
  assert.equal((source.match(/batch\.(?:update|set|create|delete)\(/g) ?? []).length, 1);
  assert.match(source, /batch\.update\(\s*doc\.ref,\s*\{\s*expireAt: Timestamp\.fromMillis\(\s*backfilledExpireAtMs\(doc\.get\("createdAt"\), startedAt\)\s*\),\s*\},\s*\{ lastUpdateTime: doc\.updateTime \}\s*\)/);
  assert.doesNotMatch(source, /\.delete\(|recursiveDelete|tx\.|userIds|relatedUserIds|logger\.|console\./);
  // A record that already has a Timestamp expiry is never a candidate.
  assert.match(source, /if \(expireAt instanceof Timestamp\) \{[\s\S]*?continue;\s*\}/);
  // The period is the one constant of the writer.
  assert.match(source, /return base \+ NOTIFICATION_DISPATCH_LOG_RETENTION_MS;/);
  // Called by its CLI only: no deployed function runs it.
  const callers = productionSources().filter(
    (rel) => rel !== "notificationDispatchLogExpiryBackfill.ts" && read(rel).includes("backfillNotificationDispatchLogExpiry(")
  );
  assert.deepEqual(callers, ["notificationDispatchLogExpiryBackfillCli.ts"]);
});
