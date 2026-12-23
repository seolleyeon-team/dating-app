/**
 * Command-line entry points of the clean-up tools of 2026-12-22. The scripts
 * in `scripts/ops_cleanup_20261222/` load this compiled module, call one
 * `main*` function and print the report it returns (counts and reason codes
 * only). See `opsCleanup20261222Common.ts` for the contract.
 */
import { applicationDefault, getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";

import {
  parseAccountTargetList,
  runTestAccountCleanup,
  type AccountCleanupReport,
} from "./opsCleanup20261222Accounts";
import {
  OpsUsageError,
  assertExpectedCount,
  assertOpsRunnable,
  parseOpsArgs,
  parseOpsInstant,
  readOpsListFile,
  type OpsCommonOptions,
} from "./opsCleanup20261222Common";
import { runFollowUpChecks, type FollowUpReport } from "./opsCleanup20261222FollowUp";
import {
  parseOrphanPhotoList,
  runOrphanOnboardingPhotoCleanup,
  type OrphanPhotoBucket,
  type OrphanPhotoReport,
} from "./opsCleanup20261222Photos";

export const TEST_ACCOUNTS_USAGE = [
  "node scripts/ops_cleanup_20261222/test_accounts.mjs --lib <compiled functions dir>",
  "  --project <id> --bucket <default bucket> --targets <file.json>",
  "  [--inventory-at <ISO instant with offset>] [--reach-scan] [--sweep-unreferenced-objects]",
  "  [--expect <listed targets> --apply [--allow-production]]",
].join("\n");

export const ORPHAN_PHOTOS_USAGE = [
  "node scripts/ops_cleanup_20261222/orphan_onboarding_photos.mjs --lib <compiled functions dir>",
  "  --project <id> --bucket <bucket of the objects> --targets <file.json>",
  "  [--expect <listed objects> --apply [--allow-production]]",
].join("\n");

export const FOLLOWUP_USAGE = [
  "node scripts/ops_cleanup_20261222/followup_checks.mjs --lib <compiled functions dir> --project <id>",
].join("\n");

const BUCKET_NAME = /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/;

function requireBucket(options: OpsCommonOptions): string {
  const bucket = options.extra.bucket;
  if (typeof bucket !== "string" || !BUCKET_NAME.test(bucket)) {
    throw new OpsUsageError("--bucket <bucket name> is required");
  }
  return bucket;
}

/** One default app per process; a test that already initialised one keeps it. */
function ensureApp(projectId: string, storageBucket: string | null, emulated: boolean): Firestore {
  if (getApps().length === 0) {
    initializeApp({
      projectId,
      ...(storageBucket ? { storageBucket } : {}),
      ...(emulated ? {} : { credential: applicationDefault() }),
    });
  }
  return getFirestore();
}

export async function mainTestAccounts(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<AccountCleanupReport | null> {
  const options = parseOpsArgs(argv, {
    bucket: "value",
    "inventory-at": "value",
    "reach-scan": "flag",
    "sweep-unreferenced-objects": "flag",
  });
  if (options.help) return null;
  const { emulated } = assertOpsRunnable(options, ["firestore", "auth", "storage"], env);
  const bucket = requireBucket(options);
  let inventoryAtMs: number | null = null;
  if (options.extra["inventory-at"] !== undefined) {
    inventoryAtMs = parseOpsInstant(options.extra["inventory-at"]);
    if (inventoryAtMs === null) {
      throw new OpsUsageError("--inventory-at must be an ISO-8601 instant with an offset, e.g. 2026-12-22T17:00:00+09:00");
    }
  }
  const list = parseAccountTargetList(readOpsListFile(options.targetsFile));
  assertExpectedCount(options, list.targets.length);
  const db = ensureApp(options.projectId, bucket, emulated);
  return runTestAccountCleanup(db, list, {
    apply: options.apply,
    expect: options.expect,
    inventoryAtMs,
    reachScan: options.extra["reach-scan"] === true,
    sweepUnreferencedObjects: options.extra["sweep-unreferenced-objects"] === true,
  });
}

export async function mainOrphanPhotos(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<OrphanPhotoReport | null> {
  const options = parseOpsArgs(argv, { bucket: "value" });
  if (options.help) return null;
  const { emulated } = assertOpsRunnable(options, ["firestore", "auth", "storage"], env);
  const bucket = requireBucket(options);
  const list = parseOrphanPhotoList(readOpsListFile(options.targetsFile));
  assertExpectedCount(options, list.objects.length);
  const db = ensureApp(options.projectId, bucket, emulated);
  return runOrphanOnboardingPhotoCleanup(
    db,
    getStorage().bucket(bucket) as unknown as OrphanPhotoBucket,
    list,
    { apply: options.apply, expect: options.expect },
  );
}

export async function mainFollowUp(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<FollowUpReport | null> {
  const options = parseOpsArgs(argv);
  if (options.help) return null;
  if (options.apply || options.allowProduction || options.targetsFile || options.expect !== null) {
    throw new OpsUsageError("the follow-up check is read-only: it takes --project only");
  }
  const { emulated } = assertOpsRunnable(options, ["firestore"], env);
  const db = ensureApp(options.projectId, null, emulated);
  return runFollowUpChecks(db);
}
