/**
 * RES-01 unit pins (no Firestore): the hop plan of the promise reminder.
 *
 * The state machine itself (re-read per hop, changed / cancelled / deleted
 * promise, duplicate delivery, enqueue failure) runs against the emulator in
 * promiseReminder.emulator-test.ts.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  buildPromiseReminderTaskId,
  buildReminderScheduledForMs,
  CLOUD_TASKS_MAX_SCHEDULE_AHEAD_MS,
  planPromiseReminderTask,
  PROMISE_REMINDER_EARLY_TOLERANCE_MS,
  PROMISE_REMINDER_MAX_HOP_MS,
} from "./promiseReminder";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 10, 23, 3, 0, 0);

const indexSource = readFileSync(join(__dirname, "..", "src", "index.ts"), "utf8").replace(
  /\r\n/g,
  "\n"
);

function sourceBetween(startMarker: string, endMarker: string): string {
  const start = indexSource.indexOf(startMarker);
  assert.notEqual(start, -1, `${startMarker} must exist`);
  const end = indexSource.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `could not delimit ${startMarker}`);
  return indexSource.slice(start, end);
}

/** The delay the trigger asked Cloud Tasks for before RES-01. */
function legacyDelaySeconds(nowMs: number, scheduledForMs: number): number {
  return Math.max(0, Math.floor((scheduledForMs - nowMs) / 1000));
}

/** Follows the plan as the queue handler does: every task re-plans at its run time. */
function walkChain(startMs: number, scheduledForMs: number) {
  const delays: number[] = [];
  let now = startMs;
  for (let guard = 0; guard < 50; guard += 1) {
    const plan = planPromiseReminderTask({ nowMs: now, scheduledForMs });
    delays.push(plan.delaySeconds);
    now += plan.delaySeconds * 1000;
    if (plan.kind === "final") return { delays, finalAtMs: now };
  }
  throw new Error("chain did not terminate");
}

test("BUG (old delay): a 60-day promise asks Cloud Tasks for more than its 30-day horizon", () => {
  const scheduledForMs = buildReminderScheduledForMs(NOW + 60 * DAY);
  assert.ok(
    legacyDelaySeconds(NOW, scheduledForMs) * 1000 > CLOUD_TASKS_MAX_SCHEDULE_AHEAD_MS,
    "the old computation is past the horizon, so the enqueue was refused"
  );
  // A 30-day promise still fitted (30 d - 1 h), which is why this went unseen.
  assert.ok(
    legacyDelaySeconds(NOW, buildReminderScheduledForMs(NOW + 30 * DAY)) * 1000 <
      CLOUD_TASKS_MAX_SCHEDULE_AHEAD_MS
  );
});

test("the hop length keeps a margin below the Cloud Tasks horizon", () => {
  assert.equal(PROMISE_REMINDER_MAX_HOP_MS, 29 * DAY);
  assert.ok(CLOUD_TASKS_MAX_SCHEDULE_AHEAD_MS - PROMISE_REMINDER_MAX_HOP_MS >= DAY);
  // The "is this the final task" tolerance must be far below one hop,
  // otherwise an intermediate hop could be taken for the final one.
  assert.ok(PROMISE_REMINDER_EARLY_TOLERANCE_MS < HOUR);
});

test("a reminder at most 29 days away is one final task at the reminder time", () => {
  for (const aheadMs of [HOUR + 60_000, 2 * HOUR, 7 * DAY, 29 * DAY, 29 * DAY + HOUR]) {
    const scheduledForMs = buildReminderScheduledForMs(NOW + aheadMs);
    const plan = planPromiseReminderTask({ nowMs: NOW, scheduledForMs });
    assert.equal(plan.kind, "final", `ahead ${aheadMs}`);
    assert.equal(plan.runAtMs, scheduledForMs);
    assert.equal(plan.delaySeconds, Math.floor((scheduledForMs - NOW) / 1000));
  }
});

test("a reminder further away starts with a 29-day hop", () => {
  for (const days of [30, 31, 60, 180]) {
    const scheduledForMs = buildReminderScheduledForMs(NOW + days * DAY);
    const plan = planPromiseReminderTask({ nowMs: NOW, scheduledForMs });
    assert.equal(plan.kind, "hop", `${days} days`);
    assert.equal(plan.delaySeconds * 1000, PROMISE_REMINDER_MAX_HOP_MS);
    assert.equal(plan.runAtMs, NOW + PROMISE_REMINDER_MAX_HOP_MS);
  }
});

test("every chain up to the 180-day picker range stays inside the horizon and ends on time", () => {
  const expectedTasks: Record<number, number> = { 1: 1, 29: 1, 30: 2, 60: 3, 180: 7 };
  for (let days = 1; days <= 181; days += 1) {
    const scheduledForMs = buildReminderScheduledForMs(NOW + days * DAY);
    if (scheduledForMs <= NOW) continue;
    const chain = walkChain(NOW, scheduledForMs);
    for (const delay of chain.delays) {
      assert.ok(delay * 1000 <= PROMISE_REMINDER_MAX_HOP_MS, `${days} days: delay ${delay}`);
    }
    assert.equal(chain.finalAtMs, scheduledForMs, `${days} days: final task time`);
    assert.equal(chain.delays.length, Math.ceil((scheduledForMs - NOW) / PROMISE_REMINDER_MAX_HOP_MS));
    if (expectedTasks[days] && days > 1) {
      assert.equal(chain.delays.length, expectedTasks[days], `${days} days: task count`);
    }
  }
});

test("a late plan never yields a negative delay", () => {
  const plan = planPromiseReminderTask({ nowMs: NOW, scheduledForMs: NOW - 5_000 });
  assert.equal(plan.kind, "final");
  assert.equal(plan.delaySeconds, 0);
});

test("task ids are deterministic per (room, promise, generation, hop) and Cloud Tasks safe", () => {
  const base = { roomId: "room/1", promiseId: "p 1", taskToken: "tok", hop: 1 };
  const id = buildPromiseReminderTaskId(base);
  assert.equal(id, buildPromiseReminderTaskId({ ...base }));
  assert.match(id, /^[A-Za-z0-9_-]{1,500}$/);
  const others = [
    buildPromiseReminderTaskId({ ...base, hop: 2 }),
    buildPromiseReminderTaskId({ ...base, taskToken: "tok2" }),
    buildPromiseReminderTaskId({ ...base, promiseId: "p 2" }),
    buildPromiseReminderTaskId({ ...base, roomId: "room/2" }),
  ];
  assert.equal(new Set([id, ...others]).size, 5);
});

test("index.ts wires the trigger and the queue handler to the hop model", () => {
  const trigger = sourceBetween(
    "export const schedulePromiseReminderTask = onDocumentWritten(",
    "\nconst enqueuePromiseReminderTask"
  );
  assert.match(trigger, /schedulePromiseReminderForWrite\(/);
  assert.match(trigger, /enqueue: enqueuePromiseReminderTask/);
  // The unbounded delay is gone from the trigger.
  assert.doesNotMatch(trigger, /scheduleDelaySeconds/);

  const adapter = sourceBetween(
    "\nconst enqueuePromiseReminderTask",
    "export const dispatchPromiseReminder = onTaskDispatched("
  );
  assert.match(adapter, /scheduleDelaySeconds: options\.delaySeconds/);
  assert.match(adapter, /id: options\.taskId/);
  assert.match(adapter, /functions\/task-already-exists/);

  const handler = sourceBetween(
    "export const dispatchPromiseReminder = onTaskDispatched(",
    "\n// 11) (removed)"
  );
  assert.match(handler, /await runPromiseReminderTask\(/);
  // A failed re-enqueue must reach Cloud Tasks as a failure: no catch here.
  assert.doesNotMatch(handler, /catch\s*\(/);
  assert.match(handler, /maxAttempts: 8/);
  // The push still goes only to what the transaction returned.
  assert.match(handler, /await sendPushToUsers\(result\.participantIds,/);
});

test("AUD-25: the no-op 15-minute reminder schedule is no longer exported", () => {
  assert.doesNotMatch(indexSource, /export const sendUpcomingPromiseReminderPushes\b/);
  assert.doesNotMatch(indexSource, /exact task queue is active/);
});
