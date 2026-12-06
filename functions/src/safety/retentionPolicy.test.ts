/**
 * Safety-lifecycle retention policy (09 §2.3): every period and every
 * boundary, with the clock exactly AT the boundary. Pure.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CONFIRMED_VIOLATION_RETENTION_YEARS,
  ORDINARY_WITHDRAWAL_RETENTION_DAYS,
  PERMANENT_BAN_REVIEW_YEARS,
  RETENTION_CATEGORIES,
  RETENTION_PURPOSES,
  RetentionReviewError,
  SUSPENSION_RECORD_RETENTION_YEARS,
  addYearsMs,
  confirmedViolationRetention,
  evaluateRetention,
  isRetentionEnded,
  isRetentionReviewDue,
  isSanctionInForce,
  isViolationValid,
  legalHoldRetention,
  openCaseRetention,
  ordinaryWithdrawalRetention,
  permanentBanRetention,
  sanctionRetention,
  summarizeRetention,
  suspensionRecordRetention,
  unsubstantiatedRetention,
  validateReviewExtension,
  type SanctionRetentionInput,
} from "./retentionPolicy";

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 4, 3, 0, 0); // 2026-12-04T03:00Z
const sanction = (overrides: Partial<SanctionRetentionInput>): SanctionRetentionInput => ({
  kind: "warning",
  confirmedAtMs: T0,
  endsAtMs: null,
  liftedAtMs: null,
  liftDisposition: null,
  ...overrides,
});

test("the periods are the owner's: 30 days, 1 year, 1 year after the end, review at 3 years", () => {
  assert.equal(ORDINARY_WITHDRAWAL_RETENTION_DAYS, 30);
  assert.equal(CONFIRMED_VIOLATION_RETENTION_YEARS, 1);
  assert.equal(SUSPENSION_RECORD_RETENTION_YEARS, 1);
  assert.equal(PERMANENT_BAN_REVIEW_YEARS, 3);
  assert.deepEqual([...RETENTION_CATEGORIES].sort(), Object.keys(RETENTION_PURPOSES).sort());
});

test("every record carries the eight retention fields", () => {
  for (const record of [
    ordinaryWithdrawalRetention(T0),
    openCaseRetention(T0),
    unsubstantiatedRetention(T0),
    confirmedViolationRetention(T0),
    suspensionRecordRetention({ endsAtMs: T0, liftedAtMs: null }),
    permanentBanRetention({ confirmedAtMs: T0 }),
    legalHoldRetention({ basisCode: "police_request", ownerId: "op1", setAtMs: T0, reviewAtMs: T0 + DAY }),
  ]) {
    assert.deepEqual(Object.keys(record).sort(), [
      "expiresAtMs", "legalHold", "purgeStatus", "retentionCategory", "retentionPurpose",
      "retentionStartedAtMs", "reviewRequiredAtMs", "reviewStatus",
    ]);
    assert.equal(record.retentionPurpose, RETENTION_PURPOSES[record.retentionCategory]);
  }
});

test("ordinary withdrawal: 30 days from completion, ended exactly at the boundary", () => {
  const record = ordinaryWithdrawalRetention(T0);
  assert.equal(record.retentionCategory, "ordinary_withdrawal_identity");
  assert.equal(record.retentionStartedAtMs, T0);
  assert.equal(record.expiresAtMs, T0 + 30 * DAY);
  assert.equal(record.reviewRequiredAtMs, null);
  assert.equal(isRetentionEnded(record, T0 + 30 * DAY - 1), false);
  assert.equal(isRetentionEnded(record, T0 + 30 * DAY), true, "now == expiresAt is ended");
  assert.equal(isRetentionEnded(record, T0 + 30 * DAY + 1), true);
  assert.equal(evaluateRetention(record, T0 + 30 * DAY - 1).purgeStatus, "retained");
  assert.equal(evaluateRetention(record, T0 + 30 * DAY).purgeStatus, "due");
});

test("open case: no fixed date — it never ends by the clock", () => {
  const record = openCaseRetention(T0);
  assert.equal(record.expiresAtMs, null);
  assert.equal(isRetentionEnded(record, T0 + 100 * 365 * DAY), false);
});

test("unsubstantiated report: removed at closure", () => {
  const record = unsubstantiatedRetention(T0);
  assert.equal(record.expiresAtMs, T0);
  assert.equal(isRetentionEnded(record, T0 - 1), false);
  assert.equal(isRetentionEnded(record, T0), true);
});

test("confirmed violation / warning: 1 calendar year from the confirmation", () => {
  const oneYear = Date.UTC(2027, 11, 4, 3, 0, 0);
  for (const kind of ["warning", "confirmed_violation"] as const) {
    const record = sanctionRetention(sanction({ kind }));
    assert.equal(record.retentionCategory, "confirmed_violation");
    assert.equal(record.expiresAtMs, oneYear);
    assert.equal(isRetentionEnded(record, oneYear - 1), false);
    assert.equal(isRetentionEnded(record, oneYear), true);
  }
  assert.equal(isViolationValid({ confirmedAtMs: T0, liftedAtMs: null }, oneYear - 1), true);
  assert.equal(isViolationValid({ confirmedAtMs: T0, liftedAtMs: null }, oneYear), false);
  assert.equal(isViolationValid({ confirmedAtMs: T0, liftedAtMs: T0 + 1 }, T0 + 2), false);
  // leap day: never a day short
  const leap = Date.UTC(2028, 1, 29, 0, 0, 0);
  assert.equal(addYearsMs(leap, 1), Date.UTC(2029, 2, 1, 0, 0, 0));
});

test("suspension record: 1 year after the suspension ENDS (its end time or an earlier lift)", () => {
  const endsAt = T0 + 14 * DAY;
  const record = sanctionRetention(sanction({ kind: "suspension", endsAtMs: endsAt }));
  assert.equal(record.retentionCategory, "suspension_record");
  assert.equal(record.retentionStartedAtMs, endsAt);
  assert.equal(record.expiresAtMs, addYearsMs(endsAt, 1));
  assert.equal(isRetentionEnded(record, addYearsMs(endsAt, 1) - 1), false);
  assert.equal(isRetentionEnded(record, addYearsMs(endsAt, 1)), true);
  // not one year from the confirmation
  assert.equal(isRetentionEnded(record, addYearsMs(T0, 1)), false);

  const lifted = sanctionRetention(
    sanction({ kind: "suspension", endsAtMs: endsAt, liftedAtMs: T0 + 2 * DAY, liftDisposition: "clemency" }),
  );
  assert.equal(lifted.expiresAtMs, addYearsMs(T0 + 2 * DAY, 1), "a lift ends it earlier");

  const indefinite = sanctionRetention(sanction({ kind: "suspension" }));
  assert.equal(indefinite.expiresAtMs, null, "an indefinite suspension has not ended");
  assert.equal(indefinite.retentionStartedAtMs, null);
  const indefiniteLifted = sanctionRetention(
    sanction({ kind: "suspension", liftedAtMs: T0 + 5 * DAY, liftDisposition: "clemency" }),
  );
  assert.equal(indefiniteLifted.expiresAtMs, addYearsMs(T0 + 5 * DAY, 1));

  // in force until exactly the end
  assert.equal(isSanctionInForce({ endsAtMs: endsAt, liftedAtMs: null }, endsAt - 1), true);
  assert.equal(isSanctionInForce({ endsAtMs: endsAt, liftedAtMs: null }, endsAt), false);
  assert.equal(isSanctionInForce({ endsAtMs: null, liftedAtMs: null }, endsAt + 999 * DAY), true);
  assert.equal(isSanctionInForce({ endsAtMs: null, liftedAtMs: T0 }, T0), false);
});

test("permanent ban: no expiry, a review at exactly 3 years, never an automatic lift", () => {
  const record = sanctionRetention(sanction({ kind: "permanent_ban" }));
  const reviewAt = Date.UTC(2029, 11, 4, 3, 0, 0);
  assert.equal(record.retentionCategory, "permanent_ban_guard");
  assert.equal(record.expiresAtMs, null);
  assert.equal(record.reviewRequiredAtMs, reviewAt);
  assert.equal(isRetentionReviewDue(record, reviewAt - 1), false);
  assert.equal(isRetentionReviewDue(record, reviewAt), true);
  assert.equal(isRetentionEnded(record, reviewAt + 50 * 365 * DAY), false, "a due review does not end retention");
  const due = evaluateRetention(record, reviewAt);
  assert.equal(due.purgeStatus, "review_required");
  assert.equal(due.reviewStatus, "pending");

  // a review that extends: new review date, still no expiry
  const extended = sanctionRetention(
    sanction({ kind: "permanent_ban", reviewRequiredAtMs: reviewAt + 365 * DAY, reviewStatus: "extended" }),
  );
  assert.equal(extended.expiresAtMs, null);
  assert.equal(isRetentionReviewDue(extended, reviewAt), false);
  assert.equal(isRetentionReviewDue(extended, reviewAt + 365 * DAY), true);

  // a review that ends retention: the guard expires at that moment
  const ended = sanctionRetention(sanction({ kind: "permanent_ban", retentionEndedAtMs: reviewAt + 5 }));
  assert.equal(ended.expiresAtMs, reviewAt + 5);
  assert.equal(ended.reviewStatus, "ended");
  assert.equal(isRetentionEnded(ended, reviewAt + 5), true);
  assert.equal(isRetentionReviewDue(ended, reviewAt + 10), false);
});

test("a lifted sanction: clemency keeps the record for its period, an overturned decision goes at the lift", () => {
  const liftedBan = sanctionRetention(
    sanction({ kind: "permanent_ban", liftedAtMs: T0 + 10 * DAY, liftDisposition: "clemency" }),
  );
  assert.equal(liftedBan.retentionCategory, "confirmed_violation");
  assert.equal(liftedBan.expiresAtMs, addYearsMs(T0, 1), "1 year from the confirmation");
  assert.equal(liftedBan.reviewRequiredAtMs, null);
  for (const kind of ["permanent_ban", "suspension", "warning"] as const) {
    const overturned = sanctionRetention(
      sanction({ kind, liftedAtMs: T0 + 10 * DAY, liftDisposition: "overturned" }),
    );
    assert.equal(overturned.retentionCategory, "unsubstantiated_report");
    assert.equal(overturned.expiresAtMs, T0 + 10 * DAY);
  }
});

test("investigation restriction: follows its case — no date while set, gone when cleared or ended", () => {
  const set = sanctionRetention(sanction({ kind: "investigation_restriction" }));
  assert.equal(set.retentionCategory, "open_case_evidence");
  assert.equal(set.expiresAtMs, null);
  const cleared = sanctionRetention(
    sanction({ kind: "investigation_restriction", liftedAtMs: T0 + DAY, liftDisposition: "cleared" }),
  );
  assert.equal(cleared.expiresAtMs, T0 + DAY);
  const dated = sanctionRetention(sanction({ kind: "investigation_restriction", endsAtMs: T0 + 3 * DAY }));
  assert.equal(dated.expiresAtMs, T0 + 3 * DAY);
});

test("legal hold: blocks purge whatever the dates say, and has a review date", () => {
  const hold = legalHoldRetention({ basisCode: "police_request", ownerId: "op1", setAtMs: T0, reviewAtMs: T0 + 90 * DAY });
  assert.equal(hold.legalHold, true);
  assert.equal(hold.expiresAtMs, null);
  assert.equal(isRetentionEnded(hold, T0 + 100 * 365 * DAY), false);
  assert.equal(isRetentionReviewDue(hold, T0 + 90 * DAY - 1), false);
  assert.equal(isRetentionReviewDue(hold, T0 + 90 * DAY), true);
  assert.equal(evaluateRetention(hold, T0 + 91 * DAY).purgeStatus, "blocked_legal_hold");
  // a record that would be due is not, while it is held
  assert.equal(isRetentionEnded({ ...ordinaryWithdrawalRetention(T0), legalHold: true }, T0 + 31 * DAY), false);
});

test("an identity lives as long as its longest obligation; obligations end independently", () => {
  const withdrawal = ordinaryWithdrawalRetention(T0);
  assert.equal(summarizeRetention([], T0), null);
  assert.equal(summarizeRetention([withdrawal], T0 + 30 * DAY), null, "30 days over, nothing else: purge");

  // open case outlives the 30 days
  const withCase = summarizeRetention([withdrawal, openCaseRetention(T0 + DAY)], T0 + 31 * DAY);
  assert.equal(withCase?.retentionCategory, "open_case_evidence");
  assert.equal(withCase?.expiresAtMs, null);
  // …and the reverse: the case closes first, the 30 days still run
  const caseClosed = summarizeRetention([withdrawal], T0 + 5 * DAY);
  assert.equal(caseClosed?.retentionCategory, "ordinary_withdrawal_identity");
  assert.equal(caseClosed?.expiresAtMs, T0 + 30 * DAY);

  // warning (1 y) outlives the withdrawal (30 d): latest fixed date governs
  const warning = confirmedViolationRetention(T0);
  const both = summarizeRetention([withdrawal, warning], T0 + DAY);
  assert.equal(both?.retentionCategory, "confirmed_violation");
  assert.equal(both?.expiresAtMs, addYearsMs(T0, 1));
  assert.equal(summarizeRetention([withdrawal, warning], addYearsMs(T0, 1)), null);

  // a ban governs and surfaces its review date
  const ban = permanentBanRetention({ confirmedAtMs: T0 });
  const banned = summarizeRetention([withdrawal, warning, ban], T0 + DAY);
  assert.equal(banned?.retentionCategory, "permanent_ban_guard");
  assert.equal(banned?.expiresAtMs, null);
  assert.equal(banned?.reviewRequiredAtMs, addYearsMs(T0, 3));
  assert.equal(summarizeRetention([ban], addYearsMs(T0, 3))?.purgeStatus, "review_required");

  // a hold governs everything
  const held = summarizeRetention(
    [withdrawal, legalHoldRetention({ basisCode: "court_order", ownerId: "op", setAtMs: T0, reviewAtMs: T0 + 60 * DAY })],
    T0 + 40 * DAY,
  );
  assert.equal(held?.legalHold, true);
  assert.equal(held?.retentionCategory, "serious_incident_evidence");
  assert.equal(held?.purgeStatus, "blocked_legal_hold");
});

test("a review extension needs a later date within one review period; it is never open-ended", () => {
  assert.equal(validateReviewExtension({ nowMs: T0, newReviewAtMs: T0 + DAY }), T0 + DAY);
  assert.equal(validateReviewExtension({ nowMs: T0, newReviewAtMs: addYearsMs(T0, 3) }), addYearsMs(T0, 3));
  for (const bad of [T0, T0 - 1, Number.NaN, Number.POSITIVE_INFINITY, addYearsMs(T0, 3) + 1]) {
    assert.throws(() => validateReviewExtension({ nowMs: T0, newReviewAtMs: bad }), RetentionReviewError);
  }
});
