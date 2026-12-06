/**
 * RES-02 — pure contract of the sanction identity registry (no Firestore).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { Timestamp } from "firebase-admin/firestore";

import {
  SanctionIdentityConfigError,
  buildSanctionIdentityEntry,
  computeSanctionIdentityHmac,
  isBlockingSanctionIdentity,
  normalizeSanctionIdentityMailbox,
  parseSanctionIdentityKeyring,
  parseSanctionIdentityRetentionDays,
  sanctionEvidenceFromUserData,
  sanctionIdentityDocId,
  sanctionIdentityPartitionOf,
} from "./sanctionIdentityRegistry";

const KEY_A = "unit-test-key-A-0123456789abcdef0123456789";
const KEY_B = "unit-test-key-B-0123456789abcdef0123456789";
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 23, 3, 0, 0);
const ts = (ms: number) => Timestamp.fromMillis(ms);

function configProblem(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof SanctionIdentityConfigError);
    return `${error.configKey}:${error.problem}`;
  }
  return "no error";
}

test("keyring: a bare secret is key version 1", () => {
  const keyring = parseSanctionIdentityKeyring(`  ${KEY_A}\n`);
  assert.deepEqual(keyring.current, { version: 1, key: KEY_A });
  assert.equal(keyring.all.length, 1);
});

test("keyring: a rotation list keeps every key, the first is current", () => {
  const keyring = parseSanctionIdentityKeyring(`v2:${KEY_B}, v1:${KEY_A}`);
  assert.deepEqual(keyring.current, { version: 2, key: KEY_B });
  assert.deepEqual(
    keyring.all.map((entry) => entry.version),
    [2, 1]
  );
});

test("keyring: missing, short, duplicated or half-formatted secrets are refused", () => {
  assert.equal(
    configProblem(() => parseSanctionIdentityKeyring(undefined)),
    "SANCTION_IDENTITY_HMAC_KEY:missing"
  );
  assert.equal(
    configProblem(() => parseSanctionIdentityKeyring("   ")),
    "SANCTION_IDENTITY_HMAC_KEY:missing"
  );
  assert.equal(
    configProblem(() => parseSanctionIdentityKeyring("too-short")),
    "SANCTION_IDENTITY_HMAC_KEY:malformed"
  );
  assert.equal(
    configProblem(() => parseSanctionIdentityKeyring(`v1:${KEY_A},v1:${KEY_B}`)),
    "SANCTION_IDENTITY_HMAC_KEY:malformed"
  );
  assert.equal(
    configProblem(() => parseSanctionIdentityKeyring(`v2:${KEY_B},${KEY_A}`)),
    "SANCTION_IDENTITY_HMAC_KEY:malformed"
  );
  assert.equal(
    configProblem(() => parseSanctionIdentityKeyring("v2:short,v1:short")),
    "SANCTION_IDENTITY_HMAC_KEY:malformed"
  );
});

test("a configuration error never carries the configured value", () => {
  try {
    parseSanctionIdentityKeyring("secret-but-short");
    assert.fail("expected a config error");
  } catch (error) {
    assert.equal(String(error).includes("secret-but-short"), false);
    assert.equal(JSON.stringify(error).includes("secret-but-short"), false);
  }
});

test("retention: required, positive integer, no default", () => {
  assert.equal(parseSanctionIdentityRetentionDays("365"), 365);
  assert.equal(parseSanctionIdentityRetentionDays(" 1 "), 1);
  for (const missing of [undefined, null, "", "  "]) {
    assert.equal(
      configProblem(() => parseSanctionIdentityRetentionDays(missing)),
      "SANCTION_IDENTITY_RETENTION_DAYS:missing"
    );
  }
  for (const bad of ["0", "-1", "1.5", "forever", "1e3", "007", "999999"]) {
    assert.equal(
      configProblem(() => parseSanctionIdentityRetentionDays(bad)),
      "SANCTION_IDENTITY_RETENTION_DAYS:malformed",
      bad
    );
  }
});

test("mailbox normalisation: trim + lower-case, Yonsei only, no alias rules", () => {
  assert.equal(
    normalizeSanctionIdentityMailbox("  Student.One@Yonsei.AC.KR "),
    "student.one@yonsei.ac.kr"
  );
  // `+tag` and dots are part of the literal address the product binds.
  assert.equal(
    normalizeSanctionIdentityMailbox("student.one+x@yonsei.ac.kr"),
    "student.one+x@yonsei.ac.kr"
  );
  assert.notEqual(
    normalizeSanctionIdentityMailbox("student.one@yonsei.ac.kr"),
    normalizeSanctionIdentityMailbox("studentone@yonsei.ac.kr")
  );
  for (const notYonsei of ["a@gmail.com", "", null, 7, "a b@yonsei.ac.kr"]) {
    assert.equal(normalizeSanctionIdentityMailbox(notYonsei), null);
  }
});

test("the hash is a keyed HMAC, not a plain SHA-256 of the address", () => {
  const mailbox = "student.one@yonsei.ac.kr";
  const hmac = computeSanctionIdentityHmac({
    key: KEY_A,
    partition: "production",
    normalizedMailbox: mailbox,
  });
  assert.match(hmac, /^[0-9a-f]{64}$/);
  assert.notEqual(hmac, createHash("sha256").update(mailbox).digest("hex"));
  // Deterministic for one key, different for another key.
  assert.equal(
    hmac,
    computeSanctionIdentityHmac({
      key: KEY_A,
      partition: "production",
      normalizedMailbox: mailbox,
    })
  );
  assert.notEqual(
    hmac,
    computeSanctionIdentityHmac({
      key: KEY_B,
      partition: "production",
      normalizedMailbox: mailbox,
    })
  );
});

test("partition isolation is part of the hash", () => {
  const mailbox = "student.one@yonsei.ac.kr";
  assert.notEqual(
    computeSanctionIdentityHmac({
      key: KEY_A,
      partition: "production",
      normalizedMailbox: mailbox,
    }),
    computeSanctionIdentityHmac({
      key: KEY_A,
      partition: "play_review",
      normalizedMailbox: mailbox,
    })
  );
  assert.equal(sanctionIdentityPartitionOf({ dataPartition: "play_review" }), "play_review");
  assert.equal(sanctionIdentityPartitionOf({}), "production");
  assert.equal(sanctionIdentityPartitionOf(null), "production");
});

test("document id carries the key version and refuses anything else", () => {
  const hmac = "a".repeat(64);
  assert.equal(sanctionIdentityDocId(3, hmac), `k3_${hmac}`);
  assert.throws(() => sanctionIdentityDocId(0, hmac));
  assert.throws(() => sanctionIdentityDocId(1, "student@yonsei.ac.kr"));
});

test("evidence: banned and suspended accounts", () => {
  assert.deepEqual(
    sanctionEvidenceFromUserData({
      status: "banned",
      loginDisabled: true,
      isActive: false,
      moderationActionType: "permanent_ban",
      moderationActionedAt: ts(NOW - DAY),
    }),
    { kind: "permanent_ban", sanctionedAtMs: NOW - DAY, endsAtMs: null }
  );
  assert.deepEqual(
    sanctionEvidenceFromUserData({
      status: "suspended",
      moderationActionType: "indefinite_suspension",
    }),
    { kind: "suspension", sanctionedAtMs: null, endsAtMs: null }
  );
  assert.deepEqual(
    sanctionEvidenceFromUserData({
      status: "suspended",
      suspensionEndsAt: ts(NOW + DAY),
    }),
    { kind: "suspension", sanctionedAtMs: null, endsAtMs: NOW + DAY }
  );
});

test("evidence survives the deletion lock (status overwritten with 'deleting')", () => {
  const locked = {
    status: "deleting",
    isWithdrawn: true,
    loginDisabled: true,
    canRejoin: false,
    isActive: false,
  };
  assert.equal(
    sanctionEvidenceFromUserData({
      ...locked,
      moderationActionType: "permanent_ban",
      moderationActionedAt: ts(NOW - DAY),
    })?.kind,
    "permanent_ban"
  );
  assert.equal(
    sanctionEvidenceFromUserData({
      ...locked,
      moderationActionType: "indefinite_suspension",
    })?.kind,
    "suspension"
  );
});

test("evidence: the stamp written by the deletion lock decides, whatever moderation residue the document carries", () => {
  const locked = { status: "deleting", isWithdrawn: true, loginDisabled: true };
  // Restored by hand (no moderationRestoredAt), then an ordinary withdrawal.
  assert.equal(
    sanctionEvidenceFromUserData({
      ...locked,
      deletionLockSanction: "none",
      moderationActionType: "indefinite_suspension",
      moderationActionedAt: ts(NOW - DAY),
    }),
    null
  );
  assert.deepEqual(
    sanctionEvidenceFromUserData({
      ...locked,
      deletionLockSanction: "suspension",
      moderationActionedAt: ts(NOW - DAY),
      suspensionEndsAt: ts(NOW + DAY),
    }),
    { kind: "suspension", sanctionedAtMs: NOW - DAY, endsAtMs: NOW + DAY }
  );
  assert.equal(
    sanctionEvidenceFromUserData({ ...locked, deletionLockSanction: "permanent_ban" })?.kind,
    "permanent_ban"
  );
  // A sanction applied after the lock overwrites status again and wins.
  assert.equal(
    sanctionEvidenceFromUserData({ ...locked, deletionLockSanction: "none", status: "banned" })?.kind,
    "permanent_ban"
  );
});

test("evidence: ordinary withdrawal, restored account, inactive fixture and active account are NOT sanctions", () => {
  assert.equal(sanctionEvidenceFromUserData(null), null);
  assert.equal(sanctionEvidenceFromUserData({ status: "active", isActive: true }), null);
  assert.equal(
    sanctionEvidenceFromUserData({ status: "deleting", isWithdrawn: true, loginDisabled: true }),
    null
  );
  // Play review fixture: loginDisabled without a sanction.
  assert.equal(sanctionEvidenceFromUserData({ loginDisabled: true }), null);
  // Suspended, restored, then withdrew: the restore is later than the action.
  assert.equal(
    sanctionEvidenceFromUserData({
      status: "deleting",
      isWithdrawn: true,
      moderationActionType: "indefinite_suspension",
      moderationActionedAt: ts(NOW - 2 * DAY),
      moderationRestoredAt: ts(NOW - DAY),
    }),
    null
  );
  // Restored, then sanctioned again, then withdrew: the action is later.
  assert.equal(
    sanctionEvidenceFromUserData({
      status: "deleting",
      isWithdrawn: true,
      moderationActionType: "permanent_ban",
      moderationActionedAt: ts(NOW - DAY),
      moderationRestoredAt: ts(NOW - 2 * DAY),
    })?.kind,
    "permanent_ban"
  );
  // A restored account that is active again.
  assert.equal(
    sanctionEvidenceFromUserData({
      status: "active",
      isActive: true,
      loginDisabled: false,
      moderationActionType: "indefinite_suspension",
      moderationRestoredAt: ts(NOW),
    }),
    null
  );
});

const baseEntry = (overrides: Record<string, unknown> = {}) => ({
  status: "active",
  sanctionKind: "permanent_ban",
  sanctionEndsAt: null,
  expiresAt: ts(NOW + 30 * DAY),
  ...overrides,
});

test("blocking: permanent ban until expiry, suspension until its end, never after a lift", () => {
  assert.equal(isBlockingSanctionIdentity(null, NOW), false);
  assert.equal(isBlockingSanctionIdentity(baseEntry(), NOW), true);
  assert.equal(isBlockingSanctionIdentity(baseEntry(), NOW + 30 * DAY), false, "expired");
  assert.equal(isBlockingSanctionIdentity(baseEntry({ status: "lifted" }), NOW), false);

  const indefinite = baseEntry({ sanctionKind: "suspension" });
  assert.equal(isBlockingSanctionIdentity(indefinite, NOW), true);
  const fixedTerm = baseEntry({ sanctionKind: "suspension", sanctionEndsAt: ts(NOW + DAY) });
  assert.equal(isBlockingSanctionIdentity(fixedTerm, NOW), true);
  assert.equal(isBlockingSanctionIdentity(fixedTerm, NOW + DAY), false, "end reached");
  // An end time on a permanent ban is ignored.
  assert.equal(
    isBlockingSanctionIdentity(baseEntry({ sanctionEndsAt: ts(NOW - DAY) }), NOW),
    true
  );
  // Malformed but neither lifted nor provably expired: fail closed.
  assert.equal(isBlockingSanctionIdentity({ sanctionKind: "suspension" }, NOW), true);
});

const ALLOWED_FIELDS = [
  "dataPartition",
  "deletedAt",
  "expiresAt",
  "identityHmac",
  "keyVersion",
  "liftedAt",
  "sanctionEndsAt",
  "sanctionKind",
  "sanctionedAt",
  "schemaVersion",
  "source",
  "status",
  "updatedAt",
];

test("entry: exactly the allowed fields, expiry from the configured retention", () => {
  const entry = buildSanctionIdentityEntry({
    hmac: "b".repeat(64),
    keyVersion: 1,
    partition: "production",
    evidence: { kind: "permanent_ban", sanctionedAtMs: NOW - DAY, endsAtMs: null },
    deletedAtMs: NOW,
    retentionDays: 90,
    existing: null,
  });
  assert.deepEqual(Object.keys(entry).sort(), ALLOWED_FIELDS);
  assert.equal(entry.schemaVersion, 1);
  assert.equal(entry.source, "moderation");
  assert.equal(entry.sanctionKind, "permanent_ban");
  assert.equal(entry.status, "active");
  assert.equal((entry.expiresAt as Timestamp).toMillis(), NOW + 90 * DAY);
  assert.equal((entry.deletedAt as Timestamp).toMillis(), NOW);
  assert.equal((entry.sanctionedAt as Timestamp).toMillis(), NOW - DAY);
  assert.equal(entry.sanctionEndsAt, null);
});

test("entry: a fixed-term suspension is not kept past its own end", () => {
  const entry = buildSanctionIdentityEntry({
    hmac: "b".repeat(64),
    keyVersion: 1,
    partition: "production",
    evidence: { kind: "suspension", sanctionedAtMs: null, endsAtMs: NOW + 7 * DAY },
    deletedAtMs: NOW,
    retentionDays: 90,
    existing: null,
  });
  assert.equal((entry.expiresAt as Timestamp).toMillis(), NOW + 7 * DAY);
  assert.equal((entry.sanctionEndsAt as Timestamp).toMillis(), NOW + 7 * DAY);
});

test("entry: a blocking permanent ban is never weakened by a later suspension of the same mailbox", () => {
  const existing = {
    status: "active",
    sanctionKind: "permanent_ban",
    sanctionedAt: ts(NOW - 10 * DAY),
    sanctionEndsAt: null,
    expiresAt: ts(NOW + 200 * DAY),
  };
  const entry = buildSanctionIdentityEntry({
    hmac: "b".repeat(64),
    keyVersion: 1,
    partition: "production",
    evidence: { kind: "suspension", sanctionedAtMs: NOW, endsAtMs: NOW + DAY },
    deletedAtMs: NOW,
    retentionDays: 90,
    existing,
  });
  assert.equal(entry.sanctionKind, "permanent_ban");
  assert.equal(entry.sanctionEndsAt, null);
  assert.equal((entry.expiresAt as Timestamp).toMillis(), NOW + 200 * DAY);

  // A lifted entry is replaced wholesale.
  const replaced = buildSanctionIdentityEntry({
    hmac: "b".repeat(64),
    keyVersion: 1,
    partition: "production",
    evidence: { kind: "suspension", sanctionedAtMs: NOW, endsAtMs: null },
    deletedAtMs: NOW,
    retentionDays: 90,
    existing: { ...existing, status: "lifted" },
  });
  assert.equal(replaced.sanctionKind, "suspension");
  assert.equal(replaced.status, "active");
  assert.equal(replaced.liftedAt, null);
  assert.equal((replaced.expiresAt as Timestamp).toMillis(), NOW + 90 * DAY);
});
