/**
 * RES-07 — purgeAccountDeletionRetention scan shapes at scale (emulators
 * only, never production; synthetic data).
 *
 *  A. Empty event teams: the old fixed `limit(100)` window purges nothing
 *     once teams that keep their status (not yet due, legal hold) fill it;
 *     the paged walk reaches every due team, resumes after an interrupted
 *     run, isolates and retries a failing team, is idempotent under repeated
 *     and overlapping runs, and never purges before purgeAfter.
 *  B. Deleted-account avatar media: the Firestore/Auth-backed dependency set
 *     (id paging with a cursor, batch lookups, the stored position) over
 *     1,000+ owners. The cleanup itself is replaced by a recorder so that no
 *     Storage emulator is needed; its contract is covered by
 *     accountDeletionAvatarMediaPurge.test.ts and avatarCleanup tests.
 *
 * These tests read whole collections: run them in an emulator session of
 * their own (repo root, JDK 21):
 *   firebase emulators:exec --only firestore,auth --project demo-sched2 \
 *     "node --test functions/.audit-lib-sched2/accountDeletionRetentionScale.emulator-test.js"
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, Timestamp, type DocumentReference } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
if (!process.env.FIREBASE_AUTH_EMULATOR_HOST) {
  throw new Error("FIREBASE_AUTH_EMULATOR_HOST is not set. Run with `--only firestore,auth`.");
}
initializeApp({ projectId: process.env.GCLOUD_PROJECT ?? "demo-sched2" });

import {
  createDeletedAccountAvatarPurgeDeps,
  DELETED_ACCOUNT_AVATAR_PURGE_CHECKPOINT_ID,
  DELETED_ACCOUNT_PURGE_REQUEST_ID,
  purgeAvatarPrivateMediaForDeletedAccounts,
  type DeletedAccountAvatarPurgeDeps,
} from "./accountDeletionAvatarMediaPurge";
import {
  EMPTY_EVENT_TEAM_PURGE_CHECKPOINT_ID,
  purgeEmptyEventTeamIfDue,
  purgeEmptyEventTeams,
  shouldPurgeEmptyEventTeam,
  applyEventTeamMemberRemoval,
} from "./accountDeletionEventTeamCleanup";
import type { CleanupOperation } from "./avatarCleanup";
import { SCHEDULER_CHECKPOINT_COLLECTION } from "./goodbyeAutoCompleteSweep";
import { readIdScanCheckpoint } from "./shared/scanCheckpoint";

const db = getFirestore();
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-11-23T04:30:00+09:00");

async function clearCollection(name: string) {
  for (;;) {
    const snap = await db.collection(name).limit(400).get();
    if (snap.empty) return;
    const batch = db.batch();
    snap.docs.forEach((doc) => batch.delete(doc.ref));
    await batch.commit();
  }
}

async function writeAll(rows: Array<{ ref: DocumentReference; data: Record<string, unknown> }>) {
  for (let i = 0; i < rows.length; i += 400) {
    const batch = db.batch();
    for (const row of rows.slice(i, i + 400)) batch.set(row.ref, row.data);
    await batch.commit();
  }
}

// ---------------------------------------------------------------------------
// A. Empty event teams
// ---------------------------------------------------------------------------

type TeamKind = "due" | "notDue" | "hold" | "active";

function teamData(kind: TeamKind): Record<string, unknown> {
  if (kind === "active") {
    return {
      status: "active",
      leaderUserId: "member_1",
      acceptedUserIds: ["member_1", "member_2", "member_3"],
      memberUids: ["member_1", "member_2", "member_3"],
      memberCount: 3,
      membersSnapshot: [{ uid: "member_1", nickname: "keep" }],
    };
  }
  return {
    status: "purge_pending",
    lifecycleStatus: "purge_pending",
    emptyReason: "account_deletion_last_member",
    acceptedUserIds: [],
    membersSnapshot: [{ uid: "left_behind", nickname: "residue" }],
    purgeAfter: Timestamp.fromMillis(
      kind === "notDue" ? NOW.getTime() + 10 * DAY : NOW.getTime() - DAY
    ),
    ...(kind === "hold" ? { legalHold: true } : {}),
  };
}

async function resetTeams() {
  await clearCollection("eventTeamSetups");
  await db.collection(SCHEDULER_CHECKPOINT_COLLECTION).doc(EMPTY_EVENT_TEAM_PURGE_CHECKPOINT_ID).delete();
}

async function seedTeams(groups: Array<{ prefix: string; kind: TeamKind; count: number }>) {
  const rows: Array<{ ref: DocumentReference; data: Record<string, unknown> }> = [];
  for (const group of groups) {
    for (let i = 0; i < group.count; i += 1) {
      rows.push({
        ref: db.collection("eventTeamSetups").doc(`${group.prefix}_${String(i).padStart(5, "0")}`),
        data: teamData(group.kind),
      });
    }
  }
  await writeAll(rows);
}

async function countByStatus(): Promise<Record<string, number>> {
  const snap = await db.collection("eventTeamSetups").select("status").get();
  const counts: Record<string, number> = {};
  for (const doc of snap.docs) {
    const status = String(doc.get("status"));
    counts[status] = (counts[status] ?? 0) + 1;
  }
  return counts;
}

/** purgeEmptyEventTeams as it was before RES-07 (fixed first-100 window). */
async function legacyPurgeEmptyEventTeams(now: Date): Promise<{ scanned: number; purged: number }> {
  const snap = await db
    .collection("eventTeamSetups")
    .where("status", "in", ["empty", "purge_pending"])
    .limit(100)
    .get();
  const candidates = snap.docs.filter((doc) =>
    shouldPurgeEmptyEventTeam({
      status: doc.data()?.status,
      lifecycleStatus: doc.data()?.lifecycleStatus,
      legalHold: doc.data()?.legalHold,
      purgeAfter: doc.data()?.purgeAfter ?? null,
      now,
    })
  );
  for (const doc of candidates) {
    await doc.ref.set(
      {
        status: "purged",
        lifecycleStatus: "purged",
        acceptedUserIds: [],
        pendingInviteeIds: [],
        leaderUserId: "",
        memberUids: [],
        memberCount: 0,
        membersSnapshot: [],
        purgedAt: Timestamp.now(),
        purgedReason: "empty_team_ttl",
      },
      { merge: true }
    );
  }
  return { scanned: snap.size, purged: candidates.length };
}

test("A1 BUG REPRODUCED + FIX: due teams behind 100 teams that keep their status", async () => {
  await resetTeams();
  await seedTeams([
    { prefix: "a_notdue", kind: "notDue", count: 150 },
    { prefix: "b_hold", kind: "hold", count: 20 },
    { prefix: "m_active", kind: "active", count: 5 },
    { prefix: "z_due", kind: "due", count: 60 },
  ]);

  for (let run = 0; run < 3; run += 1) {
    const legacy = await legacyPurgeEmptyEventTeams(NOW);
    assert.deepEqual(legacy, { scanned: 100, purged: 0 }, "old shape: the same 100 not-due teams every run");
  }
  assert.equal((await countByStatus()).purged, undefined);

  const result = await purgeEmptyEventTeams(db, { now: NOW });
  assert.equal(result.scanned, 230, "the whole empty / purge_pending set was read");
  assert.equal(result.purged, 60);
  assert.equal(result.failed, 0);
  assert.equal(result.exhausted, true);
  assert.deepEqual(await countByStatus(), { purge_pending: 170, active: 5, purged: 60 });

  // Not due, legal hold and live teams are untouched.
  for (const id of ["a_notdue_00000", "a_notdue_00149", "b_hold_00000", "m_active_00003"]) {
    const snap = await db.collection("eventTeamSetups").doc(id).get();
    assert.equal(snap.get("purgedAt"), undefined, id);
    assert.equal((snap.get("membersSnapshot") as unknown[]).length, 1, id);
  }
  const live = await db.collection("eventTeamSetups").doc("m_active_00003").get();
  assert.deepEqual(live.get("acceptedUserIds"), ["member_1", "member_2", "member_3"]);
  // A purged team keeps no member residue.
  const purged = await db.collection("eventTeamSetups").doc("z_due_00059").get();
  assert.deepEqual(purged.get("membersSnapshot"), []);
  assert.equal(purged.get("purgedReason"), "empty_team_ttl");

  // Re-run: nothing left to do, nothing rewritten.
  const purgedAtBefore = (purged.get("purgedAt") as Timestamp).toMillis();
  const again = await purgeEmptyEventTeams(db, { now: NOW });
  assert.equal(again.purged, 0);
  assert.equal(again.scanned, 170);
  const after = await db.collection("eventTeamSetups").doc("z_due_00059").get();
  assert.equal((after.get("purgedAt") as Timestamp).toMillis(), purgedAtBefore);
  const checkpoint = await readIdScanCheckpoint(db, EMPTY_EVENT_TEAM_PURGE_CHECKPOINT_ID);
  assert.deepEqual(checkpoint, { cursor: null, retryIds: [] });
});

test("A2 scale: 1,200 due teams — old shape 100 a run, new shape all in one run", async () => {
  await resetTeams();
  await seedTeams([{ prefix: "due", kind: "due", count: 1200 }]);

  const legacyStarted = Date.now();
  const legacy = await legacyPurgeEmptyEventTeams(NOW);
  const legacyMs = Date.now() - legacyStarted;
  assert.deepEqual(legacy, { scanned: 100, purged: 100 });

  const started = Date.now();
  const result = await purgeEmptyEventTeams(db, { now: NOW });
  const ms = Date.now() - started;
  assert.equal(result.purged, 1100);
  assert.equal(result.scanned, 1100);
  assert.equal(result.exhausted, true);
  assert.deepEqual(await countByStatus(), { purged: 1200 });
  console.log(
    `MEASURE teams: old shape 1 run = 100 reads / 100 writes / ${legacyMs} ms (12 daily runs for 1,200); ` +
      `new shape 1 run = ${result.scanned} query reads + ${result.purged} tx reads / ${result.purged} writes / ${ms} ms, pages=${result.pages}`
  );
  assert.ok(ms < 110_000, `one run stays inside its time budget (${ms} ms)`);
});

test("A3 a failing team is counted, does not block the others, and is retried first next run", async () => {
  await resetTeams();
  await seedTeams([{ prefix: "due", kind: "due", count: 40 }]);
  const failing = "due_00007";

  const first = await purgeEmptyEventTeams(db, {
    now: NOW,
    purgeTeam: (ref) => {
      if (ref.id === failing) throw new Error("simulated commit failure");
      return purgeEmptyEventTeamIfDue(db, ref, NOW);
    },
  });
  assert.equal(first.failed, 1);
  assert.equal(first.purged, 39);
  assert.equal((await db.collection("eventTeamSetups").doc(failing).get()).get("status"), "purge_pending");
  assert.deepEqual(
    (await readIdScanCheckpoint(db, EMPTY_EVENT_TEAM_PURGE_CHECKPOINT_ID)).retryIds,
    [failing]
  );

  const second = await purgeEmptyEventTeams(db, { now: NOW });
  assert.equal(second.retried, 1);
  assert.equal(second.purged, 1);
  assert.equal(second.failed, 0);
  assert.equal((await db.collection("eventTeamSetups").doc(failing).get()).get("status"), "purged");
  assert.deepEqual(
    (await readIdScanCheckpoint(db, EMPTY_EVENT_TEAM_PURGE_CHECKPOINT_ID)).retryIds,
    []
  );
});

test("A4 overlapping runs purge every due team exactly once", async () => {
  await resetTeams();
  await seedTeams([
    { prefix: "due", kind: "due", count: 300 },
    { prefix: "notdue", kind: "notDue", count: 30 },
  ]);
  const [a, b] = await Promise.all([
    purgeEmptyEventTeams(db, { now: NOW }),
    purgeEmptyEventTeams(db, { now: NOW }),
  ]);
  assert.equal(a.failed + b.failed, 0);
  assert.equal(a.purged + b.purged, 300, "the transaction lets only one run purge a team");
  assert.deepEqual(await countByStatus(), { purged: 300, purge_pending: 30 });
});

test("A5 a run cut off by its work cap resumes at the stored id and covers the rest", async () => {
  await resetTeams();
  await seedTeams([
    { prefix: "a_notdue", kind: "notDue", count: 120 },
    { prefix: "k_due", kind: "due", count: 130 },
    { prefix: "p_notdue", kind: "notDue", count: 120 },
    { prefix: "z_due", kind: "due", count: 130 },
  ]);
  let scanned = 0;
  let purged = 0;
  let runs = 0;
  for (; runs < 20; runs += 1) {
    const result = await purgeEmptyEventTeams(db, { now: NOW, limit: 50, maxDocs: 100 });
    scanned += result.scanned;
    purged += result.purged;
    if (result.exhausted) break;
    assert.equal(result.scanned, 100, "work cap per run");
    const checkpoint = await readIdScanCheckpoint(db, EMPTY_EVENT_TEAM_PURGE_CHECKPOINT_ID);
    assert.notEqual(checkpoint.cursor, null, "an interrupted run stores where it stopped");
  }
  assert.equal(purged, 260);
  assert.equal(scanned, 500, "every team read once in the pass: no restart from the first id");
  assert.equal(runs, 5, "five capped runs and one that finds the end");
  assert.deepEqual(await countByStatus(), { purged: 260, purge_pending: 240 });
});

test("A6 nothing is purged before purgeAfter, on legal hold, or after the team changed", async () => {
  await resetTeams();
  const teams = db.collection("eventTeamSetups");
  const boundary = teams.doc("boundary");
  const purgeAfterMs = NOW.getTime() + 60_000;
  await boundary.set({ ...teamData("due"), purgeAfter: Timestamp.fromMillis(purgeAfterMs) });
  await teams.doc("held").set(teamData("hold"));
  await teams.doc("no_purge_after").set({ status: "empty", acceptedUserIds: [] });

  const early = await purgeEmptyEventTeams(db, { now: new Date(purgeAfterMs - 1) });
  assert.equal(early.purged, 0);
  assert.equal(early.scanned, 3);
  assert.equal((await boundary.get()).get("status"), "purge_pending");

  // Put on hold between the scan and the write: the fresh read wins.
  const revived = teams.doc("held_late");
  await revived.set(teamData("due"));
  const raced = await purgeEmptyEventTeams(db, {
    now: NOW,
    purgeTeam: async (ref) => {
      if (ref.id === "held_late") await ref.update({ legalHold: true });
      return purgeEmptyEventTeamIfDue(db, ref, NOW);
    },
  });
  assert.equal(raced.purged, 0);
  assert.equal((await revived.get()).get("status"), "purge_pending");

  const onTime = await purgeEmptyEventTeams(db, { now: new Date(purgeAfterMs) });
  assert.equal(onTime.purged, 1);
  assert.equal((await boundary.get()).get("status"), "purged");
  assert.equal((await teams.doc("held").get()).get("status"), "purge_pending");
  assert.equal((await teams.doc("no_purge_after").get()).get("status"), "empty");
});

test("A6c FND-BLINDX-9: a second removal on an already-emptied team does not restart its 30-day period", async () => {
  await resetTeams();
  const team = db.collection("eventTeamSetups").doc("emptied_twice");
  await team.set({ leaderUserId: "last_member", acceptedUserIds: ["last_member"], pendingInviteeIds: ["invitee_1"], status: "forming" });

  // The last member's deletion empties the team: the period starts.
  await applyEventTeamMemberRemoval(db, "last_member", team.id);
  const first = (await team.get()).data() ?? {};
  assert.deepEqual([first.status, first.lifecycleStatus, first.acceptedUserIds], ["purge_pending", "purge_pending", []]);
  const startedMs = (first.purgeAfter as Timestamp).toMillis();
  const days = (startedMs - Date.now()) / 86_400_000;
  assert.ok(days > 29.9 && days < 30.1);

  // Days later (the stored deadline is moved back to make "later" visible),
  // the pending invitee's deletion and a retried cleanup pass over the team.
  const stored = Timestamp.fromMillis(startedMs - 20 * 86_400_000);
  await team.update({ purgeAfter: stored });
  await applyEventTeamMemberRemoval(db, "invitee_1", team.id);
  await applyEventTeamMemberRemoval(db, "last_member", team.id);
  const after = (await team.get()).data() ?? {};
  assert.equal((after.purgeAfter as Timestamp).toMillis(), stored.toMillis(), "the deadline is the first one");
  assert.deepEqual([after.status, after.pendingInviteeIds, after.acceptedUserIds], ["purge_pending", [], []]);

  // It is purged on that first deadline, not 30 days after the last pass.
  const result = await purgeEmptyEventTeams(db, { now: new Date(stored.toMillis()) });
  assert.equal(result.purged, 1);
  assert.equal((await team.get()).get("status"), "purged");
});

test("A6b FND-SCHED2-4: a team marked purge_pending that has an accepted member is never purged (scan, dry run, fresh read)", async () => {
  await resetTeams();
  const teams = db.collection("eventTeamSetups");
  const roster = { leaderUserId: "member_1", acceptedUserIds: ["member_1"], memberUids: ["member_1"], memberCount: 1 };
  await teams.doc("marked_with_member").set({ ...teamData("due"), ...roster });
  await teams.doc("really_empty").set(teamData("due"));
  // No status at all (how every team is created): outside the scanned set.
  await teams.doc("ordinary").set({ leaderUserId: "member_2", acceptedUserIds: ["member_2"], pendingInviteeIds: [] });

  const preview = await purgeEmptyEventTeams(db, { now: NOW, dryRun: true });
  assert.deepEqual([preview.scanned, preview.purged], [2, 1]);

  // A member appears between the scan and the write: the fresh read wins.
  const late = teams.doc("member_arrives_late");
  await late.set(teamData("due"));
  const result = await purgeEmptyEventTeams(db, {
    now: NOW,
    purgeTeam: async (ref) => {
      if (ref.id === "member_arrives_late") await ref.update(roster);
      return purgeEmptyEventTeamIfDue(db, ref, NOW);
    },
  });
  assert.deepEqual([result.scanned, result.purged, result.failed], [3, 1, 0]);
  assert.equal((await teams.doc("really_empty").get()).get("status"), "purged");
  for (const id of ["marked_with_member", "member_arrives_late"]) {
    const kept = (await teams.doc(id).get()).data() ?? {};
    assert.deepEqual([kept.status, kept.acceptedUserIds, kept.leaderUserId], ["purge_pending", ["member_1"], "member_1"], id);
  }
  assert.deepEqual((await teams.doc("ordinary").get()).get("acceptedUserIds"), ["member_2"]);
});

test("A7 a dry run reports what a pass would purge and writes nothing", async () => {
  await resetTeams();
  await seedTeams([
    { prefix: "a_notdue", kind: "notDue", count: 120 },
    { prefix: "z_due", kind: "due", count: 15 },
  ]);
  const preview = await purgeEmptyEventTeams(db, { now: NOW, dryRun: true });
  assert.equal(preview.purged, 15);
  assert.equal(preview.scanned, 135);
  assert.deepEqual(await countByStatus(), { purge_pending: 135 });
  const checkpoint = await db
    .collection(SCHEDULER_CHECKPOINT_COLLECTION)
    .doc(EMPTY_EVENT_TEAM_PURGE_CHECKPOINT_ID)
    .get();
  assert.equal(checkpoint.exists, false);
});

// ---------------------------------------------------------------------------
// B. Deleted-account avatar media (Firestore + Auth emulator)
// ---------------------------------------------------------------------------

const OWNERS = 1050;
const GONE_EVERY = 21; // 50 of 1,050 owners have no Auth account
const ownerUid = (i: number) => `b${String(i).padStart(27, "0")}`;
const isGone = (i: number) => i % GONE_EVERY === 5;
const requestIdFor = (uid: string) =>
  createHash("sha256")
    .update(`${uid}:${DELETED_ACCOUNT_PURGE_REQUEST_ID}:avatar_cleanup_v1`)
    .digest("hex")
    .slice(0, 32);

type Counters = { list: number; batchAuth: number; batchCompleted: number; singleAuth: number; singleCompleted: number };

/** Real Firestore/Auth lookups, counted; the cleanup is a recorder. */
function countedDeps(cleaned: string[], counters: Counters): DeletedAccountAvatarPurgeDeps {
  const real = createDeletedAccountAvatarPurgeDeps(db);
  return {
    ...real,
    listPrivateMediaOwnerUids: async (pageSize, startAfter) => {
      counters.list += 1;
      return real.listPrivateMediaOwnerUids(pageSize, startAfter);
    },
    authUsersPresent: async (uids) => {
      counters.batchAuth += 1;
      return real.authUsersPresent!(uids);
    },
    cleanupsAlreadyCompleted: async (uids) => {
      counters.batchCompleted += 1;
      return real.cleanupsAlreadyCompleted!(uids);
    },
    authUserExists: async (uid) => {
      counters.singleAuth += 1;
      return real.authUserExists(uid);
    },
    cleanupAlreadyCompleted: async (uid) => {
      counters.singleCompleted += 1;
      return real.cleanupAlreadyCompleted(uid);
    },
    planCleanup: async () =>
      [{ kind: "sanitizePrivateMedia", reason: "account_deletion" }] as CleanupOperation[],
    runCleanup: async (uid) => {
      cleaned.push(uid);
      await db
        .collection("avatarMediaCleanupRequests")
        .doc(requestIdFor(uid))
        .set({ status: "completed", reason: "account_deletion" });
      return { status: "completed", counts: {} as never };
    },
  };
}

const zero = (): Counters => ({ list: 0, batchAuth: 0, batchCompleted: 0, singleAuth: 0, singleCompleted: 0 });

test("B1 1,050 owners on the emulators: batch lookups, cap, resume, re-run no-op, only gone owners cleaned", async () => {
  await clearCollection("userPrivateMedia");
  await clearCollection("avatarMediaCleanupRequests");
  await db.collection(SCHEDULER_CHECKPOINT_COLLECTION).doc(DELETED_ACCOUNT_AVATAR_PURGE_CHECKPOINT_ID).delete();

  const rows: Array<{ ref: DocumentReference; data: Record<string, unknown> }> = [];
  const authUsers: Array<{ uid: string; disabled?: boolean }> = [];
  for (let i = 0; i < OWNERS; i += 1) {
    rows.push({ ref: db.collection("userPrivateMedia").doc(ownerUid(i)), data: { marker: "keep" } });
    // Owner 0 is a disabled account: disabled is NOT deleted.
    if (!isGone(i)) authUsers.push({ uid: ownerUid(i), ...(i === 0 ? { disabled: true } : {}) });
  }
  // Fixture-shaped ids are never treated as accounts.
  for (const id of ["avatar_live_fixture_user_v3", "avatar_smoke_npfix_2"]) {
    rows.push({ ref: db.collection("userPrivateMedia").doc(id), data: { marker: "keep" } });
  }
  await writeAll(rows);
  for (let i = 0; i < authUsers.length; i += 1000) {
    const imported = await getAuth().importUsers(authUsers.slice(i, i + 1000));
    assert.equal(imported.failureCount, 0);
  }
  const goneUids = Array.from({ length: OWNERS }, (_, i) => i).filter(isGone).map(ownerUid);
  assert.equal(goneUids.length, 50);

  // Old shape, measured read-only: one get + one Auth lookup per owner, in sequence.
  const legacyCounters = zero();
  const legacyDeps = countedDeps([], legacyCounters);
  const legacyStarted = Date.now();
  let legacyMissing = 0;
  for (const uid of rows.map((row) => row.ref.id).sort()) {
    if (!/^[A-Za-z0-9_-]{28}$/.test(uid)) continue;
    if (await legacyDeps.cleanupAlreadyCompleted(uid)) continue;
    if (!(await legacyDeps.authUserExists(uid))) legacyMissing += 1;
  }
  const legacyMs = Date.now() - legacyStarted;
  assert.equal(legacyMissing, 50);

  const cleaned: string[] = [];
  const counters = zero();
  const started = Date.now();
  const first = await purgeAvatarPrivateMediaForDeletedAccounts(countedDeps(cleaned, counters), { limit: 25 });
  const ms = Date.now() - started;
  assert.equal(first.scanned, OWNERS + 2);
  assert.equal(first.unclassifiedIdentity, 2);
  assert.equal(first.authPresent, 1000);
  assert.equal(first.authMissing, 50);
  assert.equal(first.purged, 25);
  assert.equal(first.deferred, 25);
  assert.equal(first.errors, 0);
  assert.deepEqual(cleaned, goneUids.slice(0, 25));
  assert.equal(counters.singleCompleted, 0);
  assert.equal(counters.singleAuth, 50, "only owners the batch did not report were confirmed one by one");
  assert.ok(counters.batchAuth <= 11 && counters.batchCompleted <= 11);
  console.log(
    `MEASURE avatar: old shape = ${legacyCounters.singleCompleted} gets + ${legacyCounters.singleAuth} Auth lookups / ${legacyMs} ms sequential; ` +
      `new shape = ${counters.list} id pages + ${counters.batchCompleted} batch gets + ${counters.batchAuth} batch Auth + ${counters.singleAuth} single Auth / ${ms} ms`
  );

  const stored = await readIdScanCheckpoint(db, DELETED_ACCOUNT_AVATAR_PURGE_CHECKPOINT_ID);
  assert.ok(stored.cursor && stored.cursor < goneUids[25], "resume before the first deferred owner");
  assert.deepEqual(stored.retryIds, []);

  const secondCounters = zero();
  const second = await purgeAvatarPrivateMediaForDeletedAccounts(countedDeps(cleaned, secondCounters), { limit: 25 });
  assert.equal(second.purged, 25);
  assert.equal(second.deferred, 0);
  assert.ok(second.scanned < OWNERS, "the second run did not start over");
  assert.deepEqual(cleaned, goneUids, "each gone owner cleaned once, in id order");
  assert.equal((await readIdScanCheckpoint(db, DELETED_ACCOUNT_AVATAR_PURGE_CHECKPOINT_ID)).cursor, null);

  const third = await purgeAvatarPrivateMediaForDeletedAccounts(countedDeps(cleaned, zero()), { limit: 25 });
  assert.equal(third.purged, 0);
  assert.equal(third.alreadyCompleted, 50);
  assert.equal(third.authPresent, 1000);
  assert.equal(cleaned.length, 50, "a completed purge re-run is a no-op");

  // Nothing of a live (or disabled) owner was touched.
  const requests = await db.collection("avatarMediaCleanupRequests").get();
  assert.equal(requests.size, 50);
  assert.deepEqual(requests.docs.map((doc) => doc.id).sort(), goneUids.map(requestIdFor).sort());
  assert.ok(!cleaned.includes(ownerUid(0)), "a disabled account is not a deleted account");
  assert.equal((await db.collection("userPrivateMedia").doc(ownerUid(1)).get()).get("marker"), "keep");
});
