/**
 * OWNER-Q-10 — the ownership back-fill tool: its default mode is the
 * read-only audit, and only `--apply` (with `--allow-production` outside the
 * emulator) writes. Pure: no Firestore.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  AdultIdentityOwnershipCliUsageError,
  parseArgs,
} from "./adultIdentityOwnershipBackfillCli";

const PRODUCTION = {} as Record<string, string | undefined>;
const EMULATOR = { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" };

function source(name: string): string {
  return readFileSync(join(__dirname, "..", "src", name), "utf8");
}

test("no mode means the read-only audit; every read-only mode is accepted without a production flag", () => {
  assert.deepEqual(parseArgs(["--project", "p"], PRODUCTION), { project: "p", mode: "audit" });
  assert.deepEqual(parseArgs(["--project", "p", "--audit"], PRODUCTION), { project: "p", mode: "audit" });
  assert.deepEqual(parseArgs(["--project", "p", "--dry-run"], PRODUCTION), { project: "p", mode: "dry-run" });
  // The production flag alone never turns a run into a write.
  assert.deepEqual(parseArgs(["--project", "p", "--allow-production"], PRODUCTION), { project: "p", mode: "audit" });
});

test("--apply is refused outside the emulator without --allow-production", () => {
  assert.throws(() => parseArgs(["--project", "p", "--apply"], PRODUCTION), AdultIdentityOwnershipCliUsageError);
  assert.deepEqual(parseArgs(["--project", "p", "--apply", "--allow-production"], PRODUCTION), {
    project: "p",
    mode: "apply",
  });
  assert.deepEqual(parseArgs(["--project", "p", "--apply"], EMULATOR), { project: "p", mode: "apply" });
});

test("ambiguous or unknown arguments are refused, and the refusal never echoes the argument", () => {
  for (const argv of [
    [],
    ["--audit"],
    ["--project"],
    ["--project", "--audit"],
    ["--project", "p", "--audit", "--apply"],
    ["--project", "p", "--dry-run", "--audit"],
    ["--project", "p", "--force"],
    ["--project", "p", "secret-looking-value"],
  ]) {
    assert.throws(
      () => parseArgs(argv, EMULATOR),
      (error: unknown) =>
        error instanceof AdultIdentityOwnershipCliUsageError &&
        !error.message.includes("secret-looking-value") &&
        !error.message.includes("--force"),
      JSON.stringify(argv)
    );
  }
});

test("source pins: only the apply mode reaches a write, and the tool prints the two count reports only", () => {
  const cli = source("adultIdentityOwnershipBackfillCli.ts");
  // One call of each engine entry; the write flag is the parsed mode and nothing else.
  assert.equal((cli.match(/auditAdultIdentityOwnership\(db\)/g) ?? []).length, 1);
  assert.equal(
    (cli.match(/backfillAdultIdentityOwnership\(db, \{ apply: args\.mode === "apply" \}\)/g) ?? []).length,
    1
  );
  assert.equal((cli.match(/backfillAdultIdentityOwnership\(/g) ?? []).length, 1);
  // The tool itself holds no Firestore write and reads no document field.
  assert.doesNotMatch(cli, /\.(set|update|delete|create|add|batch|runTransaction)\(/);
  assert.doesNotMatch(cli, /\.(data|get)\(/);
  // Output: the two JSON count reports, the fixed usage text and an error class name.
  const prints = cli.match(/console\.(log|error)\([^;]*;/g) ?? [];
  assert.deepEqual(prints.sort(), [
    'console.error(`${error}`);',
    'console.error(error instanceof Error ? error.name : "error");',
    'console.log(JSON.stringify({ mode: "audit", ...audit }, null, 2));',
    "console.log(JSON.stringify({ mode: args.mode, ...result }, null, 2));",
  ]);

  // The engine: the audit has no write; the back-fill writes only under `options.apply`
  // and only ownership documents; neither reads the name / phone / birth date.
  const engine = source("adultIdentityOwnership.ts");
  // (from the shared loader to the end of the audit; `Set.add` is not a write.)
  const audit = engine.slice(
    engine.indexOf("async function loadOwnershipState"),
    engine.indexOf("export type AdultIdentityOwnershipBackfill")
  );
  assert.ok(audit.includes("export async function auditAdultIdentityOwnership") && audit.length > 800);
  // No Firestore write: no transaction / batch / writer, no reference method
  // (the only `.set(` / `.add(` are the in-memory Map and Set).
  assert.doesNotMatch(audit, /runTransaction|\.batch\(|bulkWriter|FieldValue|transaction\./);
  assert.doesNotMatch(audit, /\.(update|delete|create)\(/);
  assert.deepEqual(audit.match(/\.set\(/g), [".set("]);
  assert.match(audit, /holders\.set\(id, \(holders\.get\(id\) \?\? new Set\(\)\)\.add\(record\.id\)\);/);
  assert.doesNotMatch(audit, /\.doc\(/);
  const backfill = engine.slice(engine.indexOf("export async function backfillAdultIdentityOwnership"));
  const writes = backfill.match(/transaction\.(set|update|delete|create)\(/g) ?? [];
  assert.deepEqual(writes, ["transaction.create("]);
  assert.ok(backfill.indexOf("if (options.apply) {") < backfill.indexOf("transaction.create("));
  assert.match(backfill, /transaction\.create\(ownerRef\(db, key\), \{/);
  assert.match(engine, /const RECORD_FIELDS = \["ciHash", "diHash", "uniqueKeyHash", "identityVerificationId"\];/);
  assert.match(engine, /collection\(PRIVATE_VERIFICATIONS_COLLECTION\)\.select\(\.\.\.RECORD_FIELDS\)\.get\(\)/);
});
