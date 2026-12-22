/**
 * AUD-11 — ownership documents (adultIdentityOwners) for the verification
 * records written before they existed.
 *
 * Usage (from functions/, after `npm run build`):
 *   node lib/adultIdentityOwnershipBackfillCli.js --project seolleyeon-final             # read-only (same as --audit)
 *   node lib/adultIdentityOwnershipBackfillCli.js --project seolleyeon-final --audit     # read-only
 *   node lib/adultIdentityOwnershipBackfillCli.js --project seolleyeon-final --dry-run   # read-only plan
 *   node lib/adultIdentityOwnershipBackfillCli.js --project seolleyeon-final --apply --allow-production
 *                                                                              # separate, reviewed step
 *
 * (default)  OWNER-Q-10: with no mode the tool runs the audit. It writes
 *            nothing and prints counts only.
 * --audit    counts records, expected / existing / missing ownership documents
 *            and identity keys held by more than one account; exits 1 unless
 *            every record is backed and no identity is shared
 * --dry-run  the apply decisions in read-only transactions
 * --apply    creates the missing ownership documents (`create` semantics, one
 *            transaction per record, idempotent). It never touches a users
 *            document or a verification record and never resolves a shared
 *            identity — those are reported for manual review. Outside the
 *            emulator it is refused without --allow-production.
 *
 * The callable does not depend on this backfill: until it has run, the claim
 * transaction also looks the identity up on the records themselves.
 *
 * Output is counts only; no account id or identity hash is printed.
 * Authentication: Application Default Credentials or
 * GOOGLE_APPLICATION_CREDENTIALS; FIRESTORE_EMULATOR_HOST to rehearse.
 */
import { applicationDefault, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

import {
  auditAdultIdentityOwnership,
  backfillAdultIdentityOwnership,
} from "./adultIdentityOwnership";

export type Mode = "audit" | "dry-run" | "apply";

export class AdultIdentityOwnershipCliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdultIdentityOwnershipCliUsageError";
  }
}

/**
 * No mode means the read-only audit. `--apply` is the only mode that writes;
 * outside the emulator it needs `--allow-production` as well.
 */
export function parseArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env
): { project: string; mode: Mode } {
  const fail = (message: string): never => {
    throw new AdultIdentityOwnershipCliUsageError(message);
  };
  let project = "";
  let mode: Mode | null = null;
  let allowProduction = false;
  const setMode = (next: Mode) => {
    if (mode !== null) fail("choose at most one of --audit, --dry-run, --apply");
    mode = next;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--project") project = argv[++i] ?? "";
    else if (arg === "--audit") setMode("audit");
    else if (arg === "--dry-run") setMode("dry-run");
    else if (arg === "--apply") setMode("apply");
    else if (arg === "--allow-production") allowProduction = true;
    else fail("unknown argument");
  }
  if (!project || project.startsWith("--")) fail("--project is required");
  // (`mode` is assigned in a closure: the compiler cannot see it.)
  const resolved: Mode = (mode as Mode | null) ?? "audit";
  if (resolved === "apply" && !env.FIRESTORE_EMULATOR_HOST && !allowProduction) {
    fail("--apply outside the emulator requires --allow-production");
  }
  return { project, mode: resolved };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  // An explicit `credential: undefined` is refused by the Admin SDK
  // (app/invalid-app-options): against the emulator the key is left out.
  initializeApp({
    projectId: args.project,
    ...(process.env.FIRESTORE_EMULATOR_HOST ? {} : { credential: applicationDefault() }),
  });
  const db = getFirestore();
  if (args.mode === "audit") {
    const audit = await auditAdultIdentityOwnership(db);
    console.log(JSON.stringify({ mode: "audit", ...audit }, null, 2));
    if (!audit.ok) process.exit(1);
    return;
  }
  const result = await backfillAdultIdentityOwnership(db, { apply: args.mode === "apply" });
  console.log(JSON.stringify({ mode: args.mode, ...result }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    if (error instanceof AdultIdentityOwnershipCliUsageError) {
      console.error(`${error}`);
      process.exit(2);
    }
    console.error(error instanceof Error ? error.name : "error");
    process.exit(1);
  });
}
