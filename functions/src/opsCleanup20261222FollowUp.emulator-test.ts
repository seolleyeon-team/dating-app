/**
 * D3 on the Firestore emulator: the read-only count of the emptied event
 * teams. Other suites of the same emulator session write teams too, so every
 * count is asserted as the difference to a report taken before the fixtures
 * (run this file with `--test-concurrency=1`); the earliest / latest dates of
 * the fixtures are outside any real range.
 *
 * Run (repo root, JDK 21):
 *   cd functions && npx tsc -p . --outDir .audit-lib-data
 *   firebase emulators:exec --only firestore --project demo-data-ops \
 *     "node --test --test-concurrency=1 functions/.audit-lib-data/opsCleanup20261222FollowUp.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { initializeApp } from "firebase-admin/app";
import { Timestamp, getFirestore } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("Run via `firebase emulators:exec --only firestore` (FIRESTORE_EMULATOR_HOST is not set).");
}
const PROJECT = process.env.GCLOUD_PROJECT ?? "demo-data-ops";
if (!PROJECT.startsWith("demo-")) throw new Error("this suite writes fixtures: it runs on a demo- project only");
initializeApp({ projectId: PROJECT });

import { mainFollowUp } from "./opsCleanup20261222Cli";
import { runFollowUpChecks, type FollowUpReport } from "./opsCleanup20261222FollowUp";

const db = getFirestore();
const RUN = `dfu${Date.now().toString(36)}`;
let seq = 0;
const fresh = (prefix: string) => `${prefix}_${RUN}_${++seq}`;
const NOW = Date.parse("2027-01-13T00:00:00Z");
const at = (iso: string) => Timestamp.fromDate(new Date(iso));

const minus = (after: Record<string, number>, before: Record<string, number>): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const key of new Set([...Object.keys(after), ...Object.keys(before)])) {
    const delta = (after[key] ?? 0) - (before[key] ?? 0);
    if (delta !== 0) out[key] = delta;
  }
  return out;
};

async function writeTimes(collection: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const doc of (await db.collection(collection).get()).docs) {
    out[doc.id] = `${doc.updateTime.seconds}.${doc.updateTime.nanoseconds}`;
  }
  return out;
}

test("emptied teams: how many wait, the earliest and latest date, how many are past due and still present, and why not", async () => {
  const before = await runFollowUpChecks(db, { nowMs: NOW });

  const team = (data: Record<string, unknown>) =>
    db.collection("eventTeamSetups").doc(fresh("team")).set({ acceptedUserIds: [], tag: RUN, ...data });
  await Promise.all([
    // Past due and still present: the purge takes these on its next run.
    team({ status: "purge_pending", lifecycleStatus: "purge_pending", purgeAfter: at("2001-01-01T00:00:00Z") }),
    team({ status: "purge_pending", purgeAfter: at("2027-01-11T21:29:00Z") }),
    team({ status: "empty", purgeAfter: "2027-01-12T00:00:00.000Z" }), // written as text
    team({ status: "forming", lifecycleStatus: "purge_pending", purgeAfter: at("2027-01-12T23:59:59Z") }),
    // Exactly at the instant: due.
    team({ status: "purge_pending", purgeAfter: at("2027-01-13T00:00:00Z") }),
    // Not yet due.
    team({ status: "purge_pending", purgeAfter: at("2027-01-13T00:00:01Z") }),
    team({ status: "purge_pending", purgeAfter: at("2099-12-31T00:00:00Z") }),
    // Waiting, but the purge will not take them.
    team({ status: "purge_pending" }),
    team({ status: "purge_pending", purgeAfter: at("2027-01-01T00:00:00Z"), legalHold: true }),
    team({ status: "purge_pending", purgeAfter: at("2027-01-01T00:00:00Z"), acceptedUserIds: [fresh("member")] }),
    // Not waiting.
    team({ status: "purged", lifecycleStatus: "purged", purgeAfter: at("2026-12-01T00:00:00Z") }),
    team({ status: "forming", acceptedUserIds: [fresh("member")] }),
    team({ status: 7 }),
    db.collection("meetingGroups").doc(fresh("group")).set({ status: "open", tag: RUN }),
    db.collection("meetingGroups").doc(fresh("group")).set({ status: "cancelled", tag: RUN }),
    db.collection("meetingGroups").doc(fresh("group")).set({ tag: RUN }),
  ]);
  const teamTimes = await writeTimes("eventTeamSetups");
  const groupTimes = await writeTimes("meetingGroups");

  const after = await runFollowUpChecks(db, { nowMs: NOW });
  const a = after.eventTeamSetups;
  const b = before.eventTeamSetups;
  assert.equal(after.mode, "read-only");
  assert.equal(after.checkedAt, "2027-01-13T00:00:00.000Z");
  assert.equal(a.total - b.total, 13);
  assert.deepEqual(minus(a.byStatus, b.byStatus), { purge_pending: 8, empty: 1, forming: 2, purged: 1, "(other)": 1 });
  assert.deepEqual(minus(a.byLifecycleStatus, b.byLifecycleStatus), { purge_pending: 2, purged: 1, "(none)": 10 });
  assert.equal(a.purgePending - b.purgePending, 10);
  assert.equal(a.purged - b.purged, 1);
  assert.equal(a.pastDueStillPresent - b.pastDueStillPresent, 5);
  assert.equal(a.notYetDue - b.notYetDue, 2);
  assert.deepEqual(minus(a.pendingButNotPurgeable, b.pendingButNotPurgeable), { no_purge_after: 1, legal_hold: 1, has_members: 1 });
  // The dates of a purged team do not count; a team under hold or with members does.
  assert.equal(a.earliestPurgeAfter, "2001-01-01T00:00:00.000Z");
  assert.equal(a.latestPurgeAfter, "2099-12-31T00:00:00.000Z");
  assert.equal(a.earliestPeriodStart, "2000-12-02T00:00:00.000Z");
  assert.equal(a.latestPeriodStart, "2099-12-01T00:00:00.000Z");
  // 2001-01-01 09:00 KST -> the run of 2001-01-02 04:30 KST.
  assert.equal(a.firstPurgeRunForEarliest, "2001-01-01T19:30:00.000Z");
  assert.equal(a.firstPurgeRunForLatest, "2099-12-31T19:30:00.000Z");
  assert.equal(after.meetingGroups.total - before.meetingGroups.total, 3);
  assert.deepEqual(minus(after.meetingGroups.byStatus, before.meetingGroups.byStatus), { open: 1, cancelled: 1, "(none)": 1 });

  // Paging gives the same answer.
  assert.deepEqual(await runFollowUpChecks(db, { nowMs: NOW, pageSize: 2 }), after);
  // One day earlier three of the five are not yet due.
  const earlier = await runFollowUpChecks(db, { nowMs: Date.parse("2027-01-11T21:28:59Z") });
  assert.equal(earlier.eventTeamSetups.pastDueStillPresent - b.pastDueStillPresent, 1);
  assert.equal(earlier.eventTeamSetups.notYetDue - b.notYetDue, 6);

  // The command line prints the same shape and nothing identifies a document.
  const cli = (await mainFollowUp(["--project", PROJECT])) as FollowUpReport;
  assert.equal(cli.tool, "ops_cleanup_20261222/followup_checks");
  assert.equal(cli.eventTeamSetups.total, a.total);
  assert.equal(cli.eventTeamSetups.purgePending, a.purgePending);
  assert.equal(JSON.stringify(cli).includes(RUN), false);
  assert.equal(JSON.stringify(after).includes(RUN), false);

  // Nothing was written by any of the reads.
  assert.deepEqual(await writeTimes("eventTeamSetups"), teamTimes);
  assert.deepEqual(await writeTimes("meetingGroups"), groupTimes);
});
