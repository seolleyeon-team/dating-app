/**
 * RES-01 — promise reminders beyond Cloud Tasks' 30-day horizon (emulator
 * only, never production).
 *
 * The promise state lives in the Firestore emulator. Time and the queue are
 * simulated: `FakeQueue` stands in for Cloud Tasks behind the module's
 * enqueue seam (it refuses a schedule time more than 30 days ahead and
 * de-duplicates by task id, as Cloud Tasks does) and `drain` executes the
 * tasks in due order with a fake clock, redelivering a task whose handler
 * rejected. The write trigger is simulated by `settleTrigger`, which calls
 * the trigger body for a (before, after) pair exactly as index.ts does.
 *
 * Run (repo root, JDK 21):
 *   firebase emulators:exec --only firestore --project demo-sched2 \
 *     "node --test functions/.audit-lib-sched2/promiseReminder.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp, type DocumentReference } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
initializeApp({ projectId: process.env.GCLOUD_PROJECT ?? "demo-sched2" });

import {
  buildReminderScheduledForMs,
  CLOUD_TASKS_MAX_SCHEDULE_AHEAD_MS,
  PROMISE_REMINDER_MAX_HOP_MS,
  runPromiseReminderTask,
  schedulePromiseReminderForWrite,
  type PromiseReminderEnqueue,
  type PromiseReminderTaskPayload,
  type PromiseReminderTaskResult,
} from "./promiseReminder";

const db = getFirestore();
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 10, 23, 3, 0, 0);

let seq = 0;
const fresh = (p: string) => `${p}_prem_${Date.now().toString(36)}_${++seq}`;

type QueuedTask = {
  id: string;
  payload: PromiseReminderTaskPayload;
  runAtMs: number;
  done: boolean;
  attempts: number;
};

class Sim {
  now = T0;
  tasks: QueuedTask[] = [];
  enqueueCalls = 0;
  /** Number of upcoming enqueue calls that fail (transient outage). */
  failEnqueues = 0;
  maxDelayMs = 0;
  results: Array<{ atMs: number; payload: PromiseReminderTaskPayload; result: PromiseReminderTaskResult }> = [];
  rejections = 0;

  enqueue: PromiseReminderEnqueue = async (payload, options) => {
    this.enqueueCalls += 1;
    if (this.failEnqueues > 0) {
      this.failEnqueues -= 1;
      throw new Error("UNAVAILABLE: simulated Cloud Tasks outage");
    }
    const delayMs = options.delaySeconds * 1000;
    if (delayMs > CLOUD_TASKS_MAX_SCHEDULE_AHEAD_MS) {
      throw new Error("INVALID_ARGUMENT: schedule time is more than 30 days ahead");
    }
    this.maxDelayMs = Math.max(this.maxDelayMs, delayMs);
    if (this.tasks.some((task) => task.id === options.taskId)) return; // already exists
    this.tasks.push({
      id: options.taskId,
      payload: { ...payload },
      runAtMs: this.now + delayMs,
      done: false,
      attempts: 0,
    });
  };

  pending(): QueuedTask[] {
    return this.tasks.filter((task) => !task.done).sort((a, b) => a.runAtMs - b.runAtMs);
  }

  sends() {
    return this.results.filter((entry) => entry.result.action === "send");
  }

  /** Delivers one task now, as Cloud Tasks would. Rejections propagate. */
  async deliver(payload: PromiseReminderTaskPayload): Promise<PromiseReminderTaskResult> {
    const result = await runPromiseReminderTask({
      firestore: db,
      payload,
      nowMs: this.now,
      enqueue: this.enqueue,
    });
    this.results.push({ atMs: this.now, payload, result });
    return result;
  }

  /**
   * Runs every queued task in due order, moving the clock to each task's run
   * time. A rejected handler is redelivered 30 s later (at most 8 attempts,
   * the queue's retryConfig). After each task the write trigger is settled
   * for whatever the handler wrote to the promise.
   */
  async drain(promiseRef: DocumentReference, options: { lateByMs?: number } = {}) {
    for (let guard = 0; guard < 200; guard += 1) {
      const task = this.pending()[0];
      if (!task) return;
      this.now = Math.max(this.now, task.runAtMs + (options.lateByMs ?? 0));
      const before = (await promiseRef.get()).data() ?? null;
      task.attempts += 1;
      try {
        await this.deliver(task.payload);
        task.done = true;
      } catch {
        this.rejections += 1;
        if (task.attempts >= 8) task.done = true;
        else task.runAtMs = this.now + 30_000;
      }
      await this.settleTrigger(promiseRef, before);
    }
    throw new Error("queue did not drain");
  }

  /**
   * Stand-in for the Firestore write trigger: runs the trigger body for the
   * write (before -> current) and again for the trigger's own write, until it
   * has nothing to do. Returns how many chains it started.
   */
  async settleTrigger(
    promiseRef: DocumentReference,
    beforeData: Record<string, unknown> | null,
    tokenPrefix = "tok"
  ): Promise<number> {
    let before = beforeData;
    let started = 0;
    for (let round = 0; round < 4; round += 1) {
      const afterSnap = await promiseRef.get();
      const after = afterSnap.exists ? (afterSnap.data() ?? {}) : null;
      if (!after) return started;
      const result = await schedulePromiseReminderForWrite({
        promiseRef,
        roomId: promiseRef.parent.parent!.id,
        promiseId: promiseRef.id,
        beforeData: before,
        afterData: after,
        nowMs: this.now,
        enqueue: this.enqueue,
        newTaskToken: () => fresh(tokenPrefix),
        sleep: async () => {},
      });
      if (!result.scheduled) return started;
      started += 1;
      before = after;
    }
    throw new Error("the trigger keeps re-scheduling its own write");
  }
}

async function seedPromise(
  sim: Sim,
  aheadMs: number,
  extra: Record<string, unknown> = {}
): Promise<{ ref: DocumentReference; roomId: string; promiseId: string; dateTimeMs: number }> {
  const roomId = fresh("room");
  const promiseId = fresh("promise");
  const roomRef = db.collection("chat_rooms").doc(roomId);
  await roomRef.set({
    participantIds: ["uid_a", "uid_b"],
    activePromise: { promiseId, status: "confirmed" },
  });
  const ref = roomRef.collection("promises").doc(promiseId);
  const dateTimeMs = sim.now + aheadMs;
  await ref.set({
    promiseId,
    status: "confirmed",
    dateTime: Timestamp.fromMillis(dateTimeMs),
    place: "정문 앞",
    participantIds: ["uid_a", "uid_b", "uid_outsider"],
    ...extra,
  });
  return { ref, roomId, promiseId, dateTimeMs };
}

/** A client/server write to the promise followed by the trigger it fires. */
async function writePromise(
  sim: Sim,
  ref: DocumentReference,
  patch: Record<string, unknown>
): Promise<number> {
  const before = (await ref.get()).data() ?? null;
  await ref.set(patch, { merge: true });
  return sim.settleTrigger(ref, before);
}

async function assertSentOnce(sim: Sim, ref: DocumentReference, expectedAtMs: number) {
  const sends = sim.sends();
  assert.equal(sends.length, 1, "exactly one final reminder");
  assert.equal(sends[0].atMs, expectedAtMs, "sent at the reminder time");
  const result = sends[0].result;
  assert.equal(result.action, "send");
  if (result.action === "send") {
    // Recipients are narrowed to the server-owned room participants.
    assert.deepEqual([...result.participantIds].sort(), ["uid_a", "uid_b"]);
    assert.equal(result.place, "정문 앞");
  }
  const snap = await ref.get();
  assert.ok(snap.get("oneHourReminderSentAt") instanceof Timestamp);
  assert.ok((await ref.parent.parent!.get()).get("activePromise.oneHourReminderSentAt"));
}

test("BUG REPRODUCED: with the old delay a 60-day promise is refused and stores no token", async () => {
  const sim = new Sim();
  const { ref, roomId, promiseId, dateTimeMs } = await seedPromise(sim, 60 * DAY);
  const scheduledForMs = buildReminderScheduledForMs(dateTimeMs);
  // Exactly what the trigger did before RES-01: enqueue with the whole
  // remaining time, and write the token only after the enqueue resolved.
  const legacyDelaySeconds = Math.max(0, Math.floor((scheduledForMs - sim.now) / 1000));
  await assert.rejects(
    sim.enqueue(
      { roomId, promiseId, taskToken: "legacy", scheduledForMs },
      { delaySeconds: legacyDelaySeconds, taskId: "legacy" }
    ),
    /more than 30 days ahead/
  );
  assert.equal(sim.tasks.length, 0, "no task exists");
  assert.equal((await ref.get()).get("exactReminderTaskToken"), undefined, "and no token: no reminder at all");
});

test("a promise exactly 1 h away is too late to remind; 1 h 10 min away gets one task", async () => {
  const sim = new Sim();
  const late = await seedPromise(sim, HOUR);
  assert.equal(await sim.settleTrigger(late.ref, null), 0);
  assert.equal(sim.tasks.length, 0);

  const soon = await seedPromise(sim, HOUR + 10 * 60_000);
  assert.equal(await sim.settleTrigger(soon.ref, null), 1);
  assert.equal(sim.tasks.length, 1);
  assert.equal(sim.tasks[0].payload.hop, 0);
  await sim.drain(soon.ref);
  await assertSentOnce(sim, soon.ref, buildReminderScheduledForMs(soon.dateTimeMs));
});

for (const [days, expectedTasks] of [
  [29, 1],
  [30, 2],
  [60, 3],
  [180, 7],
] as const) {
  test(`${days}-day promise: ${expectedTasks} task(s), every hop re-reads, one reminder on time`, async () => {
    const sim = new Sim();
    const { ref, dateTimeMs } = await seedPromise(sim, days * DAY);
    assert.equal(await sim.settleTrigger(ref, null), 1, "one chain started");
    const token = (await ref.get()).get("exactReminderTaskToken");
    assert.equal((await ref.get()).get("exactReminderHop"), 0);

    await sim.drain(ref);

    assert.equal(sim.tasks.length, expectedTasks);
    assert.equal(sim.rejections, 0);
    assert.ok(sim.maxDelayMs <= PROMISE_REMINDER_MAX_HOP_MS, "no delay above 29 days");
    // One chain: consecutive hop indexes, all of the same generation.
    assert.deepEqual(
      sim.tasks.map((task) => task.payload.hop),
      Array.from({ length: expectedTasks }, (_, i) => i)
    );
    assert.ok(sim.tasks.every((task) => task.payload.taskToken === token));
    assert.equal(
      sim.results.filter((entry) => entry.result.action === "hop_scheduled").length,
      expectedTasks - 1
    );
    await assertSentOnce(sim, ref, buildReminderScheduledForMs(dateTimeMs));
    assert.equal((await ref.get()).get("exactReminderHop"), expectedTasks - 1);
  });
}

test("time moved later mid-chain: the old chain is dropped, one reminder at the new time", async () => {
  const sim = new Sim();
  const { ref } = await seedPromise(sim, 60 * DAY);
  await sim.settleTrigger(ref, null);
  const oldToken = (await ref.get()).get("exactReminderTaskToken");

  // First hop runs (day 29) and enqueues the second.
  const first = sim.pending()[0];
  sim.now = first.runAtMs;
  await sim.deliver(first.payload);
  first.done = true;
  assert.equal(sim.pending().length, 1);

  // Day 29: the promise moves to day 150.
  const newDateTimeMs = T0 + 150 * DAY;
  assert.equal(
    await writePromise(sim, ref, { dateTime: Timestamp.fromMillis(newDateTimeMs) }),
    1,
    "the trigger starts a new generation"
  );
  const newToken = (await ref.get()).get("exactReminderTaskToken");
  assert.notEqual(newToken, oldToken);

  await sim.drain(ref);

  const oldChainLater = sim.results.filter(
    (entry) => entry.payload.taskToken === oldToken && entry.atMs > first.runAtMs
  );
  assert.ok(oldChainLater.length >= 1, "the old chain's pending task did run");
  for (const entry of oldChainLater) {
    assert.deepEqual(entry.result, { action: "skipped", reason: "stale_generation" });
  }
  // The stale task scheduled nothing: every later task is of the new generation.
  assert.equal(sim.tasks.filter((task) => task.payload.taskToken === oldToken).length, 2);
  await assertSentOnce(sim, ref, buildReminderScheduledForMs(newDateTimeMs));
});

test("time moved earlier mid-chain: one reminder at the new, earlier time", async () => {
  const sim = new Sim();
  const { ref } = await seedPromise(sim, 180 * DAY);
  await sim.settleTrigger(ref, null);
  const first = sim.pending()[0];
  sim.now = first.runAtMs;
  await sim.deliver(first.payload);
  first.done = true;

  const newDateTimeMs = T0 + 40 * DAY;
  await writePromise(sim, ref, { dateTime: Timestamp.fromMillis(newDateTimeMs) });
  await sim.drain(ref);
  await assertSentOnce(sim, ref, buildReminderScheduledForMs(newDateTimeMs));
});

test("time changed while the trigger could not enqueue: the next hop hands the promise back to the trigger", async () => {
  const sim = new Sim();
  const { ref } = await seedPromise(sim, 60 * DAY);
  await sim.settleTrigger(ref, null);
  const oldToken = (await ref.get()).get("exactReminderTaskToken");

  // The promise moves to day 90 but every enqueue attempt of the trigger fails.
  const newDateTimeMs = T0 + 90 * DAY;
  sim.failEnqueues = 3;
  await assert.rejects(writePromise(sim, ref, { dateTime: Timestamp.fromMillis(newDateTimeMs) }));
  assert.equal(sim.failEnqueues, 0, "the trigger tried three times");
  assert.equal((await ref.get()).get("exactReminderTaskToken"), oldToken, "state still names the old chain");

  // The old chain's hop sees the changed time, releases the token, and the
  // trigger (fired by that release) starts a chain for the new time.
  await sim.drain(ref);
  const released = sim.results.find(
    (entry) => entry.result.action === "skipped" && entry.result.reason === "schedule_changed"
  );
  assert.ok(released, "the hop detected the changed time");
  assert.notEqual((await ref.get()).get("exactReminderTaskToken"), oldToken);
  await assertSentOnce(sim, ref, buildReminderScheduledForMs(newDateTimeMs));
});

test("cancelled mid-chain: nothing is sent or scheduled; re-confirming starts a new chain", async () => {
  const sim = new Sim();
  const { ref, dateTimeMs } = await seedPromise(sim, 90 * DAY);
  await sim.settleTrigger(ref, null);
  assert.equal(await writePromise(sim, ref, { status: "cancelled" }), 0);

  await sim.drain(ref);
  assert.equal(sim.tasks.length, 1, "the hop scheduled no successor");
  assert.deepEqual(sim.results.map((entry) => entry.result), [
    { action: "skipped", reason: "not_confirmed" },
  ]);
  assert.equal(sim.sends().length, 0);
  const snap = await ref.get();
  assert.equal(snap.get("exactReminderTaskToken"), undefined, "no reminder is claimed");
  assert.equal(snap.get("oneHourReminderSentAt"), undefined);

  // Day 29: confirmed again with the same time -> a fresh chain, one reminder.
  assert.equal(await writePromise(sim, ref, { status: "confirmed" }), 1);
  await sim.drain(ref);
  await assertSentOnce(sim, ref, buildReminderScheduledForMs(dateTimeMs));
});

test("deleted mid-chain: nothing is sent, nothing is scheduled, nothing is recreated", async () => {
  const sim = new Sim();
  const { ref } = await seedPromise(sim, 90 * DAY);
  await sim.settleTrigger(ref, null);
  await ref.delete();

  await sim.drain(ref);
  assert.equal(sim.tasks.length, 1);
  assert.deepEqual(sim.results.map((entry) => entry.result), [
    { action: "skipped", reason: "promise_missing" },
  ]);
  assert.equal((await ref.get()).exists, false, "the handler did not recreate the document");
});

test("duplicate and concurrent delivery of a hop creates one successor, never a second chain", async () => {
  const sim = new Sim();
  const { ref, dateTimeMs } = await seedPromise(sim, 60 * DAY);
  await sim.settleTrigger(ref, null);
  const first = sim.pending()[0];
  sim.now = first.runAtMs;

  // Three concurrent deliveries of hop 0, then a late fourth.
  const concurrent = await Promise.all([
    sim.deliver(first.payload),
    sim.deliver(first.payload),
    sim.deliver(first.payload),
  ]);
  first.done = true;
  assert.ok(concurrent.every((result) => result.action === "hop_scheduled"));
  assert.equal(sim.tasks.length, 2, "one successor task");
  assert.equal((await ref.get()).get("exactReminderHop"), 1);

  const enqueuesBefore = sim.enqueueCalls;
  sim.now += 5 * 60_000;
  assert.deepEqual(await sim.deliver(first.payload), { action: "skipped", reason: "stale_hop" });
  assert.equal(sim.enqueueCalls, enqueuesBefore, "a stale hop does not even try to enqueue");

  await sim.drain(ref);
  assert.equal(sim.tasks.length, 3);
  await assertSentOnce(sim, ref, buildReminderScheduledForMs(dateTimeMs));
});

test("the final task delivered twice at once sends once", async () => {
  const sim = new Sim();
  const { ref, dateTimeMs } = await seedPromise(sim, 3 * DAY);
  await sim.settleTrigger(ref, null);
  const task = sim.pending()[0];
  sim.now = task.runAtMs;
  const results = await Promise.all([sim.deliver(task.payload), sim.deliver(task.payload)]);
  task.done = true;
  assert.equal(results.filter((result) => result.action === "send").length, 1);
  assert.deepEqual(
    results.find((result) => result.action !== "send"),
    { action: "skipped", reason: "already_sent" }
  );
  await assertSentOnce(sim, ref, buildReminderScheduledForMs(dateTimeMs));
});

test("a hop whose re-enqueue fails rejects, is redelivered and continues the same chain", async () => {
  const sim = new Sim();
  const { ref, dateTimeMs } = await seedPromise(sim, 60 * DAY);
  await sim.settleTrigger(ref, null);
  const first = sim.pending()[0];
  sim.now = first.runAtMs;

  sim.failEnqueues = 1;
  await assert.rejects(sim.deliver(first.payload), /simulated Cloud Tasks outage/);
  assert.equal(sim.tasks.length, 1, "no successor yet");
  assert.equal((await ref.get()).get("exactReminderHop"), 0, "state did not advance past a task that does not exist");

  // Two failed redeliveries followed by a good one, driven by the queue.
  sim.failEnqueues = 2;
  await sim.drain(ref);
  assert.equal(sim.rejections, 2);
  assert.equal(sim.tasks.length, 3, "hop 0, hop 1, final");
  await assertSentOnce(sim, ref, buildReminderScheduledForMs(dateTimeMs));
});

test("the trigger retries a failing enqueue; if it gives up nothing is stored and a later write schedules", async () => {
  const sim = new Sim();
  const { ref, dateTimeMs } = await seedPromise(sim, 45 * DAY);

  sim.failEnqueues = 2;
  assert.equal(await sim.settleTrigger(ref, null), 1, "third attempt succeeded");
  assert.equal(sim.tasks.length, 1);

  const other = await seedPromise(sim, 45 * DAY);
  sim.failEnqueues = 3;
  await assert.rejects(sim.settleTrigger(other.ref, null));
  assert.equal((await other.ref.get()).get("exactReminderTaskToken"), undefined);
  assert.equal(await writePromise(sim, other.ref, { place: "정문 앞" }), 1, "the next write schedules");

  await sim.drain(ref);
  assert.equal(
    sim.sends().filter((entry) => entry.payload.promiseId === ref.id).length,
    1
  );
  assert.equal(
    sim.sends().find((entry) => entry.payload.promiseId === ref.id)?.atMs,
    buildReminderScheduledForMs(dateTimeMs)
  );
});

test("a final task that runs late but before the meeting still sends; after the meeting time it does not", async () => {
  const lateSim = new Sim();
  const late = await seedPromise(lateSim, 2 * DAY);
  await lateSim.settleTrigger(late.ref, null);
  await lateSim.drain(late.ref, { lateByMs: 30 * 60_000 });
  assert.equal(lateSim.sends().length, 1);
  assert.equal(lateSim.sends()[0].atMs, late.dateTimeMs - 30 * 60_000);

  const sim = new Sim();
  const { ref } = await seedPromise(sim, 2 * DAY);
  await sim.settleTrigger(ref, null);
  await sim.drain(ref, { lateByMs: HOUR });
  assert.deepEqual(sim.results.map((entry) => entry.result), [
    { action: "skipped", reason: "after_meeting_time" },
  ]);
  assert.equal((await ref.get()).get("oneHourReminderSentAt"), undefined);

  // A hop of a long chain that only runs after the meeting time: same.
  const far = new Sim();
  const farPromise = await seedPromise(far, 40 * DAY);
  await far.settleTrigger(farPromise.ref, null);
  await far.drain(farPromise.ref, { lateByMs: 12 * DAY });
  assert.equal(far.sends().length, 0);
  assert.equal(far.tasks.length, 1, "and it scheduled nothing");
});

test("a task enqueued before RES-01 (no hop field, no hop state) still sends", async () => {
  const sim = new Sim();
  const scheduledAheadMs = 5 * DAY;
  const dateTimeMs = sim.now + scheduledAheadMs;
  const scheduledForMs = buildReminderScheduledForMs(dateTimeMs);
  const { ref, roomId, promiseId } = await seedPromise(sim, scheduledAheadMs, {
    exactReminderTaskToken: "legacy_token",
    exactReminderScheduledForMs: scheduledForMs,
  });
  sim.now = scheduledForMs;
  const result = await sim.deliver({ roomId, promiseId, taskToken: "legacy_token", scheduledForMs });
  assert.equal(result.action, "send");
  await assertSentOnce(sim, ref, scheduledForMs);
});

test("a malformed payload is dropped without touching Firestore state", async () => {
  const sim = new Sim();
  for (const payload of [null, {}, { roomId: "r", promiseId: "p", taskToken: "t" }, { roomId: "r", promiseId: "p", taskToken: "", scheduledForMs: 5 }]) {
    assert.deepEqual(
      await runPromiseReminderTask({
        firestore: db,
        payload: payload as Partial<PromiseReminderTaskPayload> | null,
        nowMs: sim.now,
        enqueue: sim.enqueue,
      }),
      { action: "skipped", reason: "invalid_payload" }
    );
  }
  assert.equal(sim.enqueueCalls, 0);
});
