/**
 * Event team cleanup for account deletion.
 *
 * Real schema (eventTeamSetups):
 * - leaderUserId
 * - acceptedUserIds
 * - pendingInviteeIds
 *
 * Legacy / derived fields (memberUids) must NOT be the sole query key.
 */

import {
  FieldPath,
  FieldValue,
  type DocumentReference,
  type Firestore,
  type Query,
} from "firebase-admin/firestore";

import { DELETED_USER_DISPLAY_NAME } from "./accountDeletionConstants";
import { runWithConcurrency } from "./shared/boundedConcurrency";
import {
  readIdScanCheckpoint,
  writeIdScanCheckpoint,
} from "./shared/scanCheckpoint";

export { DELETED_USER_DISPLAY_NAME };

export type EventTeamLifecycleStatus =
  | "forming"
  | "active"
  | "cancelled"
  | "completed"
  | "empty"
  | "archived"
  | "purge_pending"
  | "purged";

export type EventTeamCleanupPlan = {
  teamSetupId: string;
  acceptedUserIds: string[];
  pendingInviteeIds: string[];
  leaderUserId: string;
  status: EventTeamLifecycleStatus;
  invalidateInviteIds: string[];
  empty: boolean;
};

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((v) => asString(v)).filter(Boolean);
}

function requirePathSegment(value: string, field: string): string {
  const segment = value.trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(segment)) {
    throw new Error(`${field} is invalid`);
  }
  return segment;
}

export function planEventTeamMemberRemoval(params: {
  uid: string;
  teamSetupId: string;
  data: Record<string, unknown>;
  inviteIds?: string[];
}): EventTeamCleanupPlan {
  const uid = requirePathSegment(params.uid, "uid");
  const acceptedUserIds = asStringList(params.data.acceptedUserIds).filter(
    (id) => id !== uid
  );
  const pendingInviteeIds = asStringList(params.data.pendingInviteeIds).filter(
    (id) => id !== uid
  );
  let leaderUserId = asString(params.data.leaderUserId);
  if (leaderUserId === uid) {
    leaderUserId = acceptedUserIds[0] ?? "";
  }
  const empty = acceptedUserIds.length === 0;
  const priorStatus = asString(params.data.status);
  let status: EventTeamLifecycleStatus;
  if (empty) {
    status = "empty";
  } else if (priorStatus === "completed" || priorStatus === "cancelled") {
    status = priorStatus;
  } else if (acceptedUserIds.length >= 3) {
    status = "active";
  } else {
    status = "forming";
  }

  return {
    teamSetupId: params.teamSetupId,
    acceptedUserIds,
    pendingInviteeIds,
    leaderUserId,
    status: empty ? "purge_pending" : status,
    invalidateInviteIds: params.inviteIds ?? [],
    empty,
  };
}

/** A stored `purgeAfter` in any shape the purge itself accepts, or null. */
function readPurgeAfter(raw: unknown): Date | null {
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  if (raw && typeof raw === "object" && typeof (raw as { toDate?: unknown }).toDate === "function") {
    const date = (raw as { toDate: () => Date }).toDate();
    return date instanceof Date && !Number.isNaN(date.getTime()) ? date : null;
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
}

/**
 * `current` is the team document the patch is applied to (read in the same
 * transaction).
 *
 * FND-BLINDX-9: the 30-day period of an emptied team starts ONCE, when the
 * last member leaves. A later pass over a team that is already empty (another
 * deletion that still lists the team — a pending invitee, a retried cleanup,
 * a re-run) used to write a new `purgeAfter`, so the period started again and
 * the team could outlive its 30 days indefinitely. An existing deadline of an
 * already-emptied team is kept as it is.
 */
export function buildEventTeamCleanupPatch(
  plan: EventTeamCleanupPlan,
  current: Record<string, unknown> | null = null
): Record<string, unknown> {
  const patch: Record<string, unknown> = {
    acceptedUserIds: plan.acceptedUserIds,
    pendingInviteeIds: plan.pendingInviteeIds,
    leaderUserId: plan.leaderUserId,
    memberUids: plan.acceptedUserIds,
    memberCount: plan.acceptedUserIds.length,
    status: plan.status,
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (plan.empty) {
    patch.lifecycleStatus = "purge_pending";
    const alreadyEmptied =
      current != null &&
      (asString(current.lifecycleStatus) === "purge_pending" ||
        asString(current.status) === "purge_pending" ||
        asString(current.status) === "empty") &&
      readPurgeAfter(current.purgeAfter) != null;
    if (!alreadyEmptied) {
      patch.purgeAfter = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
      patch.emptyReason = "account_deletion_last_member";
    }
  }
  return patch;
}

export async function loadEventTeamSetupIdsForUser(
  firestore: Firestore,
  uid: string
): Promise<string[]> {
  const safeUid = requirePathSegment(uid, "uid");
  const [byAccepted, byLeader, byPending] = await Promise.all([
    firestore
      .collection("eventTeamSetups")
      .where("acceptedUserIds", "array-contains", safeUid)
      .get(),
    firestore
      .collection("eventTeamSetups")
      .where("leaderUserId", "==", safeUid)
      .get(),
    firestore
      .collection("eventTeamSetups")
      .where("pendingInviteeIds", "array-contains", safeUid)
      .get(),
  ]);
  return [
    ...new Set([
      ...byAccepted.docs.map((d) => d.id),
      ...byLeader.docs.map((d) => d.id),
      ...byPending.docs.map((d) => d.id),
    ]),
  ];
}

export async function loadEventTeamInviteIdsForUser(
  firestore: Firestore,
  uid: string
): Promise<string[]> {
  const safeUid = requirePathSegment(uid, "uid");
  const [asInviter, asInvitee] = await Promise.all([
    firestore
      .collection("eventTeamInvites")
      .where("inviterUserId", "==", safeUid)
      .get(),
    firestore
      .collection("eventTeamInvites")
      .where("inviteeUserId", "==", safeUid)
      .get(),
  ]);
  return [
    ...new Set([
      ...asInviter.docs.map((d) => d.id),
      ...asInvitee.docs.map((d) => d.id),
    ]),
  ];
}

export async function applyEventTeamMemberRemoval(
  firestore: Firestore,
  uid: string,
  teamSetupId: string,
  options: { dryRun?: boolean } = {}
): Promise<EventTeamCleanupPlan> {
  const safeUid = requirePathSegment(uid, "uid");
  const safeTeamId = requirePathSegment(teamSetupId, "teamSetupId");
  const ref = firestore.collection("eventTeamSetups").doc(safeTeamId);
  const snap = await ref.get();
  if (!snap.exists) {
    return {
      teamSetupId: safeTeamId,
      acceptedUserIds: [],
      pendingInviteeIds: [],
      leaderUserId: "",
      status: "purged",
      invalidateInviteIds: [],
      empty: true,
    };
  }

  const inviteSnap = await firestore
    .collection("eventTeamInvites")
    .where("teamSetupId", "==", safeTeamId)
    .where("status", "==", "pending")
    .get();
  const relatedInviteIds = inviteSnap.docs
    .filter((doc) => {
      const data = doc.data() ?? {};
      return (
        asString(data.inviterUserId) === safeUid ||
        asString(data.inviteeUserId) === safeUid ||
        // Empty team: invalidate all pending invites
        true
      );
    })
    .map((doc) => doc.id);

  const plan = planEventTeamMemberRemoval({
    uid: safeUid,
    teamSetupId: safeTeamId,
    data: (snap.data() ?? {}) as Record<string, unknown>,
    inviteIds: relatedInviteIds,
  });

  // Only invalidate invites involving the deleted user unless team becomes empty.
  const inviteIdsToInvalidate = plan.empty
    ? relatedInviteIds
    : inviteSnap.docs
        .filter((doc) => {
          const data = doc.data() ?? {};
          return (
            asString(data.inviterUserId) === safeUid ||
            asString(data.inviteeUserId) === safeUid
          );
        })
        .map((doc) => doc.id);
  plan.invalidateInviteIds = inviteIdsToInvalidate;

  if (options.dryRun) return plan;

  await firestore.runTransaction(async (tx) => {
    const fresh = await tx.get(ref);
    if (!fresh.exists) return;
    const freshPlan = planEventTeamMemberRemoval({
      uid: safeUid,
      teamSetupId: safeTeamId,
      data: (fresh.data() ?? {}) as Record<string, unknown>,
      inviteIds: inviteIdsToInvalidate,
    });
    freshPlan.invalidateInviteIds = inviteIdsToInvalidate;
    const patch = buildEventTeamCleanupPatch(
      freshPlan,
      (fresh.data() ?? {}) as Record<string, unknown>
    );
    // Scrub deleted user snapshot entries if present.
    const membersSnapshot = Array.isArray(fresh.data()?.membersSnapshot)
      ? (fresh.data()?.membersSnapshot as unknown[])
          .map((item) => {
            if (!item || typeof item !== "object") return item;
            const row = item as Record<string, unknown>;
            if (asString(row.uid) !== safeUid && asString(row.userId) !== safeUid) {
              return item;
            }
            return {
              ...row,
              displayName: DELETED_USER_DISPLAY_NAME,
              nickname: DELETED_USER_DISPLAY_NAME,
              avatarUrl: null,
              photoUrl: null,
            };
          })
          .filter((item) => {
            if (!item || typeof item !== "object") return true;
            const row = item as Record<string, unknown>;
            // Drop snapshot entirely when team empty; otherwise keep anonymized row removed
            return (
              asString(row.uid) !== safeUid && asString(row.userId) !== safeUid
            );
          })
      : undefined;
    if (membersSnapshot) {
      patch.membersSnapshot = membersSnapshot;
    }
    tx.set(ref, patch, { merge: true });
    for (const inviteId of inviteIdsToInvalidate) {
      tx.set(
        firestore.collection("eventTeamInvites").doc(inviteId),
        {
          status: "cancelled",
          cancelledReason: "account_deletion",
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }
  });

  return plan;
}

export function shouldPurgeEmptyEventTeam(doc: {
  status?: unknown;
  lifecycleStatus?: unknown;
  legalHold?: unknown;
  purgeAfter?: { toDate?: () => Date } | Date | string | null;
  now?: Date;
}): boolean {
  if (doc.legalHold === true) return false;
  const status = asString(doc.status);
  const lifecycle = asString(doc.lifecycleStatus);
  if (status !== "empty" && status !== "purge_pending" && lifecycle !== "purge_pending") {
    return false;
  }
  const now = doc.now ?? new Date();
  const raw = doc.purgeAfter;
  let purgeAfter: Date | null = null;
  if (raw instanceof Date) purgeAfter = raw;
  else if (raw && typeof raw === "object" && typeof raw.toDate === "function") {
    purgeAfter = raw.toDate();
  } else if (typeof raw === "string" && raw.trim()) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) purgeAfter = parsed;
  }
  if (!purgeAfter) return false;
  return purgeAfter.getTime() <= now.getTime();
}

export const EMPTY_EVENT_TEAM_PURGE_CHECKPOINT_ID = "purgeEmptyEventTeams";

export type EmptyEventTeamPurgeResult = {
  /** Teams read by the status scan (due or not). */
  scanned: number;
  /** Teams purged now (dry run: teams that would be). */
  purged: number;
  /** Teams whose purge threw; they are retried first in the next run. */
  failed: number;
  /** Ids from the previous run's failures handled again in this run. */
  retried: number;
  pages: number;
  /** true when the scan reached the end of the empty / purge_pending set. */
  exhausted: boolean;
};

const DEFAULT_TEAM_PURGE_PAGE_SIZE = 200;
const DEFAULT_TEAM_PURGE_CONCURRENCY = 8;
const DEFAULT_TEAM_PURGE_MAX_DOCS = 20_000;
const DEFAULT_TEAM_PURGE_TIME_BUDGET_MS = 120_000;

function isDueEmptyTeam(data: Record<string, unknown> | undefined, now: Date): boolean {
  // FND-SCHED2-4: the scan selects by `status` alone. That is exact today —
  // the account-deletion cleanup is the only writer of `status`, it marks a
  // team only when its last accepted member left, and no writer can add a
  // member to a team without a leader — but the purge wipes the roster, so
  // "empty" is also checked on the document itself (scan page and the fresh
  // read inside the transaction) instead of resting on that reasoning.
  if (asStringList(data?.acceptedUserIds).length > 0) return false;
  return shouldPurgeEmptyEventTeam({
    status: data?.status,
    lifecycleStatus: data?.lifecycleStatus,
    legalHold: data?.legalHold,
    purgeAfter: (data?.purgeAfter ?? null) as never,
    now,
  });
}

/**
 * Purges one team if — re-read inside the transaction — it is still an empty
 * team past its purgeAfter and not on legal hold. Idempotent: a team that was
 * purged already (or revived, or put on hold meanwhile) is left untouched.
 */
export async function purgeEmptyEventTeamIfDue(
  firestore: Firestore,
  ref: DocumentReference,
  now: Date
): Promise<boolean> {
  return firestore.runTransaction(async (tx) => {
    const fresh = await tx.get(ref);
    if (!fresh.exists) return false;
    if (!isDueEmptyTeam(fresh.data() as Record<string, unknown> | undefined, now)) {
      return false;
    }
    tx.set(
      ref,
      {
        status: "purged",
        lifecycleStatus: "purged",
        acceptedUserIds: [],
        pendingInviteeIds: [],
        leaderUserId: "",
        memberUids: [],
        memberCount: 0,
        membersSnapshot: [],
        purgedAt: FieldValue.serverTimestamp(),
        purgedReason: "empty_team_ttl",
      },
      { merge: true }
    );
    return true;
  });
}

/**
 * RES-07: this used to read `status in [empty, purge_pending]` with a fixed
 * `limit(100)` and no cursor, i.e. the same first 100 document ids every
 * night. Teams that keep their status on purpose — not yet past purgeAfter
 * (up to 30 days) or on legal hold — fill that window, and from then on no
 * due team behind them was ever purged.
 *
 * Now the whole set is walked in document-id pages (same filter, so it is
 * served by the automatic single-field index; no composite index) until it
 * ends or the time / work budget is spent. An interrupted run stores the last
 * id it handled and the next run continues there. Each due team is purged in
 * its own transaction with bounded parallelism; a team whose purge fails is
 * counted, does not stop the others and is retried first in the next run.
 *
 * What is purged and when is unchanged: shouldPurgeEmptyEventTeam decides,
 * now also re-evaluated on a fresh read right before the write.
 */
export async function purgeEmptyEventTeams(
  firestore: Firestore,
  options: {
    /** Page size (documents read per query). */
    limit?: number;
    now?: Date;
    dryRun?: boolean;
    concurrency?: number;
    /** Upper bound of teams read per run; the next run continues. */
    maxDocs?: number;
    timeBudgetMs?: number;
    nowMs?: () => number;
    /** Test seam: replaces the per-team purge. */
    purgeTeam?: (ref: DocumentReference) => Promise<boolean>;
  } = {}
): Promise<EmptyEventTeamPurgeResult> {
  const pageSize = Math.max(1, options.limit ?? DEFAULT_TEAM_PURGE_PAGE_SIZE);
  const now = options.now ?? new Date();
  const dryRun = options.dryRun === true;
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_TEAM_PURGE_CONCURRENCY);
  const maxDocs = Math.max(1, options.maxDocs ?? DEFAULT_TEAM_PURGE_MAX_DOCS);
  const timeBudgetMs = options.timeBudgetMs ?? DEFAULT_TEAM_PURGE_TIME_BUDGET_MS;
  const nowMs = options.nowMs ?? (() => Date.now());
  const startedAt = nowMs();
  const outOfTime = () => nowMs() - startedAt >= timeBudgetMs;
  const purgeTeam =
    options.purgeTeam ??
    ((ref: DocumentReference) => purgeEmptyEventTeamIfDue(firestore, ref, now));
  const teams = firestore.collection("eventTeamSetups");

  const result: EmptyEventTeamPurgeResult = {
    scanned: 0,
    purged: 0,
    failed: 0,
    retried: 0,
    pages: 0,
    exhausted: false,
  };
  const failedIds: string[] = [];
  const purgeOne = async (ref: DocumentReference) => {
    try {
      if (await purgeTeam(ref)) result.purged += 1;
    } catch {
      result.failed += 1;
      failedIds.push(ref.id);
    }
  };

  // A dry run is a read-only preview of a whole pass: it neither uses nor
  // moves the stored position.
  const checkpoint = dryRun
    ? { cursor: null, retryIds: [] }
    : await readIdScanCheckpoint(firestore, EMPTY_EVENT_TEAM_PURGE_CHECKPOINT_ID);

  // The previous run's failures first. purgeTeam re-reads the team, so an id
  // that is no longer due (or no longer exists) is a no-op.
  const retryIds = [...new Set(checkpoint.retryIds)];
  const retriedIds = new Set<string>();
  if (retryIds.length > 0) {
    result.retried = await runWithConcurrency(
      retryIds,
      concurrency,
      (id) => {
        retriedIds.add(id);
        return purgeOne(teams.doc(id));
      },
      outOfTime
    );
    // Ids not reached before the budget ran out stay on the list.
    failedIds.push(...retryIds.slice(result.retried));
  }

  let cursor = checkpoint.cursor;
  for (;;) {
    if (outOfTime()) break;
    let query: Query = teams
      .where("status", "in", ["empty", "purge_pending"])
      .orderBy(FieldPath.documentId())
      .limit(pageSize);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    if (page.empty) {
      result.exhausted = true;
      break;
    }
    result.pages += 1;

    // Teams already handled from the retry list are not handled twice.
    const due = page.docs.filter(
      (doc) => !retriedIds.has(doc.id) && isDueEmptyTeam(doc.data(), now)
    );
    if (dryRun) {
      result.purged += due.length;
    } else {
      const started = await runWithConcurrency(
        due,
        concurrency,
        (doc) => purgeOne(doc.ref),
        outOfTime
      );
      if (started < due.length) {
        // Out of time inside the page: resume at the first team not started.
        const firstPending = page.docs.findIndex((doc) => doc.id === due[started].id);
        result.scanned += firstPending;
        if (firstPending > 0) cursor = page.docs[firstPending - 1].id;
        break;
      }
    }
    result.scanned += page.size;
    cursor = page.docs[page.docs.length - 1].id;
    if (page.size < pageSize) {
      result.exhausted = true;
      break;
    }
    if (result.scanned >= maxDocs) break;
  }

  if (!dryRun) {
    // A finished pass starts over next time; an interrupted one resumes.
    await writeIdScanCheckpoint(
      firestore,
      EMPTY_EVENT_TEAM_PURGE_CHECKPOINT_ID,
      { cursor: result.exhausted ? null : cursor, retryIds: [...new Set(failedIds)] },
      { ...result, durationMs: nowMs() - startedAt }
    );
  }
  return result;
}
