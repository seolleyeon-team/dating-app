/**
 * D2 on the real engines (Firestore, Auth, Storage emulators): listed
 * onboarding photographs whose owner no longer exists are deleted with a
 * generation precondition; every other case is a skip with its reason; no
 * document is ever written.
 *
 * Run (repo root, JDK 21):
 *   cd functions && npx tsc -p . --outDir .audit-lib-data
 *   firebase emulators:exec --only firestore,auth,storage --project demo-data-ops \
 *     "node --test --test-concurrency=1 functions/.audit-lib-data/opsCleanup20261222Photos.emulator-test.js"
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { Timestamp, getFirestore, type CollectionReference } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";

if (
  !process.env.FIRESTORE_EMULATOR_HOST ||
  !process.env.FIREBASE_AUTH_EMULATOR_HOST ||
  !process.env.FIREBASE_STORAGE_EMULATOR_HOST
) {
  throw new Error("Run via `firebase emulators:exec --only firestore,auth,storage` (emulator hosts are not set).");
}
const PROJECT = process.env.GCLOUD_PROJECT ?? "demo-data-ops";
if (!PROJECT.startsWith("demo-")) throw new Error("this suite writes: it runs on a demo- project only");
const BUCKET = `${PROJECT}.appspot.com`;
initializeApp({ projectId: PROJECT, storageBucket: BUCKET });

import { mainOrphanPhotos } from "./opsCleanup20261222Cli";
import { OpsUsageError } from "./opsCleanup20261222Common";
import {
  parseOrphanPhotoList,
  runOrphanOnboardingPhotoCleanup,
  type OrphanPhotoBucket,
  type OrphanPhotoOptions,
  type OrphanPhotoReport,
} from "./opsCleanup20261222Photos";

const db = getFirestore();
const auth = getAuth();
const bucket = getStorage().bucket(BUCKET);
const RUN = `dph${Date.now().toString(36)}`;
let seq = 0;
const fresh = (prefix: string) => `${prefix}_${RUN}_${++seq}`;
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);

function canon(value: unknown): unknown {
  if (value instanceof Timestamp) return { __ts: [value.seconds, value.nanoseconds] };
  if (Array.isArray(value)) return value.map(canon);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, canon(record[key])]));
  }
  return value;
}

/** Every document and object this file wrote (ids carry RUN), with write time / generation. */
async function snapshotWorld(): Promise<Map<string, string>> {
  const world = new Map<string, string>();
  const walk = async (collections: CollectionReference[]): Promise<void> => {
    for (const collection of collections) {
      for (const ref of await collection.listDocuments()) {
        const snap = await ref.get();
        if (snap.exists) {
          const body = JSON.stringify(canon(snap.data()));
          if (`${ref.path} ${body}`.includes(RUN)) {
            world.set(`doc:${ref.path}`, `${body} @${snap.updateTime?.seconds}.${snap.updateTime?.nanoseconds}`);
          }
        }
        await walk(await ref.listCollections());
      }
    }
  };
  await walk(await db.listCollections());
  const [files] = await bucket.getFiles({ prefix: "users/" });
  for (const file of files) {
    if (file.name.includes(RUN)) world.set(`obj:${file.name}`, `${file.metadata.generation}:${file.metadata.size}`);
  }
  return world;
}

function diffWorld(before: Map<string, string>, after: Map<string, string>): string[] {
  const changed: string[] = [];
  for (const [key, value] of before) if (after.get(key) !== value) changed.push(key);
  for (const key of after.keys()) if (!before.has(key)) changed.push(key);
  return changed.sort();
}

async function put(name: string): Promise<string> {
  const file = bucket.file(name);
  await file.save(JPEG, { resumable: false, metadata: { contentType: "image/jpeg" } });
  const [metadata] = await file.getMetadata();
  return String(metadata.generation);
}
const exists = async (name: string) => (await bucket.file(name).exists())[0];
const photo = (uid: string, file: string) => `users/${uid}/onboarding/photos/${file}`;

type Entry = { name: string; generation: string };
const run = (objects: Entry[], protect: string[], options: Partial<OrphanPhotoOptions> & { apply: boolean }): Promise<OrphanPhotoReport> =>
  runOrphanOnboardingPhotoCleanup(db, bucket, parseOrphanPhotoList({ objects, protect }), { expect: objects.length, ...options });

test("orphan photographs are deleted by name and generation; every other case is a skip; no document is written; a second run does nothing", async () => {
  // Three owners that exist nowhere, with the leftover documents they have in production.
  const gone = [fresh("gone"), fresh("gone"), fresh("gone")];
  const listed: Entry[] = [];
  for (const uid of gone) {
    for (const file of ["1_0_a.jpg", "1_1_b.jpg", "1_2_c.jpg"]) listed.push({ name: photo(uid, file), generation: await put(photo(uid, file)) });
    await Promise.all([
      db.collection("avatarJobs").doc(fresh("job")).set({ uid, status: "failed" }),
      db.collection("avatarCandidates").doc(fresh("cand")).set({ uid, status: "deleted" }),
      db.collection("avatarCandidates").doc(fresh("cand")).set({ uid, status: "deleted" }),
      db.collection("avatarMediaCleanupRequests").doc(fresh("req")).set({ uid, status: "pending", reason: "account_deletion" }),
      db.collection("avatarSourceRetentionStates").doc(fresh("srs")).set({ uid, status: "deferred" }),
      db.collection("userPrivateMedia").doc(uid).set({ sourcePhotos: [] }),
      db.collection("users").doc(uid).collection("deviceTokens").doc("t1").set({ platform: "android" }),
    ]);
  }
  await db.collection("avatarMediaCleanupRequests").doc(fresh("req")).set({ uid: gone[0], status: "completed" });
  // An unlisted object of a listed owner and an unlisted owner: never touched.
  await put(photo(gone[0], "9_9_unlisted.jpg"));
  const bystander = fresh("bystander");
  await put(photo(bystander, "1_0_a.jpg"));

  // Skips, one per reason.
  const withAuth = fresh("withauth");
  await auth.createUser({ uid: withAuth });
  const withDoc = fresh("withdoc");
  await db.collection("users").doc(withDoc).set({ status: "active" });
  const protectedOwner = fresh("protected");
  const replacedOwner = fresh("replaced");
  const missingOwner = fresh("missing");
  const otherPath = `users/${fresh("src")}/source/p1.jpg`;
  const nested = `users/${fresh("nest")}/onboarding/photos/sub/a.jpg`;
  const skips: Array<[Entry, string]> = [
    [{ name: photo(withAuth, "1_0_a.jpg"), generation: await put(photo(withAuth, "1_0_a.jpg")) }, "OWNER_AUTH_RECORD_EXISTS"],
    [{ name: photo(withDoc, "1_0_a.jpg"), generation: await put(photo(withDoc, "1_0_a.jpg")) }, "OWNER_USER_DOC_EXISTS"],
    [{ name: photo(protectedOwner, "1_0_a.jpg"), generation: await put(photo(protectedOwner, "1_0_a.jpg")) }, "LIST_PROTECTED"],
    [{ name: photo("play-fixture-a-02", `${RUN}.jpg`), generation: await put(photo("play-fixture-a-02", `${RUN}.jpg`)) }, "REVIEW_FIXED_ID"],
    [{ name: otherPath, generation: await put(otherPath) }, "NAME_NOT_ONBOARDING_PHOTO"],
    [{ name: nested, generation: await put(nested) }, "NAME_NOT_ONBOARDING_PHOTO"],
  ];
  // Listed with the generation of the inventory, then written again.
  const stale = await put(photo(replacedOwner, "1_0_a.jpg"));
  const current = await put(photo(replacedOwner, "1_0_a.jpg"));
  assert.notEqual(stale, current, "the emulator assigns a new generation on overwrite");
  skips.push([{ name: photo(replacedOwner, "1_0_a.jpg"), generation: stale }, "GENERATION_CHANGED"]);
  const alreadyGone: Entry = { name: photo(missingOwner, "1_0_a.jpg"), generation: "1756800000000001" };

  const objects = [...listed, ...skips.map(([entry]) => entry), alreadyGone];
  const protect = [protectedOwner];
  const expectedSkips: Record<string, number> = {};
  for (const [, reason] of skips) expectedSkips[reason] = (expectedSkips[reason] ?? 0) + 1;
  const residue = {
    avatarCandidates: 6,
    avatarJobs: 3,
    "avatarMediaCleanupRequests(completed)": 1,
    "avatarMediaCleanupRequests(pending)": 3,
    avatarSourceRetentionStates: 3,
    userPrivateMedia: 3,
    "users/{uid}/deviceTokens": 3,
  };

  const world0 = await snapshotWorld();
  await assert.rejects(
    () => run(objects, protect, { apply: true, expect: objects.length + 1 }),
    (error: unknown) => error instanceof OpsUsageError && /does not match/.test(error.message),
  );
  await assert.rejects(
    () => run(objects, protect, { apply: true, expect: null }),
    (error: unknown) => error instanceof OpsUsageError && /requires --expect/.test(error.message),
  );

  const dry = await run(objects, protect, { apply: false });
  assert.deepEqual(diffWorld(world0, await snapshotWorld()), [], "the dry run and the refused runs changed nothing");
  assert.equal(dry.status, "would_delete");
  assert.equal(dry.listed, objects.length);
  assert.deepEqual(dry.outcome, { deleted: 0, wouldDelete: 9, alreadyGone: 1, skipped: skips.length, failed: 0 });
  assert.deepEqual(dry.bytes, { deleted: 0, wouldDelete: 9 * JPEG.length });
  assert.deepEqual(dry.skipReasons, expectedSkips);
  // 3 orphan owners + the 5 owners of the onboarding-shaped skips + the missing one (2 names have no owner).
  assert.equal(dry.owners, 9);
  // Counted only: the leftover documents of the listed owners belong to the deletion pipeline.
  assert.deepEqual(dry.ownerResidue, residue);

  const applied = await run(objects, protect, { apply: true });
  const world1 = await snapshotWorld();
  assert.equal(applied.status, "deleted");
  assert.deepEqual(applied.outcome, { deleted: 9, wouldDelete: 0, alreadyGone: 1, skipped: skips.length, failed: 0 });
  assert.deepEqual(applied.bytes, { deleted: 9 * JPEG.length, wouldDelete: 0 });
  assert.deepEqual(applied.skipReasons, expectedSkips);
  assert.deepEqual(applied.failures, {});
  for (const entry of listed) assert.equal(await exists(entry.name), false);
  for (const [entry] of skips) assert.equal(await exists(entry.name), true, "a skipped object is still there");
  assert.equal(await exists(photo(gone[0], "9_9_unlisted.jpg")), true, "an object that is not on the list is never deleted");
  assert.equal(await exists(photo(bystander, "1_0_a.jpg")), true);
  // Exactly the nine listed objects changed; no document was written (write times included).
  assert.deepEqual(diffWorld(world0, world1), listed.map((entry) => `obj:${entry.name}`).sort());
  assert.equal(JSON.stringify(applied).includes(RUN), false, "counts and reason codes only");

  const again = await run(objects, protect, { apply: true });
  assert.equal(again.status, "nothing_to_do");
  assert.deepEqual(again.outcome, { deleted: 0, wouldDelete: 0, alreadyGone: 10, skipped: skips.length, failed: 0 });
  assert.deepEqual(again.skipReasons, expectedSkips);
  assert.deepEqual(again.ownerResidue, applied.ownerResidue);
  assert.deepEqual(diffWorld(world1, await snapshotWorld()), [], "the second run changed nothing");
});

/**
 * The Storage emulator does NOT enforce a generation precondition on delete
 * (observed 2026-12-23, see the probe below: a delete that names a stale
 * generation removes the newer object). The race between the check and the
 * delete is therefore tested through a bucket that refuses a stale
 * generation the way Cloud Storage does (HTTP 412) and otherwise uses the
 * emulator; what is proved here is what the tool SENDS and how it handles the
 * refusal, not the service's own enforcement.
 */
function preconditionEnforcingBucket(sent: Array<{ name: string; ifGenerationMatch: unknown }>): OrphanPhotoBucket {
  return {
    file(name: string) {
      const real = bucket.file(name);
      return {
        getMetadata: () => real.getMetadata() as unknown as Promise<[Record<string, unknown>]>,
        async delete(options: { ifGenerationMatch: number | string }) {
          sent.push({ name, ifGenerationMatch: options.ifGenerationMatch });
          let current: string | null = null;
          try {
            current = String((await real.getMetadata())[0].generation);
          } catch (error) {
            if ((error as { code?: unknown }).code !== 404) throw error;
          }
          if (current === null) throw Object.assign(new Error("No such object"), { code: 404 });
          if (current !== String(options.ifGenerationMatch)) {
            throw Object.assign(new Error("conditionNotMet"), { code: 412 });
          }
          return real.delete();
        },
      };
    },
  };
}

test("every delete names the listed generation; a refusal (412) is a skip and the newer object survives; a 404 is 'already gone'", async () => {
  const uid = fresh("race");
  const replacedName = photo(uid, "1_0_a.jpg");
  const vanishedName = photo(uid, "1_1_b.jpg");
  const plainName = photo(uid, "1_2_c.jpg");
  const entries: Entry[] = [];
  for (const name of [replacedName, vanishedName, plainName]) entries.push({ name, generation: await put(name) });
  const sent: Array<{ name: string; ifGenerationMatch: unknown }> = [];
  let replaced = "";
  let calls = 0;
  const report = await runOrphanOnboardingPhotoCleanup(
    db,
    preconditionEnforcingBucket(sent),
    parseOrphanPhotoList({ objects: entries }),
    {
      apply: true,
      expect: 3,
      // Runs after every check of that object passed and right before its delete request.
      faultInjector: async () => {
        calls += 1;
        if (calls === 1) replaced = await put(replacedName);
        if (calls === 2) await bucket.file(vanishedName).delete();
      },
    },
  );
  assert.notEqual(replaced, entries[0].generation);
  assert.deepEqual(sent, entries.map((entry) => ({ name: entry.name, ifGenerationMatch: entry.generation })));
  assert.deepEqual(report.outcome, { deleted: 1, wouldDelete: 0, alreadyGone: 1, skipped: 1, failed: 0 });
  assert.deepEqual(report.skipReasons, { GENERATION_CHANGED_AT_DELETE: 1 });
  assert.equal(report.status, "deleted");
  const [metadata] = await bucket.file(replacedName).getMetadata();
  assert.equal(String(metadata.generation), replaced, "the newer object survived");
  assert.equal(await exists(plainName), false);
});

test("probe (recorded, not asserted): does this Storage emulator enforce ifGenerationMatch on delete?", async (t) => {
  const name = photo(fresh("probe"), "1_0_a.jpg");
  const stale = await put(name);
  const current = await put(name);
  assert.notEqual(stale, current);
  let outcome = "accepted (NOT enforced): the newer object was deleted";
  try {
    await bucket.file(name).delete({ ifGenerationMatch: stale });
  } catch (error) {
    outcome = `refused with code ${String((error as { code?: unknown }).code)} (enforced)`;
  }
  t.diagnostic(`storage emulator, delete with a stale ifGenerationMatch: ${outcome}`);
  // A matching generation always works (this is what the tool relies on in the emulator runs).
  const again = await put(name);
  await bucket.file(name).delete({ ifGenerationMatch: again });
  assert.equal(await exists(name), false);
});

test("a failure injected at a delete leaves the rest to the next run", async () => {
  const uid = fresh("fail");
  const entries: Entry[] = [];
  for (const file of ["a.jpg", "b.jpg", "c.jpg"]) entries.push({ name: photo(uid, file), generation: await put(photo(uid, file)) });
  let calls = 0;
  const first = await run(entries, [], {
    apply: true,
    faultInjector: () => {
      calls += 1;
      if (calls === 2) throw Object.assign(new Error(`boom ${uid}`), { code: 503 });
    },
  });
  assert.equal(first.status, "failed");
  assert.deepEqual(first.outcome, { deleted: 2, wouldDelete: 0, alreadyGone: 0, skipped: 0, failed: 1 });
  assert.deepEqual(first.failures, { "delete:code_503": 1 });
  assert.equal(JSON.stringify(first).includes(uid), false);
  assert.deepEqual(await Promise.all(entries.map((entry) => exists(entry.name))), [false, true, false]);

  const second = await run(entries, [], { apply: true });
  assert.equal(second.status, "deleted");
  assert.deepEqual(second.outcome, { deleted: 1, wouldDelete: 0, alreadyGone: 2, skipped: 0, failed: 0 });
  const third = await run(entries, [], { apply: true });
  assert.equal(third.status, "nothing_to_do");
  assert.deepEqual(third.outcome, { deleted: 0, wouldDelete: 0, alreadyGone: 3, skipped: 0, failed: 0 });
});

test("an owner that came back between two objects of the same list stops the remaining ones", async () => {
  const uid = fresh("back");
  const entries: Entry[] = [];
  for (const file of ["a.jpg", "b.jpg"]) entries.push({ name: photo(uid, file), generation: await put(photo(uid, file)) });
  let calls = 0;
  const report = await run(entries, [], {
    apply: true,
    faultInjector: async () => {
      calls += 1;
      // After the first delete was decided, the owner signs up again.
      if (calls === 1) await db.collection("users").doc(uid).set({ status: "active", tag: RUN });
    },
  });
  assert.deepEqual(report.outcome, { deleted: 1, wouldDelete: 0, alreadyGone: 0, skipped: 1, failed: 0 });
  assert.deepEqual(report.skipReasons, { OWNER_USER_DOC_EXISTS: 1 });
  assert.deepEqual(await Promise.all(entries.map((entry) => exists(entry.name))), [false, true]);
});

test("command line: the lead's work-file key is accepted; --expect and the bucket are honoured", async () => {
  const uid = fresh("cli");
  const entries: Array<Entry & { created: string; size: string }> = [];
  for (const file of ["a.jpg", "b.jpg"]) {
    entries.push({ name: photo(uid, file), generation: await put(photo(uid, file)), created: "2026-09-02T00:00:00Z", size: "8" });
  }
  const dir = mkdtempSync(join(tmpdir(), "ops-cleanup-d2-"));
  try {
    const file = join(dir, "ops_work.json");
    writeFileSync(file, JSON.stringify({ generatedAt: "x", orphanPhotos: entries, somethingElse: [1] }), "utf8");
    const base = ["--project", PROJECT, "--bucket", BUCKET, "--targets", file];
    const dry = await mainOrphanPhotos(base);
    assert.deepEqual(dry?.outcome, { deleted: 0, wouldDelete: 2, alreadyGone: 0, skipped: 0, failed: 0 });
    await assert.rejects(() => mainOrphanPhotos([...base, "--apply"]), /requires --expect/);
    await assert.rejects(() => mainOrphanPhotos([...base, "--apply", "--expect", "3"]), /does not match/);
    assert.deepEqual(await Promise.all(entries.map((entry) => exists(entry.name))), [true, true]);
    // Another bucket: the listed names do not exist there.
    const elsewhere = await mainOrphanPhotos(["--project", PROJECT, "--bucket", `${PROJECT}-elsewhere`, "--targets", file, "--apply", "--expect", "2"]);
    assert.deepEqual(elsewhere?.outcome, { deleted: 0, wouldDelete: 0, alreadyGone: 2, skipped: 0, failed: 0 });
    assert.deepEqual(await Promise.all(entries.map((entry) => exists(entry.name))), [true, true]);
    const applied = await mainOrphanPhotos([...base, "--apply", "--expect", "2"]);
    assert.deepEqual(applied?.outcome, { deleted: 2, wouldDelete: 0, alreadyGone: 0, skipped: 0, failed: 0 });
    assert.deepEqual(await Promise.all(entries.map((entry) => exists(entry.name))), [false, false]);
    assert.equal(JSON.stringify(applied).includes(uid), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
