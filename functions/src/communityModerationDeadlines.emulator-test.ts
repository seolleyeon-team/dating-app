/**
 * AUD-14 — moderation deadline alerts on the real Firestore engine.
 *
 * S1 and S2 go through the scheduled handler itself and fail on the previous
 * source (newest-150 scan, `unread` reset on every run).
 *
 * The sweep reads the whole `reports` collection, so this file must not share
 * an emulator run with another suite that writes reports:
 *   npx firebase-tools emulators:exec --only firestore --project demo-mod \
 *     "node --test functions/<outDir>/communityModerationDeadlines.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp, type Firestore } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
if (getApps().length === 0) initializeApp();

import {
  MODERATION_DEADLINE_SCHEDULE_OPTIONS,
  createCommunityModerationDeadlineSchedule,
  moderationAlertId,
  runCommunityModerationDeadlineSweep,
} from "./communityModeration";

const db = getFirestore();
const HOUR = 3600_000;
let seq = 0;
const fresh = (p: string) => `${p}_${Date.now().toString(36)}_${++seq}`;

async function wipe() {
  await db.recursiveDelete(db.collection("reports"));
  await db.recursiveDelete(db.collection("moderation_alerts"));
}

type Seed = Record<string, unknown> & { id?: string };
function bamboo(createdAtMs: number, extra: Seed = {}): Seed {
  return {
    reporterId: "rep", reportedId: "author", reason: "spam", source: "bamboo_post",
    contentType: "bamboo_post", contentId: "p1", status: "pending", reportKind: "community",
    dataPartition: "production", createdAt: Timestamp.fromMillis(createdAtMs),
    deadlineAt: Timestamp.fromMillis(createdAtMs + 24 * HOUR), ...extra,
  };
}
function account(createdAtMs: number, extra: Seed = {}): Seed {
  return {
    reporterId: "rep", reportedId: "other", reason: "spam", source: "profile", status: "pending",
    reportKind: "profile", contentSnapshot: null, dataPartition: "production",
    createdAt: Timestamp.fromMillis(createdAtMs), deadlineAt: Timestamp.fromMillis(createdAtMs + 24 * HOUR), ...extra,
  };
}
async function seed(prefix: string, docs: Seed[]): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < docs.length; i += 400) {
    const batch = db.batch();
    for (const doc of docs.slice(i, i + 400)) {
      const { id, ...data } = doc;
      const ref = db.collection("reports").doc(id ?? fresh(prefix));
      ids.push(ref.id);
      batch.set(ref, data);
    }
    await batch.commit();
  }
  return ids;
}
const alertDocs = async () => (await db.collection("moderation_alerts").get()).docs;
const alertsOf = async (reportId: string) => (await alertDocs()).filter((d) => d.get("reportId") === reportId);
const runSchedule = () =>
  (createCommunityModerationDeadlineSchedule(db) as unknown as { run: (event: unknown) => Promise<void> }).run({});

test("the schedule has an explicit timeout and memory (the 60 s default bounded an unpaged scan)", () => {
  assert.equal(MODERATION_DEADLINE_SCHEDULE_OPTIONS.schedule, "every 15 minutes");
  assert.equal(MODERATION_DEADLINE_SCHEDULE_OPTIONS.timeZone, "Asia/Seoul");
  assert.equal(MODERATION_DEADLINE_SCHEDULE_OPTIONS.timeoutSeconds, 300);
  assert.equal(MODERATION_DEADLINE_SCHEDULE_OPTIONS.memory, "256MiB");
});

test("S1 [schedule] open Bamboo reports behind more than 150 newer reports still get their deadline alert", async () => {
  await wipe();
  const now = Date.now();
  const due = await seed("due", [
    bamboo(now - 21 * HOUR),
    bamboo(now - 23.5 * HOUR, { source: "bamboo_comment", status: "reviewing" }),
    bamboo(now - 30 * HOUR),
    // legacy: written before deadlineAt existed
    { reporterId: "rep", reportedId: "author", reason: "old", source: "bamboo_post", status: "pending", createdAt: Timestamp.fromMillis(now - 72 * HOUR) },
  ]);
  await seed("noise", Array.from({ length: 160 }, (_, i) => account(now - 60_000 - i)));
  await seed("noise", Array.from({ length: 40 }, (_, i) => bamboo(now - 2 * HOUR - i)));
  await runSchedule();
  const levels = new Map<string, string[]>();
  for (const doc of await alertDocs()) {
    levels.set(doc.get("reportId"), [...(levels.get(doc.get("reportId")) ?? []), doc.get("level")]);
  }
  assert.deepEqual(due.map((id) => levels.get(id)), [["20h"], ["23h"], ["overdue"], ["overdue"]]);
  assert.equal(levels.size, 4, "nothing else is alerted");
  const legacy = (await alertsOf(due[3]))[0];
  assert.ok(legacy.get("deadlineAt") instanceof Timestamp, "a legacy report's alert carries the derived deadline");
  assert.equal((legacy.get("deadlineAt") as Timestamp).toMillis(), now - 48 * HOUR);
});

test("S2 [schedule] a second run creates nothing and keeps the operator's read state", async () => {
  await wipe();
  const now = Date.now();
  await seed("read", [bamboo(now - 21 * HOUR), bamboo(now - 23.5 * HOUR), bamboo(now - 30 * HOUR), bamboo(now - 80 * HOUR, { status: "reviewing" })]);
  await runSchedule();
  const before = await alertDocs();
  assert.equal(before.length, 4);
  for (const doc of before) await doc.ref.update({ unread: false, acknowledgedBy: "op_1" });
  const createdAt = new Map(before.map((d) => [d.id, (d.get("createdAt") as Timestamp).toMillis()]));
  await runSchedule();
  await runSchedule();
  const after = await alertDocs();
  assert.equal(after.length, 4, "repeated runs create nothing new");
  for (const doc of after) {
    assert.equal(doc.get("unread"), false, `${doc.id} read state reset`);
    assert.equal(doc.get("acknowledgedBy"), "op_1");
    assert.equal((doc.get("createdAt") as Timestamp).toMillis(), createdAt.get(doc.id), "createdAt not rewritten");
  }
});

test("S3 just before / just after each threshold; one alert per level; hourly overdue reminder", async () => {
  await wipe();
  const t0 = Date.UTC(2026, 10, 20, 3, 0, 0);
  const [id] = await seed("edge", [bamboo(t0)]);
  const at = async (offsetMs: number) => {
    const stats = await runCommunityModerationDeadlineSweep(db, { nowMs: t0 + offsetMs });
    return { stats, ids: (await alertsOf(id)).map((d) => d.id).sort() };
  };
  assert.deepEqual((await at(19 * HOUR)).ids, []);
  const justBefore20 = await at(20 * HOUR - 1);
  assert.deepEqual(justBefore20.ids, []);
  assert.equal(justBefore20.stats.scanned, 0, "a report that cannot be due is not even read");
  assert.deepEqual((await at(20 * HOUR)).ids, [`${id}_20h_once`]);
  assert.deepEqual((await at(22 * HOUR)).ids, [`${id}_20h_once`]);
  assert.deepEqual((await at(23 * HOUR - 1)).ids, [`${id}_20h_once`]);
  assert.deepEqual((await at(23 * HOUR)).ids, [`${id}_20h_once`, `${id}_23h_once`]);
  const justBeforeDeadline = await at(24 * HOUR - 1);
  assert.deepEqual(justBeforeDeadline.ids, [`${id}_20h_once`, `${id}_23h_once`]);
  assert.equal(justBeforeDeadline.stats.created, 0);
  const overdueId = moderationAlertId(id, "overdue", t0 + 24 * HOUR, t0 + 24 * HOUR);
  assert.equal(overdueId, `${id}_overdue_h00`);
  const atDeadline = await at(24 * HOUR);
  assert.deepEqual(atDeadline.ids, [`${id}_20h_once`, `${id}_23h_once`, overdueId].sort());
  assert.equal(atDeadline.stats.created, 1);
  // the same hour again (the 15-minute cadence): nothing new
  for (const minutes of [15, 30, 45]) {
    const again = await at(24 * HOUR + minutes * 60_000);
    assert.equal(again.stats.created, 0);
    assert.equal(again.stats.existing, 1);
    assert.equal(again.ids.length, 3);
  }
  // next hour after the deadline while still open: one reminder (RES-11 hourly bucket h01)
  const nextHour = await at(25 * HOUR);
  assert.equal(nextHour.stats.created, 1);
  assert.equal(nextHour.ids.length, 4);
  // once the report is closed nothing more is created
  await db.collection("reports").doc(id).update({ status: "actioned" });
  const closed = await at(30 * HOUR);
  assert.equal(closed.stats.created, 0);
  assert.equal(closed.stats.scanned, 0);
  assert.equal(closed.ids.length, 4);
});

test("S4 processed reports and malformed legacy documents are never alerted; open account reports are (RES-03)", async () => {
  await wipe();
  const now = Date.now();
  const old = now - 40 * HOUR;
  const ids = await seed("skip", [
    bamboo(old, { status: "actioned" }),
    bamboo(old, { status: "dismissed" }),
    account(old, { status: "actioned" }),
    account(old, { status: "dismissed" }),
    bamboo(old, { status: "test_only" }),
    { ...bamboo(old), status: undefined as unknown as string },
    // no createdAt and no deadlineAt: cannot be due, must not throw
    { reporterId: "rep", reportedId: "author", reason: "x", source: "bamboo_post", status: "pending" },
  ].map((doc) => Object.fromEntries(Object.entries(doc).filter(([, v]) => v !== undefined))));
  const [open, reviewing, playReview, accountOpen, accountReviewing] = await seed("alert", [
    bamboo(old),
    bamboo(old, { status: "reviewing" }),
    bamboo(old, { dataPartition: "play_review", reviewFixture: true }),
    account(old),
    account(old, { status: "reviewing" }),
  ]);
  const stats = await runCommunityModerationDeadlineSweep(db, { nowMs: now });
  assert.equal(stats.created, 5);
  assert.equal(stats.scanned, 5, "only open reports of the two console queues are read");
  assert.equal((await alertsOf(accountOpen))[0].get("level"), "overdue");
  assert.equal((await alertsOf(accountOpen))[0].get("queue"), "account", "the alert names its queue");
  assert.equal((await alertsOf(accountReviewing))[0].get("queue"), "account");
  assert.equal((await alertsOf(open))[0].get("queue"), "bamboo");
  for (const id of ids) assert.equal((await alertsOf(id)).length, 0, id);
  assert.equal((await alertsOf(open))[0].get("level"), "overdue");
  assert.equal((await alertsOf(reviewing))[0].get("level"), "overdue");
  assert.equal((await alertsOf(open))[0].get("dataPartition"), "production");
  assert.equal((await alertsOf(playReview))[0].get("dataPartition"), "play_review", "the alert stays in its partition");
  assert.equal((await alertsOf(open))[0].get("unread"), true);
});

test("S5 1,250 due reports (1,050 Bamboo + 200 account) among 1,850: every one alerted exactly once, pages bounded", async () => {
  await wipe();
  const now = Date.now();
  const due = await seed("many", Array.from({ length: 1050 }, (_, i) =>
    bamboo(now - 21 * HOUR - i * 1000, i % 3 === 0 ? { source: "bamboo_comment" } : i % 5 === 0 ? { status: "reviewing" } : {})));
  await seed("young", Array.from({ length: 300 }, (_, i) => bamboo(now - HOUR - i)));
  await seed("closed", Array.from({ length: 300 }, (_, i) => bamboo(now - 50 * HOUR - i, { status: i % 2 ? "actioned" : "dismissed" })));
  const dueAccount = await seed("acct", Array.from({ length: 200 }, (_, i) => account(now - 50 * HOUR - i)));
  due.push(...dueAccount);
  const started = Date.now();
  const first = await runCommunityModerationDeadlineSweep(db, { nowMs: now });
  const firstMs = Date.now() - started;
  assert.equal(first.scanned, 1250, "reads are bounded by the due open reports, not by the collection");
  assert.equal(first.due, 1250);
  assert.equal(first.created, 1250);
  assert.equal(first.existing, 0);
  assert.equal(first.truncated, false);
  const alerts = await alertDocs();
  assert.equal(alerts.length, 1250);
  assert.deepEqual([...new Set(alerts.map((d) => d.get("reportId")))].sort(), [...due].sort());
  const startedAgain = Date.now();
  const second = await runCommunityModerationDeadlineSweep(db, { nowMs: now });
  const secondMs = Date.now() - startedAgain;
  assert.equal(second.created, 0);
  assert.equal(second.existing, 1250);
  assert.equal((await alertDocs()).length, 1250);
  console.log(`[AUD-14 S5] 1850 reports / 1250 due: run 1 = ${first.scanned} report reads + ${first.due} alert reads, ` +
    `${first.created} writes, ${first.pages} pages, ${firstMs} ms; run 2 = ${second.scanned} + ${second.due} reads, ` +
    `${second.created} writes, ${secondMs} ms`);
});

test("S6 two overlapping runs: no duplicate, no error, no reset", async () => {
  await wipe();
  const now = Date.now();
  await seed("conc", Array.from({ length: 450 }, (_, i) => bamboo(now - 26 * HOUR - i * 1000)));
  const [a, b, c] = await Promise.all([
    runCommunityModerationDeadlineSweep(db, { nowMs: now, pageSize: 50 }),
    runCommunityModerationDeadlineSweep(db, { nowMs: now, pageSize: 70 }),
    runCommunityModerationDeadlineSweep(db, { nowMs: now, pageSize: 200 }),
  ]);
  const alerts = await alertDocs();
  assert.equal(alerts.length, 450);
  assert.equal(new Set(alerts.map((d) => d.get("reportId"))).size, 450);
  assert.equal(a.created + b.created + c.created, 450, "each alert was created by exactly one run");
  assert.equal(a.due, 450);
  assert.equal(b.due, 450);
});

test("S7 old unprocessed legacy reports (no deadlineAt) are alerted with a derived deadline", async () => {
  await wipe();
  const now = Date.now();
  const created = now - 5 * 24 * HOUR;
  const [legacy] = await seed("legacy", [
    { reporterId: "rep", reportedId: "author", reason: "old", source: "bamboo_comment", status: "pending", createdAt: Timestamp.fromMillis(created) },
  ]);
  const stats = await runCommunityModerationDeadlineSweep(db, { nowMs: now });
  assert.equal(stats.created, 1);
  const [alert] = await alertsOf(legacy);
  assert.equal(alert.get("level"), "overdue");
  assert.equal((alert.get("deadlineAt") as Timestamp).toMillis(), created + 24 * HOUR);
  assert.equal(alert.get("dataPartition"), "production");
});

test("S8 while the composite index is missing the sweep falls back to a status scan with the same result", async () => {
  await wipe();
  const now = Date.now();
  const due = await seed("fb", Array.from({ length: 230 }, (_, i) => bamboo(now - 25 * HOUR - i * 1000)));
  due.push(...await seed("fbacct", Array.from({ length: 30 }, (_, i) => account(now - 25 * HOUR - i))));
  // written before reportKind existed: only the status scan can find it (no field to query)
  due.push(...await seed("fblegacy", [{ reporterId: "rep", reportedId: "other", reason: "old", status: "pending", createdAt: Timestamp.fromMillis(now - 30 * HOUR) }]));
  await seed("fbskip", [bamboo(now - HOUR), account(now - HOUR), bamboo(now - 30 * HOUR, { status: "dismissed" }), account(now - 30 * HOUR, { status: "dismissed" })]);
  // What production answers until reports(source | reportKind, status, createdAt) is built.
  let missingIndexField = "reportKind";
  const withoutIndex = new Proxy(db, {
    get(target, prop) {
      if (prop !== "collection") {
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return (name: string) => {
        const collection = target.collection(name);
        if (name !== "reports") return collection;
        return new Proxy(collection, {
          get(inner, key) {
            if (key === "where") {
              return (field: string, ...rest: unknown[]) => {
                if (field === missingIndexField) throw Object.assign(new Error("9 FAILED_PRECONDITION: The query requires an index."), { code: 9 });
                return (inner.where as (...args: unknown[]) => unknown)(field, ...rest);
              };
            }
            const value = Reflect.get(inner, key);
            return typeof value === "function" ? value.bind(inner) : value;
          },
        });
      };
    },
  }) as Firestore;
  // only the new account index is missing: the status scan still alerts every due report of
  // both queues exactly once (whatever the indexed part had already created is left alone)
  const stats = await runCommunityModerationDeadlineSweep(withoutIndex, { nowMs: now, pageSize: 100 });
  assert.equal(stats.usedFallback, true);
  assert.equal(stats.created, 261);
  assert.equal((await alertDocs()).length, 261);
  missingIndexField = "source";
  const both = await runCommunityModerationDeadlineSweep(withoutIndex, { nowMs: now, pageSize: 100 });
  assert.equal(both.usedFallback, true);
  assert.equal(both.created, 0);
  assert.equal(both.existing, 261);
  const alerts = await alertDocs();
  assert.deepEqual([...new Set(alerts.map((d) => d.get("reportId")))].sort(), [...due].sort());
  // and the indexed path agrees: nothing left to create
  const indexed = await runCommunityModerationDeadlineSweep(db, { nowMs: now });
  assert.equal(indexed.usedFallback, false);
  assert.equal(indexed.created, 0);
  assert.equal(indexed.existing, 260, "every report with a queryable kind; the kind-less legacy report needs the reportKind backfill");
});

// ---------------------------------------------------------------------------
// RES-11 — overdue cadence: hourly for 24 h after the deadline, then daily.
// ---------------------------------------------------------------------------

const overdueIds = async (reportId: string) =>
  (await alertsOf(reportId)).filter((d) => d.get("level") === "overdue").map((d) => d.id).sort();

test("S9 [RES-11] 1 h, 23 h, exactly 24 h, 25 h, 48 h and 72 h after the deadline; repeated runs add nothing", async () => {
  await wipe();
  const deadline = Date.UTC(2026, 10, 21, 3, 10, 0);
  const [id, acct] = await seed("cad", [bamboo(deadline - 24 * HOUR), account(deadline - 24 * HOUR)]);
  const expected: string[] = [];
  const at = async (hoursAfterDeadline: number, bucket: string | null) => {
    if (bucket) expected.push(`${id}_overdue_${bucket}`);
    for (let repeat = 0; repeat < 3; repeat++) {
      const stats = await runCommunityModerationDeadlineSweep(db, { nowMs: deadline + hoursAfterDeadline * HOUR });
      assert.equal(stats.created, repeat === 0 && bucket ? 2 : 0, `${hoursAfterDeadline} h run ${repeat}`);
    }
    assert.deepEqual(await overdueIds(id), [...expected].sort(), `${hoursAfterDeadline} h`);
    // the account report follows the same cadence
    assert.deepEqual(await overdueIds(acct), expected.map((e) => e.replace(id, acct)).sort());
  };
  await at(1, "h01");
  await at(1.75, null); // same hourly bucket, later 15-minute runs
  await at(23, "h23");
  await at(23.99, null);
  await at(24, "d1"); // the boundary: the first daily bucket, and only that
  await at(25, null); // an hour later: the old scheme would have alerted again
  await at(47.99, null);
  await at(48, "d2");
  await at(60, null);
  await at(72, "d3");
  await at(95.5, null);
  const last = (await alertsOf(id)).find((d) => d.id === `${id}_overdue_d3`);
  assert.equal(last?.get("overdueBucket"), "d3");
  assert.equal(last?.get("level"), "overdue");
  assert.equal(last?.get("unread"), true);
});

test("S10 [RES-11] overlapping runs in one bucket and across a boundary create each alert once", async () => {
  await wipe();
  const deadline = Date.UTC(2026, 10, 21, 3, 10, 0);
  const ids = await seed("lap", Array.from({ length: 60 }, () => bamboo(deadline - 24 * HOUR)));
  const run = (hours: number, pageSize: number) =>
    runCommunityModerationDeadlineSweep(db, { nowMs: deadline + hours * HOUR, pageSize });
  // two runs just before the hourly→daily boundary and two just after, all at once
  const results = await Promise.all([run(23.9, 25), run(23.95, 60), run(24, 25), run(24.1, 200)]);
  const all = await alertDocs();
  assert.equal(all.length, 120, "h23 and d1 for each report, nothing else");
  assert.equal(results.reduce((sum, r) => sum + r.created, 0), 120, "each alert was created by exactly one run");
  for (const id of ids) assert.deepEqual(await overdueIds(id), [`${id}_overdue_d1`, `${id}_overdue_h23`]);
});

test("S11 [RES-11] a report closed or dismissed mid-way gets nothing more; reviewing keeps its reminders", async () => {
  await wipe();
  const deadline = Date.UTC(2026, 10, 21, 3, 10, 0);
  const [actioned, dismissed, reviewing, accountDismissed] = await seed("mid", [
    bamboo(deadline - 24 * HOUR), bamboo(deadline - 24 * HOUR), bamboo(deadline - 24 * HOUR), account(deadline - 24 * HOUR),
  ]);
  const run = (hours: number) => runCommunityModerationDeadlineSweep(db, { nowMs: deadline + hours * HOUR });
  assert.equal((await run(2)).created, 4);
  await db.collection("reports").doc(actioned).update({ status: "actioned" });
  await db.collection("reports").doc(dismissed).update({ status: "dismissed" });
  await db.collection("reports").doc(accountDismissed).update({ status: "dismissed" });
  await db.collection("reports").doc(reviewing).update({ status: "reviewing" });
  for (const hours of [3, 24, 49, 200]) {
    const stats = await run(hours);
    assert.equal(stats.created, 1, `${hours} h: only the report still under review`);
    assert.equal(stats.scanned, 1);
  }
  for (const id of [actioned, dismissed, accountDismissed]) assert.equal((await alertsOf(id)).length, 1, id);
  assert.deepEqual(await overdueIds(reviewing), ["h02", "h03", "d1", "d2", "d8"].map((b) => `${reviewing}_overdue_${b}`).sort());
});

test("S12 [RES-11] an operator's read state survives later buckets and repeated runs", async () => {
  await wipe();
  const deadline = Date.UTC(2026, 10, 21, 3, 10, 0);
  const [id] = await seed("read", [bamboo(deadline - 24 * HOUR)]);
  const run = (hours: number) => runCommunityModerationDeadlineSweep(db, { nowMs: deadline + hours * HOUR });
  await run(-3); // 21 h after the report: the 20 h alert
  await run(-0.5);
  await run(0.5);
  const first = await alertsOf(id);
  assert.deepEqual(first.map((d) => d.id).sort(), [`${id}_20h_once`, `${id}_23h_once`, `${id}_overdue_h00`]);
  for (const doc of first) await doc.ref.update({ unread: false, acknowledgedBy: "op_1" });
  const createdAt = new Map(first.map((d) => [d.id, (d.get("createdAt") as Timestamp).toMillis()]));
  for (const hours of [0.75, 1.2, 1.3, 30, 30.5, 50]) await run(hours);
  const after = await alertsOf(id);
  assert.equal(after.length, 6, "h01, d1, d2 were added");
  for (const doc of after.filter((d) => createdAt.has(d.id))) {
    assert.equal(doc.get("unread"), false, `${doc.id} read state reset`);
    assert.equal(doc.get("acknowledgedBy"), "op_1");
    assert.equal((doc.get("createdAt") as Timestamp).toMillis(), createdAt.get(doc.id), "createdAt not rewritten");
  }
  for (const doc of after.filter((d) => !createdAt.has(d.id))) assert.equal(doc.get("unread"), true);
});

test("S13 [RES-11] a report overdue for 10 days: 34 overdue alerts at the 15-minute cadence (was 240)", async () => {
  await wipe();
  const deadline = Date.UTC(2026, 10, 21, 3, 10, 0);
  const [id] = await seed("ten", [bamboo(deadline - 24 * HOUR)]);
  let created = 0;
  // every 15 minutes from 5 h before the deadline to exactly 10 days after it
  for (let offset = -5 * HOUR; offset <= 240 * HOUR; offset += 15 * 60_000) {
    created += (await runCommunityModerationDeadlineSweep(db, { nowMs: deadline + offset })).created;
  }
  const overdue = await overdueIds(id);
  assert.equal(overdue.length, 34, "24 hourly + 10 daily");
  assert.equal(overdue.filter((alertId) => /_overdue_h[0-9]{2}$/.test(alertId)).length, 24);
  assert.deepEqual(
    overdue.filter((alertId) => /_overdue_d[0-9]+$/.test(alertId)).sort(),
    Array.from({ length: 10 }, (_, i) => `${id}_overdue_d${i + 1}`).sort(),
  );
  assert.equal((await alertsOf(id)).length, 36, "plus the 20 h and 23 h alerts");
  assert.equal(created, 36);
});

test("S14 [RES-11] first runs after the deploy: an alert of the clock-hour scheme in the same bucket is not doubled", async () => {
  await wipe();
  const clockHour = (ms: number) => Math.floor(ms / HOUR);
  const deadline = Date.UTC(2026, 10, 21, 3, 10, 0);
  const [hourly, daily, stale] = await seed("old", [
    bamboo(deadline - 24 * HOUR), bamboo(deadline - 24 * HOUR - 100 * HOUR), bamboo(deadline - 24 * HOUR),
  ]);
  const dailyDeadline = deadline - 100 * HOUR;
  // "now" = 05:30 after a 03:10 deadline → bucket h02 = [05:10, 06:10)
  const now = deadline + 2 * HOUR + 20 * 60_000;
  const legacyAlert = (reportId: string, writtenAt: number) =>
    db.collection("moderation_alerts").doc(`${reportId}_overdue_${clockHour(writtenAt)}`).set({
      reportId, level: "overdue", dataPartition: "production", deadlineAt: Timestamp.fromMillis(deadline),
      createdAt: Timestamp.fromMillis(writtenAt), unread: false,
    });
  // the old sweep alerted at 05:15 — inside bucket h02
  await legacyAlert(hourly, now - 15 * 60_000);
  // daily bucket d4 of the second report began 6 h 20 min ago; the old sweep alerted 3 h ago
  assert.equal(Math.floor((now - dailyDeadline) / (24 * HOUR)), 4);
  await legacyAlert(daily, now - 3 * HOUR);
  // the third report's only old alert was written at 05:05 — same clock hour, but in bucket h01
  await legacyAlert(stale, now - 25 * 60_000);
  const first = await runCommunityModerationDeadlineSweep(db, { nowMs: now });
  assert.equal(first.due, 3);
  assert.equal(first.created, 1, "only the report whose bucket holds no alert yet");
  assert.equal(first.legacyCovered, 2);
  assert.deepEqual(await overdueIds(stale), [`${stale}_overdue_${clockHour(now)}`, `${stale}_overdue_h02`].sort());
  assert.equal((await alertsOf(hourly)).length, 1);
  assert.equal((await alertsOf(daily)).length, 1);
  // the legacy documents are never rewritten (read state)
  assert.equal((await alertsOf(hourly))[0].get("unread"), false);
  const again = await runCommunityModerationDeadlineSweep(db, { nowMs: now + 10 * 60_000 });
  assert.equal(again.created, 0);
  // the next buckets are alerted under the new ids
  const next = await runCommunityModerationDeadlineSweep(db, { nowMs: now + HOUR });
  assert.equal(next.created, 2, "h03 of the two hourly reports; the daily report stays in d4");
  assert.deepEqual((await overdueIds(hourly)).filter((alertId) => /_h[0-9]{2}$/.test(alertId)), [`${hourly}_overdue_h03`]);
  const nextDay = await runCommunityModerationDeadlineSweep(db, { nowMs: dailyDeadline + 5 * 24 * HOUR });
  assert.ok(nextDay.created >= 1);
  assert.ok((await overdueIds(daily)).includes(`${daily}_overdue_d5`));
});

test("S15 [RES-03] account reports get the pre-deadline alerts too, in their own partition and queue", async () => {
  await wipe();
  const t0 = Date.UTC(2026, 10, 20, 3, 0, 0);
  const [production, playReview] = await seed("acctq", [
    account(t0), account(t0, { dataPartition: "play_review", reviewFixture: true }),
  ]);
  const at = (hours: number) => runCommunityModerationDeadlineSweep(db, { nowMs: t0 + hours * HOUR });
  assert.equal((await at(19.9)).scanned, 0);
  assert.equal((await at(20)).created, 2);
  assert.equal((await at(23)).created, 2);
  assert.equal((await at(24)).created, 2);
  assert.deepEqual((await alertsOf(production)).map((d) => d.id).sort(), [
    `${production}_20h_once`, `${production}_23h_once`, `${production}_overdue_h00`,
  ]);
  for (const doc of await alertsOf(production)) {
    assert.equal(doc.get("queue"), "account");
    assert.equal(doc.get("dataPartition"), "production");
  }
  for (const doc of await alertsOf(playReview)) assert.equal(doc.get("dataPartition"), "play_review");
});
