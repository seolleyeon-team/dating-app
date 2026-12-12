/**
 * FND-AUTHX-4/5 — the verified-phone index repair on the real Firestore
 * engine: dry run by default, keyed ids only, stale / duplicate / unkeyed
 * entries removed, idempotent, counts-only report.
 *
 * The repair reads and (with apply) rewrites WHOLE collections: index entries
 * no verification record backs are deleted as stale. It therefore needs an
 * emulator session of its own - next to contactBlocks.emulator-test.js it
 * would delete that suite's fixtures, and another suite's verification
 * records would change the counts asserted here.
 *
 * Run (repo root, JDK 21):
 *   firebase emulators:exec --only firestore --project demo-authz-phonehash \
 *     "node --test functions/<outDir>/verifiedPhoneHashIndex.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
if (getApps().length === 0) initializeApp();

import {
  CONTACT_BLOCKED_HASH_INDEX_COLLECTION,
  VERIFIED_PHONE_HASH_INDEX_COLLECTION,
  runContactBlockSync,
} from "./contactBlocks";
import { isBlockedEitherWay } from "./mutualMatchCreation";
import { parsePhoneHashKeyring, storedPhoneHashId } from "./phoneHashKeyring";
import {
  hashPhoneNumber,
  repairVerifiedPhoneHashIndex,
} from "./verifiedPhoneHashIndex";

const db = getFirestore();
const T0 = Date.now();
let seq = 0;
const fresh = (p: string) => `${p}_authzphx_${T0.toString(36)}_${++seq}`;
const KEYRING = parsePhoneHashKeyring("emulator-test-authz-phone-repair-key-0123456789abcdef");
const instant = { sleep: async () => undefined, phoneHashKeyring: KEYRING };
/** A unique Korean mobile number per call. */
const freshPhone = () => `010${String(10000000 + ((T0 + ++seq * 7919) % 89999999)).slice(0, 8)}`;
const clientHash = (phone: string) => hashPhoneNumber(`+82${phone.slice(1)}`);
const stored = (phone: string) => storedPhoneHashId(KEYRING, clientHash(phone));

const verification = (uid: string) => db.collection("userPrivateVerifications").doc(uid);
const verifiedOwner = (id: string, uid: string) =>
  db.collection(VERIFIED_PHONE_HASH_INDEX_COLLECTION).doc(id).collection("owners").doc(uid);
const contactOwner = (id: string, uid: string) =>
  db.collection(CONTACT_BLOCKED_HASH_INDEX_COLLECTION).doc(id).collection("owners").doc(uid);
const contactDoc = (uid: string, id: string) =>
  db.collection("users").doc(uid).collection("contactBlockedHashes").doc(id);
async function seedUser(uid: string) {
  await db.collection("users").doc(uid).set({
    kakaoUserId: uid,
    status: "active",
    isActive: true,
    isStudentVerified: true,
  });
}

test("R1 the production state: adult records without phoneHash get the keyed id and index entry; dry run writes nothing; a rerun is a no-op", async () => {
  const [a, b, minor, broken, uploader] = ["a", "b", "minor", "broken", "uploader"].map(fresh);
  const [phoneA, phoneB, phoneMinor] = [freshPhone(), freshPhone(), freshPhone()];
  await Promise.all([a, b, minor, broken, uploader].map(seedUser));
  await Promise.all([
    // What the revision live until 2026-12-06 wrote: no phoneHash at all.
    verification(a).set({ verificationStatus: "adult_verified", phoneNumber: phoneA, provider: "kg_inicis_via_portone" }),
    verification(b).set({ verificationStatus: "adult_verified", phoneNumber: `+82 ${phoneB.slice(1)}` }),
    verification(minor).set({ verificationStatus: "under_age", phoneNumber: phoneMinor, phoneHash: clientHash(phoneMinor) }),
    verification(broken).set({ verificationStatus: "adult_verified", phoneNumber: "12" }),
  ]);
  // An account uploaded A's number before the index existed: no match then.
  await runContactBlockSync(db, { uid: uploader, rawHashes: [clientHash(phoneA)] }, instant);
  assert.equal(await isBlockedEitherWay(db, uploader, a), false);

  const before = await repairVerifiedPhoneHashIndex(db, KEYRING);
  assert.equal(before.applied, false);
  assert.ok(before.recordsToIndex >= 2);
  assert.ok(before.staleRecordHashes >= 1);
  assert.ok(before.unusablePhoneRecords >= 1);
  assert.equal((await verification(a).get()).get("phoneHash"), undefined, "a dry run writes nothing");
  assert.equal((await verifiedOwner(stored(phoneA), a).get()).exists, false);
  assert.equal((await verification(minor).get()).get("phoneHash"), clientHash(phoneMinor));

  const applied = await repairVerifiedPhoneHashIndex(db, KEYRING, { apply: true });
  assert.equal(applied.applied, true);
  assert.equal(applied.recordsToIndex, before.recordsToIndex);
  for (const [uid, phone] of [[a, phoneA], [b, phoneB]] as const) {
    assert.equal((await verification(uid).get()).get("phoneHash"), stored(phone));
    assert.equal((await verifiedOwner(stored(phone), uid).get()).exists, true);
    // The plain SHA-256 of the number is stored nowhere.
    assert.equal((await verifiedOwner(clientHash(phone), uid).get()).exists, false);
  }
  assert.equal((await verification(minor).get()).get("phoneHash"), undefined);
  assert.equal((await verification(broken).get()).get("phoneHash"), undefined);
  // The earlier uploader is matched now, silently.
  assert.ok(applied.contactOwnersReconciled >= 1);
  assert.equal(await isBlockedEitherWay(db, uploader, a), true);
  assert.equal(await isBlockedEitherWay(db, uploader, b), false);

  const again = await repairVerifiedPhoneHashIndex(db, KEYRING, { apply: true });
  assert.equal(again.recordsToIndex, 0);
  assert.equal(again.staleRecordHashes, 0);
  assert.equal(again.staleVerifiedIndexOwners, 0);
  assert.equal(again.staleContactIndexOwners, 0);
  assert.equal(again.unkeyedContactHashes, 0);
  assert.equal(again.rekeyedContactHashes, 0);
  assert.equal(again.contactOwnersReconciled, 0);
  assert.ok(again.indexedRecords >= 2);
  // Counts only.
  for (const value of Object.values(again)) assert.ok(typeof value === "number" || typeof value === "boolean");
});

test("R2 stale, duplicate and unkeyed entries are removed; live keyed entries stay", async () => {
  const [owner, gone, squatter, uploader] = ["owner", "gone", "squatter", "uploader"].map(fresh);
  const [phone, oldPhone, contactPhone] = [freshPhone(), freshPhone(), freshPhone()];
  await Promise.all([owner, squatter, uploader].map(seedUser));
  await verification(owner).set({
    verificationStatus: "adult_verified",
    phoneNumber: phone,
    // The record still names the number it was verified with before.
    phoneHash: stored(oldPhone),
  });
  await Promise.all([
    verifiedOwner(stored(oldPhone), owner).set({ userId: owner }),
    // A deleted account's entry, a second owner of the same id, an unkeyed entry.
    verifiedOwner(stored(phone), gone).set({ userId: gone }),
    verifiedOwner(stored(phone), squatter).set({ userId: squatter }),
    verifiedOwner(clientHash(phone), owner).set({ userId: owner }),
    // Legacy Kakao-derived hashes.
    db.collection("phoneHashIndex").doc(clientHash(oldPhone)).set({ userId: owner }),
    db.collection("userPrivate").doc(owner).set({ phoneHash: clientHash(oldPhone), keep: "me" }),
    // Contact side: an unkeyed upload with its index entry, and an index
    // entry whose uploader document is gone.
    contactDoc(uploader, clientHash(contactPhone)).set({ phoneHash: clientHash(contactPhone) }),
    contactOwner(clientHash(contactPhone), uploader).set({ ownerUserId: uploader }),
    contactOwner(stored(contactPhone), gone).set({ ownerUserId: gone }),
  ]);
  // A live keyed upload of the same account.
  await runContactBlockSync(db, { uid: uploader, rawHashes: [clientHash(contactPhone)] }, instant);

  const report = await repairVerifiedPhoneHashIndex(db, KEYRING, { apply: true });
  assert.ok(report.staleVerifiedIndexOwners >= 4);
  assert.ok(report.staleContactIndexOwners >= 2);
  assert.ok(report.unkeyedContactHashes >= 1);
  assert.ok(report.legacyKakaoIndexDocuments >= 1);
  assert.ok(report.legacyKakaoPrivateHashes >= 1);

  assert.equal((await verification(owner).get()).get("phoneHash"), stored(phone));
  assert.equal((await verifiedOwner(stored(phone), owner).get()).exists, true);
  for (const ref of [
    verifiedOwner(stored(oldPhone), owner),
    verifiedOwner(stored(phone), gone),
    verifiedOwner(stored(phone), squatter),
    verifiedOwner(clientHash(phone), owner),
    db.collection("phoneHashIndex").doc(clientHash(oldPhone)),
    contactDoc(uploader, clientHash(contactPhone)),
    contactOwner(clientHash(contactPhone), uploader),
    contactOwner(stored(contactPhone), gone),
  ]) {
    assert.equal((await ref.get()).exists, false, ref.path.split("/")[0]);
  }
  // Kept: the rest of the legacy private document, the live keyed upload and
  // its quota document.
  const legacyPrivate = await db.collection("userPrivate").doc(owner).get();
  assert.equal(legacyPrivate.get("phoneHash"), undefined);
  assert.equal(legacyPrivate.get("keep"), "me");
  assert.equal((await contactDoc(uploader, stored(contactPhone)).get()).exists, true);
  assert.equal((await contactOwner(stored(contactPhone), uploader).get()).exists, true);
  assert.equal((await contactDoc(uploader, "_syncQuota").get()).exists, true);
});

test("R3 an upload stored under the unkeyed device hash is re-keyed, not lost, and is matched at last; a malformed id is deleted; a rerun is a no-op", async () => {
  const [verified, lateVerified, uploader] = ["verified", "late", "uploader"].map(fresh);
  const [phone, latePhone, strangerPhone] = [freshPhone(), freshPhone(), freshPhone()];
  await Promise.all([verified, lateVerified, uploader].map(seedUser));
  const seenAt = Timestamp.fromMillis(1_760_000_000_000);
  await Promise.all([
    // Indexed already (verified after the keyed index went live).
    verification(verified).set({ verificationStatus: "adult_verified", phoneNumber: phone, phoneHash: stored(phone) }),
    verifiedOwner(stored(phone), verified).set({ userId: verified }),
    // Verified before the index existed: the repair indexes it in this run.
    verification(lateVerified).set({ verificationStatus: "adult_verified", phoneNumber: latePhone }),
    // What the revision before the key wrote for the uploader's three contacts
    // (one of them with match fields an even older revision left behind).
    ...[phone, latePhone, strangerPhone].flatMap((number) => [
      contactDoc(uploader, clientHash(number)).set({
        phoneHash: clientHash(number),
        source: "device_contacts",
        lastSeenInSyncAt: seenAt,
        matchedUserId: "must-not-be-carried-over",
      }),
      contactOwner(clientHash(number), uploader).set({ ownerUserId: uploader }),
    ]),
    contactDoc(uploader, "not-a-hash").set({ phoneHash: "not-a-hash" }),
  ]);
  assert.equal(await isBlockedEitherWay(db, uploader, verified), false, "never matched before");

  const dryRun = await repairVerifiedPhoneHashIndex(db, KEYRING);
  assert.ok(dryRun.unkeyedContactHashes >= 4);
  assert.ok(dryRun.rekeyedContactHashes >= 3);
  assert.equal((await contactDoc(uploader, clientHash(phone)).get()).exists, true, "a dry run writes nothing");
  assert.equal((await contactDoc(uploader, stored(phone)).get()).exists, false);

  const applied = await repairVerifiedPhoneHashIndex(db, KEYRING, { apply: true });
  assert.equal(applied.rekeyedContactHashes, dryRun.rekeyedContactHashes);
  for (const number of [phone, latePhone, strangerPhone]) {
    const keyed = (await contactDoc(uploader, stored(number)).get()).data() ?? {};
    assert.deepEqual(Object.keys(keyed).sort(), ["lastSeenInSyncAt", "phoneHash", "source", "updatedAt"]);
    assert.equal(keyed.phoneHash, stored(number));
    assert.equal((keyed.lastSeenInSyncAt as Timestamp).toMillis(), seenAt.toMillis());
    assert.equal((await contactOwner(stored(number), uploader).get()).exists, true);
    // The plain SHA-256 of the number is stored nowhere any more.
    assert.equal((await contactDoc(uploader, clientHash(number)).get()).exists, false);
    assert.equal((await contactOwner(clientHash(number), uploader).get()).exists, false);
  }
  assert.equal((await contactDoc(uploader, "not-a-hash").get()).exists, false);
  // Matched now: with the number indexed before, and with the one indexed in this run.
  assert.equal(await isBlockedEitherWay(db, uploader, verified), true);
  assert.equal(await isBlockedEitherWay(db, uploader, lateVerified), true);
  assert.equal(await isBlockedEitherWay(db, verified, lateVerified), false);

  const again = await repairVerifiedPhoneHashIndex(db, KEYRING, { apply: true });
  assert.deepEqual(
    [again.unkeyedContactHashes, again.rekeyedContactHashes, again.staleContactIndexOwners],
    [0, 0, 0]
  );
  assert.equal((await verification(lateVerified).get()).get("phoneHash"), stored(latePhone));
});
