/**
 * Pure contract of the safety identity (no Firestore): keyring, hash,
 * normalisation, document id and doc-borne sanction evidence are unchanged
 * from RES-02 (read through the legacy names), and the registry's blocking /
 * entry rules are replaced by the safety store's decisions. The retention
 * periods are tested in safety/retentionPolicy.test.ts — no environment key
 * carries one any more.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { Timestamp } from "firebase-admin/firestore";

import {
  SanctionIdentityConfigError,
  computeSanctionIdentityHmac,
  normalizeSanctionIdentityMailbox,
  parseSanctionIdentityKeyring,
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

test("no retention period is read from the environment", () => {
  const registry = require("./sanctionIdentityRegistry") as Record<string, unknown>;
  const identity = require("./safety/identity") as Record<string, unknown>;
  for (const module of [registry, identity]) {
    for (const name of Object.keys(module)) {
      assert.equal(/RETENTION_DAYS/i.test(name), false, name);
    }
  }
  const { readFileSync, readdirSync } = require("node:fs") as typeof import("node:fs");
  const { join } = require("node:path") as typeof import("node:path");
  const root = join(__dirname, "..", "src");
  const files = [
    "sanctionIdentityRegistry.ts",
    "avatarCleanup.ts",
    "accountDeletionRetentionPurge.ts",
    ...readdirSync(join(root, "safety"))
      .filter((file) => file.endsWith(".ts") && !file.includes("test"))
      .map((file) => join("safety", file)),
  ];
  for (const file of files) {
    const source = readFileSync(join(root, file), "utf8");
    assert.equal(source.includes("SANCTION_IDENTITY_RETENTION_DAYS"), false, file);
    // The key is the only thing the safety store takes from the environment.
    if (file.startsWith("safety") && file !== join("safety", "identity.ts")) {
      assert.equal(/process\.env/.test(source), false, `${file} reads no environment`);
    }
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
    }, NOW),
    { kind: "suspension", sanctionedAtMs: NOW - DAY, endsAtMs: NOW + DAY }
  );
  // …and a stamped timed suspension that has ended is no sanction any more.
  assert.equal(
    sanctionEvidenceFromUserData({
      ...locked,
      deletionLockSanction: "suspension",
      suspensionEndsAt: ts(NOW + DAY),
    }, NOW + DAY),
    null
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

// ---- decisions of the safety store (replace the registry's blocking rules) ---

import {
  effectiveRestriction,
  guardStatusOf,
  identityRetention,
  newIdentityState,
  parseIdentityState,
  refusesRegistration,
  serializeIdentityState,
  type SanctionSummary,
} from "./safety/store";

const summary = (overrides: Partial<SanctionSummary> = {}): SanctionSummary => ({
  kind: "permanent_ban",
  categoryCode: "test",
  confirmedAtMs: NOW - DAY,
  endsAtMs: null,
  liftedAtMs: null,
  liftDisposition: null,
  effect: null,
  reviewRequiredAtMs: null,
  reviewStatus: "none",
  retentionEndedAtMs: null,
  ...overrides,
});

test("registration: only an active permanent ban or a registration-refusing restriction refuses", () => {
  assert.equal(refusesRegistration({}, NOW), false, "ordinary withdrawal: nothing refuses");
  assert.equal(refusesRegistration({ a: summary() }, NOW), true);
  assert.equal(refusesRegistration({ a: summary({ liftedAtMs: NOW - 1, liftDisposition: "clemency" }) }, NOW), false);
  // a suspension never refuses: the account is created suspended instead
  assert.equal(refusesRegistration({ a: summary({ kind: "suspension" }) }, NOW), false);
  assert.equal(refusesRegistration({ a: summary({ kind: "suspension", endsAtMs: NOW + DAY }) }, NOW), false);
  assert.equal(refusesRegistration({ a: summary({ kind: "warning" }) }, NOW), false);
  assert.equal(refusesRegistration({ a: summary({ kind: "confirmed_violation" }) }, NOW), false);
  const restriction = summary({ kind: "investigation_restriction", effect: "refuse_registration", endsAtMs: NOW + DAY });
  assert.equal(refusesRegistration({ a: restriction }, NOW), true);
  assert.equal(refusesRegistration({ a: restriction }, NOW + DAY), false, "ended at its end time");
  assert.equal(
    refusesRegistration({ a: summary({ kind: "investigation_restriction", effect: "suspend_account" }) }, NOW),
    false,
  );
});

test("restriction: a ban outranks a suspension; the suspension that lasts longest wins; the ORIGINAL end time is kept", () => {
  assert.deepEqual(effectiveRestriction({}, NOW), { state: "none" });
  assert.deepEqual(effectiveRestriction({ w: summary({ kind: "warning" }) }, NOW), { state: "none" });
  const timed = summary({ kind: "suspension", endsAtMs: NOW + 3 * DAY });
  const longer = summary({ kind: "suspension", endsAtMs: NOW + 9 * DAY });
  const indefinite = summary({ kind: "suspension" });
  const one = effectiveRestriction({ t: timed }, NOW);
  assert.equal(one.state, "suspended");
  assert.equal(one.state === "suspended" && one.endsAtMs, NOW + 3 * DAY);
  assert.equal(one.state === "suspended" && one.actionType, "temporary_suspension");
  // exactly at the end: no longer in force
  assert.deepEqual(effectiveRestriction({ t: timed }, NOW + 3 * DAY), { state: "none" });
  assert.equal(effectiveRestriction({ t: timed }, NOW + 3 * DAY - 1).state, "suspended");
  const two = effectiveRestriction({ t: timed, l: longer }, NOW);
  assert.equal(two.state === "suspended" && two.sanctionId, "l");
  const three = effectiveRestriction({ t: timed, l: longer, i: indefinite }, NOW);
  assert.equal(three.state === "suspended" && three.sanctionId, "i");
  assert.equal(three.state === "suspended" && three.actionType, "indefinite_suspension");
  assert.equal(three.state === "suspended" && three.endsAtMs, null);
  assert.equal(effectiveRestriction({ t: timed, b: summary() }, NOW).state, "banned");
  assert.equal(
    effectiveRestriction({ i: summary({ kind: "suspension", liftedAtMs: NOW - 1, liftDisposition: "clemency" }) }, NOW).state,
    "none",
  );
  const restricted = effectiveRestriction(
    { r: summary({ kind: "investigation_restriction", effect: "suspend_account" }) },
    NOW,
  );
  assert.equal(restricted.state === "suspended" && restricted.actionType, "investigation_restriction");
});

test("identity document: exactly the allowed fields, no uid-independent personal data, round-trips", () => {
  const state = newIdentityState({ identityHmac: "a".repeat(64), keyVersion: 1, partition: "production", nowMs: NOW });
  state.priorUids = ["uid_1"];
  state.withdrawalCount = 1;
  state.lastWithdrawnAtMs = NOW;
  state.sanctions = { s1: summary({ kind: "suspension", endsAtMs: NOW + DAY }) };
  const doc = serializeIdentityState(state, NOW);
  assert.deepEqual(Object.keys(doc).sort(), [
    "blockCarryoverPendingUid", "createdAt", "currentUid", "dataPartition", "expiresAt", "hasBlockCarryover",
    "identityHmac", "keyVersion", "lastWithdrawnAt", "legalHold", "legalHoldInfo", "obligations", "openCaseIds",
    "openCaseSince", "priorUids", "purgeStatus", "retentionCategory", "retentionPurpose", "retentionStartedAt",
    "reviewRequiredAt", "reviewStatus", "sanctions", "schemaVersion", "status", "updatedAt", "withdrawalCount",
    "withdrawalStartedAt",
  ]);
  assert.equal(doc.status, "active");
  assert.equal(doc.retentionCategory, "suspension_record");
  assert.equal(guardStatusOf(state, NOW + DAY), "none", "the cached status is recomputed against the clock");
  const back = parseIdentityState(doc, NOW);
  assert.deepEqual(back, state);
  // an ordinary withdrawal: 30 days, then nothing is left
  const ordinary = newIdentityState({ identityHmac: "b".repeat(64), keyVersion: 1, partition: "production", nowMs: NOW });
  ordinary.lastWithdrawnAtMs = NOW;
  assert.equal(serializeIdentityState(ordinary, NOW).status, "none");
  assert.equal(identityRetention(ordinary, NOW + 30 * DAY - 1)?.retentionCategory, "ordinary_withdrawal_identity");
  assert.equal(identityRetention(ordinary, NOW + 30 * DAY), null);
});

test("identity document: malformed sanction summaries and ids are dropped, a hold with unreadable details still holds", () => {
  const parsed = parseIdentityState(
    {
      sanctions: { "bad id": { kind: "permanent_ban", confirmedAt: ts(NOW) }, ok: { kind: "nope", confirmedAt: ts(NOW) } },
      priorUids: ["fine", "has space", 7, "fine"],
      legalHold: true,
    },
    NOW,
  );
  assert.deepEqual(parsed.sanctions, {});
  assert.deepEqual(parsed.priorUids, ["fine"]);
  assert.ok(parsed.legalHold, "fail closed: purge stays blocked");
});
