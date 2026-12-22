/**
 * D1 — one-off removal of the test accounts on a fixed list.
 * Logic and contract: functions/src/opsCleanup20261222Accounts.ts.
 * Operator guide: scripts/ops_cleanup_20261222/README.md.
 *
 * Dry run (default, writes nothing):
 *   node scripts/ops_cleanup_20261222/test_accounts.mjs --lib functions/.ops-cleanup-lib \
 *     --project seolleyeon-final --bucket <default bucket> --targets <file.json> \
 *     --inventory-at <ISO instant of the inventory>
 * Apply:
 *   ... --expect <listed targets> --apply --allow-production
 */
import { runTool } from "./_run.mjs";

await runTool("ops_cleanup_20261222/test_accounts", "mainTestAccounts", "TEST_ACCOUNTS_USAGE");
