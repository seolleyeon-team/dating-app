import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { FieldValue } from "firebase-admin/firestore";

import * as bindingModule from "./studentEmailBinding";
import {
  buildStudentEmailBindingDoc,
  isConfirmedStudentEmailBinding,
  normalizeStudentEmailForBinding,
  studentEmailBindingId,
} from "./studentEmailBinding";

const EMAIL = "student@yonsei.ac.kr";
const ME = "kakao_me";
const SRC = join(__dirname, "..", "src");

test("binding id is sha256 hex of the trimmed, lowercased mailbox — the completePrimaryStudentEmailAuth contract", () => {
  const expected = createHash("sha256").update(EMAIL, "utf8").digest("hex");
  assert.equal(studentEmailBindingId(EMAIL), expected);
  assert.equal(studentEmailBindingId("  Student@YONSEI.ac.kr "), expected);
  assert.equal(normalizeStudentEmailForBinding(" Student@Yonsei.AC.KR "), EMAIL);
  assert.match(expected, /^[0-9a-f]{64}$/);
});

test("a binding without a status counts as confirmed; a leftover legacy reservation never does", () => {
  assert.equal(isConfirmedStudentEmailBinding(null), false);
  assert.equal(isConfirmedStudentEmailBinding(undefined), false);
  assert.equal(isConfirmedStudentEmailBinding({ appUserId: ME }), true);
  assert.equal(isConfirmedStudentEmailBinding({ status: "confirmed" }), true);
  assert.equal(isConfirmedStudentEmailBinding({ status: "pending" }), false);
});

test("the completion writes a confirmed binding without the raw mailbox and drops a reservation's expiry", () => {
  const created = buildStudentEmailBindingDoc({
    appUserId: ME,
    emailHash: "hash",
    resetCreatedAt: true,
  });
  assert.equal(created.appUserId, ME);
  assert.equal(created.status, "confirmed");
  assert.ok((created.expiresAt as FieldValue).isEqual(FieldValue.delete()));
  assert.ok(created.createdAt instanceof FieldValue);
  assert.equal(JSON.stringify(created).includes(EMAIL), false);

  const refreshed = buildStudentEmailBindingDoc({
    appUserId: ME,
    emailHash: "hash",
    resetCreatedAt: false,
  });
  assert.equal(refreshed.status, "confirmed");
  assert.equal("createdAt" in refreshed, false);
});

// FND-SAFE-4 / FND-AUTHX-11: the legacy issuance (reservation), the legacy
// completion callable and the claim helper they shared are REMOVED. These
// pins fail if any of them comes back.
test("no reservation / claim API is exported by the binding module any more", () => {
  for (const name of [
    "claimStudentEmailBinding",
    "decideStudentEmailBindingClaim",
    "studentEmailBindingClaimError",
  ]) {
    assert.equal(name in bindingModule, false, `${name} must stay removed`);
  }
  const source = readFileSync(join(SRC, "studentEmailBinding.ts"), "utf8");
  assert.doesNotMatch(source, /status:\s*"pending"/);
});

test("index.ts exports neither the legacy issuance nor the legacy completion callable", () => {
  const index = readFileSync(join(SRC, "index.ts"), "utf8");
  assert.doesNotMatch(index, /export const sendStudentVerificationEmail\b/);
  assert.doesNotMatch(index, /export const completeStudentEmailLink\b/);
  assert.doesNotMatch(index, /emailLinkCompletion/);
  // The only token writer left is the primary flow (no kakaoUserId on a token).
  assert.doesNotMatch(index, /collection\("emailLinkTokens"\)\.doc\(token\),\s*\{[^}]*kakaoUserId/);
  assert.match(index, /export const sendPrimaryStudentEmailLink\b/);
  assert.match(index, /export const completePrimaryStudentEmailAuth\b/);
});

test("a binding is written by the primary completion and by the operator audit tool only; the tool is not reachable from a client", () => {
  const primary = readFileSync(join(SRC, "primaryEmailAuth.ts"), "utf8");
  assert.match(primary, /buildStudentEmailBindingDoc\(/);
  const writers = readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && !/\.(test|emulator-test)\.ts$/.test(file))
    .filter((file) => /buildStudentEmailBindingDoc\(/.test(readFileSync(join(SRC, file), "utf8")))
    .map((file) => file.replace(/\\/g, "/"))
    .sort();
  assert.deepEqual(writers, [
    "primaryEmailAuth.ts",
    "studentEmailBinding.ts",
    // FND-AUTHX-7/9: dry-run-by-default repair, run by an operator.
    "studentEmailBindingAudit.ts",
  ]);
  const index = readFileSync(join(SRC, "index.ts"), "utf8");
  assert.doesNotMatch(index, /studentEmailBindingAudit/);
  const audit = readFileSync(join(SRC, "studentEmailBindingAudit.ts"), "utf8");
  // Counts only, and never a query inside a transaction.
  assert.doesNotMatch(audit, /logger\.|console\./);
  assert.doesNotMatch(audit, /transaction\.get\(\s*[a-zA-Z.()"]*\.where\(/);
  // No log line of the mailbox flow carries a hash of the mailbox (FND-AUTHX-8).
  assert.doesNotMatch(primary, /emailHashPrefix/);
  assert.doesNotMatch(primary, /logger\.\w+\([^)]*emailHash/);
});
