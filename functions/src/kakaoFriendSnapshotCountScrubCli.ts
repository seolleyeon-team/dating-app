/**
 * OWNER-Q-06 — clears `users/{uid}.kakaoFriendSnapshot.pairCount` (the size
 * of a member's Kakao-friend set, stored on a client-readable document by an
 * older build).
 *
 * Usage (from functions/, after `npm run build`):
 *   node lib/kakaoFriendSnapshotCountScrubCli.js --project <id>                              # dry run
 *   node lib/kakaoFriendSnapshotCountScrubCli.js --project seolleyeon-final --allow-production   # dry run, production
 *   ... --apply --confirm scrub-kakao-friend-pair-count                                       # writes
 *
 * Prints counts only: no account id, no count of a single account.
 * The dry run reads `users` (one projected field) and writes nothing.
 * Authentication: Application Default Credentials or
 * GOOGLE_APPLICATION_CREDENTIALS; FIRESTORE_EMULATOR_HOST to rehearse.
 */
import { applicationDefault, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

import { scrubKakaoFriendSnapshotCounts } from "./kakaoFriendSnapshotCountScrub";

const PRODUCTION_PROJECT = "seolleyeon-final";
export const SCRUB_CONFIRMATION = "scrub-kakao-friend-pair-count";

export type ScrubCliArgs = { project: string; apply: boolean };

export function parseScrubCliArgs(
  argv: readonly string[],
  env: { FIRESTORE_EMULATOR_HOST?: string } = process.env
): ScrubCliArgs | { error: string } {
  let project = "";
  let allowProduction = false;
  let apply = false;
  let confirm = "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--project") project = argv[++i] ?? "";
    else if (arg === "--allow-production") allowProduction = true;
    else if (arg === "--apply") apply = true;
    else if (arg === "--confirm") confirm = argv[++i] ?? "";
    else return { error: `unknown argument ${arg}` };
  }
  if (!project) return { error: "--project is required" };
  if (project === PRODUCTION_PROJECT && !allowProduction && !env.FIRESTORE_EMULATOR_HOST) {
    return { error: "refusing to touch production without --allow-production" };
  }
  if (apply && confirm !== SCRUB_CONFIRMATION) {
    return { error: `--apply needs --confirm ${SCRUB_CONFIRMATION}` };
  }
  if (!apply && confirm) return { error: "--confirm without --apply" };
  return { project, apply };
}

async function main(): Promise<void> {
  const args = parseScrubCliArgs(process.argv.slice(2));
  if ("error" in args) {
    console.error(args.error);
    process.exit(2);
  }
  initializeApp(
    process.env.FIRESTORE_EMULATOR_HOST
      ? { projectId: args.project }
      : { credential: applicationDefault(), projectId: args.project }
  );
  const result = await scrubKakaoFriendSnapshotCounts(getFirestore(), { apply: args.apply });
  console.log(JSON.stringify({ mode: args.apply ? "apply" : "dry-run", ...result }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.name : "error");
    process.exit(1);
  });
}
