/**
 * Safety-lifecycle retention policy (09 §2.3) — the ONE module that owns
 * every retention period of the report → withdrawal → re-registration →
 * sanction → appeal lifecycle. Pure: no I/O, no clock, no environment.
 *
 * The periods are OWNER POLICY (decided 2026-12-04). Their lawfulness (PIPA,
 * the published privacy policy, notice / consent) has not been reviewed; that
 * review is a gate for production activation. Nothing here claims otherwise.
 *
 *   category                       starts                 ends
 *   ordinary_withdrawal_identity   withdrawal completed   +30 days
 *   open_case_evidence             report accepted        case closed (no date)
 *   unsubstantiated_report         closed, no violation   at closure
 *   confirmed_violation            confirmation           +1 year
 *   suspension_record              suspension end         +1 year
 *   permanent_ban_guard            ban confirmed          none; review at +3 y
 *   serious_incident_evidence      operator marks it      legal hold
 *
 * No environment key carries a period. A period changes here, in review.
 *
 * Boundary convention: an obligation has ENDED when `now >= expiresAt`, and a
 * review is DUE when `now >= reviewRequiredAt`.
 */

export const RETENTION_CATEGORIES = [
  "ordinary_withdrawal_identity",
  "open_case_evidence",
  "unsubstantiated_report",
  "confirmed_violation",
  "suspension_record",
  "permanent_ban_guard",
  "serious_incident_evidence",
] as const;
export type RetentionCategory = (typeof RETENTION_CATEGORIES)[number];

export type RetentionReviewStatus = "none" | "pending" | "extended" | "ended";
export type RetentionPurgeStatus =
  | "retained"
  | "due"
  | "blocked_legal_hold"
  | "review_required";

/** The eight fields every retained safety document carries (09 §2.3). */
export type RetentionRecord = {
  retentionCategory: RetentionCategory;
  retentionPurpose: string;
  /** null while the start event has not happened (a running suspension). */
  retentionStartedAtMs: number | null;
  /** null = no fixed end date. */
  expiresAtMs: number | null;
  reviewRequiredAtMs: number | null;
  legalHold: boolean;
  reviewStatus: RetentionReviewStatus;
  purgeStatus: RetentionPurgeStatus;
};

export const ORDINARY_WITHDRAWAL_RETENTION_DAYS = 30;
export const CONFIRMED_VIOLATION_RETENTION_YEARS = 1;
export const SUSPENSION_RECORD_RETENTION_YEARS = 1;
export const PERMANENT_BAN_REVIEW_YEARS = 3;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Fixed, non-personal purpose codes (never free text). */
export const RETENTION_PURPOSES: Readonly<Record<RetentionCategory, string>> = {
  ordinary_withdrawal_identity: "re_registration_same_user_check",
  open_case_evidence: "open_report_investigation",
  unsubstantiated_report: "case_closure",
  confirmed_violation: "sanction_inheritance_while_valid",
  suspension_record: "suspension_inheritance_and_history",
  permanent_ban_guard: "permanent_ban_re_registration_guard",
  serious_incident_evidence: "serious_incident_legal_basis",
};

export function addDaysMs(ms: number, days: number): number {
  return ms + days * DAY_MS;
}

/**
 * Calendar years in UTC: the same instant-of-year N years later. 29 February
 * maps to 1 March of a non-leap target year (the later instant, never a day
 * short).
 */
export function addYearsMs(ms: number, years: number): number {
  const date = new Date(ms);
  date.setUTCFullYear(date.getUTCFullYear() + years);
  return date.getTime();
}

function record(
  category: RetentionCategory,
  startedAtMs: number | null,
  expiresAtMs: number | null,
  reviewRequiredAtMs: number | null = null
): RetentionRecord {
  return {
    retentionCategory: category,
    retentionPurpose: RETENTION_PURPOSES[category],
    retentionStartedAtMs: startedAtMs,
    expiresAtMs,
    reviewRequiredAtMs,
    legalHold: false,
    reviewStatus: "none",
    purgeStatus: "retained",
  };
}

/** 30 days from the completion of an ordinary withdrawal. */
export function ordinaryWithdrawalRetention(completedAtMs: number): RetentionRecord {
  return record(
    "ordinary_withdrawal_identity",
    completedAtMs,
    addDaysMs(completedAtMs, ORDINARY_WITHDRAWAL_RETENTION_DAYS)
  );
}

/** An open case has no fixed end date; it ends when the case closes. */
export function openCaseRetention(acceptedAtMs: number): RetentionRecord {
  return record("open_case_evidence", acceptedAtMs, null);
}

/** Closed without a violation: unneeded material goes at closure. */
export function unsubstantiatedRetention(closedAtMs: number): RetentionRecord {
  return record("unsubstantiated_report", closedAtMs, closedAtMs);
}

/** Warnings and confirmed violations: 1 year from the confirmation. */
export function confirmedViolationRetention(confirmedAtMs: number): RetentionRecord {
  return record(
    "confirmed_violation",
    confirmedAtMs,
    addYearsMs(confirmedAtMs, CONFIRMED_VIOLATION_RETENTION_YEARS)
  );
}

/**
 * Suspension record: 1 year after the suspension ENDS. The end is the
 * earlier of its `endsAt` and a lift. An indefinite suspension that was not
 * lifted has not ended: no start, no expiry.
 */
export function suspensionRecordRetention(params: {
  endsAtMs: number | null;
  liftedAtMs: number | null;
}): RetentionRecord {
  const ends = [params.endsAtMs, params.liftedAtMs].filter(
    (value): value is number => typeof value === "number"
  );
  if (ends.length === 0) return record("suspension_record", null, null);
  const endedAtMs = Math.min(...ends);
  return record(
    "suspension_record",
    endedAtMs,
    addYearsMs(endedAtMs, SUSPENSION_RECORD_RETENTION_YEARS)
  );
}

/**
 * Permanent-ban guard: never expires by itself; a review is required 3 years
 * after the confirmation (or at the date a previous review set).
 */
export function permanentBanRetention(params: {
  confirmedAtMs: number;
  reviewRequiredAtMs?: number | null;
  reviewStatus?: RetentionReviewStatus;
}): RetentionRecord {
  const base = record(
    "permanent_ban_guard",
    params.confirmedAtMs,
    null,
    params.reviewRequiredAtMs ??
      addYearsMs(params.confirmedAtMs, PERMANENT_BAN_REVIEW_YEARS)
  );
  return { ...base, reviewStatus: params.reviewStatus ?? "none" };
}

export type SanctionKind =
  | "warning"
  | "confirmed_violation"
  | "suspension"
  | "permanent_ban"
  | "investigation_restriction";

export type SanctionLiftDisposition = "clemency" | "overturned" | "cleared";

/** What the policy needs to know about one sanction. */
export type SanctionRetentionInput = {
  kind: SanctionKind;
  confirmedAtMs: number;
  /** Suspension / restriction end time; null = none. */
  endsAtMs: number | null;
  liftedAtMs: number | null;
  liftDisposition: SanctionLiftDisposition | null;
  /** Set by a permanent-ban review that extended the guard. */
  reviewRequiredAtMs?: number | null;
  reviewStatus?: RetentionReviewStatus;
  /** Set by a review that ended retention. */
  retentionEndedAtMs?: number | null;
};

/**
 * Retention of one sanction record.
 *
 *   warning / confirmed_violation   1 year from the confirmation
 *   suspension                      1 year after its end (endsAt or lift)
 *   permanent_ban                   guard: no expiry, review at +3 years
 *   investigation_restriction       follows its case: no date while set,
 *                                   removed when cleared or ended
 *
 * A lift that OVERTURNS the decision (appeal accepted: no violation) makes
 * the record an unsubstantiated one: removed at the lift. A lifted permanent
 * ban that was not overturned is a confirmed violation of its confirmation
 * date (1 year from the confirmation). A review that ended retention makes
 * the record expire at that moment.
 */
export function sanctionRetention(input: SanctionRetentionInput): RetentionRecord {
  if (typeof input.retentionEndedAtMs === "number") {
    return {
      ...record(
        categoryOfSanctionKind(input.kind),
        input.confirmedAtMs,
        input.retentionEndedAtMs
      ),
      reviewStatus: "ended",
    };
  }
  if (input.liftedAtMs !== null && input.liftDisposition === "overturned") {
    return unsubstantiatedRetention(input.liftedAtMs);
  }
  switch (input.kind) {
    case "warning":
    case "confirmed_violation":
      return confirmedViolationRetention(input.confirmedAtMs);
    case "suspension":
      return suspensionRecordRetention({
        endsAtMs: input.endsAtMs,
        liftedAtMs: input.liftedAtMs,
      });
    case "permanent_ban":
      if (input.liftedAtMs !== null) {
        return confirmedViolationRetention(input.confirmedAtMs);
      }
      return permanentBanRetention({
        confirmedAtMs: input.confirmedAtMs,
        reviewRequiredAtMs: input.reviewRequiredAtMs,
        reviewStatus: input.reviewStatus,
      });
    case "investigation_restriction": {
      const ends = [input.endsAtMs, input.liftedAtMs].filter(
        (value): value is number => typeof value === "number"
      );
      if (ends.length === 0) return openCaseRetention(input.confirmedAtMs);
      return record("open_case_evidence", input.confirmedAtMs, Math.min(...ends));
    }
  }
}

function categoryOfSanctionKind(kind: SanctionKind): RetentionCategory {
  switch (kind) {
    case "warning":
    case "confirmed_violation":
      return "confirmed_violation";
    case "suspension":
      return "suspension_record";
    case "permanent_ban":
      return "permanent_ban_guard";
    case "investigation_restriction":
      return "open_case_evidence";
  }
}

export type LegalHold = {
  /** Fixed basis code chosen by the operator; never free text. */
  basisCode: string;
  /** The operator accountable for the hold. */
  ownerId: string;
  setAtMs: number;
  reviewAtMs: number;
};

export function legalHoldRetention(hold: LegalHold): RetentionRecord {
  return {
    ...record("serious_incident_evidence", hold.setAtMs, null, hold.reviewAtMs),
    legalHold: true,
    purgeStatus: "blocked_legal_hold",
  };
}

/** Ended = it has a date and the date is reached. A hold never ends by date. */
export function isRetentionEnded(record_: RetentionRecord, nowMs: number): boolean {
  if (record_.legalHold) return false;
  return record_.expiresAtMs !== null && nowMs >= record_.expiresAtMs;
}

export function isRetentionReviewDue(record_: RetentionRecord, nowMs: number): boolean {
  if (record_.reviewStatus === "ended") return false;
  return record_.reviewRequiredAtMs !== null && nowMs >= record_.reviewRequiredAtMs;
}

/** The record as it stands at `nowMs` (purgeStatus / reviewStatus derived). */
export function evaluateRetention(record_: RetentionRecord, nowMs: number): RetentionRecord {
  if (record_.legalHold) return { ...record_, purgeStatus: "blocked_legal_hold" };
  if (isRetentionEnded(record_, nowMs)) return { ...record_, purgeStatus: "due" };
  if (isRetentionReviewDue(record_, nowMs)) {
    return { ...record_, purgeStatus: "review_required", reviewStatus: "pending" };
  }
  return { ...record_, purgeStatus: "retained" };
}

/**
 * The retention of a document that carries several obligations (an identity):
 * it lives as long as its LONGEST obligation, and each obligation ends on its
 * own. Returns null when nothing is left to retain (every obligation ended
 * and there is no hold): the document is due for purge.
 */
export function summarizeRetention(
  obligations: RetentionRecord[],
  nowMs: number
): RetentionRecord | null {
  const live = obligations.filter((entry) => !isRetentionEnded(entry, nowMs));
  if (live.length === 0) return null;
  const reviewDates = live
    .map((entry) => entry.reviewRequiredAtMs)
    .filter((value): value is number => value !== null);
  const reviewRequiredAtMs = reviewDates.length > 0 ? Math.min(...reviewDates) : null;
  const starts = live
    .map((entry) => entry.retentionStartedAtMs)
    .filter((value): value is number => value !== null);
  const startedAtMs = starts.length > 0 ? Math.min(...starts) : null;
  // Governing obligation: a hold first, then the open-ended ones in the
  // order of 09 §2.3, then the latest fixed date.
  const priority: RetentionCategory[] = [
    "serious_incident_evidence",
    "permanent_ban_guard",
    "open_case_evidence",
    "suspension_record",
    "confirmed_violation",
    "unsubstantiated_report",
    "ordinary_withdrawal_identity",
  ];
  const openEnded = live
    .filter((entry) => entry.legalHold || entry.expiresAtMs === null)
    .sort(
      (a, b) =>
        priority.indexOf(a.legalHold ? "serious_incident_evidence" : a.retentionCategory) -
        priority.indexOf(b.legalHold ? "serious_incident_evidence" : b.retentionCategory)
    );
  const governing =
    openEnded[0] ??
    [...live].sort((a, b) => (b.expiresAtMs as number) - (a.expiresAtMs as number))[0];
  const legalHold = live.some((entry) => entry.legalHold);
  return evaluateRetention(
    {
      retentionCategory: legalHold ? "serious_incident_evidence" : governing.retentionCategory,
      retentionPurpose: legalHold
        ? RETENTION_PURPOSES.serious_incident_evidence
        : governing.retentionPurpose,
      retentionStartedAtMs: startedAtMs,
      expiresAtMs: openEnded.length > 0 ? null : governing.expiresAtMs,
      reviewRequiredAtMs,
      legalHold,
      reviewStatus: live.some((entry) => entry.reviewStatus === "pending")
        ? "pending"
        : live.some((entry) => entry.reviewStatus === "extended")
          ? "extended"
          : "none",
      purgeStatus: "retained",
    },
    nowMs
  );
}

export class RetentionReviewError extends Error {
  constructor(readonly problem: string) {
    super(`retention_review_${problem}`);
    this.name = "RetentionReviewError";
  }
}

/**
 * A review that EXTENDS a guard needs a new review date that is later than
 * the review itself and at most one further review period away: an extension
 * is never a way to keep a record without ever looking at it again.
 */
export function validateReviewExtension(params: {
  nowMs: number;
  newReviewAtMs: number;
}): number {
  const { nowMs, newReviewAtMs } = params;
  if (!Number.isFinite(newReviewAtMs) || newReviewAtMs <= nowMs) {
    throw new RetentionReviewError("date_not_in_future");
  }
  if (newReviewAtMs > addYearsMs(nowMs, PERMANENT_BAN_REVIEW_YEARS)) {
    throw new RetentionReviewError("date_beyond_review_period");
  }
  return newReviewAtMs;
}

/** Whether a suspension / restriction is in force at `nowMs`. */
export function isSanctionInForce(
  sanction: { endsAtMs: number | null; liftedAtMs: number | null },
  nowMs: number
): boolean {
  if (sanction.liftedAtMs !== null) return false;
  return sanction.endsAtMs === null || nowMs < sanction.endsAtMs;
}

/** Whether a warning / violation is still valid (inherited) at `nowMs`. */
export function isViolationValid(
  sanction: { confirmedAtMs: number; liftedAtMs: number | null },
  nowMs: number
): boolean {
  if (sanction.liftedAtMs !== null) return false;
  return nowMs < addYearsMs(sanction.confirmedAtMs, CONFIRMED_VIOLATION_RETENTION_YEARS);
}
