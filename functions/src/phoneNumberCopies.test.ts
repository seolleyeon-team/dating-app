/**
 * OWNER-Q-10 — where a raw phone number may exist on the server.
 *
 * The verified number arrives once (from the identity provider, inside
 * `verifyAdultIdentityAfterLogin`). The only stored raw copy is
 * `userPrivateVerifications/{uid}.phoneNumber` (server-only, deleted with the
 * account; the index repair derives the keyed id from it). Everything else is
 * the keyed id of phoneHashKeyring.ts. This file pins that no second copy —
 * whole or partial — is written, returned or logged.
 *
 * Static: no Firestore.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const SRC = join(__dirname, "..", "src");

function productionSources(dir = SRC, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) productionSources(path, out);
    else if (name.endsWith(".ts") && !/\.(test|emulator-test)\.ts$/.test(name)) out.push(path);
  }
  return out;
}

const index = readFileSync(join(SRC, "index.ts"), "utf8");

function exportBody(name: string): string {
  const start = index.indexOf(`export const ${name} = onCall(`);
  assert.ok(start > 0, name);
  const end = index.indexOf("\n);\n", start);
  assert.ok(end > start, name);
  return index.slice(start, end);
}

/** The object literal that follows `marker` (balanced braces). */
function objectAfter(body: string, marker: string): string {
  const at = body.indexOf(marker);
  assert.ok(at >= 0, marker);
  const open = body.indexOf("{", at + marker.length);
  let depth = 0;
  for (let i = open; i < body.length; i += 1) {
    if (body[i] === "{") depth += 1;
    else if (body[i] === "}" && --depth === 0) return body.slice(open, i + 1);
  }
  throw new Error(`unbalanced object after ${marker}`);
}

test("no partial copy of the number exists in any production module (`phoneLast4` is gone)", () => {
  const offenders = productionSources().filter((path) => {
    const code = readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join("\n");
    return /phoneLast4|phoneSuffix|phoneTail|maskedPhone|phoneMasked/i.test(code);
  });
  assert.deepEqual(offenders, []);
  // No derived copy by slicing the number either.
  const body = exportBody("verifyAdultIdentityAfterLogin");
  assert.doesNotMatch(body, /phoneNumber\.(slice|substring|substr)\(|normalizedPhone\.(slice|substring|substr)\(/);
});

test("the verification writes the raw number to the server-only record and nowhere else", () => {
  const body = exportBody("verifyAdultIdentityAfterLogin");
  const privateRecord = objectAfter(body, "tx.set(\n        privateRef,");
  assert.match(privateRecord, /\n\s+phoneNumber,\n/);
  assert.match(privateRecord, /phoneHash: adult \? verifiedPhoneHash \?\? FieldValue\.delete\(\) : FieldValue\.delete\(\),/);

  // The account document (readable by its owner) and the index entry carry no number.
  const account = objectAfter(body, "tx.set(\n        userRef,");
  assert.doesNotMatch(account, /phone/i);
  assert.match(account, /adultVerified: adult,/);
  const indexEntry = objectAfter(body, "verifiedPhoneHashIndexOwnerRef(verifiedPhoneHash, uid),");
  assert.doesNotMatch(indexEntry, /phone|hash/i);

  // Exactly three Firestore writes mention a document: private record, index entry, account.
  assert.equal((body.match(/tx\.set\(/g) ?? []).length, 3);
  // The response carries no part of the number.
  const response = body.slice(body.lastIndexOf("return {"));
  assert.doesNotMatch(response, /phone/i);
  assert.match(response, /success: true,\s+adultVerified: true,\s+realNameVerified: true,\s+status: "adult_verified",\s+birthYear,\s+\};/);
});

test("the number, its hashes and the provider's customer record never reach a log call or an error message", () => {
  const body = exportBody("verifyAdultIdentityAfterLogin");
  const calls = body.match(/logger\.(info|warn|error|debug)\([\s\S]*?\);/g) ?? [];
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.doesNotMatch(
      call,
      /phoneNumber|normalizedPhone|clientFormPhoneHash|verifiedPhoneHash|customer|ciHash|diHash|uniqueKey|(?<!\.)\bname\b|birth/
    );
  }
  for (const thrown of body.match(/new HttpsError\([\s\S]*?\)/g) ?? []) {
    assert.doesNotMatch(thrown, /\$\{|phoneNumber|normalizedPhone/);
  }
});

test("the unkeyed hash of the verified number is a local value: only its keyed id is stored or looked up", () => {
  const body = exportBody("verifyAdultIdentityAfterLogin");
  const uses = body.match(/clientFormPhoneHash/g) ?? [];
  // definition + keyed id + lookup candidates
  assert.equal(uses.length, 3);
  assert.match(body, /const clientFormPhoneHash = hashPhoneNumber\(normalizedPhone\);/);
  assert.match(body, /storedPhoneHashId\(phoneHashKeyring, clientFormPhoneHash\)/);
  assert.match(body, /storedPhoneHashIdCandidates\(phoneHashKeyring, clientFormPhoneHash\)/);
});

test("the phone-hash key is bound to the same two callables and to no other function", () => {
  const bindings = index.match(/secrets: \[[^\]]*PHONE_HASH_HMAC_KEY[^\]]*\]/g) ?? [];
  assert.equal(bindings.length, 2);
  assert.match(exportBody("verifyAdultIdentityAfterLogin"), /secrets: \[PORTONE_API_SECRET, PHONE_HASH_HMAC_KEY\]/);
  assert.match(exportBody("syncContactBlocks"), /secrets: \[PHONE_HASH_HMAC_KEY\]/);
  const others = productionSources().filter((path) => {
    if (path.endsWith("index.ts") || path.endsWith("phoneHashKeyring.ts")) return false;
    return /secrets:\s*\[[^\]]*PHONE_HASH_HMAC_KEY/.test(readFileSync(path, "utf8"));
  });
  assert.deepEqual(others, []);
  // The contact callable never receives a number: the client sends device-side hashes.
  const contacts = exportBody("syncContactBlocks");
  assert.match(contacts, /rawHashes: getCallableData\(request\)\.contactHashes/);
  assert.doesNotMatch(contacts, /phoneNumber|normalizeKoreanPhone/);
});
