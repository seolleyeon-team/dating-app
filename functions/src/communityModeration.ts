/**
 * Moderation console (Bamboo content reports + account reports) and deadline
 * alerts.
 *
 * NEW-25 source authority (2026-11-21). The five functions deployed 2026-09-17
 * (getCommunityModerationAccess, listCommunityModerationReports,
 * setCommunityReportReviewing, restoreCommunityAccount,
 * checkCommunityModerationDeadlines) serve two images whose Cloud Build inputs
 * are still in the source bucket; `src/communityModeration.ts` of that archive
 * is byte-identical to git 94f6b0b8 (PR #146), the ancestor of this file.
 *   preserved from live  operations claim + admin/{uid}.active gate, queue view
 *                        and its fields, reviewing transition, restore + audit
 *                        record, alert ids / fields, partition scope
 *   changed since        P0-3 hide path through the private owner mappings,
 *                        dismissal of owner-less reports, defined alert
 *                        deadline (AUD-14 first half)
 *   added 2026-11-21     restricted operator refused; reviewing / decision /
 *                        restore re-check state inside a transaction; restore
 *                        refuses a withdrawn account; Auth enforcement of a
 *                        sanction can be retried; open queue and deadline sweep
 *                        query only open Bamboo reports and page through all of
 *                        them; an alert is created once and never reset
 *
 * 2026-11-23 (owner-decided policies)
 *   RES-03  account (profile) reports are a second queue of the same console:
 *           list (`queue: "account"`), open (getCommunityModerationReport),
 *           reviewing, dismiss, suspend / ban through the SAME sanction path.
 *           The queue of a report is derived from the stored document
 *           (reportAndBlock.isAccountReportData), never from the request. An
 *           account report has no content snapshot and its view never reads
 *           one. Nothing is closed automatically.
 *   RES-24  report counts per partition, kind and status; hiding content is a
 *           resumable job created by the sanction transaction
 *           (communityContentHideJob.ts); restore only lifts a suspension that
 *           a moderation decision applied (provenance: the sanction's audit
 *           record), once; the sanction-identity registry is lifted after a
 *           restore and by liftDeletedAccountSanction (appeal after deletion).
 *   RES-11  overdue alerts: hourly for 24 h after the deadline, then daily.
 *   RES-12  no operator uid on a client-readable document: the public Bamboo
 *           documents and `users/{uid}` (owner-readable) no longer receive
 *           `moderationActionedBy` / `moderationRestoredBy`. The operator is
 *           on the server-only audit record (`moderation_audit_logs`) of every
 *           transition and on the server-only report.
 *
 * 2026-12-04
 *   FND-MOD2-5  no operator free text on `users/{uid}`. The owner reads that
 *           document, and a reason typed by an operator can name the reporter,
 *           a third party or details of the investigation. A decision used to
 *           copy it to `moderationActionReason`, a restore to
 *           `moderationRestoreReason`. The text now lives only on the audit
 *           record of the transition (it always was written there too) and on
 *           the server-only report; a sanction or restore deletes leftovers.
 *           What the owner-readable document carries about a sanction:
 *             moderationActionType   kind code (existing field)
 *             moderationCategoryCode   fixed category code (MODERATION_CATEGORY_CODES)
 *             moderationActionedAt   start
 *             suspensionEndsAt       end — written by the safety store for a
 *                                    time-bound suspension; removed here
 *                                    because the sanctions of this console
 *                                    have no end time
 *             moderationAppealChannel fixed code of where an appeal goes
 */
import {
  FieldPath, FieldValue, Timestamp,
  type DocumentReference, type DocumentSnapshot, type Firestore, type QueryDocumentSnapshot, type Transaction,
} from "firebase-admin/firestore";
import type { Auth } from "firebase-admin/auth";
import * as logger from "firebase-functions/logger";
import { HttpsError, onCall, type CallableRequest } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { accountStateError, classifyAccountState } from "./accountStatePolicy";
import { withAppCheck } from "./appCheckPolicy";
import {
  CONTENT_HIDE_JOB_COLLECTION,
  CONTENT_SAFETY_NEED_CODES,
  contentHideJobId,
  hideReportedContentInTransaction,
  newContentHideJob,
  reportedContentPath,
  resumeCommunityContentHideJobs,
  runCommunityContentHideJobSafely,
} from "./communityContentHideJob";
import { isAccountReportData } from "./reportAndBlock";
import { SAFETY_IDENTITY_COLLECTION, SAFETY_SANCTION_COLLECTION, isSafetyIdentityDocId } from "./safety/identity";
import {
  applyClosedReportPlan,
  closeReportWithoutSanction,
  findPendingAppealSides,
  planClosedReport,
  purgeReportReferencesSafely,
  reportDecisionId,
  settleClosedReportSafely,
} from "./safety/reportClosure";
import type { SanctionKind } from "./safety/retentionPolicy";
import { runEndedSuspensionSweep } from "./safety/suspensionExpiry";
import {
  SAFETY_APPEAL_CHANNEL,
  clearInvestigationRestriction,
  confirmSafetySanction,
  liftSafetySanction,
  listIdentityCaseHistory,
  setInvestigationRestriction,
  type ConfirmSanctionResult,
  type IdentityCaseHistory,
  type RestrictionEffect,
  type SanctionEnforcement,
} from "./safety/store";
import {
  SANCTION_IDENTITY_HMAC_KEY,
  liftSanctionIdentityForMailbox,
  liftSanctionIdentityForUser,
  normalizeSanctionIdentityMailbox,
} from "./sanctionIdentityRegistry";

type AuthContext = { uid?: string; token?: Record<string, unknown> } | null | undefined;
type Partition = "production" | "play_review";
type Scope = "all" | Partition;
/** "closed": ended by an operator without a decision about a violation (`closureCode`). */
type ReportStatus = "pending" | "reviewing" | "actioned" | "dismissed" | "closed";
/** The two queues of the console. They are never listed or counted together. */
export type ModerationQueue = "bamboo" | "account";

type Dependencies = {
  firestore: Firestore;
  auth: Auth;
};

const MAX_ACTION_REASON_LENGTH = 2000;
const MAX_REPORTS = 150;
const HOUR_MS = 60 * 60 * 1000;
/** Bamboo content reports (reportBambooContent writes them). */
const QUEUE_SOURCES = ["bamboo_post", "bamboo_comment"] as const;
/** `reportKind` of an account report (reportAndBlockUser writes it). */
const ACCOUNT_REPORT_KIND = "profile";
const OPEN_STATUSES = ["pending", "reviewing"] as const;
const CLOSED_STATUSES = ["actioned", "dismissed", "closed"];
const STATUSES: readonly ReportStatus[] = ["pending", "reviewing", "actioned", "dismissed", "closed"];
const AUDIT_COLLECTION = "moderation_audit_logs";
/** Upper bound of one account's reports read for its counts. */
const SUMMARY_READ_LIMIT = 200;
const HISTORY_LIMIT = 50;

// ---------------------------------------------------------------------------
// Decisions (MOD M1 / M4)
// ---------------------------------------------------------------------------

/**
 * What an operator can decide on a report.
 *   dismiss            no violation; one finding of REPORT_FINDING_CODES
 *   close              ended without a decision about a violation (closureCode)
 *   confirm_violation  violation confirmed, no restriction (record, 1 year)
 *   warn               warning (record, 1 year)
 *   suspend_temporary  suspension until `endsAt` / for `durationHours`
 *   suspend            suspension without an end time
 *   ban                permanent ban
 *   restrict           investigation restriction; does NOT close the report
 */
export const REPORT_DECISIONS = [
  "dismiss", "close", "confirm_violation", "warn", "suspend_temporary", "suspend", "ban", "restrict",
] as const;
export type ReportDecision = typeof REPORT_DECISIONS[number];
export type SanctionDecision = "confirm_violation" | "warn" | "suspend_temporary" | "suspend" | "ban";

/** Decision → kind in the safety store and the action-type code on the report / audit record / users document. */
export const SANCTION_DECISIONS: Readonly<Record<SanctionDecision, { kind: SanctionKind; actionType: string }>> = {
  confirm_violation: { kind: "confirmed_violation", actionType: "confirmed_violation" },
  warn: { kind: "warning", actionType: "warning" },
  suspend_temporary: { kind: "suspension", actionType: "temporary_suspension" },
  suspend: { kind: "suspension", actionType: "indefinite_suspension" },
  ban: { kind: "permanent_ban", actionType: "permanent_ban" },
};

export function isSanctionDecision(value: unknown): value is SanctionDecision {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(SANCTION_DECISIONS, value);
}

/**
 * FND-MOD-3 — what a sanctioning decision hides (owner direction 2026-12-12).
 * A sanction alone hides nothing. Content is hidden
 *   hide_reported  because the reported post / comment itself violates: the
 *                  default of a Bamboo report whose violation is confirmed
 *                  (any sanctioning decision); only that one document;
 *   hide_all       because the operator records a concrete safety need
 *                  (`safetyNeedCode`, CONTENT_SAFETY_NEED_CODES): everything
 *                  the account wrote. Never implied by a suspension or a ban.
 *   none           nothing (the default of an account report).
 * Lifting the sanction does not un-hide (decideCommunityHiddenContent does,
 * as an operator decision with a basis code).
 */
export const CONTENT_ACTIONS = ["none", "hide_reported", "hide_all"] as const;
export type ContentAction = typeof CONTENT_ACTIONS[number];

/** The content action of a decision, validated; throws `invalid-argument`. */
export function resolveContentAction(
  input: { contentAction?: unknown; safetyNeedCode?: unknown },
  queue: ModerationQueue,
): { action: ContentAction; safetyNeedCode: string | null } {
  const requested = input.contentAction;
  const action: ContentAction | null = requested === undefined || requested === null || requested === ""
    ? (queue === "bamboo" ? "hide_reported" : "none")
    : (CONTENT_ACTIONS as readonly unknown[]).includes(requested) ? requested as ContentAction : null;
  if (!action) throw new HttpsError("invalid-argument", "contentAction is invalid.");
  if (action === "hide_reported" && queue !== "bamboo") {
    throw new HttpsError("invalid-argument", "계정 신고에는 신고된 콘텐츠가 없어요.", { detail: "no_reported_content" });
  }
  const need = typeof input.safetyNeedCode === "string" ? input.safetyNeedCode : "";
  if (action === "hide_all") {
    if (!(CONTENT_SAFETY_NEED_CODES as readonly string[]).includes(need)) {
      throw new HttpsError(
        "invalid-argument", "전체 콘텐츠 숨김에는 구체적인 안전상 필요(safetyNeedCode)가 필요해요.", { detail: "safety_need_required" });
    }
    return { action, safetyNeedCode: need };
  }
  if (need) throw new HttpsError("invalid-argument", "safetyNeedCode is only valid with hide_all.");
  return { action, safetyNeedCode: null };
}
/** Suspensions `restoreCommunityAccount` lifts when the safety store holds them. */
const RESTORABLE_STORE_ACTION_TYPES: ReadonlySet<string> = new Set(["indefinite_suspension", "temporary_suspension"]);

/** M4 — why a report was closed without a violation. One per dismissal. */
export const REPORT_FINDING_CODES = [
  "insufficient_evidence", "factually_wrong", "good_faith_mistake", "deliberately_false", "repeated_malicious",
] as const;
export type ReportFindingCode = typeof REPORT_FINDING_CODES[number];
/**
 * Stored when the console sent no finding (the console released before M4
 * sends `dismiss` with a reason only). It is not a finding: it never makes a
 * reporter sanctionable and is listed as "not recorded".
 */
export const UNSPECIFIED_REPORT_FINDING = "unspecified";
/** The only findings after which an operator may decide a sanction for the reporter. */
export const REPORTER_SANCTIONABLE_FINDINGS: readonly ReportFindingCode[] = ["deliberately_false", "repeated_malicious"];

export function reportFinding(value: unknown): ReportFindingCode | typeof UNSPECIFIED_REPORT_FINDING | undefined {
  if (value === undefined || value === null || value === "") return UNSPECIFIED_REPORT_FINDING;
  return (REPORT_FINDING_CODES as readonly unknown[]).includes(value) ? value as ReportFindingCode : undefined;
}

/** Why a report was closed without a decision about a violation. */
export const REPORT_CLOSURE_CODES = [
  // No account document and no safety identity (a mailbox-less or
  // pre-lifecycle account that withdrew): nothing a sanction could bind to.
  "target_unbindable",
  // What the report referred to has been lawfully destroyed.
  "evidence_destroyed",
  "duplicate_case",
  "handled_in_other_case",
  "no_further_action",
] as const;

/** End condition of an investigation restriction (fixed codes; never free text). */
export const INVESTIGATION_END_CONDITION_CODES = ["case_decided", "evidence_reviewed", "operator_review"] as const;

/** Bounds of a time-bound suspension / restriction (technical bounds, not a sanction policy). */
export const MIN_TEMPORARY_SUSPENSION_MS = HOUR_MS;
export const MAX_TEMPORARY_SUSPENSION_MS = 365 * 24 * HOUR_MS;

/**
 * End of a time-bound suspension from the operator's input: `endsAt` (epoch
 * milliseconds) or `durationHours` — exactly one of them, at least one hour
 * and at most 365 days from now.
 */
export function temporarySuspensionEnd(input: { endsAt?: unknown; durationHours?: unknown }, nowMs: number): number {
  const invalid = (detail: string) =>
    new HttpsError("invalid-argument", "정지 종료 시각을 확인해주세요. (1시간 이상, 365일 이하)", { detail });
  const hasEnd = input.endsAt !== undefined && input.endsAt !== null;
  const hasDuration = input.durationHours !== undefined && input.durationHours !== null;
  if (hasEnd === hasDuration) throw invalid("suspension_end_required");
  let endsAtMs: number;
  if (hasEnd) {
    if (typeof input.endsAt !== "number" || !Number.isSafeInteger(input.endsAt)) throw invalid("suspension_end_invalid");
    endsAtMs = input.endsAt;
  } else {
    const hours = input.durationHours;
    if (typeof hours !== "number" || !Number.isFinite(hours) || hours <= 0) throw invalid("suspension_duration_invalid");
    endsAtMs = nowMs + Math.round(hours * HOUR_MS);
  }
  const length = endsAtMs - nowMs;
  if (length < MIN_TEMPORARY_SUSPENSION_MS || length > MAX_TEMPORARY_SUSPENSION_MS) throw invalid("suspension_end_out_of_bounds");
  return endsAtMs;
}

/**
 * Idempotency key of a decision = the id of the sanction it confirms, derived
 * from the report INSTANCE (its id and its creation time): ONE closing
 * sanction per report, one investigation restriction per report, one reporter
 * sanction per report. A retry, a second operator and a concurrent duplicate
 * all address the same document.
 *
 * The creation time is part of the key since reports are destroyed at closure
 * (safety/reportClosure.ts): the pair's next report gets the same
 * deterministic report id and must not address the sanction of the previous
 * one. `createdAtMs` is omitted only for a document without a creation time.
 */
export function reportSanctionId(reportId: string, createdAtMs: number | null = null): string {
  return reportDecisionId("rs", reportId, createdAtMs);
}
export function reportRestrictionId(reportId: string, createdAtMs: number | null = null): string {
  return reportDecisionId("ri", reportId, createdAtMs);
}
export function reporterSanctionId(reportId: string, createdAtMs: number | null = null): string {
  return reportDecisionId("rp", reportId, createdAtMs);
}

/** What Firebase Auth has to enforce for a restricted account document. */
function enforcementFromAccount(data: Record<string, unknown>): SanctionEnforcement {
  const state = classifyAccountState(data);
  if (state === "banned") return "disable_sign_in";
  if (state !== "suspended") return "none";
  // A time-bound suspension ends by itself: the sign-in is not disabled, so
  // nobody has to re-enable it. Tokens are revoked so the state is re-read.
  const timed = data.suspensionEndsAt instanceof Timestamp || text(data.moderationActionType, 40) === "investigation_restriction";
  return timed ? "revoke_tokens" : "disable_sign_in";
}
/**
 * FND-MOD2-5: the only description of a sanction's reason a user-readable
 * document may carry — a closed list, never text. The console may send one
 * with the decision (`categoryCode`); without it the general code is stored.
 */
export const MODERATION_CATEGORY_CODES = [
  "policy_violation", "harassment", "inappropriate_content", "spam_or_fraud", "impersonation", "safety_risk",
  // M4: a sanction an operator decided for a reporter. M1: an investigation restriction.
  "false_reporting", "under_investigation",
] as const;
export type ModerationCategoryCode = typeof MODERATION_CATEGORY_CODES[number];
export const DEFAULT_MODERATION_CATEGORY_CODE: ModerationCategoryCode = "policy_violation";
/**
 * Where an appeal goes: the in-app appeal form (submitSafetyAppeal, or
 * submitSafetyAppealWithTicket after a refused sign-in). The safety store
 * writes it with every restriction and removes it with the restriction.
 */
export const MODERATION_APPEAL_CHANNEL = SAFETY_APPEAL_CHANNEL;

/** `undefined` for an unknown value: the caller refuses it instead of storing free text. */
export function moderationCategoryCode(value: unknown): ModerationCategoryCode | undefined {
  if (value === undefined || value === null || value === "") return DEFAULT_MODERATION_CATEGORY_CODE;
  return (MODERATION_CATEGORY_CODES as readonly unknown[]).includes(value) ? value as ModerationCategoryCode : undefined;
}
/** First deadline alert: 20 h after the report, i.e. 4 h before the 24 h SLA. */
const FIRST_ALERT_AGE_MS = 20 * HOUR_MS;
const DEADLINE_PAGE_SIZE = 200;
/** Stop paging well before the schedule timeout; the next run continues. */
const DEADLINE_SWEEP_BUDGET_MS = 240 * 1000;
/** Share of one schedule run spent on unfinished content-hide jobs. */
const HIDE_JOB_RESUME_BUDGET_MS = 40 * 1000;
export const MODERATION_DEADLINE_SCHEDULE_OPTIONS = {
  schedule: "every 15 minutes",
  timeZone: "Asia/Seoul",
  // The 60 s default was the only bound of an unpaged scan.
  timeoutSeconds: 300,
  memory: "256MiB",
} as const;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function text(value: unknown, maxLength = 4000): string {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function requestData(request: CallableRequest<unknown>): Record<string, unknown> {
  return record(request.data);
}

function safeUid(value: unknown, field = "userId"): string {
  const uid = text(value, 128);
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) {
    throw new HttpsError("invalid-argument", `${field} is invalid.`);
  }
  return uid;
}

function partition(value: unknown): Partition {
  if (value === "play_review") return "play_review";
  return "production";
}

function scope(value: unknown): Scope {
  if (value === "all" || value === "production" || value === "play_review") return value;
  return "all";
}

/** The Bamboo queue is the default: the pre-RES-03 console sends no queue. */
function requestedQueue(value: unknown): ModerationQueue {
  return value === "account" ? "account" : "bamboo";
}

async function requireOperations(firestore: Firestore, auth: AuthContext): Promise<string> {
  const uid = text(auth?.uid, 128);
  if (!uid) throw new HttpsError("unauthenticated", "로그인이 필요해요.");
  if (auth?.token?.operations !== true) {
    throw new HttpsError("permission-denied", "운영팀 권한이 필요해요.");
  }
  const [admin, account] = await Promise.all([
    firestore.collection("admin").doc(uid).get(),
    firestore.collection("users").doc(uid).get(),
  ]);
  if (!admin.exists || admin.data()?.active !== true) {
    throw new HttpsError("permission-denied", "활성 운영팀 계정을 확인할 수 없어요.");
  }
  // An operator is a promoted app account (provision_operations_account.js).
  // A moderation sanction or withdrawal on that account ends its console
  // access even while the claim and the admin record are still in place.
  const state = classifyAccountState(account.exists ? record(account.data()) : null);
  if (state === "suspended" || state === "banned" || state === "withdrawn") {
    throw accountStateError(state);
  }
  return uid;
}

/** Shared with communityModerationSafety.ts (the same console, second file). */
export const moderationConsoleInternals = {
  requireOperations, record, text, requestData, safeUid, partition, scope, timestampMs,
  AUDIT_COLLECTION, MAX_ACTION_REASON_LENGTH,
};

function isMissingIndex(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 9 || code === "failed-precondition";
}

function isAlreadyExists(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 6 || code === "already-exists";
}

function isQueueSource(value: unknown): boolean {
  return (QUEUE_SOURCES as readonly string[]).includes(text(value, 80));
}

/**
 * The queue a stored report belongs to, or null for a document the console
 * does not handle. Bamboo first: a Bamboo report can never be read as an
 * account report (its `reportedId` is the anonymous author).
 */
export function moderationQueueOf(data: Record<string, unknown>): ModerationQueue | null {
  if (isQueueSource(data.source)) return "bamboo";
  return isAccountReportData(data) ? "account" : null;
}

function timestampMs(value: unknown): number | null {
  if (value instanceof Timestamp) return value.toMillis();
  return null;
}

function reportView(id: string, data: Record<string, unknown>, queue: ModerationQueue) {
  const createdAt = timestampMs(data.createdAt);
  const deadlineAt = timestampMs(data.deadlineAt) ?? (createdAt == null ? null : createdAt + 24 * HOUR_MS);
  const status = text(data.status, 40) as ReportStatus;
  const bamboo = queue === "bamboo";
  return {
    reportId: id,
    queue,
    reporterId: text(data.reporterId, 128),
    reportedId: text(data.reportedId, 128),
    reason: text(data.reason, 500),
    details: text(data.details, 2000) || null,
    source: text(data.source, 80),
    // An account report has no content: these are never read from it.
    contentType: bamboo ? text(data.contentType, 80) || null : null,
    contentId: bamboo ? text(data.contentId, 128) || null : null,
    parentContentId: bamboo ? text(data.parentContentId, 128) || null : null,
    dataPartition: partition(data.dataPartition),
    reviewFixture: data.reviewFixture === true,
    status: STATUSES.includes(status) ? status : "pending",
    createdAt,
    deadlineAt,
    contentSnapshot: bamboo ? record(data.contentSnapshot) : {},
    actionType: text(data.actionType, 40) || null,
    actionReason: text(data.actionReason, MAX_ACTION_REASON_LENGTH) || null,
    actionCategoryCode: text(data.actionCategoryCode, 60) || null,
    actionedAt: timestampMs(data.actionedAt),
    actionedBy: text(data.actionedBy, 128) || null,
    dismissalReason: text(data.dismissalReason, MAX_ACTION_REASON_LENGTH) || null,
    dismissedAt: timestampMs(data.dismissedAt),
    dismissedBy: text(data.dismissedBy, 128) || null,
    // M4: the finding of a dismissal ("unspecified" = the console sent none).
    dismissalFinding: text(data.dismissalFinding, 60) || null,
    closureCode: text(data.closureCode, 60) || null,
    closureReason: text(data.closureReason, MAX_ACTION_REASON_LENGTH) || null,
    closedAt: timestampMs(data.closedAt),
    closedBy: text(data.closedBy, 128) || null,
    // M1 / M2: what the decision was bound to and what is still retained.
    decisionActionType: text(data.decisionActionType, 40) || null,
    sanctionApplied: typeof data.sanctionApplied === "boolean" ? data.sanctionApplied : null,
    sanctionIdentityBound: typeof data.sanctionIdentityBound === "boolean" ? data.sanctionIdentityBound : null,
    suspensionEndsAt: timestampMs(data.suspensionEndsAt),
    investigationRestrictionId: text(data.investigationRestrictionId, 128) || null,
    reportedAfterWithdrawal: data.reportedAfterWithdrawal === true,
    interactionEvidence: Array.isArray(data.interactionEvidence)
      ? data.interactionEvidence.filter((entry): entry is string => typeof entry === "string").slice(0, 10)
      : [],
    // A closed report that still exists is HELD (safety/reportClosure.ts):
    // only the fields its purposes need are left; it is destroyed when the
    // last purpose ends. A closed report without a hold does not exist.
    closureHold: Array.isArray(record(data.closureHold).purposes)
      ? {
          purposes: (record(data.closureHold).purposes as unknown[])
            .filter((entry): entry is string => typeof entry === "string").slice(0, 8),
          since: timestampMs(record(data.closureHold).since),
        }
      : null,
    materialMinimisedAt: timestampMs(data.materialMinimisedAt),
    // M4: the explicit follow-up about the reporter ("open" until decided).
    reporterReviewStatus: text(record(data.reporterReview).status, 20) || null,
    contentAction: text(data.contentAction, 20) || null,
    hideJobId: text(data.hideJobId, 160) || null,
    legalHold: record(data.caseLegalHold).basisCode
      ? {
          basisCode: text(record(data.caseLegalHold).basisCode, 60),
          ownerRole: text(record(data.caseLegalHold).ownerRole, 60),
          reviewAt: timestampMs(record(data.caseLegalHold).reviewAt),
        }
      : null,
    reporterSanctionDecision: text(data.reporterSanctionDecision, 40) || null,
  };
}

/**
 * M2 — the reported account as the operator sees it: whether it still exists,
 * whether a sanction can be bound to it, and the case history of its safety
 * identity (earlier warnings / sanctions, how often the mailbox withdrew, the
 * account that registered again). These are facts, not a judgement: an
 * ordinary withdrawal followed by a new registration is NOT a violation and
 * nothing here labels it as one — the operator decides whether a pattern is
 * sanction evasion.
 *
 * The identity id and the list of prior uids stay on the server; the console
 * gets counts, the live uid and the sanction records.
 */
export function caseHistoryView(history: IdentityCaseHistory | null, uid: string) {
  if (!history) return null;
  return {
    withdrawalCount: history.withdrawalCount,
    lastWithdrawnAt: history.lastWithdrawnAtMs,
    priorAccountCount: history.priorUids.length,
    // The account that holds the mailbox now, when it is not the reported uid:
    // the case follows it (the open reports are linked to it server-side).
    reRegisteredAs: history.currentUid && history.currentUid !== uid ? history.currentUid : null,
    openCaseIds: history.openCaseIds,
    registrationRefused: history.registrationRefused,
    legalHold: history.legalHold,
    restriction: history.restriction.state === "none"
      ? null
      : {
          state: history.restriction.state,
          sanctionId: history.restriction.sanctionId,
          endsAt: history.restriction.state === "suspended" ? history.restriction.endsAtMs : null,
        },
    sanctions: history.sanctions.map((sanction) => ({
      sanctionId: sanction.sanctionId,
      kind: sanction.kind,
      categoryCode: sanction.categoryCode,
      effect: sanction.effect,
      confirmedAt: sanction.confirmedAtMs,
      endsAt: sanction.endsAtMs,
      liftedAt: sanction.liftedAtMs,
      liftDisposition: sanction.liftDisposition,
      inForce: sanction.inForce,
      valid: sanction.valid,
      sourceReportId: sanction.sourceReportId,
      appliesToReportedAccount: sanction.subjectUid === uid,
    })),
  };
}

export type ModerationTargetState =
  | "active" | "suspended" | "banned" | "inactive"
  /** The deletion pipeline holds the account (users document still there). */
  | "withdrawing"
  /** No users document; the safety identity names this uid as withdrawn. */
  | "withdrawn"
  /** No users document and no identity: withdrawn without one, or never existed. */
  | "withdrawn_or_unknown";

async function targetView(firestore: Firestore, uid: string) {
  const [account, history] = await Promise.all([
    firestore.collection("users").doc(uid).get(),
    listIdentityCaseHistory(firestore, { uid }),
  ]);
  const state = account.exists ? classifyAccountState(record(account.data())) : null;
  const accountState: ModerationTargetState = state === null
    ? (history ? "withdrawn" : "withdrawn_or_unknown")
    : state === "withdrawn" ? "withdrawing" : state;
  return {
    accountState,
    // false: no account document and no identity — a sanction cannot be
    // recorded for this target; the report can only be closed or dismissed.
    sanctionBindable: account.exists || history !== null,
    // false for a live account without a verified mailbox: a sanction is
    // stored on the account only and cannot follow it after a withdrawal.
    identityBound: history !== null,
    caseHistory: caseHistoryView(history, uid),
  };
}

type StatusCounts = Record<ReportStatus, number> & { total: number };
const emptyCounts = (): StatusCounts => ({ pending: 0, reviewing: 0, actioned: 0, dismissed: 0, closed: 0, total: 0 });

/**
 * One account's console summary (RES-24).
 *
 * The counts used to be "every report whose reportedId is this uid": Bamboo
 * and account reports, production and review fixtures, in one number (first
 * 100 documents). They are now kept per partition, per queue and per status,
 * and a row only ever receives the cell of its own partition and queue. The
 * read is bounded and projected (no report text is loaded).
 */
async function accountSummary(firestore: Firestore, uid: string) {
  const [account, reports] = await Promise.all([
    firestore.collection("users").doc(uid).get(),
    firestore.collection("reports").where("reportedId", "==", uid)
      .select("status", "source", "contentType", "contentId", "reportKind", "dataPartition")
      .limit(SUMMARY_READ_LIMIT).get(),
  ]);
  const data = record(account.data());
  const onboarding = record(data.onboarding);
  const cells = new Map<string, StatusCounts>();
  for (const doc of reports.docs) {
    const report = record(doc.data());
    const queue = moderationQueueOf(report);
    const status = text(report.status, 40) as ReportStatus;
    if (!queue) continue;
    const key = `${partition(report.dataPartition)}|${queue}`;
    const cell = cells.get(key) ?? emptyCounts();
    if (STATUSES.includes(status)) cell[status] += 1;
    cell.total += 1;
    cells.set(key, cell);
  }
  return {
    nickname: account.exists ? text(data.nickname, 80) || text(onboarding.nickname, 80) || "이름 미설정" : "탈퇴한 계정",
    // M2: a report outlives the account. Without a users document the row
    // says so instead of reading as an active account.
    status: account.exists ? text(data.status, 80) || "active" : "withdrawn",
    truncated: reports.size >= SUMMARY_READ_LIMIT,
    cell: (dataPartition: Partition, queue: ModerationQueue) => cells.get(`${dataPartition}|${queue}`) ?? emptyCounts(),
  };
}

type AccountSummary = Awaited<ReturnType<typeof accountSummary>>;

function summaryView(summary: AccountSummary | undefined, dataPartition: Partition, queue: ModerationQueue) {
  if (!summary) return null;
  const counts = summary.cell(dataPartition, queue);
  return {
    nickname: summary.nickname,
    status: summary.status,
    // Same two fields as before, now scoped to the row's partition and queue.
    previousReportCount: counts.total,
    previousActionCount: counts.actioned,
    reportCounts: counts,
    reportCountsTruncated: summary.truncated,
  };
}

function auditView(id: string, data: Record<string, unknown>) {
  return {
    auditId: id,
    type: text(data.type, 60),
    actorId: text(data.actorId, 128) || null,
    reason: text(data.reason, MAX_ACTION_REASON_LENGTH) || null,
    categoryCode: text(data.categoryCode, 60) || null,
    createdAt: timestampMs(data.createdAt),
    sanctionApplied: typeof data.sanctionApplied === "boolean" ? data.sanctionApplied : null,
  };
}

export function createCommunityModerationCallables(deps: Dependencies) {
  const { firestore, auth } = deps;
  // Resolved per call: the factory itself touches no Firestore handle.
  const reports = () => firestore.collection("reports");
  const audits = () => firestore.collection(AUDIT_COLLECTION);
  const alreadyClosed = () => new HttpsError("failed-precondition", "이미 처리된 신고예요.");
  // A closed report is destroyed with its material: "not found" is also the
  // answer to a repeated decision on a report that was closed before.
  const reportMissing = () => new HttpsError(
    "not-found", "신고를 찾을 수 없어요. 종결된 신고는 자료가 파기되어 다시 조회하거나 처리할 수 없어요.",
    { detail: "report_not_found_or_destroyed" });
  /** A follow-up mark on a report: never re-creates a report that was destroyed. */
  const markReport = async (reportRef: DocumentReference, fields: Record<string, unknown>) => {
    try {
      await reportRef.update(fields);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code !== 5 && code !== "not-found") throw error;
    }
  };
  const isClosed = (status: unknown) => CLOSED_STATUSES.includes(text(status, 40));

  const getCommunityModerationAccess = onCall(withAppCheck(), async (request) => {
    const operatorId = await requireOperations(firestore, request.auth);
    return { allowed: true, operatorId };
  });

  const listCommunityModerationReports = onCall(withAppCheck(), async (request) => {
    await requireOperations(firestore, request.auth);
    const input = requestData(request);
    const requestedScope = scope(input.scope);
    const queue = requestedQueue(input.queue);
    // Include recent legacy reports that predate deadlineAt, while preserving
    // a deadline-first order for the active operations queue.
    // The two unfiltered reads used to be the whole queue: 150 reports of any
    // kind, so one kind could push the open reports of the other out of it.
    // The open reports of the requested queue are read by kind and status
    // (oldest first) in addition to them; the unfiltered reads keep processed
    // history and legacy documents visible exactly as before.
    let open: QueryDocumentSnapshot[] = [];
    try {
      const byKind = queue === "bamboo"
        ? QUEUE_SOURCES.map((source) => reports().where("source", "==", source))
        : [reports().where("reportKind", "==", ACCOUNT_REPORT_KIND)];
      const pages = await Promise.all(byKind.flatMap((query) => OPEN_STATUSES.map((status) =>
        query.where("status", "==", status).orderBy("createdAt", "asc").limit(MAX_REPORTS).get())));
      open = pages.flatMap((snapshot) => snapshot.docs);
    } catch (error) {
      if (!isMissingIndex(error)) throw error;
      // reports(source | reportKind, status, createdAt) is not deployed yet: previous reads only.
      logger.error("communityModeration.list: composite index missing, using the unfiltered queue", { queue, error: String(error) });
    }
    const [byDeadline, recent] = await Promise.all([
      reports().orderBy("deadlineAt", "asc").limit(MAX_REPORTS).get(),
      reports().orderBy("createdAt", "desc").limit(MAX_REPORTS).get(),
    ]);
    const rows = [...new Map([...open, ...byDeadline.docs, ...recent.docs]
      .map((doc) => [doc.id, doc])).values()]
      .map((doc) => ({ id: doc.id, data: record(doc.data()) }))
      .filter((doc) => moderationQueueOf(doc.data) === queue)
      .map((doc) => reportView(doc.id, doc.data, queue))
      .filter((item) => requestedScope === "all" || item.dataPartition === requestedScope)
      .sort((a, b) => (a.deadlineAt ?? Number.MAX_SAFE_INTEGER) - (b.deadlineAt ?? Number.MAX_SAFE_INTEGER));
    const accountIds = [...new Set(rows.map((item) => item.reportedId).filter(Boolean))];
    const summaries = new Map(await Promise.all(accountIds.map(async (uid) => [uid, await accountSummary(firestore, uid)] as const)));
    return {
      serverNow: Date.now(),
      queue,
      reports: rows.map((item) => ({ ...item, account: summaryView(summaries.get(item.reportedId), item.dataPartition, queue) })),
    };
  });

  // RES-03 / RES-12: one report with its handling history. The history is the
  // server-only audit trail: who started the review, who decided, who lifted.
  const getCommunityModerationReport = onCall(withAppCheck(), async (request) => {
    await requireOperations(firestore, request.auth);
    const reportId = safeUid(requestData(request).reportId, "reportId");
    const snapshot = await reports().doc(reportId).get();
    const data = record(snapshot.data());
    const queue = snapshot.exists ? moderationQueueOf(data) : null;
    if (!queue) throw reportMissing();
    const item = reportView(reportId, data, queue);
    const [target, summary, byReport, byAccount] = await Promise.all([
      item.reportedId ? targetView(firestore, item.reportedId) : null,
      item.reportedId ? accountSummary(firestore, item.reportedId) : undefined,
      audits().where("reportId", "==", reportId).limit(HISTORY_LIMIT).get(),
      item.reportedId ? audits().where("userId", "==", item.reportedId).limit(HISTORY_LIMIT).get() : null,
    ]);
    // A lift belongs to this report's history only when it lifted a sanction
    // this report applied; the account's other history is not mixed in.
    const sanctionIds = new Set(byReport.docs.map((doc) => doc.id));
    const lifts = (byAccount?.docs ?? []).filter((doc) => sanctionIds.has(text(doc.get("sanctionId"), 128)));
    const history = [...byReport.docs, ...lifts]
      .map((doc) => auditView(doc.id, record(doc.data())))
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
    return {
      serverNow: Date.now(),
      report: { ...item, account: summaryView(summary, item.dataPartition, queue) },
      // M2: state of the reported account, sanction bindability, case history.
      target,
      history,
    };
  });

  const setCommunityReportReviewing = onCall(withAppCheck(), async (request) => {
    const operatorId = await requireOperations(firestore, request.auth);
    const reportId = safeUid(requestData(request).reportId, "reportId");
    const ref = reports().doc(reportId);
    // Read and write in one transaction: a decision committed in between must
    // not be overwritten back to "reviewing".
    await firestore.runTransaction(async (transaction) => {
      const report = await transaction.get(ref);
      const queue = report.exists ? moderationQueueOf(record(report.data())) : null;
      if (!queue) throw reportMissing();
      if (isClosed(report.get("status"))) throw alreadyClosed();
      transaction.set(ref, { status: "reviewing", reviewingBy: operatorId, reviewingAt: FieldValue.serverTimestamp() }, { merge: true });
      transaction.set(audits().doc(), {
        type: "report_reviewing", reportId, reportKind: queue, dataPartition: partition(report.get("dataPartition")),
        actorId: operatorId, createdAt: FieldValue.serverTimestamp(),
      });
    });
    return { ok: true };
  });

  // -------------------------------------------------------------------------
  // Decisions (MOD M1). Every sanction goes through the safety store
  // (safety/store.ts): it is bound to the account's safety identity, follows a
  // withdrawal and a re-registration, and is written to users/{uid} by the
  // store. This module keeps what belongs to the console: the report, the
  // audit record (operator and free text, server-only), the content-hide job
  // and the Firebase Auth step the store only hints at.
  //
  // One sanctioning decision:
  //   1. ONE transaction (the store's): the sanction, the identity, the
  //      users document, and — through the store's companion hook — the
  //      report, its audit record and the content-hide job. Two different
  //      decisions on one report conflict on the report document: exactly one
  //      commits, the other writes nothing at all.
  //   2. after the commit, each idempotent and repeatable by sending the same
  //      decision again ("closed report" branch): the investigation
  //      restriction of the case is cleared, Firebase Auth is enforced, the
  //      hide job runs.
  //   3. the report material is destroyed (safety/reportClosure.ts). The
  //      closing transaction already reduces the report to what the unfinished
  //      steps of 2 read (or deletes it when there are none); when they are
  //      done the report, its alerts and its audit records go, and the
  //      sanction stays as an independent record. The daily retention run
  //      repeats this step for every closed report it still finds.
  // -------------------------------------------------------------------------
  const targetUnbindable = () => new HttpsError(
    "failed-precondition",
    "탈퇴했거나 탈퇴 처리 중인 대상이고 안전 식별 정보가 남아 있지 않아 제재를 연결할 수 없어요. 신고는 종결(close) 또는 기각(dismiss)으로 닫아주세요.",
    { detail: "target_unbindable" },
  );
  const partitionMismatch = () => new HttpsError("failed-precondition", "신고와 계정의 데이터 풀이 일치하지 않아요.");

  const enforceAuth = async (uid: string, mode: SanctionEnforcement, context: Record<string, unknown>) => {
    if (mode === "none") return;
    try {
      if (mode === "disable_sign_in") await auth.updateUser(uid, { disabled: true });
      await auth.revokeRefreshTokens(uid);
    } catch (error) {
      logger.error("communityModeration.decide: sign-in block failed after the sanction was stored", {
        ...context, error: String(error),
      });
      throw new HttpsError("unavailable", "제재는 기록됐지만 로그인 차단을 완료하지 못했어요. 같은 처리를 다시 시도해주세요.");
    }
  };

  type DecisionOutcome = {
    confirmed: ConfirmSanctionResult;
    /** The restriction asked for was not added: the same or a stronger one is in force (no double sanction). */
    superseded: boolean;
    restricting: boolean;
    applied: boolean;
    live: boolean;
    targetState: "live" | "withdrawing" | "withdrawn";
    keptSanctionId: string | null;
    keptActionType: string | null;
  };
  const KEPT_ACTION_TYPES: Readonly<Record<number, string>> = {
    3: "permanent_ban", 2: "indefinite_suspension", 1: "temporary_suspension",
  };

  /**
   * Step 1 of a sanctioning decision, for the reported account or (M4) for
   * the reporter. Works for a live account, an account that is being deleted
   * and a withdrawn one (resolved through its identity; the deleted account
   * and its Auth user are never restored). `refs` are the caller's documents;
   * `commit` adds the caller's writes to the SAME transaction or throws to
   * abort the sanction as well.
   */
  const applySanctionDecision = async (params: {
    sanctionId: string; targetUid: string; dataPartition: Partition; decision: SanctionDecision;
    categoryCode: string; endsAtMs: number | null; reportId: string;
    refs: DocumentReference[];
    commit: (transaction: Transaction, snapshots: DocumentSnapshot[], outcome: DecisionOutcome) => void;
  }): Promise<DecisionOutcome> => {
    const spec = SANCTION_DECISIONS[params.decision];
    const before = await firestore.collection("users").doc(params.targetUid).get();
    if (!before.exists) {
      // Withdrawn: bindable only through the identity that names this uid.
      const history = await listIdentityCaseHistory(firestore, { uid: params.targetUid });
      if (!history) throw targetUnbindable();
      if (history.dataPartition !== params.dataPartition) throw partitionMismatch();
    }
    const holder: { outcome: DecisionOutcome | null } = { outcome: null };
    try {
      await confirmSafetySanction(firestore, {
        sanctionId: params.sanctionId, subject: { uid: params.targetUid }, kind: spec.kind,
        categoryCode: params.categoryCode, endsAtMs: params.endsAtMs,
        sourceReportId: params.reportId, auditLogId: params.sanctionId,
        ifAlreadyRestricted: "record_violation",
      }, {
        companion: {
          refs: params.refs,
          apply: (transaction, snapshots, confirmed, context) => {
            const subject = context.subjectData;
            if (subject && partition(subject.dataPartition) !== params.dataPartition) throw partitionMismatch();
            const superseded = confirmed.kind === "confirmed_violation" && spec.kind !== "confirmed_violation";
            if (!confirmed.created && !superseded) {
              const same = confirmed.kind === spec.kind &&
                (spec.kind !== "suspension" || (confirmed.endsAtMs === null) === (params.endsAtMs === null));
              if (!same) {
                throw new HttpsError("failed-precondition", "이 신고에는 이미 다른 처리가 기록됐어요.", { detail: "decision_conflict" });
              }
            }
            const restricting = spec.kind === "suspension" || spec.kind === "permanent_ban";
            const targetState = subject === null
              ? "withdrawn" as const
              : classifyAccountState(subject) === "withdrawn" ? "withdrawing" as const : "live" as const;
            const existing = context.liveData ?? subject;
            const outcome: DecisionOutcome = {
              confirmed, superseded, restricting,
              applied: restricting && !superseded,
              live: targetState === "live",
              targetState,
              keptSanctionId: superseded
                ? confirmed.keptRestrictionSanctionId ?? (text(existing?.moderationSanctionId, 128) || null)
                : null,
              keptActionType: superseded
                ? KEPT_ACTION_TYPES[context.keptRank ?? 0] ?? (text(existing?.moderationActionType, 40) || "existing_restriction")
                : null,
            };
            params.commit(transaction, snapshots, outcome);
            holder.outcome = outcome;
          },
        },
      });
    } catch (error) {
      const detail = error instanceof HttpsError ? (error.details as { detail?: unknown } | undefined)?.detail : null;
      if (detail === "safety_subject_not_found") throw targetUnbindable();
      throw error;
    }
    return holder.outcome as DecisionOutcome;
  };

  /**
   * Step 2, Firebase Auth: the account the store wrote the restriction to
   * (the re-registered account of a withdrawn target), and the target itself
   * as its document reads NOW — so a replay, an account that already was
   * restricted and a restriction that only surfaced once the investigation
   * restriction was cleared are all enforced. Idempotent.
   */
  const enforceDecision = async (outcome: DecisionOutcome, targetUid: string, context: Record<string, unknown>) => {
    const { confirmed } = outcome;
    if (confirmed.appliedToUid && confirmed.appliedToUid !== targetUid) {
      await enforceAuth(confirmed.appliedToUid, confirmed.enforcement, context);
    }
    if (!outcome.restricting || !outcome.live) return;
    const now = record((await firestore.collection("users").doc(targetUid).get()).data());
    await enforceAuth(targetUid, enforcementFromAccount(now), context);
  };

  /**
   * A decided case ends its investigation restriction (the end condition is
   * met). After the closing commit: once the report is closed no restriction
   * can be set for it any more, so nothing can slip in behind the clearance.
   */
  const clearCaseRestriction = async (reportRef: DocumentReference, restrictionId: string): Promise<boolean> => {
    const cleared = await clearInvestigationRestriction(firestore, restrictionId);
    await markReport(reportRef, { investigationRestrictionClearedAt: FieldValue.serverTimestamp() });
    return cleared.lifted;
  };

  const decideCommunityReport = onCall(withAppCheck({ secrets: [SANCTION_IDENTITY_HMAC_KEY] }), async (request) => {
    const operatorId = await requireOperations(firestore, request.auth);
    const input = requestData(request);
    const reportId = safeUid(input.reportId, "reportId");
    const decision = text(input.decision, 40) as ReportDecision;
    const reason = text(input.reason, MAX_ACTION_REASON_LENGTH);
    if (!reason) throw new HttpsError("invalid-argument", "처리 사유를 입력해주세요.");
    if (!(REPORT_DECISIONS as readonly string[]).includes(decision)) {
      throw new HttpsError("invalid-argument", "decision is invalid.");
    }
    // FND-MOD2-5: the user-visible category of a sanction is a fixed code.
    const categoryCode = moderationCategoryCode(
      decision === "restrict" && input.categoryCode == null ? "under_investigation" : input.categoryCode);
    if (!categoryCode) throw new HttpsError("invalid-argument", "categoryCode is invalid.");
    const nowMs = Date.now();
    // Every argument of the decision is validated before anything is read.
    const finding = decision === "dismiss" ? reportFinding(input.finding) : null;
    if (decision === "dismiss" && !finding) throw new HttpsError("invalid-argument", "finding is invalid.");
    const closureCode = decision === "close" ? text(input.closureCode, 60) : null;
    if (decision === "close" && !(REPORT_CLOSURE_CODES as readonly string[]).includes(closureCode ?? "")) {
      throw new HttpsError("invalid-argument", "closureCode is invalid.");
    }
    const endsAtMs = decision === "suspend_temporary"
      ? temporarySuspensionEnd(input, nowMs)
      : decision === "restrict" && (input.endsAt != null || input.durationHours != null)
        ? temporarySuspensionEnd(input, nowMs)
        : null;
    const effect = decision === "restrict" ? text(input.effect, 40) : "";
    const endConditionCode = decision === "restrict" ? text(input.endConditionCode, 60) : "";
    if (decision === "restrict") {
      if (effect !== "suspend_account" && effect !== "refuse_registration") {
        throw new HttpsError("invalid-argument", "effect is invalid.");
      }
      if (!(INVESTIGATION_END_CONDITION_CODES as readonly string[]).includes(endConditionCode)) {
        throw new HttpsError("invalid-argument", "endConditionCode is invalid.");
      }
    }
    const reportRef = reports().doc(reportId);
    const reportSnap = await reportRef.get();
    if (!reportSnap.exists) throw reportMissing();
    const report = record(reportSnap.data());
    const queue = moderationQueueOf(report);
    if (!queue) {
      throw new HttpsError("failed-precondition", "운영 콘솔에서 처리하는 신고가 아니에요.");
    }
    const sanctionDecision = isSanctionDecision(decision) ? decision : null;
    const actionType = sanctionDecision ? SANCTION_DECISIONS[sanctionDecision].actionType : null;
    // FND-MOD-3: validated before anything is written.
    const content = sanctionDecision
      ? resolveContentAction(input, queue)
      : { action: "none" as ContentAction, safetyNeedCode: null };
    if (!sanctionDecision && (input.contentAction != null || input.safetyNeedCode != null)) {
      throw new HttpsError("invalid-argument", "contentAction is only valid with a decision that confirms a violation.");
    }
    const markAuthEnforced = () => markReport(reportRef, { authEnforcedAt: FieldValue.serverTimestamp() });
    // Decision ids belong to THIS report instance (see reportSanctionId).
    const createdAtMs = timestampMs(report.createdAt);
    const restrictionId = text(report.investigationRestrictionId, 128) || reportRestrictionId(reportId, createdAtMs);
    if (isClosed(report.status)) {
      // A closed report that still exists is held; whatever happens below, it
      // is re-evaluated at the end (destroyed once nothing holds it).
      try {
        // A closing commit whose restriction clearance did not finish.
        if (text(report.investigationRestrictionId, 128) && !(report.investigationRestrictionClearedAt instanceof Timestamp)) {
          await clearCaseRestriction(reportRef, restrictionId);
        }
        // The sign-in block (Auth disable + token revocation) and the hide job
        // run after the sanction is stored and cannot share its transaction.
        // The same decision on an already actioned report only repeats the
        // unfinished steps.
        const sanctionedId = text(report.reportedId, 128);
        const decided = text(report.decisionActionType, 40) || text(report.actionType, 40);
        if (!actionType || text(report.status, 40) !== "actioned" || decided !== actionType || !sanctionedId) {
          throw alreadyClosed();
        }
        const hideJobId = text(report.hideJobId, 160);
        const hideJob = hideJobId ? await firestore.collection(CONTENT_HIDE_JOB_COLLECTION).doc(hideJobId).get() : null;
        const authPending = report.authEnforcementRequired !== false && !(report.authEnforcedAt instanceof Timestamp);
        const hidePending = hideJob?.exists === true && hideJob.get("status") !== "done";
        if (!authPending && !hidePending) throw alreadyClosed();
        const resumed = hidePending ? await runCommunityContentHideJobSafely(firestore, hideJobId) : null;
        if (authPending) {
          // Only while the account still carries this sanction (not restored
          // since). A withdrawn target: the account that registered again with
          // its mailbox, if there is one.
          let enforcedId = safeUid(sanctionedId, "reportedId");
          let sanctionedSnap = await firestore.collection("users").doc(enforcedId).get();
          if (!sanctionedSnap.exists) {
            const currentUid = (await listIdentityCaseHistory(firestore, { uid: enforcedId }))?.currentUid ?? null;
            if (!currentUid || currentUid === enforcedId) throw alreadyClosed();
            enforcedId = currentUid;
            sanctionedSnap = await firestore.collection("users").doc(enforcedId).get();
          }
          const sanctioned = record(sanctionedSnap.data());
          const state = classifyAccountState(sanctioned);
          if (text(sanctioned.moderationActionType, 40) !== text(report.actionType, 40) || (state !== "suspended" && state !== "banned")) {
            throw alreadyClosed();
          }
          await enforceAuth(enforcedId, enforcementFromAccount(sanctioned), { decision });
          await markAuthEnforced();
        }
        return {
          ok: true, decision,
          ...(authPending ? { signInBlockRetried: true } : {}),
          ...(resumed ? {
            contentHideResumed: true, hiddenPosts: resumed.hiddenPosts, hiddenComments: resumed.hiddenComments,
            contentHideComplete: resumed.complete,
          } : {}),
        };
      } finally {
        await settleClosedReportSafely(firestore, reportId);
      }
    }
    const dataPartition = partition(report.dataPartition);

    if (decision === "restrict") {
      // Investigation restriction: set by the operator for THIS open case,
      // with a reason code and an end condition. Never automatic, never from
      // a report count. It does not close the report.
      const reportedId = safeUid(report.reportedId, "reportedId");
      const accountSnap = await firestore.collection("users").doc(reportedId).get();
      if (accountSnap.exists) {
        if (partition(accountSnap.get("dataPartition")) !== dataPartition) throw partitionMismatch();
      } else {
        const history = await listIdentityCaseHistory(firestore, { uid: reportedId });
        if (!history) throw targetUnbindable();
        if (history.dataPartition !== dataPartition) throw partitionMismatch();
      }
      const auditRef = audits().doc(restrictionId);
      let restricted: ConfirmSanctionResult;
      try {
        // The report and the audit record change in the store's transaction:
        // a report that was closed in the meantime gets no restriction.
        restricted = await setInvestigationRestriction(firestore, {
          sanctionId: restrictionId, subject: { uid: reportedId }, categoryCode, endsAtMs,
          effect: effect as RestrictionEffect, endConditionCode,
          sourceReportId: reportId, auditLogId: restrictionId,
        }, {
          companion: {
            refs: [reportRef, auditRef],
            apply: (transaction, [current, audit], _outcome, context) => {
              if (!current.exists || isClosed(current.get("status"))) throw alreadyClosed();
              if (context.subjectData && partition(context.subjectData.dataPartition) !== dataPartition) throw partitionMismatch();
              transaction.set(reportRef, {
                status: "reviewing",
                ...(current.get("status") === "reviewing" ? {} : { reviewingBy: operatorId, reviewingAt: FieldValue.serverTimestamp() }),
                investigationRestrictionId: restrictionId, updatedAt: FieldValue.serverTimestamp(),
              }, { merge: true });
              if (!audit.exists) {
                transaction.create(auditRef, {
                  type: "investigation_restriction", reportId, reportKind: queue, reportedId, dataPartition,
                  reason, categoryCode, effect, endConditionCode,
                  endsAt: endsAtMs === null ? null : Timestamp.fromMillis(endsAtMs),
                  actorId: operatorId, createdAt: FieldValue.serverTimestamp(),
                });
              }
            },
          },
        });
      } catch (error) {
        const detail = error instanceof HttpsError ? (error.details as { detail?: unknown } | undefined)?.detail : null;
        if (detail === "safety_subject_not_found") throw targetUnbindable();
        throw error;
      }
      if (restricted.appliedToUid) await enforceAuth(restricted.appliedToUid, restricted.enforcement, { decision });
      return {
        ok: true, decision, restrictionId,
        restrictionRecorded: restricted.created,
        appliedToLiveAccount: restricted.appliedToUid !== null,
        identityBound: restricted.identityId !== null,
      };
    }

    if (!sanctionDecision) {
      // dismiss / close: the reported account is not touched, so none is
      // needed — a report on content without a proven owner (P0-3), on an
      // account that has since withdrawn, or on a target that cannot be bound
      // to an identity can always be closed. Written only if the report is
      // still open at commit time, and never while a sanction of this report
      // stands (a crash between its confirmation and the report update is
      // finished by repeating that decision, not by dismissing).
      //
      // No violation was confirmed: the report material is destroyed in the
      // closing transaction. Only a legal hold, an open appeal against the
      // case's investigation restriction, the clearance of that restriction
      // and — for a finding that allows a reporter sanction — the explicit
      // follow-up about the reporter keep a reduced document (reportClosure).
      const closed = await closeReportWithoutSanction(firestore, {
        reportId, decision: decision as "dismiss" | "close",
        code: (decision === "dismiss" ? finding : closureCode) as string,
        reason, actorId: operatorId, reportKind: queue,
      }, { nowMs });
      if (closed.outcome === "sanction_recorded") {
        throw new HttpsError("failed-precondition", "이 신고로 확정된 제재가 기록돼 있어요. 같은 제재 처리를 다시 시도하거나 제재를 해제한 뒤 닫아주세요.", { detail: "sanction_recorded" });
      }
      if (closed.outcome !== "closed") throw alreadyClosed();
      const cleared = closed.restrictedCase ? await clearCaseRestriction(reportRef, restrictionId) : false;
      // References of a destroyed report; a kept one is re-evaluated (the
      // restriction clearance above may have been its only hold). The daily
      // retention run repeats both.
      const settled = closed.plan === "delete"
        ? (await purgeReportReferencesSafely(firestore, reportId), { state: "destroyed" as const })
        : await settleClosedReportSafely(firestore, reportId);
      return {
        ok: true, decision,
        ...(decision === "dismiss" ? { finding } : { closureCode }),
        ...(cleared ? { investigationRestrictionCleared: true } : {}),
        materialDestroyed: settled?.state === "destroyed",
        ...(settled?.state === "held" ? { heldFor: settled.purposes } : {}),
      };
    }

    // An account action needs a resolved account of the report's partition.
    const reportedId = safeUid(report.reportedId, "reportedId");
    // An appeal against the case's investigation restriction that is still
    // open keeps the evidence it is about (query: before the transaction).
    const openAppealSides = await findPendingAppealSides(firestore, reportId, report);
    // The sanction's audit record has the sanction's id (provenance); the
    // content-hide job is named after it.
    const sanctionId = reportSanctionId(reportId, createdAtMs);
    const auditRef = audits().doc(sanctionId);
    const hideJobRef = firestore.collection(CONTENT_HIDE_JOB_COLLECTION).doc(contentHideJobId(sanctionId));
    // FND-MOD-3: the one reported document (hide_reported). Its path comes
    // from the report the server wrote at intake, never from the request.
    const reportedPath = content.action === "hide_reported"
      ? reportedContentPath({
          dataPartition, contentType: report.contentType, contentId: report.contentId, parentContentId: report.parentContentId,
        })
      : null;
    if (content.action === "hide_reported" && !reportedPath && input.contentAction != null) {
      throw new HttpsError("failed-precondition", "이 신고에는 숨길 수 있는 콘텐츠 경로가 없어요.", { detail: "no_reported_content" });
    }
    const contentRef = reportedPath ? firestore.doc(reportedPath) : null;
    const committed = {
      hideAll: false, restrictedCase: false,
      plan: null as "delete" | "keep_whole" | "stub" | null,
      hidden: null as { hiddenPosts: number; hiddenComments: number } | null,
      contentAction: "none" as ContentAction,
    };
    const outcome = await applySanctionDecision({
      sanctionId, targetUid: reportedId, dataPartition, decision: sanctionDecision, categoryCode, endsAtMs, reportId,
      refs: [reportRef, auditRef, hideJobRef, ...(contentRef ? [contentRef] : [])],
      commit: (transaction, [current, audit, hideJob, reportedContent], decided) => {
        if (!current.exists) throw alreadyClosed();
        committed.restrictedCase = Boolean(text(current.get("investigationRestrictionId"), 128));
        if (isClosed(current.get("status"))) {
          // Closed by another request: refused, and with it the sanction this
          // transaction was about to store. (The request that closed it
          // finishes its own follow-up steps; a later repeat of that decision
          // goes through the "closed report" branch above.)
          throw alreadyClosed();
        }
        // The content of an account that is gone was removed by its deletion.
        const hideAll = content.action === "hide_all" && decided.live;
        const hideOne = contentRef !== null && reportedContent !== undefined;
        const contentAction: ContentAction = hideAll ? "hide_all" : hideOne ? "hide_reported" : "none";
        committed.hideAll = hideAll;
        committed.contentAction = contentAction;
        committed.hidden = null;
        const jobParams = {
          userId: reportedId, dataPartition, reportId, sanctionId,
          ...(hideAll
            ? { scope: "all_content" as const, basisKind: "safety_need" as const, basisCode: content.safetyNeedCode as string }
            : { scope: "reported_content" as const, basisKind: "content_violation" as const, basisCode: categoryCode }),
        };
        const closing: Record<string, unknown> = {
          status: "actioned",
          actionType: decided.superseded ? decided.keptActionType : actionType,
          decisionActionType: actionType,
          actionCategoryCode: categoryCode, actionedAt: FieldValue.serverTimestamp(),
          // "A restriction was applied by this decision".
          sanctionApplied: decided.applied,
          sanctionId: decided.superseded ? decided.keptSanctionId : sanctionId,
          // The record of THIS report's confirmed violation in the safety store.
          violationRecordId: sanctionId,
          sanctionIdentityBound: decided.confirmed.identityId !== null,
          targetStateAtDecision: decided.targetState,
          contentAction,
          // Follow-up steps the report is kept for (reportClosure.pendingFollowUps).
          authEnforcementRequired: decided.restricting,
          ...(contentAction !== "none" ? { hideJobId: hideJobRef.id } : {}),
          ...(decided.confirmed.endsAtMs !== null ? { suspensionEndsAt: Timestamp.fromMillis(decided.confirmed.endsAtMs) } : {}),
        };
        // The violation is confirmed and recorded in the safety store: the
        // report keeps only what the unfinished follow-up steps read, or
        // nothing at all (deleted here) when there are none.
        const plan = planClosedReport({ ...record(current.data()), ...closing }, {
          hideJobFinished: hideAll ? false : hideOne ? true : null,
          appealSides: openAppealSides, nowMs,
        });
        committed.plan = plan.action;
        applyClosedReportPlan(transaction, reportRef, plan, {
          ...closing, actionReason: reason, actionedBy: operatorId, updatedAt: FieldValue.serverTimestamp(),
        });
        if (!audit.exists) {
          // The sanction's own audit record (same id): operator, reason,
          // category. It outlives the report and loses `reportId` with it.
          transaction.create(auditRef, {
            type: decided.superseded ? "report_actioned" : actionType, reportId, reportKind: queue, reportedId, dataPartition,
            reason, categoryCode, actorId: operatorId, sanctionApplied: decided.applied,
            decisionActionType: actionType, targetState: decided.targetState,
            ...(decided.confirmed.endsAtMs !== null ? { endsAt: Timestamp.fromMillis(decided.confirmed.endsAtMs) } : {}),
            ...(contentAction !== "none"
              ? { hideJobId: hideJobRef.id, contentAction, contentBasisKind: jobParams.basisKind, contentBasisCode: jobParams.basisCode }
              : {}),
            ...(decided.superseded ? { existingSanction: decided.keptActionType } : {}),
            createdAt: FieldValue.serverTimestamp(),
          });
        }
        if (hideAll && !hideJob.exists) {
          transaction.create(hideJobRef, newContentHideJob(jobParams));
        } else if (!hideAll && hideOne) {
          committed.hidden = hideReportedContentInTransaction(transaction, hideJobRef, hideJob, reportedContent, jobParams);
        }
      },
    });
    const cleared = committed.restrictedCase ? await clearCaseRestriction(reportRef, restrictionId) : false;
    // Neither step can share the transaction. Both are attempted; the hide job
    // keeps its checkpoint and the sign-in block can be repeated.
    let signInError: unknown = null;
    try {
      await enforceDecision(outcome, reportedId, { decision });
      await markAuthEnforced();
    } catch (error) {
      signInError = error;
    }
    const hiddenAll = committed.hideAll ? await runCommunityContentHideJobSafely(firestore, hideJobRef.id) : null;
    // Follow-up done (or not): destroy the report, or leave the reduced
    // document for the retry / the daily retention run.
    const settled = committed.plan === "delete"
      ? (await purgeReportReferencesSafely(firestore, reportId), { state: "destroyed" as const })
      : await settleClosedReportSafely(firestore, reportId);
    if (signInError) throw signInError;
    const hidden = hiddenAll ?? (committed.hidden ? { ...committed.hidden, complete: true } : null);
    return {
      ok: true, decision,
      // Plain statements for the operator about what the sanction is bound to.
      targetState: outcome.targetState,
      identityBound: outcome.confirmed.identityId !== null,
      // The id the sanction keeps after its report is gone (lift, appeal, hide record).
      sanctionId,
      contentAction: committed.contentAction,
      ...(committed.contentAction !== "none" ? { hideJobId: hideJobRef.id } : {}),
      ...(outcome.confirmed.endsAtMs !== null ? { suspensionEndsAt: outcome.confirmed.endsAtMs } : {}),
      ...(cleared ? { investigationRestrictionCleared: true } : {}),
      materialDestroyed: settled?.state === "destroyed",
      ...(settled?.state === "held" ? { heldFor: settled.purposes } : {}),
      ...(hidden
        ? { hiddenPosts: hidden.hiddenPosts, hiddenComments: hidden.hiddenComments, contentHideComplete: hidden.complete }
        : {}),
      ...(outcome.superseded ? { alreadySanctioned: true } : { sanctionRecorded: true }),
    };
  });

  // M4 — a sanction for the REPORTER. Never automatic: a dismissed report
  // sanctions nobody. A dismissal with one of the two findings below opens an
  // explicit follow-up (`reporterReview.status == "open"`) and the report is
  // kept — reduced to the reporter's uid and own statement — only while that
  // follow-up is open. It ends with a sanction decision here or with
  // `decision: "no_sanction"`; either way the report is then destroyed. An operator may decide one explicitly, only for a
  // report that was closed with the finding "deliberately false" or "repeated
  // malicious reporting", through the same sanction path as above (identity
  // binding, no double sanction, idempotent on the report).
  const decideCommunityReporterSanction = onCall(withAppCheck({ secrets: [SANCTION_IDENTITY_HMAC_KEY] }), async (request) => {
    const operatorId = await requireOperations(firestore, request.auth);
    const input = requestData(request);
    const reportId = safeUid(input.reportId, "reportId");
    const decision = text(input.decision, 40);
    const reason = text(input.reason, MAX_ACTION_REASON_LENGTH);
    if (!reason) throw new HttpsError("invalid-argument", "처리 사유를 입력해주세요.");
    const noSanction = decision === "no_sanction";
    if (!noSanction && !isSanctionDecision(decision)) throw new HttpsError("invalid-argument", "decision is invalid.");
    const categoryCode = moderationCategoryCode(input.categoryCode == null ? "false_reporting" : input.categoryCode);
    if (!categoryCode) throw new HttpsError("invalid-argument", "categoryCode is invalid.");
    const nowMs = Date.now();
    const endsAtMs = decision === "suspend_temporary" ? temporarySuspensionEnd(input, nowMs) : null;
    const reportRef = reports().doc(reportId);
    const snapshot = await reportRef.get();
    const report = record(snapshot.data());
    const queue = snapshot.exists ? moderationQueueOf(report) : null;
    if (!queue) throw reportMissing();
    const notSanctionable = () => new HttpsError(
      "failed-precondition",
      "신고자 제재는 '고의적 허위 신고' 또는 '반복적 악의 신고'로 기각된 신고에 대해서만 결정할 수 있어요.",
      { detail: "finding_not_sanctionable" },
    );
    const sanctionable = (data: Record<string, unknown>) =>
      text(data.status, 40) === "dismissed" &&
      (REPORTER_SANCTIONABLE_FINDINGS as readonly string[]).includes(text(data.dismissalFinding, 60));
    const reviewClosedWithout = (data: Record<string, unknown>) => record(data.reporterReview).outcome === "no_sanction";
    const reviewClosed = () => new HttpsError(
      "failed-precondition", "이 신고의 신고자 검토는 이미 종료됐어요.", { detail: "reporter_review_closed" });
    if (!sanctionable(report)) throw notSanctionable();
    // An open appeal keeps what it is about (query: before the transaction).
    const appealSides = await findPendingAppealSides(firestore, reportId, report);
    const finish = async (plan: "delete" | "keep_whole" | "stub" | null) => plan === "delete"
      ? (await purgeReportReferencesSafely(firestore, reportId), { state: "destroyed" as const })
      : await settleClosedReportSafely(firestore, reportId);

    if (noSanction) {
      // The follow-up ends without a sanction: nothing about the reporter is
      // recorded anywhere, and the report is destroyed unless another purpose
      // (a legal hold, an appeal) still holds it.
      const plan = await firestore.runTransaction(async (transaction) => {
        const current = await transaction.get(reportRef);
        if (!current.exists) throw reportMissing();
        const data = record(current.data());
        if (!sanctionable(data)) throw notSanctionable();
        if (text(data.reporterSanctionId, 128)) {
          throw new HttpsError("failed-precondition", "이미 신고자 제재가 결정된 신고예요.", { detail: "reporter_sanction_recorded" });
        }
        const closing = { reporterReview: { status: "closed", outcome: "no_sanction", closedAt: Timestamp.fromMillis(nowMs) } };
        const planned = planClosedReport({ ...data, ...closing }, { hideJobFinished: null, appealSides, nowMs });
        applyClosedReportPlan(transaction, reportRef, planned, { ...closing, updatedAt: FieldValue.serverTimestamp() });
        return planned.action;
      });
      const settled = await finish(plan);
      return {
        ok: true, decision, subject: "reporter",
        materialDestroyed: settled?.state === "destroyed",
        ...(settled?.state === "held" ? { heldFor: settled.purposes } : {}),
      };
    }
    if (!isSanctionDecision(decision)) throw new HttpsError("invalid-argument", "decision is invalid.");
    if (reviewClosedWithout(report)) throw reviewClosed();
    const reporterId = safeUid(report.reporterId, "reporterId");
    const dataPartition = partition(report.dataPartition);
    const sanctionId = text(report.reporterSanctionId, 128) || reporterSanctionId(reportId, timestampMs(report.createdAt));
    const actionType = SANCTION_DECISIONS[decision].actionType;
    const auditRef = audits().doc(sanctionId);
    const committed = { plan: null as "delete" | "keep_whole" | "stub" | null };
    const outcome = await applySanctionDecision({
      sanctionId, targetUid: reporterId, dataPartition, decision, categoryCode, endsAtMs, reportId,
      refs: [reportRef, auditRef],
      commit: (transaction, [current, audit], decided) => {
        // Still the dismissal with that finding at commit time.
        const data = record(current.data());
        if (!current.exists || !sanctionable(data)) throw notSanctionable();
        if (reviewClosedWithout(data)) throw reviewClosed();
        const closing = {
          reporterSanctionId: sanctionId, reporterSanctionDecision: actionType,
          reporterSanctionApplied: decided.applied,
          // The follow-up is decided; only the sign-in block may be left.
          reporterReview: { status: "closed", outcome: "sanction", closedAt: Timestamp.fromMillis(nowMs) },
          reporterAuthEnforcementRequired: decided.restricting,
        };
        const planned = planClosedReport({ ...data, ...closing }, { hideJobFinished: null, appealSides, nowMs });
        committed.plan = planned.action;
        applyClosedReportPlan(transaction, reportRef, planned, { ...closing, updatedAt: FieldValue.serverTimestamp() });
        if (!audit.exists) {
          transaction.create(auditRef, {
            // `reportedId` is the SANCTIONED account on every sanction record
            // (restore provenance reads it); `subject` says it was the reporter.
            type: decided.superseded ? "reporter_violation_recorded" : actionType, subject: "reporter",
            reportId, reportKind: queue, reportedId: reporterId, dataPartition,
            reason, categoryCode, actorId: operatorId, sanctionApplied: decided.applied,
            decisionActionType: actionType, finding: text(current.get("dismissalFinding"), 60),
            ...(decided.confirmed.endsAtMs !== null ? { endsAt: Timestamp.fromMillis(decided.confirmed.endsAtMs) } : {}),
            createdAt: FieldValue.serverTimestamp(),
          });
        }
      },
    });
    await enforceDecision(outcome, reporterId, { decision, subject: "reporter" });
    await markReport(reportRef, { reporterAuthEnforcedAt: FieldValue.serverTimestamp() });
    const settled = await finish(committed.plan);
    return {
      ok: true, decision, subject: "reporter",
      targetState: outcome.targetState,
      identityBound: outcome.confirmed.identityId !== null,
      // The id the sanction keeps after its report is gone.
      sanctionId,
      materialDestroyed: settled?.state === "destroyed",
      ...(settled?.state === "held" ? { heldFor: settled.purposes } : {}),
      ...(outcome.superseded ? { alreadySanctioned: true } : { sanctionRecorded: true }),
    };
  });

  // Legacy sanctions (before `moderationSanctionId`): the newest suspension
  // record of this account. Queried outside the transaction, re-read inside.
  const legacySanctionRef = async (userId: string): Promise<DocumentReference | null> => {
    const found = await audits().where("reportedId", "==", userId).limit(HISTORY_LIMIT).get();
    const newest = found.docs
      .filter((doc) => doc.get("type") === "indefinite_suspension")
      .sort((a, b) => (timestampMs(b.get("createdAt")) ?? 0) - (timestampMs(a.get("createdAt")) ?? 0))[0];
    return newest?.ref ?? null;
  };

  const restoreCommunityAccount = onCall(withAppCheck({ secrets: [SANCTION_IDENTITY_HMAC_KEY] }), async (request) => {
    const operatorId = await requireOperations(firestore, request.auth);
    const input = requestData(request);
    const userId = safeUid(input.userId);
    const reason = text(input.reason, MAX_ACTION_REASON_LENGTH);
    if (!reason) throw new HttpsError("invalid-argument", "해제 사유를 입력해주세요.");
    const userRef = firestore.collection("users").doc(userId);
    // Steps that cannot share the transaction: Auth is re-enabled and the
    // sanction-identity registry entry of this mailbox (written when a
    // sanctioned account started deleting itself) is lifted. They are marked
    // pending by the transaction and can be repeated until they succeed.
    const finishRestore = async (options: { enableSignIn: boolean; liftIdentity: boolean }) => {
      try {
        if (options.enableSignIn) await auth.updateUser(userId, { disabled: false });
        if (options.liftIdentity) await liftSanctionIdentityForUser(firestore, userId);
      } catch (error) {
        logger.error("communityModeration.restore: follow-up step failed after the suspension was lifted", {
          error: String(error),
        });
        throw new HttpsError("unavailable", "정지는 해제됐지만 로그인 복구 또는 재가입 제한 해제를 완료하지 못했어요. 같은 처리를 다시 시도해주세요.");
      }
      await userRef.update({ moderationRestorePending: FieldValue.delete() });
    };
    const before = await userRef.get();
    if (!before.exists) throw new HttpsError("not-found", "계정을 찾을 수 없어요.");
    const beforeData = record(before.data());
    if (classifyAccountState(beforeData) === "active" && beforeData.moderationRestorePending === true) {
      await finishRestore({ enableSignIn: true, liftIdentity: true });
      return { ok: true, restoreStepsRetried: true };
    }
    const storedSanctionId = text(beforeData.moderationSanctionId, 128);
    const validSanctionId = /^[A-Za-z0-9_-]{1,128}$/.test(storedSanctionId);
    // A sanction the safety store holds is lifted THROUGH the store (identity
    // summary, sanction record and users document in one transaction); its
    // provenance is the store record. Anything else is the pre-store path.
    const storeRef = validSanctionId ? firestore.collection(SAFETY_SANCTION_COLLECTION).doc(storedSanctionId) : null;
    const storeBefore = storeRef ? await storeRef.get() : null;
    const storeOwned = storeBefore?.exists === true;
    // The identity the store record belongs to: it says which account holds
    // the mailbox now (a sanction follows a re-registration).
    const storeIdentityRef = storeOwned && isSafetyIdentityDocId(storeBefore?.get("identityId"))
      ? firestore.collection(SAFETY_IDENTITY_COLLECTION).doc(storeBefore?.get("identityId") as string)
      : null;
    const sanctionRef = storeOwned
      ? null
      : validSanctionId ? audits().doc(storedSanctionId) : await legacySanctionRef(userId);
    const notModerationSanction = () =>
      new HttpsError("failed-precondition", "운영 제재로 정지된 계정이 아니에요.");
    const liftRef = storeOwned ? audits().doc(`lift_${storedSanctionId}`.slice(0, 128)) : audits().doc();
    // The state check, the provenance check, the account update and the audit
    // record commit together (RES-24): only a suspension that a moderation
    // decision applied is lifted, and only once.
    await firestore.runTransaction(async (transaction) => {
      // One read RPC (AUD-17); no reference is passed twice.
      const snapshots = await transaction.getAll(
        userRef, liftRef, ...(sanctionRef ? [sanctionRef] : []), ...(storeOwned && storeRef ? [storeRef] : []),
        ...(storeIdentityRef ? [storeIdentityRef] : []));
      const user = snapshots[0];
      const existingLift = snapshots[1];
      const sanction = sanctionRef ? snapshots[2] : null;
      const stored = storeOwned ? snapshots[2] : null;
      const storeIdentity = storeIdentityRef ? snapshots[3] : null;
      if (!user.exists) throw new HttpsError("not-found", "계정을 찾을 수 없어요.");
      const data = record(user.data());
      const state = classifyAccountState(data);
      if (state === "banned") {
        throw new HttpsError("failed-precondition", "영구 정지는 별도 운영 절차로 검토해주세요.");
      }
      // A withdrawn / deleted account is not a suspension: lifting it would
      // bring a deleted account back (P1-5).
      if (state === "withdrawn") {
        throw new HttpsError("failed-precondition", "탈퇴한 계정은 정지 해제 대상이 아니에요.");
      }
      // Already restored (a second restore), or never sanctioned.
      if (state === "active") {
        throw new HttpsError("failed-precondition", "정지 상태가 아닌 계정이에요.");
      }
      const actionType = text(data.moderationActionType, 40);
      if (storeOwned && actionType === "investigation_restriction") {
        throw new HttpsError("failed-precondition", "조사 중 제한은 제재 해제(liftCommunitySanction)로 풀어주세요.");
      }
      // "inactive" (review fixture, legacy flag, another system) is not ours to lift.
      if (
        state !== "suspended" || text(data.status, 40).toLowerCase() !== "suspended" ||
        !(storeOwned ? RESTORABLE_STORE_ACTION_TYPES.has(actionType) : actionType === "indefinite_suspension")
      ) {
        throw notModerationSanction();
      }
      const currentSanctionId = text(data.moderationSanctionId, 128);
      const actionedAt = timestampMs(data.moderationActionedAt);
      const restoredAt = timestampMs(data.moderationRestoredAt);
      if (storeOwned) {
        // Provenance: the store record this document names, a moderation
        // suspension, not lifted — and a record of THIS account: it was
        // confirmed for this uid, or for the identity whose mailbox this
        // account holds now. A document pointing at someone else's record
        // lifts nothing.
        const ownRecord = stored?.get("subjectUid") === userId ||
          (storeIdentity?.exists === true && stored?.get("identityId") === storeIdentity.id &&
            storeIdentity.get("currentUid") === userId);
        if (
          currentSanctionId !== storedSanctionId || !stored?.exists || !ownRecord ||
          stored.get("kind") !== "suspension" || stored.get("source") !== "moderation" ||
          stored.get("liftedAt") != null
        ) {
          throw notModerationSanction();
        }
      } else if (
        // Provenance: the audit record of the decision that suspended THIS
        // account, and no lift after it.
        !sanction?.exists || sanction.get("type") !== "indefinite_suspension" ||
        sanction.get("reportedId") !== userId ||
        (currentSanctionId !== "" && currentSanctionId !== sanction.id) ||
        (restoredAt != null && (actionedAt == null || restoredAt >= actionedAt))
      ) {
        throw notModerationSanction();
      }
      // Another restriction would survive the lift (legacy flags, status
      // alias): the account must not be reported as restored.
      if (classifyAccountState({ ...data, status: "active", loginDisabled: false, isActive: true }) !== "active") {
        throw new HttpsError("failed-precondition", "다른 제재가 남아 있는 계정이에요.");
      }
      if (storeOwned) {
        // The store lifts the suspension right after this commit; here the
        // lift is recorded (once) and the follow-up steps are marked pending.
        transaction.set(userRef, {
          moderationRestoreId: liftRef.id, moderationRestorePending: true, updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
        if (!existingLift.exists) {
          transaction.create(liftRef, {
            type: "suspension_lifted", userId, reason, actorId: operatorId,
            dataPartition: partition(data.dataPartition), sanctionId: storedSanctionId,
            createdAt: FieldValue.serverTimestamp(),
          });
        }
        return;
      }
      transaction.set(userRef, {
        status: "active", loginDisabled: false, isActive: true,
        moderationRestoredAt: FieldValue.serverTimestamp(),
        moderationRestoreId: liftRef.id,
        moderationRestorePending: true,
        moderationSanctionId: FieldValue.delete(),
        // FND-MOD2-5: the lift reason is operator text; it is on the audit
        // record below. The sanction notice ends with the sanction
        // (moderationActionType / moderationActionedAt stay: the provenance
        // check of a later restore and the registry read them).
        moderationRestoreReason: FieldValue.delete(),
        moderationActionReason: FieldValue.delete(),
        moderationCategoryCode: FieldValue.delete(),
        moderationAppealChannel: FieldValue.delete(),
        suspensionEndsAt: FieldValue.delete(),
        // RES-12: no operator uid on the owner-readable document.
        moderationActionedBy: FieldValue.delete(),
        moderationRestoredBy: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      transaction.set(liftRef, {
        type: "suspension_lifted", userId, reason, actorId: operatorId,
        dataPartition: partition(data.dataPartition), sanctionId: sanction?.id ?? null,
        createdAt: FieldValue.serverTimestamp(),
      });
    });
    if (!storeOwned) {
      await finishRestore({ enableSignIn: true, liftIdentity: true });
      return { ok: true };
    }
    const lift = await liftSafetySanction(firestore, { sanctionId: storedSanctionId, disposition: "clemency" });
    const restored = lift.restoredUid === userId;
    // Another sanction of the identity is still in force: the account stays
    // restricted (the store re-wrote it) and its sign-in is not re-enabled.
    const stillRestricted = lift.lifted && !restored;
    await finishRestore({ enableSignIn: !stillRestricted, liftIdentity: false });
    return {
      ok: true,
      // Another request lifted it between the two steps: this one only
      // repeated the follow-up.
      ...(lift.lifted ? {} : { restoreStepsRetried: true }),
      ...(stillRestricted ? { stillRestricted: true } : {}),
    };
  });

  // Appeal after deletion (RES-02 / RES-24). A deleted account cannot be
  // restored; what remains of its sanction is the registry entry that keeps
  // its mailbox from registering again. Lifting it lets the mailbox register
  // as a brand-new account. The audit record is written BEFORE the lift (no
  // lift without a record) and never carries the address or a free text that
  // could contain it: operator, time, kind and outcome only.
  const liftDeletedAccountSanction = onCall(withAppCheck({ secrets: [SANCTION_IDENTITY_HMAC_KEY] }), async (request) => {
    const operatorId = await requireOperations(firestore, request.auth);
    const input = requestData(request);
    const mailbox = normalizeSanctionIdentityMailbox(input.email);
    if (!mailbox) throw new HttpsError("invalid-argument", "연세 메일 주소를 확인해주세요.");
    const includePermanentBan = input.includePermanentBan === true;
    const dataPartition = partition(input.dataPartition);
    const auditRef = audits().doc();
    await auditRef.create({
      type: "sanction_identity_lift",
      kind: includePermanentBan ? "suspension_or_permanent_ban" : "suspension",
      outcome: "started", actorId: operatorId, dataPartition,
      createdAt: FieldValue.serverTimestamp(),
    });
    let outcome = "failed";
    let lifted = 0;
    let skippedPermanentBan = 0;
    try {
      ({ lifted, skippedPermanentBan } = await liftSanctionIdentityForMailbox(firestore, mailbox, {
        includePermanentBan, partition: dataPartition,
      }));
      outcome = lifted > 0 ? "lifted" : skippedPermanentBan > 0 ? "permanent_ban_not_lifted" : "nothing_to_lift";
    } finally {
      await auditRef.update({ outcome, lifted, skippedPermanentBan, completedAt: FieldValue.serverTimestamp() });
    }
    return { ok: true, outcome, lifted, skippedPermanentBan };
  });

  return {
    getCommunityModerationAccess, listCommunityModerationReports, getCommunityModerationReport,
    setCommunityReportReviewing, decideCommunityReport, decideCommunityReporterSanction,
    restoreCommunityAccount, liftDeletedAccountSanction,
  };
}

// The deadline stored on an alert. A legacy report has no `deadlineAt`; its
// deadline is derived (createdAt + 24 h) a few lines below, but the alert used
// to copy the raw field. Firestore refuses `undefined`, so one such pending
// report threw inside the batch and every alert of that run was lost, again
// on each 15-minute run while the report stayed overdue.
export function moderationAlertDeadline(storedDeadlineAt: unknown, deadlineMs: number): Timestamp {
  return storedDeadlineAt instanceof Timestamp ? storedDeadlineAt : Timestamp.fromMillis(deadlineMs);
}

export type ModerationAlertLevel = "overdue" | "23h" | "20h" | "new";

/**
 * Alert level of an open report (the 2026-09-17 rule, unchanged): overdue at
 * the deadline, otherwise by age. `createdAt` is absent only on malformed
 * documents; their age is then taken from the deadline (24 h SLA).
 */
export function moderationAlertLevel(
  nowMs: number,
  createdAtMs: number | null,
  deadlineMs: number | null,
): ModerationAlertLevel | null {
  if (deadlineMs == null) return null;
  if (nowMs >= deadlineMs) return "overdue";
  const ageMs = nowMs - (createdAtMs ?? deadlineMs - 24 * HOUR_MS);
  if (ageMs >= 23 * HOUR_MS) return "23h";
  if (ageMs >= FIRST_ALERT_AGE_MS) return "20h";
  return ageMs <= 15 * 60 * 1000 ? "new" : null;
}

export type ModerationOverdueBucket = {
  /** `h00` … `h23`, then `d1`, `d2`, … */
  key: string;
  /** The bucket is [startMs, endMs). */
  startMs: number;
  endMs: number;
};

/**
 * RES-11 — the overdue reminder cadence (owner decision 2026-11): one alert
 * per hour for the first 24 hours after the deadline, then one per 24 hours.
 *
 * With h = whole hours since the deadline (floor, h ≥ 0):
 *   h < 24   hourly bucket `h<h>`  = [deadline + h h, deadline + (h + 1) h)
 *   h ≥ 24   daily bucket  `d<n>`, n = floor(h / 24)
 *                                  = [deadline + 24n h, deadline + 24(n + 1) h)
 * The buckets partition the time after the deadline: `h23` ends exactly where
 * `d1` begins (deadline + 24 h), so that instant belongs to `d1` alone and
 * nothing fires twice at a boundary. `d1` is the alert of hours 24 – 48; a
 * report that stays open for exactly N whole days past its deadline (N ≥ 1)
 * has had at most 24 + N overdue alerts (34 after 10 days, instead of 240).
 * The bucket is anchored on the report's deadline, not on the wall clock.
 */
export function moderationOverdueBucket(nowMs: number, deadlineMs: number): ModerationOverdueBucket {
  const hours = Math.max(0, Math.floor((nowMs - deadlineMs) / HOUR_MS));
  if (hours < 24) {
    const startMs = deadlineMs + hours * HOUR_MS;
    return { key: `h${String(hours).padStart(2, "0")}`, startMs, endMs: startMs + HOUR_MS };
  }
  const days = Math.floor(hours / 24);
  const startMs = deadlineMs + days * 24 * HOUR_MS;
  return { key: `d${days}`, startMs, endMs: startMs + 24 * HOUR_MS };
}

/**
 * Alert document id: one alert per report and level (`_20h_once`,
 * `_23h_once`, unchanged); an overdue report gets one per cadence bucket
 * (`_overdue_h07`, `_overdue_d3`). Deterministic in (report id, bucket), so a
 * repeated or overlapping run addresses the same document.
 */
export function moderationAlertId(
  reportId: string,
  level: ModerationAlertLevel,
  nowMs: number,
  deadlineMs: number,
): string {
  return `${reportId}_${level}_${level === "overdue" ? moderationOverdueBucket(nowMs, deadlineMs).key : "once"}`;
}

/**
 * Ids the pre-RES-11 sweep used for an overdue report: one per CLOCK hour
 * (`<reportId>_overdue_<floor(epochMs / 1 h)>`). The ones that can have been
 * written inside the given bucket up to `nowMs` (at most 2 for an hourly
 * bucket, 25 for a daily one). An alert found under one of them with a
 * creation time inside the bucket IS this bucket's alert: the first run after
 * the deploy must not add a second one next to it.
 */
export function legacyOverdueAlertIds(reportId: string, bucket: ModerationOverdueBucket, nowMs: number): string[] {
  const ids: string[] = [];
  for (let hour = Math.floor(bucket.startMs / HOUR_MS); hour <= Math.floor(nowMs / HOUR_MS); hour++) {
    ids.push(`${reportId}_overdue_${hour}`);
  }
  return ids;
}

export type ModerationDeadlineSweepStats = {
  /** Report documents read. */
  scanned: number;
  /** Reports that are due for an alert at `now`. */
  due: number;
  /** Alert documents created by this run. */
  created: number;
  /** Alerts that already existed and were left untouched. */
  existing: number;
  /** Of `existing`: found under a pre-RES-11 clock-hour id of the same bucket. */
  legacyCovered: number;
  pages: number;
  /** True when a composite index was missing and the status-only scan ran. */
  usedFallback: boolean;
  /** True when the time budget ended the run before the last page. */
  truncated: boolean;
};

/**
 * One deadline sweep (AUD-14, RES-11).
 *
 * The previous run read the newest 150 reports of any kind, so an open Bamboo
 * report older than the 150 newest documents never got its deadline alert, and
 * it rewrote every alert it touched (`unread: true`, `createdAt`) every
 * 15 minutes. Now:
 *  - only open reports of the two console queues old enough for the first
 *    deadline alert are read, by kind and status, oldest first, page after
 *    page until none is left. Every writer sets `deadlineAt = createdAt +
 *    24 h`, so the age bound is the "20 h" alert of that deadline; a legacy
 *    report without `deadlineAt` is covered by the same query. Account
 *    reports (RES-03) are part of the sweep since the console can close them.
 *  - an alert is created only when it does not exist yet (`create`, never
 *    `set`): the admin app's read state is never touched and two overlapping
 *    runs cannot produce two alerts or reset one.
 *  - an overdue report is reminded once per cadence bucket
 *    (moderationOverdueBucket), not once per clock hour without end.
 * The "new" alert is written by reportBambooContent in the report's own
 * transaction; a report that young is not read here.
 */
export async function runCommunityModerationDeadlineSweep(
  firestore: Firestore,
  options: { nowMs?: number; pageSize?: number; budgetMs?: number } = {},
): Promise<ModerationDeadlineSweepStats> {
  const nowMs = options.nowMs ?? Date.now();
  const pageSize = options.pageSize ?? DEADLINE_PAGE_SIZE;
  const budgetMs = options.budgetMs ?? DEADLINE_SWEEP_BUDGET_MS;
  const startedAt = Date.now();
  const reports = firestore.collection("reports");
  const alerts = firestore.collection("moderation_alerts");
  const cutoff = Timestamp.fromMillis(nowMs - FIRST_ALERT_AGE_MS);
  const stats: ModerationDeadlineSweepStats = {
    scanned: 0, due: 0, created: 0, existing: 0, legacyCovered: 0, pages: 0, usedFallback: false, truncated: false,
  };

  const alertPage = async (docs: QueryDocumentSnapshot[]) => {
    stats.pages += 1;
    stats.scanned += docs.length;
    const wanted = new Map<string, Record<string, unknown>>();
    const overdue = new Map<string, { reportId: string; bucket: ModerationOverdueBucket }>();
    for (const doc of docs) {
      const data = record(doc.data());
      const queue = moderationQueueOf(data);
      if (!queue) continue;
      if (!(OPEN_STATUSES as readonly string[]).includes(text(data.status, 40))) continue;
      const createdAt = timestampMs(data.createdAt);
      const deadline = timestampMs(data.deadlineAt) ?? (createdAt == null ? null : createdAt + 24 * HOUR_MS);
      const level = moderationAlertLevel(nowMs, createdAt, deadline);
      if (level == null || level === "new" || deadline == null) continue;
      const id = moderationAlertId(doc.id, level, nowMs, deadline);
      const bucket = level === "overdue" ? moderationOverdueBucket(nowMs, deadline) : null;
      if (bucket) overdue.set(id, { reportId: doc.id, bucket });
      wanted.set(id, {
        reportId: doc.id, level, queue, dataPartition: partition(data.dataPartition),
        deadlineAt: moderationAlertDeadline(data.deadlineAt, deadline),
        ...(bucket ? { overdueBucket: bucket.key } : {}),
        createdAt: FieldValue.serverTimestamp(), unread: true,
      });
    }
    stats.due += wanted.size;
    if (wanted.size === 0) return;
    const present = await firestore.getAll(...[...wanted.keys()].map((id) => alerts.doc(id)));
    let missing = present.filter((snapshot) => !snapshot.exists).map((snapshot) => snapshot.id);
    stats.existing += wanted.size - missing.length;
    // Transition from the clock-hour ids: a bucket that already holds an alert
    // of the previous scheme is not alerted again. Looked up only for a bucket
    // whose new document does not exist yet, i.e. once per report and bucket.
    const legacy = missing.flatMap((id) => {
      const entry = overdue.get(id);
      return entry ? legacyOverdueAlertIds(entry.reportId, entry.bucket, nowMs).map((legacyId) => ({ id, legacyId, startMs: entry.bucket.startMs })) : [];
    });
    const covered = new Set<string>();
    for (let index = 0; index < legacy.length; index += 300) {
      const slice = legacy.slice(index, index + 300);
      const found = await firestore.getAll(...slice.map((entry) => alerts.doc(entry.legacyId)));
      found.forEach((snapshot, position) => {
        if (!snapshot.exists) return;
        const writtenAt = timestampMs(snapshot.get("createdAt"));
        if (writtenAt == null || writtenAt >= slice[position].startMs) covered.add(slice[position].id);
      });
    }
    if (covered.size > 0) {
      missing = missing.filter((id) => !covered.has(id));
      stats.existing += covered.size;
      stats.legacyCovered += covered.size;
    }
    if (missing.length === 0) return;
    const batch = firestore.batch();
    for (const id of missing) batch.create(alerts.doc(id), wanted.get(id) as Record<string, unknown>);
    try {
      await batch.commit();
      stats.created += missing.length;
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      // An overlapping run created some of them first: keep its documents.
      for (const id of missing) {
        try {
          await alerts.doc(id).create(wanted.get(id) as Record<string, unknown>);
          stats.created += 1;
        } catch (inner) {
          if (!isAlreadyExists(inner)) throw inner;
          stats.existing += 1;
        }
      }
    }
  };

  const outOfTime = () => {
    if (Date.now() - startedAt < budgetMs) return false;
    stats.truncated = true;
    return true;
  };

  // Primary: reports(source ASC, status ASC, createdAt ASC) for Bamboo and
  // reports(reportKind ASC, status ASC, createdAt ASC) for account reports.
  const sweepIndexed = async () => {
    const byKind = [
      ...QUEUE_SOURCES.map((source) => reports.where("source", "==", source)),
      reports.where("reportKind", "==", ACCOUNT_REPORT_KIND),
    ];
    for (const kind of byKind) {
      for (const status of OPEN_STATUSES) {
        let cursor: QueryDocumentSnapshot | null = null;
        for (;;) {
          if (outOfTime()) return;
          let query = kind.where("status", "==", status)
            .where("createdAt", "<=", cutoff).orderBy("createdAt", "asc").limit(pageSize);
          if (cursor) query = query.startAfter(cursor);
          const page = await query.get();
          if (page.empty) break;
          await alertPage(page.docs);
          cursor = page.docs[page.docs.length - 1];
          if (page.size < pageSize) break;
        }
      }
    }
  };

  // Fallback while an index is not deployed: every open report by status
  // (single-field index), filtered in memory. More reads, same alerts.
  const sweepByStatus = async () => {
    for (const status of OPEN_STATUSES) {
      let cursor: string | null = null;
      for (;;) {
        if (outOfTime()) return;
        let query = reports.where("status", "==", status).orderBy(FieldPath.documentId()).limit(pageSize);
        if (cursor) query = query.startAfter(cursor);
        const page = await query.get();
        if (page.empty) break;
        await alertPage(page.docs);
        cursor = page.docs[page.docs.length - 1].id;
        if (page.size < pageSize) break;
      }
    }
  };

  try {
    await sweepIndexed();
  } catch (error) {
    if (!isMissingIndex(error)) throw error;
    logger.error("communityModeration.deadlines: composite index on reports(source | reportKind, status, createdAt) missing, scanning by status", {
      error: String(error),
    });
    stats.usedFallback = true;
    await sweepByStatus();
  }
  return stats;
}

// The schedule persists queue alerts for the admin app and continues
// unfinished content-hide jobs. It never makes an automated moderation
// decision: reports remain human-reviewed.
export function createCommunityModerationDeadlineSchedule(firestore: Firestore) {
  return onSchedule(MODERATION_DEADLINE_SCHEDULE_OPTIONS, async () => {
    try {
      const jobs = await resumeCommunityContentHideJobs(firestore, { budgetMs: HIDE_JOB_RESUME_BUDGET_MS });
      if (jobs.unfinished > 0) logger.info("communityModeration.hide: unfinished jobs continued", jobs);
    } catch (error) {
      // Never let the hide jobs cost the deadline alerts of this run.
      logger.error("communityModeration.hide: resume failed", { error: String(error) });
    }
    try {
      // FND-MOD-2: timed suspensions that have ended are normalised on the
      // server clock, whether or not the client is running.
      await runEndedSuspensionSweep(firestore);
    } catch (error) {
      logger.error("communityModeration.suspensions: ended-suspension sweep failed", {
        errorType: error instanceof Error ? error.name : typeof error,
      });
    }
    const stats = await runCommunityModerationDeadlineSweep(firestore);
    if (stats.truncated) {
      logger.error("communityModeration.deadlines: time budget reached before the last page", stats);
    } else {
      logger.info("communityModeration.deadlines: sweep finished", stats);
    }
  });
}
