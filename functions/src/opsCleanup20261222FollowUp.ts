/**
 * D3 — read-only follow-up check of the emptied event teams (ledger 11, task
 * section 7.2 item 5).
 *
 * The teams the clean-up of 2026-12-13 emptied wait in `purge_pending` for
 * the existing 30-day purge (`purgeAccountDeletionRetention`, stage `teams`,
 * daily 04:30 Asia/Seoul). This prints how many wait, the earliest and
 * latest `purgeAfter`, how many are past due and still present, and why a
 * past-due team would not be purged (members again, legal hold, no date).
 * "Past due" is decided by the purge's own predicate
 * (`shouldPurgeEmptyEventTeam`), not by a copy of it.
 *
 * The recurrence of the other clean-ups of 2026-12-13 is checked with the
 * existing dry-run tools; the exact command lines are in
 * `scripts/ops_cleanup_20261222/README.md`. Nothing here writes.
 */
import { FieldPath, type Firestore } from "firebase-admin/firestore";

import { shouldPurgeEmptyEventTeam } from "./accountDeletionEventTeamCleanup";
import { bump } from "./opsCleanup20261222Common";
import { KST_OFFSET_MS } from "./shared/kstDate";

const DAY_MS = 24 * 60 * 60 * 1000;
/** `purgeAccountDeletionRetention`: "30 4 * * *", Asia/Seoul. */
const PURGE_RUN_MINUTE_OF_DAY_KST = 4 * 60 + 30;

function toDate(raw: unknown): Date | null {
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

/** The first daily purge run (04:30 Asia/Seoul) at or after `instantMs`. */
export function firstPurgeRunAtOrAfter(instantMs: number): number {
  const kst = instantMs + KST_OFFSET_MS;
  const dayStart = Math.floor(kst / DAY_MS) * DAY_MS;
  const sameDay = dayStart + PURGE_RUN_MINUTE_OF_DAY_KST * 60 * 1000;
  return (sameDay >= kst ? sameDay : sameDay + DAY_MS) - KST_OFFSET_MS;
}

export type FollowUpReport = {
  tool: "ops_cleanup_20261222/followup_checks";
  mode: "read-only";
  checkedAt: string;
  eventTeamSetups: {
    total: number;
    byStatus: Record<string, number>;
    byLifecycleStatus: Record<string, number>;
    /** Teams whose `status` or `lifecycleStatus` is `purge_pending` (or `status` `empty`). */
    purgePending: number;
    purged: number;
    earliestPurgeAfter: string | null;
    latestPurgeAfter: string | null;
    /** `purgeAfter` minus 30 days: when the period started (derived, not stored). */
    earliestPeriodStart: string | null;
    latestPeriodStart: string | null;
    /** The first scheduled purge run at or after the earliest / latest `purgeAfter`. */
    firstPurgeRunForEarliest: string | null;
    firstPurgeRunForLatest: string | null;
    notYetDue: number;
    /** Past `purgeAfter`, still present, and the purge would take it on its next run. */
    pastDueStillPresent: number;
    /** Past `purgeAfter` or undated, but the purge will NOT take it; by reason. */
    pendingButNotPurgeable: Record<string, number>;
  };
  meetingGroups: { total: number; byStatus: Record<string, number> };
};

function label(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z_]{1,40}$/.test(value) ? value : value == null ? "(none)" : "(other)";
}

export async function runFollowUpChecks(
  db: Firestore,
  options: { nowMs?: number; pageSize?: number } = {},
): Promise<FollowUpReport> {
  const nowMs = options.nowMs ?? Date.now();
  const now = new Date(nowMs);
  const pageSize = Math.max(1, Math.min(options.pageSize ?? 300, 300));
  const teams: FollowUpReport["eventTeamSetups"] = {
    total: 0,
    byStatus: {},
    byLifecycleStatus: {},
    purgePending: 0,
    purged: 0,
    earliestPurgeAfter: null,
    latestPurgeAfter: null,
    earliestPeriodStart: null,
    latestPeriodStart: null,
    firstPurgeRunForEarliest: null,
    firstPurgeRunForLatest: null,
    notYetDue: 0,
    pastDueStillPresent: 0,
    pendingButNotPurgeable: {},
  };
  let earliest: number | null = null;
  let latest: number | null = null;

  let last: string | null = null;
  for (;;) {
    let query = db
      .collection("eventTeamSetups")
      .orderBy(FieldPath.documentId())
      .select("status", "lifecycleStatus", "legalHold", "purgeAfter", "acceptedUserIds")
      .limit(pageSize);
    if (last) query = query.startAfter(last);
    const page = await query.get();
    for (const doc of page.docs) {
      const data = doc.data() as Record<string, unknown>;
      teams.total += 1;
      bump(teams.byStatus, label(data.status));
      bump(teams.byLifecycleStatus, label(data.lifecycleStatus));
      if (data.status === "purged" || data.lifecycleStatus === "purged") {
        teams.purged += 1;
        continue;
      }
      const pending =
        data.status === "purge_pending" || data.status === "empty" || data.lifecycleStatus === "purge_pending";
      if (!pending) continue;
      teams.purgePending += 1;
      const purgeAfter = toDate(data.purgeAfter);
      if (purgeAfter) {
        const ms = purgeAfter.getTime();
        earliest = earliest === null ? ms : Math.min(earliest, ms);
        latest = latest === null ? ms : Math.max(latest, ms);
      }
      const hasMembers =
        Array.isArray(data.acceptedUserIds) &&
        data.acceptedUserIds.some((value) => typeof value === "string" && value.trim() !== "");
      const wouldPurge =
        !hasMembers &&
        shouldPurgeEmptyEventTeam({
          status: data.status,
          lifecycleStatus: data.lifecycleStatus,
          legalHold: data.legalHold,
          purgeAfter: (data.purgeAfter ?? null) as never,
          now,
        });
      if (wouldPurge) {
        teams.pastDueStillPresent += 1;
      } else if (!purgeAfter) {
        bump(teams.pendingButNotPurgeable, "no_purge_after");
      } else if (purgeAfter.getTime() > nowMs) {
        teams.notYetDue += 1;
      } else if (data.legalHold === true) {
        bump(teams.pendingButNotPurgeable, "legal_hold");
      } else if (hasMembers) {
        bump(teams.pendingButNotPurgeable, "has_members");
      } else {
        bump(teams.pendingButNotPurgeable, "other");
      }
    }
    if (page.size < pageSize) break;
    last = page.docs[page.docs.length - 1].id;
  }
  const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());
  teams.earliestPurgeAfter = iso(earliest);
  teams.latestPurgeAfter = iso(latest);
  teams.earliestPeriodStart = iso(earliest === null ? null : earliest - 30 * DAY_MS);
  teams.latestPeriodStart = iso(latest === null ? null : latest - 30 * DAY_MS);
  teams.firstPurgeRunForEarliest = iso(earliest === null ? null : firstPurgeRunAtOrAfter(earliest));
  teams.firstPurgeRunForLatest = iso(latest === null ? null : firstPurgeRunAtOrAfter(latest));

  const groups: FollowUpReport["meetingGroups"] = { total: 0, byStatus: {} };
  last = null;
  for (;;) {
    let query = db.collection("meetingGroups").orderBy(FieldPath.documentId()).select("status").limit(pageSize);
    if (last) query = query.startAfter(last);
    const page = await query.get();
    for (const doc of page.docs) {
      groups.total += 1;
      bump(groups.byStatus, label(doc.get("status")));
    }
    if (page.size < pageSize) break;
    last = page.docs[page.docs.length - 1].id;
  }

  return {
    tool: "ops_cleanup_20261222/followup_checks",
    mode: "read-only",
    checkedAt: new Date(nowMs).toISOString(),
    eventTeamSetups: teams,
    meetingGroups: groups,
  };
}
