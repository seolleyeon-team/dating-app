/**
 * FND-AUTHX-4/5 — repair of the verified-phone index and removal of every
 * phone hash that is not a keyed id (see verifiedPhoneHashIndex.ts).
 *
 * Usage (from functions/, after `npm run build`):
 *   node lib/verifiedPhoneHashIndexRepairCli.js --project seolleyeon-final           # dry run (default)
 *   node lib/verifiedPhoneHashIndexRepairCli.js --project seolleyeon-final --apply   # separate, reviewed step
 *
 * The keyring must be in the environment exactly as the functions receive it
 * (never on the command line, never printed):
 *   PHONE_HASH_HMAC_KEY="$(gcloud secrets versions access latest --secret PHONE_HASH_HMAC_KEY --project <id>)"
 *
 * Dry run: read-only; prints what --apply would change.
 * --apply: writes the keyed `phoneHash` and index entry of every adult
 *          verification record, removes index entries no record backs and the
 *          contact reverse-index entries without an uploader document, RE-KEYS
 *          every contact upload stored under the unkeyed device hash (keyed
 *          documents written, unkeyed ones deleted), deletes every other
 *          document stored under an unkeyed hash and the legacy Kakao-derived
 *          hashes, then matches newly indexed numbers with earlier uploaders
 *          and re-keyed uploads with the index.
 *          Idempotent: a second run reports nothing to do.
 *
 * Output is counts only; no account id, hash or phone number is printed.
 * Authentication: Application Default Credentials or
 * GOOGLE_APPLICATION_CREDENTIALS; FIRESTORE_EMULATOR_HOST to rehearse.
 */
import { applicationDefault, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

import { PhoneHashConfigError, readPhoneHashKeyring } from "./phoneHashKeyring";
import { repairVerifiedPhoneHashIndex } from "./verifiedPhoneHashIndex";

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
    // The argument is not echoed: a value typed in the wrong place must not reach a terminal log.
    else fail("unknown argument");
  }
  if (!project) fail("--project is required");
  return { project, apply };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  let keyring;
  try {
    keyring = readPhoneHashKeyring();
  } catch (error) {
    if (error instanceof PhoneHashConfigError) {
      fail(`PHONE_HASH_HMAC_KEY is ${error.problem}; nothing was read or written`);
    }
    throw error;
  }
  // An explicit `credential: undefined` is refused by the Admin SDK
  // (app/invalid-app-options): against the emulator the key is left out.
  initializeApp({
    projectId: args.project,
    ...(process.env.FIRESTORE_EMULATOR_HOST ? {} : { credential: applicationDefault() }),
  });
  const report = await repairVerifiedPhoneHashIndex(getFirestore(), keyring, {
    apply: args.apply,
  });
  console.log(
    JSON.stringify(
      { mode: args.apply ? "apply" : "dry-run", keyVersion: keyring.current.version, ...report },
      null,
      2
    )
  );
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.name : "error");
    process.exit(1);
  });
}
