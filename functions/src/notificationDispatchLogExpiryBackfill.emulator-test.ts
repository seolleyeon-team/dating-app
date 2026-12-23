/**
 * OWNER-Q-09 (a) — back-fill of `expireAt` on old dispatch records. Emulator
 * only, never production.
 *
 * The tool reads the WHOLE collection: run this file in an emulator session
 * of its own (the counts below are exact).
 *
 *   bash .tmp/lead-tools/bin/emu.sh firestore demo-retain-ndl \
 *     "node --test functions/.audit-lib-retain/notificationDispatchLogExpiryBackfill.emulator-test.js"
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
const PROJECT = process.env.GCLOUD_PROJECT ?? "demo-retain-ndl";
if (getApps().length === 0) initializeApp({ projectId: PROJECT });

import { backfillNotificationDispatchLogExpiry } from "./notificationDispatchLogExpiryBackfill";
import { NOTIFICATION_DISPATCH_LOG_RETENTION_MS, sendPushOnce } from "./shared/notify";

const db = getFirestore();
const log = db.collection("notificationDispatchLog");
const DAY = 24 * 60 * 60 * 1000;
const RUN = Date.now().toString(36);
const id = (name: string) => `ndlbf_${RUN}_${name}`;
const UID = `ndlbfuid${RUN}`;

const OLD_CREATED = Timestamp.fromMillis(Date.now() - 200 * DAY);
const RECENT_CREATED = Timestamp.fromMillis(Date.now() - 10 * DAY);
const FUTURE_EXPIRY = Timestamp.fromMillis(Date.now() + 40 * DAY);
const OVERDUE_EXPIRY = Timestamp.fromMillis(Date.now() - 5 * DAY);
const JUST_EXPIRED = Timestamp.fromMillis(Date.now() - 1 * DAY);

async function seed(): Promise<void> {
  const existing = await log.limit(1).get();
  assert.equal(existing.size, 0, "this suite needs an emulator session of its own");
  const batch = db.batch();
  batch.set(log.doc(id("old")), { key: id("old"), type: "chat", userIds: [UID], createdAt: OLD_CREATED });
  batch.set(log.doc(id("recent")), { key: id("recent"), type: "chat", userIds: [UID], createdAt: RECENT_CREATED });
  batch.set(log.doc(id("nocreated")), { key: id("nocreated"), type: "chat_digest", userIds: [UID] });
  batch.set(log.doc(id("badtype")), { key: id("badtype"), type: "chat", userIds: [], createdAt: RECENT_CREATED, expireAt: "2026-01-01" });
  batch.set(log.doc(id("future")), { key: id("future"), type: "chat", userIds: [UID], createdAt: RECENT_CREATED, expireAt: FUTURE_EXPIRY });
  batch.set(log.doc(id("overdue")), { key: id("overdue"), type: "chat", userIds: [UID], createdAt: OLD_CREATED, expireAt: OVERDUE_EXPIRY });
  batch.set(log.doc(id("justexpired")), { key: id("justexpired"), type: "chat", userIds: [UID], createdAt: OLD_CREATED, expireAt: JUST_EXPIRED });
  await batch.commit();
}

async function snapshotAll(): Promise<Map<string, { data: string; updateTime: string }>> {
  const snap = await log.get();
  return new Map(
    snap.docs.map((doc) => [
      doc.id,
      { data: JSON.stringify(doc.data()), updateTime: doc.updateTime.toMillis().toString() + doc.updateTime.nanoseconds },
    ])
  );
}

test("dry run (default): counts only, nothing written", async () => {
  await seed();
  const before = await snapshotAll();
  const report = await backfillNotificationDispatchLogExpiry(db, { pageSize: 3 });
  assert.deepEqual(
    { ...report, earliestExpireAtDay: null },
    {
      scanned: 7,
      withExpireAt: 3,
      withoutExpireAt: 4,
      withoutCreatedAt: 1,
      expiresOnApply: 1,
      overdueStillPresent: 1,
      earliestExpireAtDay: null,
      updated: 0,
      complete: true,
    }
  );
  assert.equal(report.earliestExpireAtDay, new Date(OVERDUE_EXPIRY.toMillis()).toISOString().slice(0, 10));
  assert.deepEqual(await snapshotAll(), before);
});

test("the CLI default is the dry run and prints counts only", async () => {
  const before = await snapshotAll();
  const cli = join(__dirname, "notificationDispatchLogExpiryBackfillCli.js");
  const run = spawnSync(process.execPath, [cli, "--project", PROJECT], {
    env: { ...process.env },
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  const printed = JSON.parse(run.stdout) as Record<string, unknown>;
  assert.deepEqual(Object.keys(printed).sort(), [
    "complete",
    "earliestExpireAtDay",
    "expiresOnApply",
    "mode",
    "overdueStillPresent",
    "scanned",
    "updated",
    "withExpireAt",
    "withoutCreatedAt",
    "withoutExpireAt",
  ]);
  assert.equal(printed.mode, "dry-run");
  assert.equal(printed.withoutExpireAt, 4);
  assert.equal(printed.updated, 0);
  for (const secret of [UID, RUN, "ndlbf_"]) {
    assert.ok(!run.stdout.includes(secret) && !run.stderr.includes(secret), "no id or uid in the output");
  }
  assert.deepEqual(await snapshotAll(), before);
});

test("apply with a wrong --expect writes nothing", async () => {
  const before = await snapshotAll();
  await assert.rejects(
    backfillNotificationDispatchLogExpiry(db, { apply: true, expect: 3 }),
    /dispatch_log_expiry_backfill_expectation_mismatch/
  );
  assert.deepEqual(await snapshotAll(), before);
});

test("apply: every candidate gets its own creation + 90 days; records with an expiry are untouched; idempotent", async () => {
  const before = await snapshotAll();
  const startedAt = Date.now();
  const report = await backfillNotificationDispatchLogExpiry(db, { apply: true, expect: 4, pageSize: 2 });
  assert.equal(report.updated, 4);
  assert.equal(report.withoutExpireAt, 4);
  assert.equal(report.complete, true);

  const expiry = async (name: string) => ((await log.doc(id(name)).get()).get("expireAt") as Timestamp).toMillis();
  assert.equal(await expiry("old"), OLD_CREATED.toMillis() + NOTIFICATION_DISPATCH_LOG_RETENTION_MS);
  assert.ok((await expiry("old")) < Date.now(), "an old record is expired at once (the TTL policy removes it)");
  assert.equal(await expiry("recent"), RECENT_CREATED.toMillis() + NOTIFICATION_DISPATCH_LOG_RETENTION_MS);
  assert.equal(await expiry("badtype"), RECENT_CREATED.toMillis() + NOTIFICATION_DISPATCH_LOG_RETENTION_MS);
  const fromRun = (await expiry("nocreated")) - NOTIFICATION_DISPATCH_LOG_RETENTION_MS;
  assert.ok(fromRun >= startedAt - 1000 && fromRun <= Date.now() + 1000, "no createdAt: counted from the run");

  const after = await snapshotAll();
  assert.equal(after.size, before.size, "nothing is deleted");
  for (const name of ["future", "overdue", "justexpired"]) {
    assert.deepEqual(after.get(id(name)), before.get(id(name)), `${name} untouched`);
  }
  // Only `expireAt` changed on a candidate.
  const old = (await log.doc(id("old")).get()).data() ?? {};
  assert.deepEqual(Object.keys(old).sort(), ["createdAt", "expireAt", "key", "type", "userIds"]);
  assert.deepEqual([old.key, old.type, old.userIds], [id("old"), "chat", [UID]]);
  assert.equal((old.createdAt as Timestamp).toMillis(), OLD_CREATED.toMillis());

  const again = await backfillNotificationDispatchLogExpiry(db, { apply: true, expect: 0 });
  assert.deepEqual(
    [again.updated, again.withoutExpireAt, again.withExpireAt, again.scanned],
    [0, 0, 7, 7]
  );
});

test("de-duplication around the expiry: present = suppressed, removed by the policy = sent as a new record", async () => {
  const key = id("old");
  const payload = { title: "t", body: "b", data: { type: "chat" } };
  // Expired but not yet removed: still suppresses (the code asks only whether the record exists).
  assert.equal(await sendPushOnce([UID], payload, key), false);
  // What the TTL policy does.
  await log.doc(key).delete();
  assert.equal(await sendPushOnce([UID], payload, key), true);
  const fresh = (await log.doc(key).get()).get("expireAt") as Timestamp;
  assert.ok(fresh.toMillis() > Date.now() + 89 * DAY);
  assert.equal(await sendPushOnce([UID], payload, key), false);
});

test("an exhausted time budget reports complete:false and is resumable", async () => {
  let calls = 0;
  const clock = () => {
    calls += 1;
    // startedAt, then the deadline check passes once and fails afterwards.
    return calls <= 2 ? 1_000 : 10_000_000;
  };
  const partial = await backfillNotificationDispatchLogExpiry(db, { pageSize: 2, budgetMs: 5_000, now: clock });
  assert.equal(partial.complete, false);
  assert.equal(partial.scanned, 2);
});
