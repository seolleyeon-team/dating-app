/**
 * FND-AUTHX-7 / FND-AUTHX-9 — audit and repair of `studentEmailBindings`
 * (see studentEmailBindingAudit.ts for what is changed and what is only
 * reported).
 *
 * Usage (from functions/, after `npm run build`):
 *   node lib/studentEmailBindingAuditCli.js --project seolleyeon-final           # dry run (default)
 *   node lib/studentEmailBindingAuditCli.js --project seolleyeon-final --apply   # separate, reviewed step
 *
 * Dry run: read-only; prints what --apply would change.
 * --apply: removes leftover legacy reservations and orphan bindings, writes
 *          the confirmed binding of every single legacy holder. Idempotent: a
 *          second run reports nothing to do. Duplicate holders, foreign
 *          bindings and mismatched bindings are counted and never changed.
 *
 * Output is counts only; no account id, mailbox or hash is printed.
 * Authentication: Application Default Credentials or
 * GOOGLE_APPLICATION_CREDENTIALS; FIRESTORE_EMULATOR_HOST to rehearse.
 */
import { applicationDefault, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

import { auditStudentEmailBindings } from "./studentEmailBindingAudit";

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

export function parseArgs(argv: string[]): { project: string; apply: boolean } {
  let project = "";
  let apply = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--project") project = argv[++i] ?? "";
    else if (arg === "--apply") apply = true;
    else if (arg === "--dry-run") apply = apply || false;
    else fail(`unknown argument ${arg}`);
  }
  if (!project) fail("--project is required");
  return { project, apply };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  initializeApp({
    projectId: args.project,
    credential: process.env.FIRESTORE_EMULATOR_HOST ? undefined : applicationDefault(),
  });
  const report = await auditStudentEmailBindings(getFirestore(), { apply: args.apply });
  console.log(JSON.stringify({ mode: args.apply ? "apply" : "dry-run", ...report }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.name : "error");
    process.exit(1);
  });
}
