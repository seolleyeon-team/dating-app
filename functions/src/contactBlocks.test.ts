/**
 * AUD-05 — the pure parts of contact blocking: input bounds, quota decisions,
 * eligibility and the response floor, plus the source contracts that keep the
 * callable from becoming a membership / uid oracle again.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import {
  CONTACT_SYNC_MAX_CALLS_PER_DAY,
  CONTACT_SYNC_MAX_HASHES_PER_CALL,
  CONTACT_SYNC_MAX_HASHES_PER_DAY,
  assertContactBlockEligible,
  contactSyncResponseFloorMs,
  decideContactSyncQuota,
  parseContactHashes,
  readContactSyncQuotaState,
} from "./contactBlocks";

const hash = (n: number) => n.toString(16).padStart(64, "0");
const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return String((error as { code?: string }).code);
  }
  return "ok";
};

test("payload: only 64-hex strings are accepted, duplicates collapse, the rest is counted", () => {
  const parsed = parseContactHashes([
    hash(1),
    hash(2),
    hash(1),
    "010-1234-5678",
    hash(0xabc).toUpperCase(),
    42,
    null,
    `${hash(4)}0`,
  ]);
  assert.deepEqual(parsed.hashes, [hash(1), hash(2)]);
  assert.equal(parsed.invalidCount, 5);
  assert.deepEqual(parseContactHashes([]), { hashes: [], invalidCount: 0 });
});

test("payload: a non-array and an oversized array are refused as a whole", () => {
  for (const bad of [undefined, null, "abc", { 0: hash(1) }, 7]) {
    assert.equal(codeOf(() => parseContactHashes(bad)), "invalid-argument");
  }
  const atCap = Array.from({ length: CONTACT_SYNC_MAX_HASHES_PER_CALL }, (_, i) => hash(i));
  assert.equal(parseContactHashes(atCap).hashes.length, CONTACT_SYNC_MAX_HASHES_PER_CALL);
  // Oversized by ENTRIES: padding with junk or duplicates does not get around it.
  assert.equal(codeOf(() => parseContactHashes([...atCap, hash(1)])), "invalid-argument");
  assert.equal(codeOf(() => parseContactHashes([...atCap, "junk"])), "invalid-argument");
});

test("eligibility: a student-verified account only", () => {
  const verified = { isStudentVerified: true, studentEmail: "Someone@Yonsei.ac.kr" };
  assert.equal(codeOf(() => assertContactBlockEligible(verified)), "ok");
  for (const data of [
    {},
    { isStudentVerified: false, studentEmail: "someone@yonsei.ac.kr" },
    { isStudentVerified: true },
    { isStudentVerified: true, studentEmail: "someone@example.com" },
    { isStudentVerified: "true", studentEmail: "someone@yonsei.ac.kr" },
    // The Play review account: no student mailbox.
    { isStudentVerified: true, studentEmail: "", dataPartition: "play_review" },
  ]) {
    assert.equal(codeOf(() => assertContactBlockEligible(data)), "failed-precondition");
  }
});

test("quota: calls and hashes per KST day, reset on a new day", () => {
  let state = readContactSyncQuotaState(undefined);
  for (let call = 1; call <= CONTACT_SYNC_MAX_CALLS_PER_DAY; call += 1) {
    const decision = decideContactSyncQuota(state, { dayKey: "20261204", hashCount: 10 });
    assert.equal(decision.allowed, true);
    if (decision.allowed) state = decision.next;
  }
  assert.deepEqual(state, {
    dayKey: "20261204",
    callsToday: CONTACT_SYNC_MAX_CALLS_PER_DAY,
    hashesToday: 10 * CONTACT_SYNC_MAX_CALLS_PER_DAY,
  });
  assert.deepEqual(decideContactSyncQuota(state, { dayKey: "20261204", hashCount: 0 }), {
    allowed: false,
    reason: "calls_per_day",
  });
  const nextDay = decideContactSyncQuota(state, { dayKey: "20261205", hashCount: 5 });
  assert.deepEqual(nextDay, {
    allowed: true,
    next: { dayKey: "20261205", callsToday: 1, hashesToday: 5 },
  });

  const nearly = { dayKey: "20261204", callsToday: 1, hashesToday: CONTACT_SYNC_MAX_HASHES_PER_DAY - 3 };
  assert.equal(decideContactSyncQuota(nearly, { dayKey: "20261204", hashCount: 3 }).allowed, true);
  assert.deepEqual(decideContactSyncQuota(nearly, { dayKey: "20261204", hashCount: 4 }), {
    allowed: false,
    reason: "hashes_per_day",
  });
  // Garbage in the stored document never widens the allowance.
  assert.deepEqual(readContactSyncQuotaState({ dayKey: 5, callsToday: -4, hashesToday: "9" }), {
    dayKey: "",
    callsToday: 0,
    hashesToday: 0,
  });
});

test("response floor: a function of the accepted count only, and never below 1.5 s", () => {
  assert.equal(contactSyncResponseFloorMs(1), 1503);
  assert.equal(contactSyncResponseFloorMs(1000), 4500);
  assert.equal(contactSyncResponseFloorMs(-5), 1500);
  assert.equal(contactSyncResponseFloorMs.length, 1);
});

test("source contract: no match result in the response type, in a stored document or in a log", () => {
  const moduleSource = readFileSync(resolve(__dirname, "../src/contactBlocks.ts"), "utf8");
  const indexSource = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8");
  const start = indexSource.indexOf("export const syncContactBlocks");
  const handler = indexSource.slice(start, indexSource.indexOf("// syncKakaoTalkFriendBlocks", start));

  // The response type carries exactly the two input-derived counts.
  const responseType = moduleSource.slice(
    moduleSource.indexOf("export type ContactBlockSyncResponse = {"),
    moduleSource.indexOf("export type ContactBlockSyncDeps")
  );
  assert.deepEqual(
    [...responseType.matchAll(/^\s{2}(\w+): /gm)].map((match) => match[1]),
    ["acceptedHashCount", "invalidHashCount"]
  );
  // The handler returns the module's response and nothing of its own.
  assert.match(handler, /return runContactBlockSync\(/);
  assert.match(handler, /await requireActiveAccount\(db, callerUid\);/);
  assert.match(handler, /assertContactBlockEligible\(callerData\);/);
  // No uid in the operational log line.
  assert.doesNotMatch(handler, /callerUid[,\s]*\n?\s*\}\)/);
  assert.doesNotMatch(handler, /logger\.\w+\([^)]*callerUid/);
  assert.doesNotMatch(moduleSource, /logger\./);
  // The per-hash document and the index document are written without a match field.
  assert.doesNotMatch(moduleSource, /matchedUserIds|isMatchedToAppUser|matchSource|matchedAt/);
  // A contact edge keeps the source the block carry-over and Rules key on, and
  // no field that says which side uploaded the number.
  assert.match(moduleSource, /CONTACT_BLOCK_SOURCE = "contacts"/);
  assert.doesNotMatch(moduleSource, /viaPhoneHash|uploaderUid|holderUid/);
  // The match never runs a query inside a transaction.
  const transactionBodies = moduleSource
    .split("db.runTransaction(")
    .slice(1)
    .map((part) => part.slice(0, part.indexOf("\n  });")));
  assert.equal(transactionBodies.length, 2);
  for (const body of transactionBodies) {
    assert.ok(body.length > 100);
    assert.doesNotMatch(body, /\.where\(|\.limit\(|\.count\(/);
  }
});
