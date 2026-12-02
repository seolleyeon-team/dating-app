/**
 * RES-07 — deleted-account avatar media purge at scale (no Firestore; the
 * dependency seam is faked and every lookup is counted).
 *
 * Covered: the old shape never reaches an owner behind the first 5,000 ids;
 * the resumable scan does; the purge cap, a failing owner, overlapping runs,
 * an interrupted run, the Auth authority (only the single lookup may call an
 * owner missing) and a completed re-run.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  DELETED_ACCOUNT_PURGE_SCAN_LIMIT,
  purgeAvatarPrivateMediaForDeletedAccounts,
  type DeletedAccountAvatarPurgeDeps,
} from "./accountDeletionAvatarMediaPurge";
import type { CleanupOperation } from "./avatarCleanup";
import type { IdScanCheckpoint } from "./shared/scanCheckpoint";

type World = {
  /** userPrivateMedia ids in document-id order. */
  owners: string[];
  /** Owners whose Firebase Auth account exists. */
  auth: Set<string>;
  completed: Set<string>;
  /** Effective cleanups (an idempotent re-run of a completed one is not one). */
  cleaned: string[];
  cleanupCalls: string[];
  failCleanupFor: Set<string>;
  failAuthFor: Set<string>;
  checkpoint: IdScanCheckpoint;
  calls: {
    listPages: number;
    singleCompleted: number;
    singleAuth: number;
    batchCompleted: number;
    batchAuth: number;
  };
};

function owner(index: number): string {
  // 28 url-safe characters, like a Firebase Auth uid; sorted by index.
  return `u${String(index).padStart(27, "0")}`;
}

function world(count: number, gone: number[]): World {
  const owners = Array.from({ length: count }, (_, i) => owner(i));
  const goneSet = new Set(gone.map(owner));
  return {
    owners,
    auth: new Set(owners.filter((uid) => !goneSet.has(uid))),
    completed: new Set(),
    cleaned: [],
    cleanupCalls: [],
    failCleanupFor: new Set(),
    failAuthFor: new Set(),
    checkpoint: { cursor: null, retryIds: [] },
    calls: { listPages: 0, singleCompleted: 0, singleAuth: 0, batchCompleted: 0, batchAuth: 0 },
  };
}

function deps(
  w: World,
  options: { batch?: boolean; checkpoint?: boolean } = {}
): DeletedAccountAvatarPurgeDeps {
  const base: DeletedAccountAvatarPurgeDeps = {
    async listPrivateMediaOwnerUids(pageSize, startAfter) {
      w.calls.listPages += 1;
      const start = startAfter ? w.owners.findIndex((uid) => uid > startAfter) : 0;
      return start < 0 ? [] : w.owners.slice(start, start + pageSize);
    },
    async authUserExists(uid) {
      w.calls.singleAuth += 1;
      if (w.failAuthFor.has(uid)) throw new Error("auth/internal-error");
      return w.auth.has(uid);
    },
    async cleanupAlreadyCompleted(uid) {
      w.calls.singleCompleted += 1;
      return w.completed.has(uid);
    },
    async planCleanup() {
      return [{ kind: "sanitizePrivateMedia", reason: "account_deletion" }] as CleanupOperation[];
    },
    async runCleanup(uid) {
      w.cleanupCalls.push(uid);
      if (w.failCleanupFor.has(uid)) throw new Error("storage unavailable");
      // The real contract is idempotent per (uid, request id).
      if (!w.completed.has(uid)) {
        w.completed.add(uid);
        w.cleaned.push(uid);
      }
      return { status: "completed", counts: {} as never };
    },
  };
  if (options.batch !== false) {
    base.authUsersPresent = async (uids) => {
      w.calls.batchAuth += 1;
      return new Set(uids.filter((uid) => w.auth.has(uid)));
    };
    base.cleanupsAlreadyCompleted = async (uids) => {
      w.calls.batchCompleted += 1;
      return new Set(uids.filter((uid) => w.completed.has(uid)));
    };
  }
  if (options.checkpoint !== false) {
    base.loadCheckpoint = async () => ({
      cursor: w.checkpoint.cursor,
      retryIds: [...w.checkpoint.retryIds],
    });
    base.saveCheckpoint = async (checkpoint) => {
      w.checkpoint = { cursor: checkpoint.cursor, retryIds: [...checkpoint.retryIds] };
    };
  }
  return base;
}

/**
 * The scan as it was before RES-07: from the first id every run, at most
 * DELETED_ACCOUNT_PURGE_SCAN_LIMIT ids, one completed-lookup and one Auth
 * lookup per owner, one owner at a time.
 */
async function legacyRun(w: World, limit = 25): Promise<{ scanned: number; purged: number }> {
  const d = deps(w, { batch: false, checkpoint: false });
  const uids = w.owners.slice(0, DELETED_ACCOUNT_PURGE_SCAN_LIMIT);
  let purged = 0;
  for (const uid of uids) {
    if (await d.cleanupAlreadyCompleted(uid)) continue;
    if (await d.authUserExists(uid)) continue;
    if (purged >= limit) continue;
    await d.runCleanup(uid);
    purged += 1;
  }
  return { scanned: uids.length, purged };
}

test("BUG REPRODUCED (old shape): an owner behind the first 5,000 ids is never examined, at 10,000 lookups a run", async () => {
  const w = world(6000, [5500, 5999]);
  for (let run = 0; run < 3; run += 1) {
    const result = await legacyRun(w);
    assert.equal(result.scanned, 5000);
    assert.equal(result.purged, 0);
  }
  assert.deepEqual(w.cleaned, []);
  assert.equal(w.calls.singleCompleted + w.calls.singleAuth, 3 * 10_000);
});

test("FIX: the resumable scan reaches every owner across runs with two batch lookups per 100 owners", async () => {
  const w = world(6000, [5500, 5999]);
  const first = await purgeAvatarPrivateMediaForDeletedAccounts(deps(w));
  assert.equal(first.scanned, 5000, "one run is still bounded");
  assert.equal(first.exhausted, false);
  assert.equal(first.purged, 0);
  assert.equal(w.checkpoint.cursor, owner(4999));
  assert.equal(w.calls.batchCompleted + w.calls.batchAuth, 100, "50 pages x 2 batch lookups");
  assert.equal(w.calls.singleAuth + w.calls.singleCompleted, 0, "no per-owner lookup for a live owner");

  const second = await purgeAvatarPrivateMediaForDeletedAccounts(deps(w));
  assert.equal(second.scanned, 1000);
  assert.equal(second.exhausted, true);
  assert.equal(second.purged, 2);
  assert.deepEqual(w.cleaned, [owner(5500), owner(5999)]);
  assert.equal(w.calls.singleAuth, 2, "only the two candidates were confirmed by a single lookup");
  assert.equal(w.checkpoint.cursor, null, "a finished pass starts over");

  // A whole further pass (two runs) is a no-op: completed owners short-circuit.
  const third = await purgeAvatarPrivateMediaForDeletedAccounts(deps(w));
  const fourth = await purgeAvatarPrivateMediaForDeletedAccounts(deps(w));
  assert.equal(third.purged + fourth.purged, 0);
  assert.equal(third.alreadyCompleted + fourth.alreadyCompleted, 2);
  assert.equal(fourth.exhausted, true);
  assert.equal(w.cleanupCalls.length, 2);
  assert.deepEqual(w.cleaned, [owner(5500), owner(5999)], "a completed purge re-run is a no-op");
});

test("1,200 owners, 30 gone, cap 25: the rest is purged by the next run, which resumes at the first deferred owner", async () => {
  const gone = Array.from({ length: 30 }, (_, i) => 40 * i + 7);
  const w = world(1200, gone);
  const first = await purgeAvatarPrivateMediaForDeletedAccounts(deps(w), { limit: 25 });
  assert.equal(first.scanned, 1200);
  assert.equal(first.authMissing, 30);
  assert.equal(first.purged, 25);
  assert.equal(first.deferred, 5);
  assert.equal(w.checkpoint.cursor, owner(gone[25] - 1), "resume right before the first deferred owner");

  const listedBefore = w.calls.listPages;
  const second = await purgeAvatarPrivateMediaForDeletedAccounts(deps(w), { limit: 25 });
  assert.equal(second.purged, 5);
  assert.equal(second.deferred, 0);
  assert.equal(second.scanned, 1200 - gone[25], "the second run did not start over");
  assert.ok(w.calls.listPages - listedBefore <= 3);
  assert.deepEqual(w.cleaned, gone.map(owner), "each gone owner cleaned once, in order");
  assert.deepEqual([...new Set(w.cleanupCalls)].sort(), gone.map(owner).sort(), "no other owner was touched");
  assert.equal(w.checkpoint.cursor, null);
});

test("a failing owner does not block the others and is retried first in the next run", async () => {
  const w = world(300, [10, 150, 290]);
  w.failCleanupFor.add(owner(10));
  const first = await purgeAvatarPrivateMediaForDeletedAccounts(deps(w));
  assert.equal(first.errors, 1);
  assert.equal(first.purged, 2);
  assert.deepEqual(w.cleaned, [owner(150), owner(290)]);
  assert.deepEqual(w.checkpoint.retryIds, [owner(10)]);

  // Still failing: stays on the retry list, nothing else is disturbed.
  const second = await purgeAvatarPrivateMediaForDeletedAccounts(deps(w));
  assert.equal(second.retried, 1);
  assert.equal(second.errors, 1, "attempted once per run, not once more by the scan");
  assert.deepEqual(w.cleaned, [owner(150), owner(290)]);
  assert.deepEqual(w.checkpoint.retryIds, [owner(10)]);

  w.failCleanupFor.clear();
  const callsBefore = w.cleanupCalls.length;
  const third = await purgeAvatarPrivateMediaForDeletedAccounts(deps(w));
  assert.equal(third.retried, 1);
  assert.equal(w.cleanupCalls[callsBefore], owner(10), "the retry list is handled before the scan");
  assert.deepEqual(w.cleaned, [owner(150), owner(290), owner(10)]);
  assert.deepEqual(w.checkpoint.retryIds, []);
});

test("an Auth lookup error never counts as 'account missing': nothing is purged, the owner is retried", async () => {
  const w = world(120, [5, 60]);
  w.failAuthFor.add(owner(5));
  const first = await purgeAvatarPrivateMediaForDeletedAccounts(deps(w));
  assert.equal(first.errors, 1);
  assert.deepEqual(w.cleaned, [owner(60)]);
  assert.ok(!w.cleanupCalls.includes(owner(5)));
  assert.deepEqual(w.checkpoint.retryIds, [owner(5)]);

  w.failAuthFor.clear();
  await purgeAvatarPrivateMediaForDeletedAccounts(deps(w));
  assert.deepEqual(w.cleaned, [owner(60), owner(5)]);
});

test("the batch lookup can only skip: an owner it does not report is purged only if the single lookup agrees", async () => {
  const w = world(50, []);
  const d = deps(w);
  // A batch lookup that (wrongly) reports nobody as present.
  d.authUsersPresent = async () => new Set();
  const summary = await purgeAvatarPrivateMediaForDeletedAccounts(d);
  assert.equal(summary.authPresent, 50);
  assert.equal(summary.authMissing, 0);
  assert.equal(w.calls.singleAuth, 50, "every owner was confirmed individually");
  assert.deepEqual(w.cleanupCalls, []);
});

test("failing batch lookups fall back to the per-owner lookups with the same outcome", async () => {
  const w = world(230, [3, 222]);
  const d = deps(w);
  d.authUsersPresent = async () => {
    throw new Error("auth batch unavailable");
  };
  d.cleanupsAlreadyCompleted = async () => {
    throw new Error("firestore batch unavailable");
  };
  const summary = await purgeAvatarPrivateMediaForDeletedAccounts(d);
  assert.equal(summary.errors, 0);
  assert.equal(summary.scanned, 230);
  assert.equal(summary.authPresent, 228);
  assert.equal(summary.purged, 2);
  assert.deepEqual(w.cleaned, [owner(3), owner(222)]);
  assert.equal(w.calls.singleCompleted, 230);
  assert.equal(w.calls.singleAuth, 230);
});

test("overlapping runs clean each gone owner once and touch nobody else", async () => {
  const gone = [1, 99, 100, 101, 250, 399];
  const w = world(400, gone);
  const [a, b] = await Promise.all([
    purgeAvatarPrivateMediaForDeletedAccounts(deps(w)),
    purgeAvatarPrivateMediaForDeletedAccounts(deps(w)),
  ]);
  assert.equal(a.errors + b.errors, 0);
  assert.deepEqual([...w.cleaned].sort(), gone.map(owner).sort());
  assert.equal(new Set(w.cleaned).size, w.cleaned.length, "no owner cleaned twice");
  assert.ok(w.cleanupCalls.every((uid) => gone.map(owner).includes(uid)));
  // The stored position is a valid one: the next run finds nothing left.
  const next = await purgeAvatarPrivateMediaForDeletedAccounts(deps(w));
  assert.equal(next.purged, 0);
  assert.equal(next.authMissing, 0);
});

test("a run cut off by its time budget resumes where it stopped and skips nobody", async () => {
  const gone = [50, 450, 750];
  const w = world(900, gone);
  let scannedTotal = 0;
  let runs = 0;
  for (; runs < 10; runs += 1) {
    // The clock jumps past the budget after three pages have been listed.
    const listedAtStart = w.calls.listPages;
    const summary = await purgeAvatarPrivateMediaForDeletedAccounts(deps(w), {
      timeBudgetMs: 1000,
      nowMs: () => (w.calls.listPages - listedAtStart >= 3 ? 5000 : 0),
    });
    scannedTotal += summary.scanned;
    if (summary.exhausted) break;
    assert.equal(summary.scanned, 300, "three pages per run");
    assert.notEqual(w.checkpoint.cursor, null);
  }
  assert.equal(runs, 3, "three runs of three pages cover 900 owners; the fourth only finds the end");
  assert.equal(scannedTotal, 900, "every owner examined exactly once across the runs");
  assert.deepEqual(w.cleaned, gone.map(owner));
});

test("a dry run neither reads nor moves the stored position and applies nothing", async () => {
  const w = world(150, [20]);
  w.checkpoint = { cursor: owner(100), retryIds: [owner(3)] };
  const summary = await purgeAvatarPrivateMediaForDeletedAccounts(deps(w), { dryRun: true });
  assert.equal(summary.scanned, 150, "previewed from the first id");
  assert.equal(summary.candidates.length, 1);
  assert.equal(summary.purged, 0);
  assert.deepEqual(w.cleanupCalls, []);
  assert.deepEqual(w.checkpoint, { cursor: owner(100), retryIds: [owner(3)] });
});
