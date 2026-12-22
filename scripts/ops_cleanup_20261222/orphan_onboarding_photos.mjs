/**
 * D2 — NEW-23: onboarding photographs whose owner no longer exists, deleted
 * by name and generation from a fixed list.
 * Logic and contract: functions/src/opsCleanup20261222Photos.ts.
 * Operator guide: scripts/ops_cleanup_20261222/README.md.
 *
 * Dry run (default, writes nothing):
 *   node scripts/ops_cleanup_20261222/orphan_onboarding_photos.mjs --lib functions/.ops-cleanup-lib \
 *     --project seolleyeon-final --bucket <bucket of the objects> --targets <file.json>
 * Apply:
 *   ... --expect <listed objects> --apply --allow-production
 */
import { runTool } from "./_run.mjs";

await runTool("ops_cleanup_20261222/orphan_onboarding_photos", "mainOrphanPhotos", "ORPHAN_PHOTOS_USAGE");
