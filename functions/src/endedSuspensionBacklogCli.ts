/**
 * OWNER-Q-11 — read-only count of the accounts whose timed suspension has
 * ended but whose stored status has not been restored yet.
 *
 * Usage (from functions/, after `npm run build`):
 *   node lib/endedSuspensionBacklogCli.js --project <id>                      # emulator / non-production
 *   node lib/endedSuspensionBacklogCli.js --project seolleyeon-final --allow-production
 *   ... --expect-restorable-at-most <n>   exit 1 when more accounts than that are waiting
 *
 * It only reads (`users` where `suspensionEndsAt <= now`, plus the sweep's
 * checkpoint document) and prints counts: no account id, no e-mail, no end
 * time of a single account. There is no write mode.
 * Authentication: Application Default Credentials or
 * GOOGLE_APPLICATION_CREDENTIALS; FIRESTORE_EMULATOR_HOST to rehearse.
 */
import { applicationDefault, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

import { SCHEDULER_CHECKPOINT_COLLECTION } from "./goodbyeAutoCompleteSweep";
import { countEndedSuspensionBacklog } from "./safety/endedSuspensionBacklog";
import { ENDED_SUSPENSION_SWEEP_CHECKPOINT_ID } from "./safety/suspensionExpiry";

const PRODUCTION_PROJECT = "seolleyeon-final";

export type BacklogCliArgs = { project: string; allowProduction: boolean; expectAtMost: number | null };

export function parseBacklogCliArgs(argv: readonly string[]): BacklogCliArgs | { error: string } {
  let project = "";
  let allowProduction = false;
  let expectAtMost: number | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--project") project = argv[++i] ?? "";
    else if (arg === "--allow-production") allowProduction = true;
    else if (arg === "--expect-restorable-at-most") {
      const raw = argv[++i] ?? "";
      if (!/^\d{1,9}$/.test(raw)) return { error: "--expect-restorable-at-most needs a non-negative integer" };
      expectAtMost = Number(raw);
    } else return { error: `unknown argument ${arg}` };
  }
  if (!project) return { error: "--project is required" };
  if (project === PRODUCTION_PROJECT && !allowProduction && !process.env.FIRESTORE_EMULATOR_HOST) {
    return { error: "refusing to read production without --allow-production" };
  }
  return { project, allowProduction, expectAtMost };
}

async function main(): Promise<void> {
  const args = parseBacklogCliArgs(process.argv.slice(2));
  if ("error" in args) {
    console.error(args.error);
    process.exit(2);
  }
  initializeApp(
    process.env.FIRESTORE_EMULATOR_HOST
      ? { projectId: args.project }
      : { credential: applicationDefault(), projectId: args.project }
  );
  const db = getFirestore();
  const backlog = await countEndedSuspensionBacklog(db);
  const checkpoint = await db
    .collection(SCHEDULER_CHECKPOINT_COLLECTION)
    .doc(ENDED_SUSPENSION_SWEEP_CHECKPOINT_ID)
    .get();
  console.log(
    JSON.stringify(
      {
        mode: "read-only",
        ...backlog,
        // true: the last run filled its bound and the next one continues behind it.
        passInProgress: checkpoint.exists && typeof checkpoint.get("cursorId") === "string",
        runsNeededAt200PerRun: Math.ceil(backlog.endTimePassed / 200),
      },
      null,
      2
    )
  );
  if (args.expectAtMost !== null && backlog.restorable > args.expectAtMost) {
    console.error(`restorable ${backlog.restorable} > expected at most ${args.expectAtMost}`);
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.name : "error");
    process.exit(1);
  });
}
