/**
 * OWNER-LEGAL-03 — the retention periods the owner fixed, pinned in one place.
 *
 * Each period also has behaviour tests next to its module
 * (safety/retentionPolicy.test.ts, safety/retentionEngine.emulator-test.ts,
 * communityReportClosure.emulator-test.ts, accountDeletionSocialCleanup.test.ts,
 * notificationDispatchLogRetention.test.ts). This file is the regression
 * guard for the NUMBERS and for where they may come from: a period is a
 * constant in source, reviewed in a pull request — never an environment key,
 * a Remote Config value or a caller's argument.
 *
 *   30 days     safety identifier of an ordinary withdrawal
 *   1 year      warning / confirmed violation, from the confirmation
 *   1 year      suspension record, from the END of the suspension
 *   3 years     review of a permanent-ban guard (never an automatic lift)
 *   at closure  report material of a closed case
 *   90 days     message text of a deleted account (direct assertion added here:
 *               the existing tests only checked that a date was set)
 *   30 days     an emptied team
 *   90 days     notification dispatch record (operating default, OWNER-Q-09)
 *
 * Static and pure: no Firestore.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  buildDeletedMessageAnonymizePatch,
  DEFAULT_DELETED_MESSAGE_RETENTION_DAYS,
  shouldPurgeDeletedAuthorMessage,
} from "./accountDeletionChatLifecycle";
import { buildEventTeamCleanupPatch, shouldPurgeEmptyEventTeam } from "./accountDeletionEventTeamCleanup";
import { RETENTION_PURGE_STAGE_ORDER } from "./accountDeletionRetentionPurge";
import {
  confirmedViolationRetention,
  CONFIRMED_VIOLATION_RETENTION_YEARS,
  isRetentionEnded,
  isRetentionReviewDue,
  openCaseRetention,
  ordinaryWithdrawalRetention,
  ORDINARY_WITHDRAWAL_RETENTION_DAYS,
  permanentBanRetention,
  PERMANENT_BAN_REVIEW_YEARS,
  suspensionRecordRetention,
  SUSPENSION_RECORD_RETENTION_YEARS,
  unsubstantiatedRetention,
} from "./safety/retentionPolicy";
import { buildDispatchLogRecord, NOTIFICATION_DISPATCH_LOG_RETENTION_MS } from "./shared/notify";

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 22, 3, 0, 0);
const src = (name: string) => readFileSync(join(__dirname, "..", "src", name), "utf8");

test("the five periods of the safety lifecycle, as numbers and at their exact boundary", () => {
  assert.deepEqual(
    [
      ORDINARY_WITHDRAWAL_RETENTION_DAYS,
      CONFIRMED_VIOLATION_RETENTION_YEARS,
      SUSPENSION_RECORD_RETENTION_YEARS,
      PERMANENT_BAN_REVIEW_YEARS,
    ],
    [30, 1, 1, 3]
  );

  // 30 days from the completed withdrawal.
  const withdrawal = ordinaryWithdrawalRetention(T0);
  assert.equal(withdrawal.expiresAtMs, T0 + 30 * DAY);
  assert.deepEqual([isRetentionEnded(withdrawal, T0 + 30 * DAY - 1), isRetentionEnded(withdrawal, T0 + 30 * DAY)], [false, true]);

  // 1 calendar year from the confirmation.
  const violation = confirmedViolationRetention(T0);
  assert.equal(violation.expiresAtMs, Date.UTC(2027, 11, 22, 3, 0, 0));
  assert.deepEqual([isRetentionEnded(violation, violation.expiresAtMs! - 1), isRetentionEnded(violation, violation.expiresAtMs!)], [false, true]);

  // 1 calendar year from the END of the suspension (its end, or an earlier lift) — not from its start.
  const ended = suspensionRecordRetention({ endsAtMs: T0 + 7 * DAY, liftedAtMs: null });
  assert.equal(ended.expiresAtMs, Date.UTC(2027, 11, 29, 3, 0, 0));
  const lifted = suspensionRecordRetention({ endsAtMs: T0 + 7 * DAY, liftedAtMs: T0 + 2 * DAY });
  assert.equal(lifted.expiresAtMs, Date.UTC(2027, 11, 24, 3, 0, 0));
  const running = suspensionRecordRetention({ endsAtMs: null, liftedAtMs: null });
  assert.deepEqual([running.retentionStartedAtMs, running.expiresAtMs], [null, null]);
  assert.equal(isRetentionEnded(running, T0 + 100 * 365 * DAY), false, "a suspension in force never expires by the clock");

  // Permanent ban: no expiry at all; a review is due at exactly 3 years.
  const ban = permanentBanRetention({ confirmedAtMs: T0 });
  assert.equal(ban.expiresAtMs, null);
  assert.equal(ban.reviewRequiredAtMs, Date.UTC(2029, 11, 22, 3, 0, 0));
  assert.deepEqual([isRetentionReviewDue(ban, ban.reviewRequiredAtMs! - 1), isRetentionReviewDue(ban, ban.reviewRequiredAtMs!)], [false, true]);
  assert.equal(isRetentionEnded(ban, T0 + 100 * 365 * DAY), false, "the guard is never lifted by the clock");

  // Destruction at closure: an open case has no date; a case closed without a violation ends AT its closure.
  const open = openCaseRetention(T0);
  assert.equal(open.expiresAtMs, null);
  assert.equal(isRetentionEnded(open, T0 + 100 * 365 * DAY), false);
  const closed = unsubstantiatedRetention(T0 + 5 * DAY);
  assert.equal(closed.expiresAtMs, T0 + 5 * DAY);
  assert.equal(isRetentionEnded(closed, T0 + 5 * DAY), true, "no grace period after the closure");
});

test("90 days: the message text of a deleted account", () => {
  assert.equal(DEFAULT_DELETED_MESSAGE_RETENTION_DAYS, 90);
  const before = Date.now();
  const patch = buildDeletedMessageAnonymizePatch({ uid: "retention-fixture" });
  const after = Date.now();
  const purgeAfter = (patch.purgeAfter as Date).getTime();
  assert.ok(purgeAfter >= before + 90 * DAY && purgeAfter <= after + 90 * DAY, "now + exactly 90 days");
  // The boundary of the purge predicate: kept at 90 days minus 1 ms, purged at exactly 90 days.
  const doc = { authorDeleted: true, legalHold: false, purgeAfter: new Date(purgeAfter) };
  assert.equal(shouldPurgeDeletedAuthorMessage({ ...doc, now: new Date(purgeAfter - 1) }), false);
  assert.equal(shouldPurgeDeletedAuthorMessage({ ...doc, now: new Date(purgeAfter) }), true);
  assert.equal(shouldPurgeDeletedAuthorMessage({ ...doc, legalHold: true, now: new Date(purgeAfter + 400 * DAY) }), false);

  // The pipeline never passes a period of its own: the only caller uses the default.
  const lifecycle = src("accountDeletionChatLifecycle.ts");
  assert.deepEqual(lifecycle.match(/buildDeletedMessageAnonymizePatch\(\{[^}]*\}\)/g), [
    "buildDeletedMessageAnonymizePatch({ uid: params.uid })",
  ]);
  assert.match(lifecycle, /export const DEFAULT_DELETED_MESSAGE_RETENTION_DAYS = 90;/);
});

test("30 days: an emptied team; the period starts once", () => {
  const plan = {
    acceptedUserIds: [], pendingInviteeIds: [], leaderUserId: null, status: "empty", empty: true,
  } as unknown as Parameters<typeof buildEventTeamCleanupPatch>[0];
  const before = Date.now();
  const patch = buildEventTeamCleanupPatch(plan, { status: "ready" });
  const after = Date.now();
  const purgeAfter = (patch.purgeAfter as Date).getTime();
  assert.ok(purgeAfter >= before + 30 * DAY && purgeAfter <= after + 30 * DAY, "now + exactly 30 days");
  const team = { lifecycleStatus: "purge_pending", status: "purge_pending", legalHold: false, purgeAfter: new Date(purgeAfter) };
  assert.equal(shouldPurgeEmptyEventTeam({ ...team, now: new Date(purgeAfter - 1) }), false);
  assert.equal(shouldPurgeEmptyEventTeam({ ...team, now: new Date(purgeAfter) }), true);
  // A later pass over the already-emptied team writes no new deadline.
  const again = buildEventTeamCleanupPatch(plan, { lifecycleStatus: "purge_pending", purgeAfter: new Date(purgeAfter) });
  assert.equal("purgeAfter" in again, false);
});

test("90 days: the notification dispatch record carries its own expiry", () => {
  assert.equal(NOTIFICATION_DISPATCH_LOG_RETENTION_MS, 90 * DAY);
  const record = buildDispatchLogRecord({ key: "k", type: "chat", userIds: ["u"], nowMs: T0 }) as Record<string, unknown>;
  assert.equal((record.expireAt as { toMillis: () => number }).toMillis(), T0 + 90 * DAY);
});

test("a period is a reviewed constant: no environment key, parameter or remote value carries one", () => {
  for (const name of [
    "safety/retentionPolicy.ts",
    "safety/retentionEngine.ts",
    "safety/reportClosure.ts",
    "accountDeletionChatLifecycle.ts",
    "accountDeletionEventTeamCleanup.ts",
    "accountDeletionRetentionPurge.ts",
  ]) {
    const code = src(name);
    assert.doesNotMatch(code, /process\.env\.[A-Z_]*(RETENTION|RETAIN|PURGE|EXPIR|TTL|DAYS|YEARS)/, name);
    assert.doesNotMatch(code, /defineInt|defineString|remoteConfig/i, name);
  }
  const notify = src("shared/notify.ts");
  assert.match(notify, /export const NOTIFICATION_DISPATCH_LOG_RETENTION_MS = 90 \* 24 \* 60 \* 60 \* 1000;/);
  assert.doesNotMatch(notify, /process\.env\.[A-Z_]*(RETENTION|EXPIR|TTL)/);
  const policy = src("safety/retentionPolicy.ts");
  assert.match(policy, /export const ORDINARY_WITHDRAWAL_RETENTION_DAYS = 30;/);
  assert.match(policy, /export const CONFIRMED_VIOLATION_RETENTION_YEARS = 1;/);
  assert.match(policy, /export const SUSPENSION_RECORD_RETENTION_YEARS = 1;/);
  assert.match(policy, /export const PERMANENT_BAN_REVIEW_YEARS = 3;/);
  assert.match(src("accountDeletionEventTeamCleanup.ts"), /patch\.purgeAfter = new Date\(Date\.now\(\) \+ 30 \* 24 \* 60 \* 60 \* 1000\);/);
});

test("the nightly run still executes every destroying stage, daily at 04:30 KST", () => {
  assert.deepEqual([...RETENTION_PURGE_STAGE_ORDER], ["messages", "teams", "avatarMedia", "safetyRetention"]);
  const schedule = src("accountDeletionRetentionPurge.ts");
  assert.match(schedule, /schedule: "30 4 \* \* \*",\s+timeZone: "Asia\/Seoul",/);
  assert.match(schedule, /messages: \(\) => purgeExpiredDeletedAuthorMessages\(firestore, \{ limit: 300 \}\),/);
  assert.match(schedule, /teams: \(\) => purgeEmptyEventTeams\(firestore\),/);
  assert.match(schedule, /runSafetyRetention\(firestore, \{ budgetMs: SAFETY_RETENTION_BUDGET_MS \}\)/);
  // Report material is destroyed inside the closing decision itself and re-checked by the nightly run.
  const engine = src("safety/retentionEngine.ts");
  assert.match(engine, /from "\.\/reportClosure"/);
});
