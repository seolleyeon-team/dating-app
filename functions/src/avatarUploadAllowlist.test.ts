import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// The closed-beta uid allowlist is gone (G12, owner decision of 2026-12-12).
//
// History: on 2026-09-07 `AVATAR_UPLOAD_ALLOWED_UIDS` still carried ten canary
// uids on the deployed admission callable, so every normal user was rejected
// with `avatar_generation_not_allowed`; on 2026-12-06 the deploy dotenv still
// carried the key and the admission callable had to be held back. Avatar
// generation is a normal product feature: who may generate is decided by the
// account-state gate, App Check, the kill switches, the per-job generation
// cap and the cost ledger - never by a uid list in the environment.

const SOURCE_ROOT = join(__dirname, "..", "src");
const ALLOWLIST_ENV_NAMES = [
  "AVATAR_UPLOAD_ALLOWED_UIDS",
  "AVATAR_GENERATION_ALLOWED_UIDS",
  "AVATAR_INTERNAL_SMOKE_ALLOWED_UIDS",
];

function productionSources(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...productionSources(full));
    } else if (
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".emulator-test.ts")
    ) {
      files.push(full);
    }
  }
  return files;
}

test("no function source reads a uid allowlist from the environment", () => {
  const offenders: string[] = [];
  for (const file of productionSources(SOURCE_ROOT)) {
    const text = readFileSync(file, "utf8");
    for (const name of ALLOWLIST_ENV_NAMES) {
      if (text.includes(name)) offenders.push(`${file}: ${name}`);
    }
    if (text.includes("avatar_generation_not_allowed")) {
      offenders.push(`${file}: avatar_generation_not_allowed`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("the admission keeps its other guards", () => {
  const admission = readFileSync(
    join(SOURCE_ROOT, "avatarSourceSetAdmission.ts"),
    "utf8",
  );
  // Kill switches and the per-account preconditions stay in front of any paid work.
  assert.match(admission, /throwIfAvatarGenerationDisabled\(\)/);
  assert.match(admission, /avatar_already_approved/);
  assert.match(admission, /uid does not match authenticated user/);
});

test("the deploy manifest no longer declares the allowlist key", () => {
  const manifest = JSON.parse(
    readFileSync(
      join(
        SOURCE_ROOT,
        "..",
        "..",
        "scripts",
        "functions_env_key_manifest.seolleyeon-final.json",
      ),
      "utf8",
    ),
  ) as { plain_env_keys: string[] };
  for (const name of ALLOWLIST_ENV_NAMES) {
    assert.equal(manifest.plain_env_keys.includes(name), false, name);
  }
});
