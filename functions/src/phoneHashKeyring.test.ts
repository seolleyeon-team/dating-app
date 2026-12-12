/**
 * FND-AUTHX-4 — the keyed form of a phone hash: its own secret, versioned,
 * never the sanction-identity key, and the only form anything stores.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

import {
  PHONE_HASH_HMAC_KEY_NAME,
  PhoneHashConfigError,
  isClientPhoneHash,
  isStoredPhoneHashId,
  parsePhoneHashKeyring,
  storedPhoneHashId,
  storedPhoneHashIdCandidates,
} from "./phoneHashKeyring";
import {
  expectedVerifiedPhoneHashId,
  hashPhoneNumber,
  normalizeKoreanPhone,
} from "./verifiedPhoneHashIndex";

const K1 = "unit-test-phone-hash-key-one-0123456789abcdef";
const K2 = "unit-test-phone-hash-key-two-0123456789abcdef";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const source = (name: string) => readFileSync(resolve(__dirname, "../src", name), "utf8");

test("keyring: a bare key is version 1; a rotation list puts the current key first", () => {
  assert.deepEqual(parsePhoneHashKeyring(K1), { current: { version: 1, key: K1 }, all: [{ version: 1, key: K1 }] });
  const rotated = parsePhoneHashKeyring(`v2:${K2}, v1:${K1}`);
  assert.equal(rotated.current.version, 2);
  assert.deepEqual(rotated.all.map((entry) => entry.version), [2, 1]);
});

test("keyring: missing, short, duplicate-version and shared keys are refused without echoing a value", () => {
  const problem = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      assert.ok(error instanceof PhoneHashConfigError);
      assert.equal(error.message.includes(K1) || error.message.includes(K2), false);
      return error.problem;
    }
    return "accepted";
  };
  assert.equal(problem(() => parsePhoneHashKeyring(undefined)), "missing");
  assert.equal(problem(() => parsePhoneHashKeyring("  ")), "missing");
  assert.equal(problem(() => parsePhoneHashKeyring("short")), "malformed");
  assert.equal(problem(() => parsePhoneHashKeyring(`v1:${K1},v1:${K2}`)), "malformed");
  assert.equal(problem(() => parsePhoneHashKeyring(`v1:${K1},${K2}`)), "malformed");
  assert.equal(problem(() => parsePhoneHashKeyring(`v0:${K1}`)), "malformed");
  // Never the sanction-identity key, in either keyring form.
  assert.equal(problem(() => parsePhoneHashKeyring(K1, K1)), "shared_key");
  assert.equal(problem(() => parsePhoneHashKeyring(`v2:${K2},v1:${K1}`, `v3:other-key-0123456789abcdef0123456789,v1:${K1}`)), "shared_key");
  assert.equal(problem(() => parsePhoneHashKeyring(K1, K2)), "accepted");
});

test("stored id: keyed, versioned, deterministic, and not the hash the client sent", () => {
  const ring = parsePhoneHashKeyring(`v2:${K2},v1:${K1}`);
  const client = sha("+821012345678");
  const id = storedPhoneHashId(ring, client);
  assert.match(id, /^k2_[0-9a-f]{64}$/);
  assert.equal(id, storedPhoneHashId(ring, client));
  assert.equal(id.includes(client), false);
  assert.notEqual(id, storedPhoneHashId(ring, sha("+821012345679")));
  assert.deepEqual(storedPhoneHashIdCandidates(ring, client), [
    id,
    storedPhoneHashId(parsePhoneHashKeyring(K1), client),
  ]);
  assert.equal(isStoredPhoneHashId(id), true);
  assert.equal(isStoredPhoneHashId(client), false);
  assert.equal(isClientPhoneHash(client), true);
  assert.equal(isClientPhoneHash(id), false);
  assert.throws(() => storedPhoneHashId(ring, "+821012345678"), PhoneHashConfigError);
});

test("verified number: one id for every spelling of the number; none without an adult verification", () => {
  const ring = parsePhoneHashKeyring(K1);
  const expected = storedPhoneHashId(ring, hashPhoneNumber("+821012345678"));
  for (const phoneNumber of ["010-1234-5678", "01012345678", "+82 10 1234 5678", "821012345678"]) {
    assert.equal(normalizeKoreanPhone(phoneNumber), "+821012345678");
    assert.equal(expectedVerifiedPhoneHashId(ring, { verificationStatus: "adult_verified", phoneNumber }), expected);
  }
  assert.equal(expectedVerifiedPhoneHashId(ring, { verificationStatus: "under_age", phoneNumber: "01012345678" }), null);
  assert.equal(expectedVerifiedPhoneHashId(ring, { verificationStatus: "adult_verified", phoneNumber: "12" }), null);
  assert.equal(expectedVerifiedPhoneHashId(ring, undefined), null);
});

test("source contract: its own secret, bound to the functions that use it, and no unkeyed write", () => {
  assert.equal(PHONE_HASH_HMAC_KEY_NAME, "PHONE_HASH_HMAC_KEY");
  const keyring = source("phoneHashKeyring.ts");
  assert.match(keyring, /defineSecret\("PHONE_HASH_HMAC_KEY"\)/);
  assert.doesNotMatch(keyring, /SAFETY_IDENTITY_HMAC_KEY|readSafetyIdentityKeyring|logger\./);
  const index = source("index.ts");
  assert.match(index, /withAppCheck\(\{ secrets: \[PORTONE_API_SECRET, PHONE_HASH_HMAC_KEY\] \}\)/);
  assert.match(index, /withAppCheck\(\{ timeoutSeconds: 120, secrets: \[PHONE_HASH_HMAC_KEY\] \}\)/);
  // The verified number is indexed under the keyed id only.
  assert.match(index, /storedPhoneHashId\(phoneHashKeyring, clientFormPhoneHash\)/);
  assert.doesNotMatch(index, /verifiedPhoneHashIndexOwnerRef\(clientFormPhoneHash/);
  assert.doesNotMatch(index, /phoneHash: (adult \? )?clientFormPhoneHash/);
  // The operator callables are gone; the repair is a script.
  assert.doesNotMatch(index, /export const (backfillVerifiedPhoneHashIndex|purgeLegacyKakaoPhoneHashes|saveUserPhoneHash|onUserPhoneHashUpsert)\b/);
  // The sync stores keyed ids and looks every key version up.
  const contacts = source("contactBlocks.ts");
  assert.match(contacts, /await storeContactHashes\(db, params\.uid, storedIds\);/);
  assert.match(contacts, /storedPhoneHashIdCandidates\(keyring, hash\)/);
  assert.doesNotMatch(contacts, /storeContactHashes\(db, params\.uid, hashes\)/);
  // The script is a dry run unless --apply, and prints counts only.
  const cli = source("verifiedPhoneHashIndexRepairCli.ts");
  assert.match(cli, /let apply = false;/);
  assert.doesNotMatch(cli, /console\.log\([^)]*(uid|phoneNumber|\.key\b)/);
});
