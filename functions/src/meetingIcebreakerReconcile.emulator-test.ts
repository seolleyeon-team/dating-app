/**
 * RES-09 — meetingIcebreakerReconcileTick scan shape (emulator only, never
 * production; synthetic data).
 *
 * The old tick read one fixed window of 200 overdue rows. Rows that never
 * change state (unparseable, `sessionId` field different from the path,
 * opted out but still active) stayed at its front and starved every valid
 * participant behind them. The paged reconcile takes those rows out of the
 * window with a recorded reason and reaches everything behind them.
 *
 * The Cloud Tasks enqueue is replaced by a recorder (reschedulePrompt's
 * seam); all Firestore state changes are the real transactions.
 *
 * These tests read the whole `promptParticipants` collection group: run them
 * in an emulator session of their own (repo root, JDK 21):
 *   firebase emulators:exec --only firestore --project demo-sched2 \
 *     "node --test functions/.audit-lib-sched2/meetingIcebreakerReconcile.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { initializeApp } from "firebase-admin/app";
import {
  getFirestore,
  Timestamp,
  type DocumentReference,
} from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
initializeApp({ projectId: process.env.GCLOUD_PROJECT ?? "demo-sched2" });

import {
  computeExpiresAtMs,
  DEFAULT_MEETING_ICEBREAKER_POLICY,
  type MeetingIcebreakerPolicy,
} from "./meetingIcebreaker/policy";
import {
  normalizeOptedOutActivePromptParticipant,
  quarantineMalformedPromptParticipant,
  reconcileOverdueMeetingIcebreakerPrompts,
} from "./meetingIcebreaker/reconcile";
import { reschedulePrompt, stopMeetingIcebreakerPrompts } from "./meetingIcebreaker/session";
import { loadPromptParticipant, readPromptParticipantDoc } from "./meetingIcebreaker/store";
import type { MeetingIcebreakerPromptTaskPayload } from "./meetingIcebreaker/tasks";
import {
  BLIND_TASTE_MEETING_TYPE,
  buildMeetingIcebreakerSessionId,
  MEETING_ICEBREAKER_COLLECTIONS,
} from "./meetingIcebreaker/types";

const db = getFirestore();
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const NOW = Date.UTC(2026, 10, 23, 12, 0, 0);
const policy: MeetingIcebreakerPolicy = { ...DEFAULT_MEETING_ICEBREAKER_POLICY };

type RowKind =
  | "valid"
  | "unparseable"
  | "mismatch"
  | "optedOutActive"
  | "expired"
  | "inactive"
  | "notYetOverdue";

type SeededRow = { ref: DocumentReference; sessionId: string; uid: string; kind: RowKind };

async function resetFixture() {
  for (;;) {
    const snap = await db
      .collectionGroup(MEETING_ICEBREAKER_COLLECTIONS.promptParticipants)
      .limit(400)
      .get();
    if (snap.empty) return;
    const batch = db.batch();
    snap.docs.forEach((doc) => batch.delete(doc.ref));
    await batch.commit();
  }
}

/**
 * Seeds rows; `overdueMinutes` is how long ago nextPromptAt was (larger =
 * further to the front of the reconcile query).
 */
async function seedRows(
  tag: string,
  groups: Array<{ kind: RowKind; count: number; overdueMinutes: number }>
): Promise<SeededRow[]> {
  const rows: SeededRow[] = [];
  const writes: Array<{ ref: DocumentReference; data: Record<string, unknown> }> = [];
  for (const group of groups) {
    for (let i = 0; i < group.count; i += 1) {
      const meetingId = `${tag}_${group.kind}_${String(i).padStart(4, "0")}`;
      const sessionId = buildMeetingIcebreakerSessionId(BLIND_TASTE_MEETING_TYPE, meetingId);
      const uid = `uid_${group.kind}_${String(i).padStart(4, "0")}`;
      const ref = db
        .collection(MEETING_ICEBREAKER_COLLECTIONS.sessions)
        .doc(sessionId)
        .collection(MEETING_ICEBREAKER_COLLECTIONS.promptParticipants)
        .doc(uid);
      // Spread the rows of a group over a minute so that the order is stable.
      const nextPromptAtMs = NOW - group.overdueMinutes * MINUTE + i * 100;
      const base: Record<string, unknown> = {
        uid,
        sessionId,
        meetingId,
        meetingType: BLIND_TASTE_MEETING_TYPE,
        isActive: true,
        optedOut: false,
        startedAt: Timestamp.fromMillis(NOW - 2 * HOUR),
        expiresAt: Timestamp.fromMillis(NOW + 4 * HOUR),
        nextPromptAt: Timestamp.fromMillis(nextPromptAtMs),
        promptSequence: 3,
        scheduleVersion: 7,
        taskToken: "stale_token",
        stopReason: null,
      };
      let data = base;
      if (group.kind === "unparseable") {
        data = { ...base };
        delete data.meetingId;
        delete data.meetingType;
      } else if (group.kind === "mismatch") {
        data = { ...base, sessionId: `${sessionId}_elsewhere` };
      } else if (group.kind === "optedOutActive") {
        data = { ...base, optedOut: true };
      } else if (group.kind === "expired") {
        data = { ...base, expiresAt: Timestamp.fromMillis(NOW - MINUTE) };
      } else if (group.kind === "inactive") {
        data = { ...base, isActive: false, nextPromptAt: null, stopReason: "meeting_completed" };
      } else if (group.kind === "notYetOverdue") {
        data = { ...base, nextPromptAt: Timestamp.fromMillis(NOW - MINUTE) };
      }
      rows.push({ ref, sessionId, uid, kind: group.kind });
      writes.push({ ref, data });
    }
  }
  for (let i = 0; i < writes.length; i += 400) {
    const batch = db.batch();
    for (const write of writes.slice(i, i + 400)) batch.set(write.ref, write.data);
    await batch.commit();
  }
  return rows;
}

function recorder() {
  const tasks: MeetingIcebreakerPromptTaskPayload[] = [];
  const enqueue = async (payload: MeetingIcebreakerPromptTaskPayload) => {
    tasks.push(payload);
  };
  const reschedule: typeof reschedulePrompt = (params) => reschedulePrompt({ ...params, enqueue });
  return { tasks, enqueue, reschedule };
}

/** The tick as it was before RES-09: one fixed window, one row at a time. */
async function legacyReconcile(
  nowMs: number,
  enqueue: (payload: MeetingIcebreakerPromptTaskPayload) => Promise<void>
): Promise<{ candidates: number; windowSize: number; rescheduled: number; expired: number }> {
  const cutoff = Timestamp.fromMillis(nowMs - policy.reconcileGraceMinutes * MINUTE);
  const snap = await db
    .collectionGroup(MEETING_ICEBREAKER_COLLECTIONS.promptParticipants)
    .where("isActive", "==", true)
    .where("nextPromptAt", "<=", cutoff)
    .orderBy("nextPromptAt", "asc")
    .limit(policy.reconcileBatchLimit)
    .get();
  const overdue: { sessionId: string; uid: string }[] = [];
  for (const doc of snap.docs) {
    const parsed = readPromptParticipantDoc(doc.id, doc.data());
    if (parsed == null || parsed.nextPromptAtMs == null) continue;
    overdue.push({ sessionId: parsed.sessionId, uid: parsed.uid });
  }
  let rescheduled = 0;
  let expired = 0;
  for (const item of overdue) {
    const participant = await loadPromptParticipant(item.sessionId, item.uid);
    if (participant == null || !participant.isActive) continue;
    const expiresAtMs =
      participant.expiresAtMs ?? computeExpiresAtMs(participant.startedAtMs ?? nowMs, policy);
    if (nowMs >= expiresAtMs) {
      await stopMeetingIcebreakerPrompts({ sessionId: item.sessionId, uid: item.uid, reason: "max_duration_reached" });
      expired += 1;
      continue;
    }
    if (await reschedulePrompt({ sessionId: item.sessionId, uid: item.uid, nextPromptAtMs: nowMs, policy, nowMs, enqueue })) {
      rescheduled += 1;
    }
  }
  return { candidates: overdue.length, windowSize: snap.size, rescheduled, expired };
}

const STUCK_GROUPS = [
  { kind: "unparseable" as const, count: 70, overdueMinutes: 300 },
  { kind: "mismatch" as const, count: 70, overdueMinutes: 280 },
  { kind: "optedOutActive" as const, count: 70, overdueMinutes: 260 },
];

test("R1 BUG REPRODUCED (old shape): 210 stuck rows in front starve a valid participant forever", async () => {
  await resetFixture();
  const rows = await seedRows("r1", [...STUCK_GROUPS, { kind: "valid", count: 5, overdueMinutes: 30 }]);
  const valid = rows.filter((row) => row.kind === "valid");
  const { tasks, enqueue } = recorder();

  for (let tick = 0; tick < 3; tick += 1) {
    const result = await legacyReconcile(NOW + tick * 5 * MINUTE, enqueue);
    assert.equal(result.windowSize, 200, "the window is full of the same stuck rows");
    assert.equal(result.rescheduled, 0);
    assert.equal(result.expired, 0);
  }
  assert.equal(tasks.length, 0);
  for (const row of valid) {
    const snap = await row.ref.get();
    assert.equal(snap.get("scheduleVersion"), 7, "the valid participant was never re-scheduled");
    assert.equal(snap.get("taskToken"), "stale_token");
  }
});

test("R2 FIX: stuck rows leave the window with a reason and the valid participants are re-scheduled", async () => {
  await resetFixture();
  const rows = await seedRows("r2", [
    ...STUCK_GROUPS,
    { kind: "valid", count: 5, overdueMinutes: 30 },
    { kind: "expired", count: 3, overdueMinutes: 20 },
    { kind: "inactive", count: 4, overdueMinutes: 20 },
    { kind: "notYetOverdue", count: 4, overdueMinutes: 1 },
  ]);
  // A `promptParticipants` subcollection that is not an icebreaker session.
  const foreign = db.collection("somethingElse").doc("x").collection("promptParticipants").doc("uid_foreign");
  await foreign.set({ isActive: true, nextPromptAt: Timestamp.fromMillis(NOW - 400 * MINUTE), marker: "keep" });

  const { tasks, reschedule } = recorder();
  const summary = await reconcileOverdueMeetingIcebreakerPrompts({ nowMs: NOW, policy, reschedule });
  assert.equal(summary.scanned, 219, "210 stuck + 5 valid + 3 expired + 1 foreign");
  assert.equal(summary.quarantined, 140);
  assert.equal(summary.optOutNormalized, 70);
  assert.equal(summary.rescheduled, 5);
  assert.equal(summary.expired, 3);
  assert.equal(summary.skipped, 1, "the foreign row");
  assert.equal(summary.failed, 0);
  assert.equal(summary.exhausted, true);
  assert.equal(summary.pages, 2);

  // Valid participants: one task each, scheduled for now, new token.
  assert.equal(tasks.length, 5);
  for (const row of rows.filter((entry) => entry.kind === "valid")) {
    const snap = await row.ref.get();
    assert.equal((snap.get("nextPromptAt") as Timestamp).toMillis(), NOW);
    assert.equal(snap.get("scheduleVersion"), 8);
    assert.equal(snap.get("isActive"), true);
    const task = tasks.find((entry) => entry.uid === row.uid);
    assert.ok(task, "a task was enqueued");
    assert.equal(task.sessionId, row.sessionId);
    assert.equal(task.taskToken, snap.get("taskToken"));
    assert.equal(task.promptSequence, 4);
  }
  // Malformed rows: out of the schedule, reason recorded, nothing else invented.
  for (const kind of ["unparseable", "mismatch"] as const) {
    const row = rows.find((entry) => entry.kind === kind)!;
    const snap = await row.ref.get();
    assert.equal(snap.get("isActive"), false);
    assert.equal(snap.get("nextPromptAt"), null);
    assert.equal(
      snap.get("reconcileQuarantineReason"),
      kind === "unparseable" ? "unparseable" : "session_id_mismatch"
    );
    assert.ok(snap.get("reconcileQuarantinedAt") instanceof Timestamp);
    assert.equal(snap.get("stopReason"), null, "no stop reason is made up");
    assert.equal(snap.get("promptSequence"), 3);
  }
  // Opted out but active: the regular opted-out state (resumable by opting in).
  const optedOut = await rows.find((entry) => entry.kind === "optedOutActive")!.ref.get();
  assert.equal(optedOut.get("isActive"), false);
  assert.equal(optedOut.get("optedOut"), true);
  assert.equal(optedOut.get("stopReason"), "opted_out");
  assert.equal(optedOut.get("nextPromptAt"), null);
  assert.equal(optedOut.get("scheduleVersion"), 8);
  assert.equal(optedOut.get("reconcileQuarantineReason"), undefined);
  // Expired: stopped for the maximum duration, as before.
  const expired = await rows.find((entry) => entry.kind === "expired")!.ref.get();
  assert.equal(expired.get("isActive"), false);
  assert.equal(expired.get("stopReason"), "max_duration_reached");
  // Untouched: inactive, not yet past the grace period, not ours.
  const inactive = await rows.find((entry) => entry.kind === "inactive")!.ref.get();
  assert.equal(inactive.get("stopReason"), "meeting_completed");
  assert.equal(inactive.get("scheduleVersion"), 7);
  const fresh = await rows.find((entry) => entry.kind === "notYetOverdue")!.ref.get();
  assert.equal(fresh.get("scheduleVersion"), 7);
  assert.equal((fresh.get("nextPromptAt") as Timestamp).toMillis(), NOW - MINUTE);
  assert.deepEqual((await foreign.get()).data(), {
    isActive: true,
    nextPromptAt: Timestamp.fromMillis(NOW - 400 * MINUTE),
    marker: "keep",
  });

  // Repeated run at the same instant: only the foreign row is still there.
  const again = await reconcileOverdueMeetingIcebreakerPrompts({ nowMs: NOW, policy, reschedule });
  assert.equal(again.scanned, 1);
  assert.equal(again.rescheduled + again.quarantined + again.optOutNormalized + again.expired, 0);
  assert.equal(tasks.length, 5, "no second task");
  await foreign.delete();
});

test("R3 scale: 450 valid overdue rows — old shape 200 a tick, new shape all in one run", async () => {
  await resetFixture();
  await seedRows("r3old", [{ kind: "valid", count: 450, overdueMinutes: 60 }]);
  const legacy = recorder();
  const legacyStarted = Date.now();
  const old = await legacyReconcile(NOW, legacy.enqueue);
  const legacyMs = Date.now() - legacyStarted;
  assert.equal(old.rescheduled, 200);

  await resetFixture();
  const rows = await seedRows("r3new", [{ kind: "valid", count: 450, overdueMinutes: 60 }]);
  const { tasks, reschedule } = recorder();
  const started = Date.now();
  const summary = await reconcileOverdueMeetingIcebreakerPrompts({ nowMs: NOW, policy, reschedule });
  const ms = Date.now() - started;
  assert.equal(summary.scanned, 450);
  assert.equal(summary.rescheduled, 450);
  assert.equal(summary.pages, 3);
  assert.equal(summary.exhausted, true);
  assert.equal(tasks.length, 450);
  assert.equal(new Set(tasks.map((task) => task.sessionId)).size, 450, "one task per participant");
  assert.equal(rows.length, 450);
  console.log(
    `MEASURE icebreaker: old shape 1 tick = 200 of 450 rows, ${legacyMs} ms sequential (1 query + 200 gets + 200 tx); ` +
      `new shape 1 tick = 450 of 450 rows, ${ms} ms (3 queries + 450 tx, 8 in flight)`
  );
});

test("R4 a failing row is counted, does not block the others, and is retried by the next tick", async () => {
  await resetFixture();
  const rows = await seedRows("r4", [{ kind: "valid", count: 30, overdueMinutes: 60 }]);
  const failing = rows[0]; // the oldest row: first in the window
  const { tasks, reschedule } = recorder();

  const first = await reconcileOverdueMeetingIcebreakerPrompts({
    nowMs: NOW,
    policy,
    reschedule: async (params) => {
      if (params.uid === failing.uid) throw new Error("simulated transaction failure");
      return reschedule(params);
    },
  });
  assert.equal(first.failed, 1);
  assert.equal(first.rescheduled, 29);
  assert.equal((await failing.ref.get()).get("scheduleVersion"), 7, "the failing row is unchanged");

  // One minute later: the rows re-scheduled above (nextPromptAt = NOW) are inside the grace period.
  const second = await reconcileOverdueMeetingIcebreakerPrompts({ nowMs: NOW + MINUTE, policy, reschedule });
  assert.equal(second.scanned, 1, "only the row that failed is still overdue");
  assert.equal(second.rescheduled, 1);
  assert.equal(second.failed, 0);
  assert.equal(tasks.length, 30);
  assert.equal(tasks.filter((task) => task.uid === failing.uid).length, 1);
});

test("R5 overlapping runs re-schedule every row exactly once", async () => {
  await resetFixture();
  const rows = await seedRows("r5", [{ kind: "valid", count: 120, overdueMinutes: 60 }]);
  const { tasks, reschedule } = recorder();
  const [a, b] = await Promise.all([
    reconcileOverdueMeetingIcebreakerPrompts({ nowMs: NOW, policy, reschedule }),
    reconcileOverdueMeetingIcebreakerPrompts({ nowMs: NOW, policy, reschedule }),
  ]);
  assert.equal(a.failed + b.failed, 0);
  assert.equal(a.rescheduled + b.rescheduled, 120, "the second run finds the row already re-scheduled");
  assert.equal(tasks.length, 120, "no stacked tasks");
  for (const row of [rows[0], rows[60], rows[119]]) {
    assert.equal((await row.ref.get()).get("scheduleVersion"), 8);
  }
});

test("R6 a run cut off by its work cap or time budget loses nothing; the next ticks finish", async () => {
  await resetFixture();
  await seedRows("r6", [{ kind: "valid", count: 260, overdueMinutes: 60 }]);
  const { tasks, reschedule } = recorder();

  const capped = await reconcileOverdueMeetingIcebreakerPrompts({
    nowMs: NOW,
    policy,
    reschedule,
    pageSize: 50,
    maxDocs: 100,
  });
  assert.equal(capped.scanned, 100);
  assert.equal(capped.rescheduled, 100);
  assert.equal(capped.exhausted, false);

  // The budget is already spent before the first page is read: nothing starts.
  let ticks = 0;
  const outOfTime = await reconcileOverdueMeetingIcebreakerPrompts({
    nowMs: NOW,
    policy,
    reschedule,
    timeBudgetMs: 1000,
    clock: () => (ticks++ === 0 ? 0 : 5000),
  });
  assert.equal(outOfTime.scanned, 0);
  assert.equal(outOfTime.exhausted, false);

  const rest = await reconcileOverdueMeetingIcebreakerPrompts({ nowMs: NOW, policy, reschedule });
  assert.equal(rest.rescheduled, 160);
  assert.equal(rest.exhausted, true);
  assert.equal(tasks.length, 260);
  assert.equal(new Set(tasks.map((task) => task.sessionId)).size, 260);
});

test("R7 the guards re-check on a fresh read: a valid participant is never quarantined or stopped", async () => {
  await resetFixture();
  const [valid] = await seedRows("r7", [{ kind: "valid", count: 1, overdueMinutes: 60 }]);
  assert.equal(await quarantineMalformedPromptParticipant(valid.ref), null);
  assert.equal(await normalizeOptedOutActivePromptParticipant(valid.ref), false);
  const snap = await valid.ref.get();
  assert.equal(snap.get("isActive"), true);
  assert.equal(snap.get("scheduleVersion"), 7);
  assert.equal(snap.get("reconcileQuarantineReason"), undefined);

  // A row that was repaired between the scan and the write is left alone.
  const [repaired] = await seedRows("r7b", [{ kind: "mismatch", count: 1, overdueMinutes: 60 }]);
  await repaired.ref.update({ sessionId: repaired.sessionId });
  assert.equal(await quarantineMalformedPromptParticipant(repaired.ref), null);
  assert.equal((await repaired.ref.get()).get("isActive"), true);

  // An already quarantined row is not rewritten.
  const [broken] = await seedRows("r7c", [{ kind: "unparseable", count: 1, overdueMinutes: 60 }]);
  assert.equal(await quarantineMalformedPromptParticipant(broken.ref), "unparseable");
  const quarantinedAt = (await broken.ref.get()).get("reconcileQuarantinedAt") as Timestamp;
  assert.equal(await quarantineMalformedPromptParticipant(broken.ref), null);
  assert.ok(((await broken.ref.get()).get("reconcileQuarantinedAt") as Timestamp).isEqual(quarantinedAt));
});
