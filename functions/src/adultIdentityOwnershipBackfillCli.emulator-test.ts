/**
 * OWNER-Q-10 — the ownership back-fill tool run as a process: its default
 * mode writes nothing and prints counts only. Emulator only, never production.
 *
 * The audit reads the WHOLE of two collections: run this file in an emulator
 * session of its own (the counts below are exact).
 *
 *   bash .tmp/lead-tools/bin/emu.sh firestore demo-retain-aio \
 *     "node --test functions/.audit-lib-retain/adultIdentityOwnershipBackfillCli.emulator-test.js"
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";

import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
const PROJECT = process.env.GCLOUD_PROJECT ?? "demo-retain-aio";
if (getApps().length === 0) initializeApp({ projectId: PROJECT });

import {
  ADULT_IDENTITY_OWNERS_COLLECTION,
  adultIdentityOwnerDocId,
  adultIdentityKeysOf,
  PRIVATE_VERIFICATIONS_COLLECTION,
} from "./adultIdentityOwnership";

const db = getFirestore();
const records = db.collection(PRIVATE_VERIFICATIONS_COLLECTION);
const owners = db.collection(ADULT_IDENTITY_OWNERS_COLLECTION);
const RUN = Date.now().toString(36);
const uid = (name: string) => `aiocli${RUN}${name}`;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const CLI = join(__dirname, "adultIdentityOwnershipBackfillCli.js");

const NAME = `이름${RUN}`;
const PHONE = "01055550199";
const BIRTH = "20010203";

function record(tag: string, session: string) {
  return {
    name: NAME,
    phoneNumber: PHONE,
    birthDate: BIRTH,
    ciHash: sha(`ci-${RUN}-${tag}`),
    diHash: sha(`di-${RUN}-${tag}`),
    uniqueKeyHash: sha(`uk-${RUN}-${tag}`),
    identityVerificationId: session,
    verificationStatus: "adult_verified",
    verifiedAt: Timestamp.now(),
  };
}

async function seed(): Promise<void> {
  assert.equal((await records.limit(1).get()).size, 0, "this suite needs an emulator session of its own");
  assert.equal((await owners.limit(1).get()).size, 0, "this suite needs an emulator session of its own");
  const batch = db.batch();
  // backed: every key has its ownership document.
  const backed = record("backed", `sess-${RUN}-backed`);
  batch.set(records.doc(uid("backed")), backed);
  for (const key of adultIdentityKeysOf(backed)) {
    batch.set(owners.doc(adultIdentityOwnerDocId(key)), { userId: uid("backed"), kind: key.kind });
  }
  // unbacked: four keys, no ownership document.
  batch.set(records.doc(uid("unbacked")), record("unbacked", `sess-${RUN}-unbacked`));
  // twins: two accounts that hold the same identity (three shared keys, own sessions).
  batch.set(records.doc(uid("twin1")), record("twin", `sess-${RUN}-twin1`));
  batch.set(records.doc(uid("twin2")), record("twin", `sess-${RUN}-twin2`));
  // an ownership document no record backs.
  batch.set(owners.doc(`ci_${sha(`stale-${RUN}`)}`), { userId: uid("gone"), kind: "ci" });
  await batch.commit();
}

async function snapshotAll(): Promise<string> {
  const out: string[] = [];
  for (const collection of [records, owners, db.collection("users")]) {
    const snap = await collection.get();
    for (const doc of snap.docs) {
      out.push(`${doc.ref.path}|${doc.updateTime.toMillis()}.${doc.updateTime.nanoseconds}|${JSON.stringify(doc.data())}`);
    }
  }
  return out.sort().join("\n");
}

function run(args: string[]) {
  return spawnSync(process.execPath, [CLI, "--project", PROJECT, ...args], {
    env: { ...process.env },
    encoding: "utf8",
  });
}

function assertCountsOnly(stdout: string, stderr: string): Record<string, unknown> {
  const printed = JSON.parse(stdout) as Record<string, unknown>;
  for (const [key, value] of Object.entries(printed)) {
    assert.ok(
      typeof value === "number" || typeof value === "boolean" || key === "mode",
      `${key} is a count or a flag`
    );
  }
  for (const secret of [RUN, NAME, PHONE, BIRTH, "aiocli", "sess-"]) {
    assert.ok(!stdout.includes(secret) && !stderr.includes(secret), "no identifier in the output");
  }
  assert.doesNotMatch(stdout + stderr, /[a-f0-9]{16,}/, "no hash in the output");
  return printed;
}

test("default mode (no flag): the read-only audit — exact counts, nothing written, no identifier printed", async () => {
  await seed();
  const before = await snapshotAll();
  const result = run([]);
  // Exit 1 = "not every record is backed / an identity is shared" (the audit's verdict), not a failure.
  assert.equal(result.status, 1, result.stderr);
  const printed = assertCountsOnly(result.stdout, result.stderr);
  assert.deepEqual(printed, {
    mode: "audit",
    privateRecords: 4,
    // backed 4 + unbacked 4 + twins 3 shared + 2 sessions
    expectedOwnerDocs: 13,
    ownerDocs: 5,
    missing: 6,
    ownedByAnotherAccount: 0,
    stale: 1,
    sharedIdentityKeys: 3,
    accountsSharingAnIdentity: 2,
    ok: false,
  });
  assert.equal(await snapshotAll(), before);
});

test("--audit and --dry-run are read-only too; the dry run prints the plan as counts", async () => {
  const before = await snapshotAll();
  const audit = run(["--audit"]);
  assert.equal(audit.status, 1);
  assert.equal(assertCountsOnly(audit.stdout, audit.stderr).mode, "audit");
  const dry = run(["--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(assertCountsOnly(dry.stdout, dry.stderr), {
    mode: "dry-run",
    applied: false,
    recordsScanned: 4,
    // unbacked 4 + the twins' own sessions 2
    created: 6,
    alreadyOwned: 4,
    // three shared keys seen from each twin
    skippedShared: 6,
    skippedOwnedByAnotherAccount: 0,
  });
  assert.equal(await snapshotAll(), before);
});

test("a usage error exits 2, writes nothing and echoes no argument", async () => {
  const before = await snapshotAll();
  const result = run(["--audit", "--apply"]);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /choose at most one/);
  const unknown = run([`--${RUN}`]);
  assert.equal(unknown.status, 2);
  assert.ok(!unknown.stderr.includes(RUN));
  assert.equal(await snapshotAll(), before);
});

test("outside the emulator --apply is refused before any connection is made", () => {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.FIRESTORE_EMULATOR_HOST;
  // No credentials and no emulator: a run that got past the argument check would fail differently (exit 1).
  env.GOOGLE_APPLICATION_CREDENTIALS = join(__dirname, "does-not-exist.json");
  const result = spawnSync(process.execPath, [CLI, "--project", PROJECT, "--apply"], { env, encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /requires --allow-production/);
});
