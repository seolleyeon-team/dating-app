import { createHash } from "crypto";
import { getAuth } from "firebase-admin/auth";
import { FieldPath, type Firestore } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";

import {
  createAvatarCleanupFirestoreExecutor,
  executeAvatarCleanup,
  planAvatarCleanup,
  type AvatarCleanupResponse,
  type CleanupOperation,
} from "./avatarCleanup";
import { runWithConcurrency } from "./shared/boundedConcurrency";
import {
  readIdScanCheckpoint,
  writeIdScanCheckpoint,
  type IdScanCheckpoint,
} from "./shared/scanCheckpoint";

/**
 * Deleted-account avatar private media purge.
 *
 * Ownership authority split (kept deliberately separate):
 *   - ACCOUNT DELETION (owner lifecycle)  -> this module, run from the daily
 *     accountDeletionRetentionPurge schedule.
 *   - GENERATION TERMINAL (source lifecycle) -> avatarSourceRetention
 *     (trigger + recoverAvatarSourceRetention).
 *
 * The app withdrawal path (UserService.withdrawAccount -> cleanupAvatarMedia
 * callable) is the primary purge. Identities removed from Firebase Auth by any
 * other path (console, tooling) never invoke it, so their userPrivateMedia,
 * candidates and private source objects were left behind. This pass reuses the
 * exact same cleanup plan (reason=account_deletion, same request idempotency,
 * same audit record) for owners whose Auth account no longer exists.
 */

export const DELETED_ACCOUNT_PURGE_REQUEST_ID = "account_deletion_auth_missing_v1";
export const DELETED_ACCOUNT_PURGE_REASON = "account_deletion" as const;

export type DeletedAccountAvatarPurgeCandidate = {
  uidHash: string;
  /** Operation kinds the cleanup plan would apply (dry-run evidence). */
  plannedOperations: Record<string, number>;
};

export type DeletedAccountAvatarPurgeSummary = {
  scanned: number;
  authPresent: number;
  authMissing: number;
  /** Owner ids that are not account identities (synthetic fixtures / smoke ids); never purged here. */
  unclassifiedIdentity: number;
  alreadyCompleted: number;
  purged: number;
  /** Auth-missing owners found beyond this run's purge cap; picked up next run. */
  deferred: number;
  errors: number;
  /** Owners from the previous run's failures handled again in this run. */
  retried: number;
  pages: number;
  /** true when the id scan reached the end of userPrivateMedia. */
  exhausted: boolean;
  dryRun: boolean;
  candidates: DeletedAccountAvatarPurgeCandidate[];
  unclassified: string[];
};

/**
 * Account identities are Firebase Auth uids (28 url-safe chars) or numeric
 * Kakao ids. Anything else in userPrivateMedia (e.g. `avatar_live_fixture_*`,
 * `avatar_smoke_*`, `avatar_azure_stage_*`) was written by fixture/smoke
 * tooling, never had an Auth account, and is test-data lifecycle - not an
 * account deletion. Those ids are reported for the test-data cleanup plan and
 * are never run through the account-deletion contract.
 */
export function isAccountIdentityShape(uid: string): boolean {
  return /^[A-Za-z0-9_-]{28}$/.test(uid) || /^[0-9]{6,20}$/.test(uid);
}

/** Upper bound on owner ids examined per run (cheap id-only reads). */
export const DELETED_ACCOUNT_PURGE_SCAN_LIMIT = 5000;

export const DELETED_ACCOUNT_AVATAR_PURGE_CHECKPOINT_ID =
  "purgeAvatarPrivateMediaForDeletedAccounts";

export type DeletedAccountAvatarPurgeDeps = {
  /**
   * One page of userPrivateMedia document ids (owner uids) in stable
   * document-id order, strictly after `startAfter` (from the first id when it
   * is null). Every owner must be reachable by the scan: the purge cap
   * (`limit`) bounds how many cleanups are applied per run, never how many
   * owners are examined.
   */
  listPrivateMediaOwnerUids(pageSize: number, startAfter?: string | null): Promise<string[]>;
  /**
   * True when the Firebase Auth account still exists (active or disabled).
   * This single lookup is the ONLY authority that may call an owner missing.
   */
  authUserExists(uid: string): Promise<boolean>;
  /** True when the idempotent cleanup request for this uid already completed. */
  cleanupAlreadyCompleted(uid: string): Promise<boolean>;
  /** Plans the cleanup without applying (dry-run evidence). */
  planCleanup(uid: string): Promise<CleanupOperation[]>;
  /** Applies the full idempotent cleanup contract for this uid. */
  runCleanup(uid: string): Promise<AvatarCleanupResponse>;
  /**
   * Optional batch pre-filter: the subset of `uids` whose Auth account is
   * known to exist. It only ever lets the scan SKIP an owner; an owner it
   * does not return is still confirmed through `authUserExists`.
   */
  authUsersPresent?(uids: string[]): Promise<Set<string>>;
  /** Optional batch form of `cleanupAlreadyCompleted`. */
  cleanupsAlreadyCompleted?(uids: string[]): Promise<Set<string>>;
  /** Resume state of the id scan; without it every run starts at the first id. */
  loadCheckpoint?(): Promise<IdScanCheckpoint>;
  saveCheckpoint?(checkpoint: IdScanCheckpoint, lastRun: Record<string, unknown>): Promise<void>;
};

export function uidHashForLog(uid: string): string {
  return createHash("sha256").update(uid).digest("hex").slice(0, 12);
}

function countOperations(operations: CleanupOperation[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const operation of operations) {
    counts[operation.kind] = (counts[operation.kind] ?? 0) + 1;
  }
  return counts;
}

const DEFAULT_PURGE_PAGE_SIZE = 100;
const DEFAULT_PURGE_CLASSIFY_CONCURRENCY = 8;
const DEFAULT_PURGE_TIME_BUDGET_MS = 240_000;

type OwnerVerdict = "completed" | "present" | "missing";

/**
 * RES-07: the scan used to restart from the first userPrivateMedia id on
 * every run, stop after DELETED_ACCOUNT_PURGE_SCAN_LIMIT ids, and spend one
 * Firestore get plus one Auth lookup per live owner, one owner at a time, on
 * the default 60 s timeout — so owners behind the first 5,000 ids were never
 * examined and a large collection could not even finish a run.
 *
 * Now a run resumes after the last owner the previous run handled
 * (`loadCheckpoint` / `saveCheckpoint`), classifies a page of owners with
 * batch lookups and bounded parallelism, and stops at a time budget. What is
 * purged is unchanged: only an owner whose single Auth lookup answers
 * "user not found" and whose cleanup request has not completed, at most
 * `limit` per run, through the same idempotent cleanup contract.
 *
 * Failure isolation: an owner whose lookup or cleanup throws is counted,
 * does not stop the others, and is handled again first in the next run.
 */
export async function purgeAvatarPrivateMediaForDeletedAccounts(
  deps: DeletedAccountAvatarPurgeDeps,
  options: {
    limit?: number;
    scanLimit?: number;
    dryRun?: boolean;
    pageSize?: number;
    concurrency?: number;
    timeBudgetMs?: number;
    nowMs?: () => number;
  } = {},
): Promise<DeletedAccountAvatarPurgeSummary> {
  const limit = Math.max(1, Math.min(options.limit ?? 25, 100));
  const scanLimit = Math.max(
    limit,
    Math.min(options.scanLimit ?? DELETED_ACCOUNT_PURGE_SCAN_LIMIT, DELETED_ACCOUNT_PURGE_SCAN_LIMIT),
  );
  const dryRun = options.dryRun === true;
  const pageSize = Math.max(1, Math.min(options.pageSize ?? DEFAULT_PURGE_PAGE_SIZE, 100));
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_PURGE_CLASSIFY_CONCURRENCY);
  const timeBudgetMs = options.timeBudgetMs ?? DEFAULT_PURGE_TIME_BUDGET_MS;
  const nowMs = options.nowMs ?? (() => Date.now());
  const startedAt = nowMs();
  const outOfTime = () => nowMs() - startedAt >= timeBudgetMs;
  const summary: DeletedAccountAvatarPurgeSummary = {
    scanned: 0,
    authPresent: 0,
    authMissing: 0,
    unclassifiedIdentity: 0,
    alreadyCompleted: 0,
    purged: 0,
    deferred: 0,
    errors: 0,
    retried: 0,
    pages: 0,
    exhausted: false,
    dryRun,
    candidates: [],
    unclassified: [],
  };
  const failedUids: string[] = [];
  const recordFailure = (uid: string, error: unknown) => {
    summary.errors += 1;
    failedUids.push(uid);
    logger.warn("deleted-account avatar media purge failed for one owner", {
      uidHash: uidHashForLog(uid),
      errorHash: createHash("sha256")
        .update(error instanceof Error ? error.message : String(error))
        .digest("hex")
        .slice(0, 16),
    });
  };

  /**
   * Classifies and, within the cap, purges one group of owner ids in the
   * given order. `onDeferred` receives each Auth-missing owner that was left
   * for a later run (cap or time budget reached).
   */
  const handleOwners = async (uids: string[], onDeferred: (uid: string) => void) => {
    const accountUids: string[] = [];
    for (const uid of uids) {
      if (isAccountIdentityShape(uid)) {
        accountUids.push(uid);
      } else {
        summary.unclassifiedIdentity += 1;
        summary.unclassified.push(uidHashForLog(uid));
      }
    }
    if (accountUids.length === 0) return;

    // Batch hints. A failing batch lookup only loses the shortcut: every
    // owner then goes through the per-owner lookups below.
    let completedHint: Set<string> | null = null;
    if (deps.cleanupsAlreadyCompleted) {
      try {
        completedHint = await deps.cleanupsAlreadyCompleted(accountUids);
      } catch {
        completedHint = null;
      }
    }
    let presentHint: Set<string> | null = null;
    if (deps.authUsersPresent) {
      const open = completedHint
        ? accountUids.filter((uid) => !completedHint?.has(uid))
        : accountUids;
      try {
        presentHint = open.length > 0 ? await deps.authUsersPresent(open) : new Set();
      } catch {
        presentHint = null;
      }
    }

    const verdicts = new Map<string, OwnerVerdict>();
    await runWithConcurrency(accountUids, concurrency, async (uid) => {
      try {
        const completed = completedHint
          ? completedHint.has(uid)
          : await deps.cleanupAlreadyCompleted(uid);
        if (completed) {
          verdicts.set(uid, "completed");
        } else if (presentHint?.has(uid)) {
          verdicts.set(uid, "present");
        } else {
          verdicts.set(uid, (await deps.authUserExists(uid)) ? "present" : "missing");
        }
      } catch (error) {
        recordFailure(uid, error);
      }
    });

    for (const uid of accountUids) {
      const verdict = verdicts.get(uid);
      if (verdict === "completed") summary.alreadyCompleted += 1;
      else if (verdict === "present") summary.authPresent += 1;
      if (verdict !== "missing") continue;

      summary.authMissing += 1;
      if (summary.candidates.length >= limit || outOfTime()) {
        summary.deferred += 1;
        onDeferred(uid);
        continue;
      }
      try {
        const plannedOperations = countOperations(await deps.planCleanup(uid));
        summary.candidates.push({ uidHash: uidHashForLog(uid), plannedOperations });
        if (dryRun) continue;
        await deps.runCleanup(uid);
        summary.purged += 1;
      } catch (error) {
        recordFailure(uid, error);
      }
    }
  };

  // A dry run is a read-only preview from the first id: it neither uses nor
  // moves the stored position.
  const useCheckpoint = !dryRun && !!deps.loadCheckpoint && !!deps.saveCheckpoint;
  const checkpoint: IdScanCheckpoint =
    useCheckpoint && deps.loadCheckpoint
      ? await deps.loadCheckpoint()
      : { cursor: null, retryIds: [] };

  // Owners whose handling failed in the previous run come first. One that is
  // deferred again (cap / time) stays on the retry list.
  const retriedUids = new Set(checkpoint.retryIds);
  if (retriedUids.size > 0) {
    summary.retried = retriedUids.size;
    await handleOwners([...retriedUids], (uid) => failedUids.push(uid));
  }

  let cursor = checkpoint.cursor;
  // Where the next run must resume when an owner was deferred: right before
  // the first deferred owner (undefined: nothing was deferred).
  let resumeBeforeDeferred: string | null | undefined;
  for (;;) {
    if (summary.scanned >= scanLimit || outOfTime()) break;
    const take = Math.min(pageSize, scanLimit - summary.scanned);
    const uids = await deps.listPrivateMediaOwnerUids(take, cursor);
    if (uids.length === 0) {
      summary.exhausted = true;
      break;
    }
    summary.pages += 1;
    summary.scanned += uids.length;
    const pageStart = cursor;
    // Owners already handled from the retry list are not handled twice.
    const pending = retriedUids.size > 0 ? uids.filter((uid) => !retriedUids.has(uid)) : uids;
    await handleOwners(pending, (uid) => {
      if (resumeBeforeDeferred !== undefined) return;
      const index = uids.indexOf(uid);
      resumeBeforeDeferred = index > 0 ? uids[index - 1] : pageStart;
    });
    cursor = uids[uids.length - 1];
    if (uids.length < take) {
      summary.exhausted = true;
      break;
    }
  }

  if (useCheckpoint && deps.saveCheckpoint) {
    // A finished pass starts over next time; an interrupted one resumes.
    const nextCursor =
      resumeBeforeDeferred !== undefined
        ? resumeBeforeDeferred
        : summary.exhausted
          ? null
          : cursor;
    await deps.saveCheckpoint(
      { cursor: nextCursor, retryIds: [...new Set(failedUids)] },
      {
        scanned: summary.scanned,
        purged: summary.purged,
        deferred: summary.deferred,
        errors: summary.errors,
        exhausted: summary.exhausted,
        durationMs: nowMs() - startedAt,
      },
    );
  }
  return summary;
}

export function createDeletedAccountAvatarPurgeDeps(
  firestore: Firestore,
): DeletedAccountAvatarPurgeDeps {
  const executorFor = (uid: string) =>
    createAvatarCleanupFirestoreExecutor(firestore, uid, null, {
      userDocPolicy: "skip_if_missing",
    });
  const requestIdFor = (uid: string) =>
    createHash("sha256")
      .update(`${uid}:${DELETED_ACCOUNT_PURGE_REQUEST_ID}:avatar_cleanup_v1`)
      .digest("hex")
      .slice(0, 32);
  return {
    async listPrivateMediaOwnerUids(pageSize, startAfter) {
      // Id-only page in document-id order so every owner is reachable
      // regardless of collection size; no document bodies are read here.
      let query = firestore
        .collection("userPrivateMedia")
        .orderBy(FieldPath.documentId())
        .select()
        .limit(pageSize);
      if (startAfter) query = query.startAfter(startAfter);
      const snap = await query.get();
      return snap.docs.map((doc) => doc.id);
    },
    async authUserExists(uid) {
      try {
        await getAuth().getUser(uid);
        return true;
      } catch (error) {
        const code =
          error && typeof error === "object" && "code" in error
            ? String((error as { code?: unknown }).code ?? "")
            : "";
        if (code === "auth/user-not-found") return false;
        throw error;
      }
    },
    async authUsersPresent(uids) {
      // Auth batch lookup accepts at most 100 identifiers per call.
      const present = new Set<string>();
      for (let i = 0; i < uids.length; i += 100) {
        const result = await getAuth().getUsers(
          uids.slice(i, i + 100).map((uid) => ({ uid })),
        );
        for (const user of result.users) present.add(user.uid);
      }
      return present;
    },
    async cleanupAlreadyCompleted(uid) {
      const snap = await firestore
        .collection("avatarMediaCleanupRequests")
        .doc(requestIdFor(uid))
        .get();
      return snap.exists && String(snap.get("status") ?? "") === "completed";
    },
    async cleanupsAlreadyCompleted(uids) {
      const completed = new Set<string>();
      if (uids.length === 0) return completed;
      const snaps = await firestore.getAll(
        ...uids.map((uid) =>
          firestore.collection("avatarMediaCleanupRequests").doc(requestIdFor(uid)),
        ),
      );
      snaps.forEach((snap, index) => {
        if (snap.exists && String(snap.get("status") ?? "") === "completed") {
          completed.add(uids[index]);
        }
      });
      return completed;
    },
    loadCheckpoint: () =>
      readIdScanCheckpoint(firestore, DELETED_ACCOUNT_AVATAR_PURGE_CHECKPOINT_ID),
    saveCheckpoint: (checkpoint, lastRun) =>
      writeIdScanCheckpoint(
        firestore,
        DELETED_ACCOUNT_AVATAR_PURGE_CHECKPOINT_ID,
        checkpoint,
        lastRun,
      ),
    async planCleanup(uid) {
      const executor = executorFor(uid);
      const docs = await executor.load(uid, requestIdFor(uid));
      return planAvatarCleanup({
        uid,
        requestId: requestIdFor(uid),
        reason: DELETED_ACCOUNT_PURGE_REASON,
        docs,
      }).operations;
    },
    async runCleanup(uid) {
      return executeAvatarCleanup({
        uid,
        clientRequestId: DELETED_ACCOUNT_PURGE_REQUEST_ID,
        reason: DELETED_ACCOUNT_PURGE_REASON,
        executor: executorFor(uid),
      });
    },
  };
}
