/**
 * OWNER-Q-09 (a) — counts (and, on request, back-fills) the
 * `notificationDispatchLog` records that carry no `expireAt`
 * (see notificationDispatchLogExpiryBackfill.ts).
 *
 * Usage (from functions/, after `npm run build`):
 *   node lib/notificationDispatchLogExpiryBackfillCli.js --project seolleyeon-final
 *       dry run (default): read-only, counts only
 *   node lib/notificationDispatchLogExpiryBackfillCli.js --project seolleyeon-final \
 *       --apply --expect <withoutExpireAt of the dry run> --allow-production
 *       separate, reviewed step
 *
 * The dry run is also the later proof that the TTL policy deletes:
 * `overdueStillPresent` must be 0 once the policy is ACTIVE.
 *
 * Outside the emulator `--apply` needs BOTH `--allow-production` and
 * `--expect <n>`; a mismatch writes nothing. Idempotent: a second apply finds
 * no candidate. Output is counts and one calendar day; no key, uid or id.
 * Authentication: Application Default Credentials or
 * GOOGLE_APPLICATION_CREDENTIALS; FIRESTORE_EMULATOR_HOST to rehearse.
 */
import { applicationDefault, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

import { backfillNotificationDispatchLogExpiry } from "./notificationDispatchLogExpiryBackfill";

export type DispatchLogExpiryCliArgs = {
  project: string;
  apply: boolean;
  allowProduction: boolean;
  expect: number | null;
};

export class DispatchLogExpiryCliUsageError extends Error {}

export function parseArgs(
  argv: string[],
  env: { FIRESTORE_EMULATOR_HOST?: string } = process.env
): DispatchLogExpiryCliArgs {
  const args: DispatchLogExpiryCliArgs = {
    project: "",
    apply: false,
    allowProduction: false,
    expect: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--project") args.project = argv[++i] ?? "";
    else if (arg === "--apply") args.apply = true;
    else if (arg === "--dry-run") continue;
    else if (arg === "--allow-production") args.allowProduction = true;
    else if (arg === "--expect") {
      const raw = argv[++i] ?? "";
      if (!/^\d{1,7}$/.test(raw)) {
        throw new DispatchLogExpiryCliUsageError("--expect must be a non-negative integer");
      }
      args.expect = Number(raw);
    } else throw new DispatchLogExpiryCliUsageError(`unknown argument ${arg}`);
  }
  if (!args.project) throw new DispatchLogExpiryCliUsageError("--project is required");
  if (args.apply && !env.FIRESTORE_EMULATOR_HOST) {
    if (!args.allowProduction) {
      throw new DispatchLogExpiryCliUsageError(
        "refusing to write outside the emulator without --allow-production"
      );
    }
    if (args.expect === null) {
      throw new DispatchLogExpiryCliUsageError(
        "refusing to write outside the emulator without --expect <withoutExpireAt of the dry run>"
      );
    }
  }
  return args;
}

async function main(): Promise<void> {
  let args: DispatchLogExpiryCliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    // Only the fixed usage texts of parseArgs are echoed.
    const usage = error instanceof DispatchLogExpiryCliUsageError ? `${error}` : "usage error";
    console.error(usage);
    process.exit(2);
  }
  // An explicit `credential: undefined` is refused by the Admin SDK
  // (app/invalid-app-options): against the emulator the key is left out.
  initializeApp({
    projectId: args.project,
    ...(process.env.FIRESTORE_EMULATOR_HOST ? {} : { credential: applicationDefault() }),
  });
  const report = await backfillNotificationDispatchLogExpiry(getFirestore(), {
    apply: args.apply,
    expect: args.expect,
  });
  console.log(JSON.stringify({ mode: args.apply ? "apply" : "dry-run", ...report }, null, 2));
  if (!report.complete) process.exit(1);
}

if (require.main === module) {
  main().catch((error) => {
    // The two refusals of the module are safe to name; anything else is not echoed.
    const message = error instanceof Error ? error.message : "";
    console.error(
      /^dispatch_log_expiry_backfill_[a-z_]+$/.test(message)
        ? message
        : error instanceof Error
          ? error.name
          : "error"
    );
    process.exit(1);
  });
}
