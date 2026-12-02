/**
 * AUD-25 (notificationDispatchLog retention) — emulator only, never
 * production.
 *
 *  - The stored record is exactly { key, type, userIds, createdAt, expireAt }:
 *    no title, no body, no device token.
 *  - Inside the retention the key dedupes; a record removed the way a TTL
 *    policy on `expireAt` would remove it (after the retention) only makes
 *    the key usable again — nothing else breaks.
 *
 * Run (repo root, JDK 21):
 *   firebase emulators:exec --only firestore --project demo-sched2 \
 *     "node --test functions/.audit-lib-sched2/notificationDispatchLogRetention.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
if (getApps().length === 0) {
  initializeApp({ projectId: process.env.GCLOUD_PROJECT ?? "demo-sched2" });
}

import {
  buildNotificationIdempotencyKey,
  NOTIFICATION_DISPATCH_LOG_RETENTION_MS,
  sendPushOnce,
} from "./shared/notify";

const db = getFirestore();
let seq = 0;
const fresh = (p: string) => `${p}_ndl_${Date.now().toString(36)}_${++seq}`;

const TITLE = "ndl-probe-title-7f3a";
const BODY = "ndl-probe-body-91bc";

test("a dispatch record holds key, type, recipient uids and timestamps only", async () => {
  const uid = fresh("uid");
  const key = buildNotificationIdempotencyKey(["ndl_probe", uid]);
  const before = Date.now();
  assert.equal(
    await sendPushOnce(
      [uid],
      { title: TITLE, body: BODY, data: { type: "ndl_probe", secret: "ndl-data-55" } },
      key
    ),
    true
  );
  const snap = await db.collection("notificationDispatchLog").doc(key).get();
  const data = snap.data() ?? {};
  assert.deepEqual(Object.keys(data).sort(), ["createdAt", "expireAt", "key", "type", "userIds"]);
  assert.equal(data.key, key);
  assert.equal(data.type, "ndl_probe");
  assert.deepEqual(data.userIds, [uid]);
  assert.ok(data.createdAt instanceof Timestamp);
  assert.ok(data.expireAt instanceof Timestamp);
  const serialized = JSON.stringify(data);
  for (const text of [TITLE, BODY, "ndl-data-55"]) {
    assert.ok(!serialized.includes(text), `${text} must not be stored`);
  }
  const delta = (data.expireAt as Timestamp).toMillis() - before;
  assert.ok(Math.abs(delta - NOTIFICATION_DISPATCH_LOG_RETENTION_MS) < 60_000, `expireAt delta ${delta}`);
});

test("inside the retention the key dedupes; after a TTL-style removal it is simply usable again", async () => {
  const uid = fresh("uid");
  const key = buildNotificationIdempotencyKey(["ndl_ttl", uid]);
  const payload = { title: TITLE, body: BODY, data: { type: "ndl_ttl" } };
  assert.equal(await sendPushOnce([uid], payload, key), true);
  assert.equal(await sendPushOnce([uid], payload, key), false, "deduped while the record exists");

  // What a TTL policy does: delete the document once expireAt has passed.
  const ref = db.collection("notificationDispatchLog").doc(key);
  await ref.update({ expireAt: Timestamp.fromMillis(Date.now() - 1000) });
  assert.equal(await sendPushOnce([uid], payload, key), false, "an expired but still present record dedupes");
  await ref.delete();

  assert.equal(await sendPushOnce([uid], payload, key), true, "no error, a new record");
  const again = await ref.get();
  assert.ok((again.get("expireAt") as Timestamp).toMillis() > Date.now());
  assert.equal(await sendPushOnce([uid], payload, key), false);
});

test("a record written before `expireAt` existed still dedupes (and a TTL policy never deletes it)", async () => {
  const uid = fresh("uid");
  const key = buildNotificationIdempotencyKey(["ndl_legacy", uid]);
  const ref = db.collection("notificationDispatchLog").doc(key);
  await ref.set({
    key,
    type: "ndl_legacy",
    userIds: [uid],
    createdAt: Timestamp.fromMillis(Date.now() - 200 * 24 * 60 * 60 * 1000),
  });
  assert.equal(
    await sendPushOnce([uid], { title: TITLE, body: BODY, data: { type: "ndl_legacy" } }, key),
    false
  );
  // sendPushOnce does not rewrite an existing record: without a backfill the
  // legacy record keeps having no expireAt.
  assert.equal((await ref.get()).get("expireAt"), undefined);
});
