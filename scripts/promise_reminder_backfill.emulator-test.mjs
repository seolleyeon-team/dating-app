/**
 * RES-01 legacy backfill on the Firestore emulator: a dry run writes and
 * enqueues nothing; apply refuses unless the deployed dispatcher is verified;
 * only confirmed, still-future promises without a reminder are enqueued
 * (through the <= 29-day hop plan) and nothing else is written; a second run
 * finds nothing.
 *
 *   npx tsc -p functions --outDir functions/.ci-emulator-lib
 *   firebase emulators:exec --only firestore --project demo-blindx-reminders \
 *     "node --test scripts/promise_reminder_backfill.emulator-test.mjs"
 * (BLINDX_FUNCTIONS_LIB overrides the compiled functions directory.)
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import test, { beforeEach } from "node:test";
import { fileURLToPath } from "node:url";

import { MIN_LEAD_MS, assertRunnable, evaluateDeployment, main, parseArgs } from "./promise_reminder_backfill.mjs";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
const PROJECT = "demo-blindx-reminders";
const LIB = process.env.BLINDX_FUNCTIONS_LIB ?? "functions/.ci-emulator-lib";
const require = createRequire(import.meta.url);
const admin = require("../functions/node_modules/firebase-admin");
if (admin.apps.length === 0) admin.initializeApp({ projectId: PROJECT });
const db = admin.firestore();
const { Timestamp } = admin.firestore;
const ENV = { FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST };
const reminderLib = require(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", LIB, "promiseReminder.js"));

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const VERIFIED = async () => ({ verified: true, reason: "res01_dispatcher_deployed" });
const OLD = async () => ({ verified: false, reason: "queue_retry_config_is_not_res01" });

async function run(args, deps) {
  const original = console.log;
  console.log = () => {};
  try {
    return await main(["--project", PROJECT, "--lib", LIB, ...args], ENV, deps);
  } finally {
    console.log = original;
  }
}
const recorder = () => {
  const calls = [];
  const enqueue = async (payload, options) => { calls.push({ payload, options }); };
  return { calls, enqueue };
};
const promise = (roomId, promiseId) => db.collection("chat_rooms").doc(roomId).collection("promises").doc(promiseId);
const dump = async () => {
  const out = {};
  for (const doc of (await db.collectionGroup("promises").get()).docs) out[doc.ref.path] = JSON.stringify(doc.data());
  return out;
};

let now;
let room;
async function seed() {
  now = Date.now();
  room = `room_prb_${now.toString(36)}`;
  const base = (dateTimeMs, extra = {}) => ({ status: "confirmed", dateTime: Timestamp.fromMillis(dateTimeMs), place: "somewhere", ...extra });
  await db.collection("chat_rooms").doc(room).set({ participantIds: ["u1", "u2"] });
  await promise(room, "near").set(base(now + 3 * DAY));
  await promise(room, "far").set(base(now + 45 * DAY));
  await promise(room, "healthy").set(base(now + 5 * DAY, {
    exactReminderTaskToken: "live-token", exactReminderScheduledForMs: now + 5 * DAY - HOUR, exactReminderHop: 0,
  }));
  await promise(room, "sent").set(base(now + 2 * DAY, { oneHourReminderSentAt: Timestamp.fromMillis(now - HOUR) }));
  await promise(room, "cancelled").set({ ...base(now + 4 * DAY), status: "cancelled" });
  await promise(room, "requested").set({ ...base(now + 4 * DAY), status: "requested" });
  await promise(room, "past").set(base(now - DAY));
  await promise(room, "soon").set(base(now + HOUR + MIN_LEAD_MS / 2));
  await promise(room, "broken").set({ status: "confirmed", dateTime: "not a date" });
  // A `promises` subcollection that is not a chat-room promise.
  await db.collection("somethingElse").doc(room).collection("promises").doc("x").set(base(now + 3 * DAY));
}

beforeEach(async () => {
  for (const doc of (await db.collectionGroup("promises").get()).docs) await doc.ref.delete();
  await seed();
});

test("arguments and guards: dry run by default, allowlist, production needs the explicit flag", () => {
  assert.equal(parseArgs(["--project", "p"]).apply, false);
  assert.throws(() => parseArgs(["--project", "p", "--everything"]), /Unknown argument/);
  assert.throws(() => assertRunnable(parseArgs(["--project", "other-project"]), {}), /allowlist/);
  assert.throws(() => assertRunnable(parseArgs(["--project", "seolleyeon-final", "--apply"]), {}), /--allow-production/);
  assert.throws(() => assertRunnable(parseArgs(["--project", PROJECT, "--apply"]), {}), /only be written through the emulator/);
  assert.doesNotThrow(() => assertRunnable(parseArgs(["--project", "seolleyeon-final"]), {}));
});

test("the deployed-dispatcher check: the pre-RES-01 deployment is refused, the RES-01 one accepted", () => {
  const res01Queue = { retryConfig: { maxAttempts: 8, maxDoublings: 6, minBackoff: "30s", maxBackoff: "1800s" } };
  const fresh = { updateTime: "2026-12-10T03:00:00.000Z" };
  // What production answers today (read-only inventory of 2026-12-04).
  const today = evaluateDeployment({
    queue: { retryConfig: { maxAttempts: 3, maxDoublings: 16, minBackoff: "30s", maxBackoff: "3600s" } },
    dispatcher: { updateTime: "2026-11-10T00:00:00Z" },
    trigger: { updateTime: "2026-08-18T00:00:00Z" },
  });
  assert.deepEqual([today.verified, today.reason], [false, "queue_retry_config_is_not_res01"]);
  assert.deepEqual(evaluateDeployment({ queue: res01Queue, dispatcher: fresh, trigger: fresh }).verified, true);
  assert.equal(evaluateDeployment({ queue: res01Queue, dispatcher: { updateTime: "2026-11-10T00:00:00Z" }, trigger: fresh }).reason, "dispatcher_older_than_res01");
  assert.equal(evaluateDeployment({ queue: res01Queue, dispatcher: fresh, trigger: { updateTime: "2026-08-18T00:00:00Z" } }).reason, "trigger_older_than_res01");
  assert.equal(evaluateDeployment({ queue: {}, dispatcher: {}, trigger: {} }).verified, false);
  assert.equal(evaluateDeployment({ queue: res01Queue, dispatcher: {}, trigger: fresh }).verified, false);
});

test("a dry run reports the candidates, enqueues nothing and writes nothing — also when the dispatcher is the old one", async () => {
  const before = await dump();
  const { calls, enqueue } = recorder();
  const report = await run([], { probeDeployment: OLD, enqueue });
  assert.equal(report.mode, "dry-run");
  assert.deepEqual(report.dispatcher, { verified: false, reason: "queue_retry_config_is_not_res01" });
  assert.deepEqual(
    [report.scanned, report.candidates, report.byPlan, report.wouldEnqueue, report.enqueued, report.stored],
    [10, 2, { final: 1, hop: 1 }, 2, 0, 0]
  );
  assert.deepEqual(
    [report.notConfirmed, report.alreadySent, report.alreadyScheduled, report.past, report.tooClose, report.invalidDateTime, report.notPromiseOfAChatRoom],
    [2, 1, 1, 1, 1, 1, 1]
  );
  assert.equal(calls.length, 0);
  assert.deepEqual(await dump(), before);
  // Counts only: no room id, promise id or place in the output.
  assert.doesNotMatch(JSON.stringify(report), new RegExp(`${room}|somewhere|live-token`));
});

test("apply refuses while the deployed dispatcher is not verified (old deployment, and no deployment at all)", async () => {
  const before = await dump();
  const { calls, enqueue } = recorder();
  await assert.rejects(run(["--apply"], { probeDeployment: OLD, enqueue }), /refusing to enqueue.*queue_retry_config_is_not_res01/);
  // The default probe on the emulator: there is no deployed dispatcher to verify.
  await assert.rejects(run(["--apply"], { enqueue }), /refusing to enqueue.*emulator_has_no_deployed_dispatcher/);
  assert.equal(calls.length, 0);
  assert.deepEqual(await dump(), before);
});

test("apply enqueues exactly the candidates through the hop plan, stores their token, touches nothing else; a second run finds nothing", async () => {
  const before = await dump();
  const { calls, enqueue } = recorder();
  const report = await run(["--apply"], { probeDeployment: VERIFIED, enqueue });
  assert.deepEqual([report.candidates, report.enqueued, report.stored, report.changedMeanwhile, report.failed], [2, 2, 2, 0, 0]);
  assert.equal(calls.length, 2);

  const byPromise = Object.fromEntries(calls.map((call) => [call.payload.promiseId, call]));
  assert.deepEqual(Object.keys(byPromise).sort(), ["far", "near"]);
  for (const [promiseId, call] of Object.entries(byPromise)) {
    const stored = (await promise(room, promiseId).get()).data();
    const scheduledForMs = stored.dateTime.toMillis() - HOUR;
    assert.deepEqual(call.payload, { roomId: room, promiseId, taskToken: stored.exactReminderTaskToken, scheduledForMs, hop: 0 });
    assert.equal(call.options.taskId, reminderLib.buildPromiseReminderTaskId({ roomId: room, promiseId, taskToken: stored.exactReminderTaskToken, hop: 0 }));
    assert.deepEqual([stored.exactReminderScheduledForMs, stored.exactReminderHop, stored.status], [scheduledForMs, 0, "confirmed"]);
    assert.match(stored.exactReminderTaskToken, /^[0-9a-f]{32}$/);
    assert.ok(call.options.delaySeconds <= reminderLib.PROMISE_REMINDER_MAX_HOP_MS / 1000, "never beyond one hop");
  }
  // 3 days away: one final task at the reminder time. 45 days away: a 29-day hop.
  assert.ok(Math.abs(byPromise.near.options.delaySeconds - (3 * DAY - HOUR) / 1000) < 120);
  assert.equal(byPromise.far.options.delaySeconds, reminderLib.PROMISE_REMINDER_MAX_HOP_MS / 1000);

  // Nothing else changed: the healthy promise keeps its live token, the rest is byte-identical.
  const after = await dump();
  for (const [docPath, json] of Object.entries(before)) {
    if (docPath.endsWith("/near") || docPath.endsWith("/far")) continue;
    assert.equal(after[docPath], json, docPath);
  }
  assert.equal((await promise(room, "healthy").get()).get("exactReminderTaskToken"), "live-token");

  // The dispatcher accepts the backfilled chain: at the hop's run time it
  // schedules the next task instead of sending 29 days early.
  const far = (await promise(room, "far").get()).data();
  const next = recorder();
  const hopResult = await reminderLib.runPromiseReminderTask({
    firestore: db, payload: byPromise.far.payload, nowMs: far.exactReminderNextRunAtMs, enqueue: next.enqueue,
  });
  assert.equal(hopResult.action, "hop_scheduled");
  assert.equal(next.calls[0].payload.hop, 1);
  assert.equal((await promise(room, "far").get()).get("oneHourReminderSentAt"), undefined);

  const second = recorder();
  const again = await run(["--apply"], { probeDeployment: VERIFIED, enqueue: second.enqueue });
  assert.deepEqual([again.candidates, again.enqueued, again.stored, again.alreadyScheduled], [0, 0, 0, 3]);
  assert.equal(second.calls.length, 0);
});

test("per-promise re-check: a promise that got a reminder (or was cancelled) between the scan and the write is not overwritten; a failed enqueue stores nothing", async () => {
  const racing = async (payload) => {
    // The write trigger scheduled it / the user cancelled it meanwhile.
    if (payload.promiseId === "near") await promise(room, "near").update({ exactReminderTaskToken: "trigger-token", exactReminderScheduledForMs: payload.scheduledForMs });
    if (payload.promiseId === "far") await promise(room, "far").update({ status: "cancelled" });
  };
  const raced = await run(["--apply"], { probeDeployment: VERIFIED, enqueue: racing });
  assert.deepEqual([raced.candidates, raced.enqueued, raced.stored, raced.changedMeanwhile], [2, 2, 0, 2]);
  assert.equal((await promise(room, "near").get()).get("exactReminderTaskToken"), "trigger-token");
  assert.equal((await promise(room, "far").get()).get("exactReminderTaskToken"), undefined);

  await seed();
  const before = await dump();
  const failing = async () => { throw new Error("queue unavailable"); };
  const failed = await run(["--apply"], { probeDeployment: VERIFIED, enqueue: failing });
  assert.deepEqual([failed.candidates, failed.enqueued, failed.stored, failed.failed], [2, 0, 0, 2]);
  assert.deepEqual(await dump(), before);
  process.exitCode = 0;
});
