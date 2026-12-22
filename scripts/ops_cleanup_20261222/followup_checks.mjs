/**
 * D3 — read-only follow-up check: the emptied event teams waiting for the
 * 30-day purge (how many, earliest / latest `purgeAfter`, past due and still
 * present). Never writes; takes no `--apply`.
 * Logic: functions/src/opsCleanup20261222FollowUp.ts.
 * The other recurrence checks reuse existing dry-run tools: see
 * scripts/ops_cleanup_20261222/README.md.
 *
 *   node scripts/ops_cleanup_20261222/followup_checks.mjs --lib functions/.ops-cleanup-lib \
 *     --project seolleyeon-final
 */
import { runTool } from "./_run.mjs";

await runTool("ops_cleanup_20261222/followup_checks", "mainFollowUp", "FOLLOWUP_USAGE");
