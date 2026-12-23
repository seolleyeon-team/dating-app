/**
 * OWNER-Q-01 / 04 / 07 — the pure parts (no emulator): the consent state of a
 * users document, the validation of an optional-consent change, the gate a
 * marketing sender reads, the terms-acceptance patch of an existing account
 * and the verified-mailbox predicate. The transactions and the tickets are
 * exercised in rightsAccess.emulator-test.ts.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";

import { hasVerifiedSchoolMailbox } from "./accountStatePolicy";
import {
  OPTIONAL_CONSENT_EVENTS_FIELD,
  appendOptionalConsentEvents,
  storedOptionalConsents,
} from "./optionalConsentLog";
import {
  CURRENT_TERMS_VERSION,
  REQUIRED_TERMS_DOCUMENT_IDS,
  termsAcceptancePatchForExistingAccount,
} from "./primaryEmailAuth";
import {
  PRIVACY_RIGHTS_CATEGORIES,
  RIGHTS_CLIENT_REQUEST_ID,
  isOptionalConsentGranted,
  marketingDeliveryAllowed,
  parseOptionalConsentChanges,
  readConsentState,
  rightsTicketInvalidError,
} from "./rightsAccess";
import { RIGHTS_TICKET_PURPOSES } from "./safety/appeals";
import { SUPPORT_CLIENT_REQUEST_ID } from "./supportOperations";

const T0 = 1_780_000_000_000;
const NOW = T0 + 86_400_000;
const record = (optional: Record<string, unknown> = {}, version = CURRENT_TERMS_VERSION) => ({
  schemaVersion: 1,
  version,
  requiredDocumentIds: [...REQUIRED_TERMS_DOCUMENT_IDS],
  acceptedAt: Timestamp.fromMillis(T0),
  source: "primary_auth_token",
  optionalConsents: { marketing: false, push: false, email: false, ...optional },
  optionalUpdatedAt: Timestamp.fromMillis(T0),
});
const active = (extra: Record<string, unknown> = {}) => ({ status: "active", isActive: true, ...extra });
const detailOf = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof HttpsError);
    return (error.details as { detail?: unknown } | undefined)?.detail ?? error.code;
  }
  return "no error";
};

test("consent state: required items carry the stored version and acceptance time; optional items their own last change", () => {
  const state = readConsentState(active({ termsAcceptance: record({ marketing: true }) }), NOW);
  assert.equal(state.serverNow, NOW);
  assert.equal(state.termsVersion, CURRENT_TERMS_VERSION);
  assert.equal(state.currentTermsVersion, CURRENT_TERMS_VERSION);
  assert.equal(state.reconsentRequired, false);
  assert.deepEqual(state.items.map((item) => [item.id, item.kind, item.state]), [
    ...REQUIRED_TERMS_DOCUMENT_IDS.map((id) => [id, "required", "agreed"]),
    ["marketing", "optional", "agreed"],
    ["push", "optional", "not_agreed"],
    ["email", "optional", "not_agreed"],
  ]);
  for (const item of state.items) {
    assert.equal(item.version, CURRENT_TERMS_VERSION);
    assert.equal(item.changedAtMs, T0);
    assert.equal(item.changeable, item.kind === "optional");
  }
  assert.deepEqual(state.items.filter((item) => item.canGrant).map((item) => item.id), ["marketing"]);
});

test("consent state: a logged change gives the item its own time; a withdrawal reads 'withdrawn', never 'not_agreed'", () => {
  const withdrawnAt = T0 + 5_000;
  const data = active({
    termsAcceptance: { ...record(), optionalUpdatedAt: Timestamp.fromMillis(withdrawnAt) },
    [OPTIONAL_CONSENT_EVENTS_FIELD]: [
      { seq: 1, key: "marketing", granted: false, at: Timestamp.fromMillis(withdrawnAt), source: "session" },
    ],
  });
  const marketing = readConsentState(data, NOW).items.find((item) => item.id === "marketing");
  assert.equal(marketing?.state, "withdrawn");
  assert.equal(marketing?.changedAtMs, withdrawnAt);
  // Required items keep the acceptance time: an optional change is not a re-acceptance.
  assert.equal(readConsentState(data, NOW).items[0].changedAtMs, T0);
});

test("consent state: no acceptance record, an unsupported version, malformed values — nothing is invented, nothing reads as agreed", () => {
  const none = readConsentState(active(), NOW);
  assert.equal(none.termsVersion, null);
  assert.equal(none.reconsentRequired, true);
  for (const item of none.items) {
    assert.equal(item.state, item.kind === "required" ? "not_recorded" : "not_agreed");
    assert.equal(item.changedAtMs, null);
    assert.equal(item.version, null);
  }
  assert.equal(readConsentState(active({ termsAcceptance: record({}, "2020-01-01") }), NOW).reconsentRequired, true);
  for (const marketing of ["true", 1, null, { value: true }, [true]]) {
    const state = readConsentState(active({ termsAcceptance: record({ marketing }) }), NOW);
    assert.equal(state.items.find((item) => item.id === "marketing")?.state, "not_agreed");
  }
  // A record that lists fewer required documents says so for exactly those.
  const partial = readConsentState(active({ termsAcceptance: { ...record(), requiredDocumentIds: ["termsOfService"] } }), NOW);
  assert.deepEqual(partial.items.filter((item) => item.kind === "required").map((item) => item.id), ["termsOfService"]);
});

test("optional-consent change: strict booleans of known optional keys only; a required consent points to account withdrawal", () => {
  assert.deepEqual(parseOptionalConsentChanges({ marketing: false }), { marketing: false });
  assert.deepEqual(parseOptionalConsentChanges({ marketing: true, push: false, email: false }), { marketing: true, push: false, email: false });
  for (const id of REQUIRED_TERMS_DOCUMENT_IDS) {
    assert.equal(detailOf(() => parseOptionalConsentChanges({ [id]: false })), "required_consent_needs_account_withdrawal");
    assert.equal(detailOf(() => parseOptionalConsentChanges({ marketing: false, [id]: false })), "required_consent_needs_account_withdrawal");
  }
  for (const bad of [undefined, null, {}, [], "marketing", { marketing: "false" }, { marketing: 0 }, { marketing: null }, { other: true },
    { marketing: true, push: true, email: true, extra: true }]) {
    assert.equal(detailOf(() => parseOptionalConsentChanges(bad)), "consent_changes_invalid", JSON.stringify(bad));
  }
});

test("consent log: an entry is appended per changed key, stored entries are carried over untouched, no change appends nothing", () => {
  const stored = [{ seq: 1, key: "marketing", granted: true, at: Timestamp.fromMillis(T0), source: "session", termsVersion: "v" }];
  const data = active({ termsAcceptance: record({ marketing: true }), [OPTIONAL_CONSENT_EVENTS_FIELD]: stored });
  assert.equal(appendOptionalConsentEvents(data, { marketing: true }, { source: "session", termsVersion: "v", nowMs: NOW }), null);
  assert.equal(appendOptionalConsentEvents(data, {}, { source: "session", termsVersion: "v", nowMs: NOW }), null);
  const appended = appendOptionalConsentEvents(data, { marketing: false, push: false }, { source: "ticket", termsVersion: "v", nowMs: NOW });
  assert.deepEqual(appended?.changed, ["marketing"]);
  assert.equal(appended?.events.length, 2);
  assert.equal(appended?.events[0], stored[0], "the stored entry is the same object, not a copy with changes");
  assert.deepEqual(appended?.events[1], {
    seq: 2, key: "marketing", granted: false, at: Timestamp.fromMillis(NOW), source: "ticket", termsVersion: "v",
  });
  assert.deepEqual(stored, [{ seq: 1, key: "marketing", granted: true, at: Timestamp.fromMillis(T0), source: "session", termsVersion: "v" }]);
  assert.deepEqual(storedOptionalConsents(null), { marketing: false, push: false, email: false });
});

test("the marketing gate reads the current state and fails closed", () => {
  const agreed = active({ termsAcceptance: record({ marketing: true }) });
  assert.equal(isOptionalConsentGranted(agreed, "marketing"), true);
  assert.equal(marketingDeliveryAllowed(agreed), true);
  assert.equal(marketingDeliveryAllowed(agreed, "push"), false);
  assert.equal(marketingDeliveryAllowed(active({ termsAcceptance: record({ marketing: true, push: true }) }), "push"), true);
  assert.equal(marketingDeliveryAllowed(active({ termsAcceptance: record({ marketing: false, push: true }) }), "push"), false);
  assert.equal(marketingDeliveryAllowed(active({ termsAcceptance: record() })), false);
  assert.equal(marketingDeliveryAllowed({ ...agreed, notificationSettings: { marketing: false } }), false);
  for (const restricted of [{ status: "suspended" }, { status: "banned" }, { loginDisabled: true }, { isWithdrawn: true }, { status: "deleting" }]) {
    assert.equal(marketingDeliveryAllowed({ ...agreed, ...restricted }), false, JSON.stringify(restricted));
  }
  for (const nothing of [null, undefined, {}, { termsAcceptance: null }, { termsAcceptance: { optionalConsents: "marketing" } }]) {
    assert.equal(marketingDeliveryAllowed(nothing as never), false);
  }
});

test("terms acceptance on an existing account: the stored version is never re-stamped; a new version is written with a log entry per changed optional consent", () => {
  const stored = active({ termsAcceptance: record({ marketing: false }) });
  for (const source of ["primary_auth_token", "authenticated_reconsent"] as const) {
    assert.equal(
      termsAcceptancePatchForExistingAccount(stored, { version: CURRENT_TERMS_VERSION, optionalConsents: { marketing: true, push: true, email: true }, source }, NOW),
      null,
      "same version: no write at all, whatever the payload's optional consents say"
    );
  }
  const older = active({ termsAcceptance: record({ marketing: true }, "2026-05-16") });
  const patch = termsAcceptancePatchForExistingAccount(
    older,
    { version: CURRENT_TERMS_VERSION, optionalConsents: { marketing: false, push: false, email: false }, source: "authenticated_reconsent" },
    NOW
  );
  assert.ok(patch);
  const written = patch.termsAcceptance as Record<string, unknown>;
  assert.equal(written.version, CURRENT_TERMS_VERSION);
  assert.equal(written.source, "authenticated_reconsent");
  assert.deepEqual(written.optionalConsents, { marketing: false, push: false, email: false });
  const log = patch[OPTIONAL_CONSENT_EVENTS_FIELD] as Array<Record<string, unknown>>;
  assert.deepEqual(log.map((entry) => [entry.seq, entry.key, entry.granted, entry.source, entry.termsVersion]), [
    [1, "marketing", false, "reconsent", CURRENT_TERMS_VERSION],
  ]);
  // No optional consent changes: the record is written, no log field at all.
  const same = termsAcceptancePatchForExistingAccount(
    older,
    { version: CURRENT_TERMS_VERSION, optionalConsents: { marketing: true, push: false, email: false }, source: "primary_auth_token" },
    NOW
  );
  assert.deepEqual(Object.keys(same ?? {}), ["termsAcceptance"]);
  // An account without a record gets its first one.
  assert.ok(termsAcceptancePatchForExistingAccount(active(), { version: CURRENT_TERMS_VERSION, optionalConsents: { marketing: false, push: false, email: false }, source: "authenticated_reconsent" }, NOW));
});

test("verified school mailbox: only the server-written flag AND mailbox of the school domain; no claim, no look-alike", () => {
  assert.equal(hasVerifiedSchoolMailbox({ isStudentVerified: true, studentEmail: "student@yonsei.ac.kr" }), true);
  assert.equal(hasVerifiedSchoolMailbox({ isStudentVerified: true, studentEmail: " Student@Yonsei.ac.kr " }), true);
  for (const data of [
    null, undefined, {},
    { isStudentVerified: true },
    { studentEmail: "student@yonsei.ac.kr" },
    { isStudentVerified: "true", studentEmail: "student@yonsei.ac.kr" },
    { isStudentVerified: 1, studentEmail: "student@yonsei.ac.kr" },
    { isStudentVerified: true, studentEmail: "student@yonsei.ac.kr.example.com" },
    { isStudentVerified: true, studentEmail: "student@notyonsei.ac.kr.evil" },
    { isStudentVerified: true, email: "student@yonsei.ac.kr" },
    { isStudentVerified: true, studentEmail: "developer@example.com", accountType: "developer" },
    { isStudentVerified: false, studentEmail: "student@yonsei.ac.kr", reviewAccess: true, accountType: "play_review" },
    { isVerified: true, studentEmail: "student@yonsei.ac.kr" },
  ]) {
    assert.equal(hasVerifiedSchoolMailbox(data as never), false, JSON.stringify(data));
  }
});

test("request ids, purposes and categories are closed sets with anchored patterns; one ticket refusal for every reason", () => {
  for (const good of ["a".repeat(16), "A1_b-2".repeat(4), "0".repeat(64)]) {
    assert.equal(RIGHTS_CLIENT_REQUEST_ID.test(good), true);
    assert.equal(SUPPORT_CLIENT_REQUEST_ID.test(good), true, "accepted by the intake it is passed to");
  }
  for (const bad of ["", "a".repeat(15), "a".repeat(65), `${"a".repeat(16)}\n`, `${"a".repeat(16)}/x`, `-${"a".repeat(16)}`, "a b".repeat(8), "../".repeat(8)]) {
    assert.equal(RIGHTS_CLIENT_REQUEST_ID.test(bad), false, JSON.stringify(bad));
  }
  assert.deepEqual([...RIGHTS_TICKET_PURPOSES].sort(), ["account_withdrawal", "appeal_result", "consent_change", "consent_read", "privacy_inquiry"]);
  assert.equal(new Set(PRIVACY_RIGHTS_CATEGORIES).size, PRIVACY_RIGHTS_CATEGORIES.length);
  const refusal = rightsTicketInvalidError();
  assert.equal(refusal.code, "permission-denied");
  assert.deepEqual(refusal.details, { detail: "rights_ticket_invalid" });
});
