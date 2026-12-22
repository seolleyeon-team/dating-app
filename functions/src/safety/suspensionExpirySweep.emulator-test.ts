/**
 * OWNER-Q-11 — the per-run bound of the ended-suspension sweep
 * (`runEndedSuspensionSweep`, 200 accounts by default) must never make an
 * account wait forever.
 *
 * The query returns every users document whose `suspensionEndsAt` has passed.
 * A restored document leaves that set, but some documents stay in it for good
 * (a ban with a stale end time, a legacy flag, an account being deleted): 200
 * of those with the earliest end times used to fill every run, and the 201st
 * account was never looked at. The sweep now continues after the last account
 * of the previous run (checkpoint) and starts over once it has reached the end.
 *
 * The sweep reads every users document with a passed `suspensionEndsAt`, and
 * every test here empties `users` first: run this suite in an emulator session
 * of its own (repo root, JDK 21):
 *   bash .tmp/lead-tools/bin/emu.sh firestore demo-match-sweep \
 *     "node --test functions/.audit-lib-match/safety/suspensionExpirySweep.emulator-test.js"
 */
import assert from "node:assert/strict";
import test from "node:test";

import { initializeApp, getApps } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
if (getApps().length === 0) {
  initializeApp({ projectId: process.env.GCLOUD_PROJECT ?? "demo-match-sweep" });
}

import { classifyAccountState } from "../accountStatePolicy";
import { SCHEDULER_CHECKPOINT_COLLECTION } from "../goodbyeAutoCompleteSweep";
import { countEndedSuspensionBacklog } from "./endedSuspensionBacklog";
import {
  ENDED_SUSPENSION_SWEEP_CHECKPOINT_ID,
  normaliseEndedSuspensionOf,
  runEndedSuspensionSweep,
} from "./suspensionExpiry";

const db = getFirestore();
const HOUR = 3600_000;
const T0 = Date.now() - 1000 * HOUR;
const NOW = T0 + 500 * HOUR;
let seq = 0;
const fresh = (p: string) => `${p}_matchsw_${Date.now().toString(36)}_${String(++seq).padStart(5, "0")}`;

const users = () => db.collection("users");
const checkpoint = () => db.collection(SCHEDULER_CHECKPOINT_COLLECTION).doc(ENDED_SUSPENSION_SWEEP_CHECKPOINT_ID);

async function reset() {
  await db.recursiveDelete(users());
  await checkpoint().delete();
}

type Seed = { uid: string; endsAtMs: number; extra?: Record<string, unknown> };

/** Accounts without a mailbox: the suspension lives on the document only. */
async function seed(rows: readonly Seed[]) {
  for (let i = 0; i < rows.length; i += 400) {
    const batch = db.batch();
    for (const row of rows.slice(i, i + 400)) {
      batch.set(users().doc(row.uid), {
        nickname: "n", status: "suspended", isActive: false, loginDisabled: true,
        moderationActionType: "temporary_suspension", moderationCategoryCode: "spam_or_fraud",
        moderationActionedAt: Timestamp.fromMillis(T0 - HOUR), moderationAppealChannel: "in_app_appeal",
        suspensionEndsAt: Timestamp.fromMillis(row.endsAtMs),
        ...(row.extra ?? {}),
      });
    }
    await batch.commit();
  }
}

/** `count` accounts whose suspension ended, end times one second apart from `fromMs`. */
const ended = (count: number, fromMs: number, extra?: Record<string, unknown>): Seed[] =>
  Array.from({ length: count }, (_, i) => ({ uid: fresh("e"), endsAtMs: fromMs + i * 1000, extra }));

/** What the security rules read: the stored status alone, no clock. */
async function storedActiveCount(uids: readonly string[]) {
  let active = 0;
  for (let i = 0; i < uids.length; i += 300) {
    const snaps = await db.getAll(...uids.slice(i, i + 300).map((uid) => users().doc(uid)));
    for (const snap of snaps) {
      if (classifyAccountState((snap.data() ?? {}) as Record<string, unknown>, 0) === "active") active += 1;
    }
  }
  return active;
}

for (const count of [199, 200, 201]) {
  test(`P1 ${count} ended suspensions: every account is restored, the bound of one run is 200, a later run finishes the rest`, async () => {
    await reset();
    const rows = ended(count, T0);
    await seed(rows);
    const uids = rows.map((row) => row.uid);

    const first = await runEndedSuspensionSweep(db, { nowMs: NOW });
    assert.equal(first.failed, 0);
    assert.equal(first.scanned, Math.min(count, 200), "one run looks at 200 accounts at most");
    assert.equal(first.restored, Math.min(count, 200));
    assert.equal(await storedActiveCount(uids), Math.min(count, 200));

    const second = await runEndedSuspensionSweep(db, { nowMs: NOW });
    assert.equal(second.failed, 0);
    assert.equal(second.restored, count - Math.min(count, 200), "the next run continues with what is left");
    assert.equal(await storedActiveCount(uids), count, "nobody is left suspended");

    // Whatever runs afterwards changes nothing: each account was restored once.
    const third = await runEndedSuspensionSweep(db, { nowMs: NOW });
    const fourth = await runEndedSuspensionSweep(db, { nowMs: NOW });
    assert.equal(third.restored + fourth.restored, 0);
    assert.equal(first.restored + second.restored, count, "restored exactly once each");
  });
}

test("P2 starvation: 200 accounts that stay in the query (ban, legacy flag, deletion) do not hide the 201st forever", async () => {
  await reset();
  // The earliest 200 end times belong to accounts the sweep must leave alone.
  const sticky: Seed[] = [
    ...ended(70, T0, { isBanned: true }),
    ...ended(70, T0 + HOUR, { status: "deleting", isWithdrawn: true }),
    ...ended(60, T0 + 2 * HOUR, { status: "banned", moderationActionType: "permanent_ban" }),
  ];
  const late = ended(3, T0 + 10 * HOUR);
  await seed([...sticky, ...late]);
  const lateUids = late.map((row) => row.uid);

  const stats = [];
  for (let run = 0; run < 3; run += 1) stats.push(await runEndedSuspensionSweep(db, { nowMs: NOW }));
  assert.equal(stats.reduce((sum, s) => sum + s.failed, 0), 0);
  assert.equal(await storedActiveCount(lateUids), 3, "the accounts behind the 200 that never leave the query are restored");
  assert.equal(stats.reduce((sum, s) => sum + s.restored, 0), 3);
  assert.equal(await storedActiveCount(sticky.map((row) => row.uid)), 0, "a ban, a legacy flag and a deletion are never lifted");

  // The pass starts over after the end: an account whose suspension ends
  // later (earlier in the order than the checkpoint would be) is found too.
  const early = ended(2, T0 - 5 * HOUR);
  await seed(early);
  for (let run = 0; run < 3; run += 1) await runEndedSuspensionSweep(db, { nowMs: NOW });
  assert.equal(await storedActiveCount(early.map((row) => row.uid)), 2);
});

test("P3 several pages with one shared end time, accounts that stay in between, and a small bound", async () => {
  await reset();
  // 130 accounts share ONE end time (a bulk action): the order inside the
  // group is the document id, and the checkpoint must not skip or repeat.
  const tie = Array.from({ length: 130 }, () => ({ uid: fresh("t"), endsAtMs: T0 + 3 * HOUR }));
  const stuck = ended(45, T0 + 3 * HOUR - 20_000, { isBanned: true });
  const rest = ended(95, T0 + 4 * HOUR);
  await seed([...tie, ...stuck, ...rest]);
  const restorable = [...tie, ...rest].map((row) => row.uid);

  let restored = 0;
  let runs = 0;
  // 270 documents, 40 per run: 7 runs reach the end once.
  for (; runs < 7; runs += 1) {
    const stats = await runEndedSuspensionSweep(db, { nowMs: NOW, limit: 40 });
    assert.equal(stats.failed, 0);
    assert.ok(stats.scanned <= 40);
    restored += stats.restored;
  }
  assert.equal(restored, 225, "every restorable account exactly once in one pass");
  assert.equal(await storedActiveCount(restorable), 225);
  assert.equal(await storedActiveCount(stuck.map((row) => row.uid)), 0);
});

test("P4 a failure in the middle does not lose the rest; the failed account is retried by a later pass", async () => {
  await reset();
  const rows = ended(60, T0);
  await seed(rows);
  const uids = rows.map((row) => row.uid);
  const broken = new Set([uids[3], uids[4], uids[27]]);
  let failing = true;
  const normalise: typeof normaliseEndedSuspensionOf = async (firestore, uid, options) => {
    if (failing && broken.has(uid)) throw new Error("injected");
    return normaliseEndedSuspensionOf(firestore, uid, options);
  };

  const first = await runEndedSuspensionSweep(db, { nowMs: NOW, limit: 25, normalise });
  assert.equal(first.scanned, 25);
  assert.equal(first.failed, 2);
  assert.equal(first.restored, 23, "the accounts after a failing one are still handled in the same run");
  const second = await runEndedSuspensionSweep(db, { nowMs: NOW, limit: 25, normalise });
  assert.equal(second.failed, 1);
  assert.equal(second.restored, 24);
  const third = await runEndedSuspensionSweep(db, { nowMs: NOW, limit: 25, normalise });
  assert.equal(third.restored, 10, "the end of the pass");
  assert.equal(await storedActiveCount(uids), 57);

  // Still failing: the three stay suspended, the sweep keeps running.
  const fourth = await runEndedSuspensionSweep(db, { nowMs: NOW, limit: 25, normalise });
  assert.equal(fourth.failed, 3);
  assert.equal(fourth.restored, 0);
  failing = false;
  const fifth = await runEndedSuspensionSweep(db, { nowMs: NOW, limit: 25, normalise });
  assert.equal(fifth.restored, 3, "a later pass restores what failed before");
  assert.equal(await storedActiveCount(uids), 60);
});

test("P5 a run that dies before it stored its checkpoint is simply repeated; an unusable checkpoint starts a new pass", async () => {
  await reset();
  const rows = ended(50, T0);
  await seed(rows);
  const uids = rows.map((row) => row.uid);

  // The run handles its accounts, then fails to store the checkpoint.
  await assert.rejects(
    runEndedSuspensionSweep(db, { nowMs: NOW, limit: 20, storeCheckpoint: async () => { throw new Error("injected"); } }),
    /injected/,
  );
  assert.equal(await storedActiveCount(uids), 20);
  // No checkpoint: the next run starts at the beginning, where 30 are left.
  const next = await runEndedSuspensionSweep(db, { nowMs: NOW, limit: 20 });
  assert.equal(next.restored, 20);

  for (const garbage of [{ cursorEndsAt: "yesterday", cursorId: 7 }, { cursorEndsAt: Timestamp.fromMillis(NOW + HOUR), cursorId: "../x" }, { cursorId: "only-an-id" }]) {
    await checkpoint().set(garbage);
    const stats = await runEndedSuspensionSweep(db, { nowMs: NOW, limit: 20 });
    assert.equal(stats.failed, 0);
  }
  assert.equal(await storedActiveCount(uids), 50);
});

test("P6 two runs at the same time: every account is restored exactly once", async () => {
  await reset();
  const rows = ended(90, T0);
  await seed(rows);
  const [a, b] = await Promise.all([
    runEndedSuspensionSweep(db, { nowMs: NOW }),
    runEndedSuspensionSweep(db, { nowMs: NOW }),
  ]);
  assert.equal(a.failed + b.failed, 0);
  assert.equal(a.restored + b.restored, 90, "the transaction lets one of the two restore each account");
  assert.equal(await storedActiveCount(rows.map((row) => row.uid)), 90);
});

test("P7 the read-only backlog count: restorable accounts apart from the ones that stay suspended on purpose; counts only", async () => {
  await reset();
  await seed([
    ...ended(7, T0),
    ...ended(4, T0 + HOUR, { isBanned: true }),
    ...ended(2, T0 + 2 * HOUR, { status: "deleting", isWithdrawn: true }),
    ...ended(3, NOW + HOUR), // still running
  ]);
  await users().doc(fresh("a")).set({ status: "active", isActive: true });
  const before = await countEndedSuspensionBacklog(db, { nowMs: NOW, pageSize: 5 });
  assert.deepEqual(before, { endTimePassed: 13, restorable: 7, notRestorable: 6, oldestRestorableAgeHours: 500 });
  assert.equal(JSON.stringify(before).includes("_matchsw_"), false, "no account id in the result");

  await runEndedSuspensionSweep(db, { nowMs: NOW });
  const after = await countEndedSuspensionBacklog(db, { nowMs: NOW, pageSize: 5 });
  assert.deepEqual(after, { endTimePassed: 6, restorable: 0, notRestorable: 6, oldestRestorableAgeHours: null });
});
