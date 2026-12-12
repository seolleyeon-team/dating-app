/**
 * Report closure lifecycle (owner decision 2026-12-12, FND-MOD-15).
 *
 * When the investigation of a report is closed and its follow-up is done, the
 * report material is DESTROYED: the report document (body, evidence, reporter
 * and target identifiers, operator text), its operator alerts, its audit
 * records, the pair's de-dup pointer (a field of the report) and every
 * reference to it on surviving documents. A dismissed report is never carried
 * as a violation and no closure marker is kept: once a report is gone, a
 * repeated decision on it answers "not found".
 *
 * What survives is what has a purpose of its own:
 *   - a confirmed sanction (`safetySanctions/{id}` + the identity summary) and
 *     its audit record (operator, reason, category) — independent records with
 *     their own retention (safety/retentionPolicy.ts). They only lose the
 *     pointer to the report (`sourceReportId` / `reportId`);
 *   - a content-hide record (`moderation_content_hide_jobs/{job}`), which
 *     follows its sanction; it loses `reportId`.
 *
 * A closed report is kept — reduced to a STUB with only the fields its
 * purpose needs — while one of these holds:
 *   legal_hold               the report is serious-incident evidence
 *                            (`caseLegalHold`): kept whole until the hold is
 *                            cleared;
 *   follow_up_pending        a step of the decision is not finished: the
 *                            sign-in block (Firebase Auth), the content-hide
 *                            job, the clearance of the case's investigation
 *                            restriction. Kept: what the retry reads;
 *   reporter_review          dismissed as "deliberately false" / "repeated
 *                            malicious": the explicit follow-up about the
 *                            REPORTER is open until an operator decides a
 *                            reporter sanction or records "no sanction".
 *                            Kept: the reporter's uid and own statement;
 *   pending_appeal_reported  an OPEN appeal names a sanction of this report
 *                            against the reported account. Kept: the evidence
 *                            (reason, details, content snapshot) and the
 *                            target — not the reporter;
 *   pending_appeal_reporter  the same for the reporter's sanction. Kept: the
 *                            reporter's uid and own statement.
 * Every stub drops operator free text and operator uids (they are on the
 * audit record), the review deadline and the pair pointer. When the last
 * purpose ends the stub is destroyed like any other closed report.
 *
 * Atomicity. The closing transaction of a decision writes the outcome of
 * `planClosedReport` itself (delete, stub, or whole under a legal hold), so
 * the material never outlives the decision. `settleClosedReport` re-evaluates
 * a closed report later (a hold ended, a follow-up finished) and is what the
 * daily retention run calls for every closed report it still finds. Deleting
 * the report and cleaning its references are two steps; the second is
 * idempotent, addressed by report id only, and repeated by the retention
 * run's orphan scans when it did not finish.
 *
 * Idempotency keys. The id of a decision's sanction is derived from the
 * report id AND the report's creation time: a destroyed report's
 * deterministic id (`account_<hash>` of the pair) is used again by the pair's
 * next report, which must not address the sanction of the previous one.
 *
 * Logs carry labels and counts only.
 */
import { createHash } from "crypto";
import {
  FieldValue,
  Timestamp,
  type DocumentReference,
  type DocumentSnapshot,
  type Firestore,
  type Transaction,
} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";

import { SAFETY_APPEAL_COLLECTION, SAFETY_SANCTION_COLLECTION } from "./identity";
import { clearInvestigationRestriction, releaseCaseFromIdentities } from "./store";

export const REPORT_COLLECTION = "reports";
export const MODERATION_AUDIT_COLLECTION = "moderation_audit_logs";
export const MODERATION_ALERT_COLLECTION = "moderation_alerts";
/** communityContentHideJob.ts (repeated: this module does not import the console). */
const CONTENT_HIDE_JOB_COLLECTION = "moderation_content_hide_jobs";

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const OPEN_STATUSES = new Set(["pending", "reviewing"]);
export const CLOSED_REPORT_STATUSES = ["actioned", "dismissed", "closed"] as const;
/** Findings that open the explicit follow-up about the reporter. */
export const REPORTER_REVIEW_FINDINGS = ["deliberately_false", "repeated_malicious"] as const;
/** The follow-up is expected to be decided within the review SLA; later an operator alert is raised (once). */
export const REPORTER_REVIEW_ALERT_AFTER_MS = 24 * 60 * 60 * 1000;

export type ClosureHoldPurpose =
  | "legal_hold"
  | "follow_up_pending"
  | "reporter_review"
  | "pending_appeal_reported"
  | "pending_appeal_reporter";

// ---------------------------------------------------------------------------
// Decision ids
// ---------------------------------------------------------------------------

const DECISION_DOMAINS = {
  rs: "report_sanction_v1",
  ri: "report_investigation_restriction_v1",
  rp: "reporter_sanction_v1",
} as const;
export type ReportDecisionPrefix = keyof typeof DECISION_DOMAINS;

/**
 * `rs_` closing sanction, `ri_` investigation restriction, `rp_` reporter
 * sanction of ONE report instance. `createdAtMs` is the report's creation
 * time (null only for a malformed document without one).
 */
export function reportDecisionId(
  prefix: ReportDecisionPrefix,
  reportId: string,
  createdAtMs: number | null
): string {
  const instance = createdAtMs === null ? reportId : `${reportId}\u0000${createdAtMs}`;
  return `${prefix}_${createHash("sha256")
    .update(`${DECISION_DOMAINS[prefix]}\u0000${instance}`, "utf8")
    .digest("hex")
    .slice(0, 40)}`;
}

/** Alert of a reporter follow-up that is still open after the SLA. */
export function reporterReviewAlertId(reportId: string): string {
  return `${reportId}_reporter_review_once`;
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** A stored time, or the server-time sentinel of the write that is being planned. */
function isSet(value: unknown): boolean {
  return value instanceof Timestamp || value instanceof FieldValue;
}

export function isClosedReportStatus(status: unknown): boolean {
  return (CLOSED_REPORT_STATUSES as readonly string[]).includes(text(status));
}

export function isReporterReviewOpen(data: Record<string, unknown>): boolean {
  return (
    text(data.status) === "dismissed" &&
    (REPORTER_REVIEW_FINDINGS as readonly string[]).includes(text(data.dismissalFinding)) &&
    asRecord(data.reporterReview).status === "open"
  );
}

/** Which follow-up step of the decision is not finished (empty = none). */
export function pendingFollowUps(
  data: Record<string, unknown>,
  context: { hideJobFinished: boolean | null }
): string[] {
  const pending: string[] = [];
  const authRequired =
    data.authEnforcementRequired === true ||
    // Decided before the explicit flag existed.
    (data.authEnforcementRequired === undefined && data.sanctionApplied === true);
  if (text(data.status) === "actioned" && authRequired && !isSet(data.authEnforcedAt)) {
    pending.push("sign_in_block");
  }
  if (data.reporterAuthEnforcementRequired === true && !isSet(data.reporterAuthEnforcedAt)) {
    pending.push("reporter_sign_in_block");
  }
  if (text(data.hideJobId) && context.hideJobFinished === false) pending.push("content_hide");
  if (text(data.investigationRestrictionId) && !isSet(data.investigationRestrictionClearedAt)) {
    pending.push("restriction_clearance");
  }
  return pending;
}

/** Kept on every stub: the state machine of the closure, never free text or an operator. */
const STUB_BASE_FIELDS = [
  "status", "source", "reportKind", "contentType", "dataPartition", "reviewFixture", "createdAt",
  "dismissalFinding", "dismissedAt", "closureCode", "closedAt",
  "actionType", "decisionActionType", "actionCategoryCode", "actionedAt",
  "sanctionApplied", "sanctionId", "violationRecordId", "sanctionIdentityBound", "targetStateAtDecision",
  "suspensionEndsAt", "hideJobId", "contentAction",
  // The pair's newer report, if one was filed while this one was held (the
  // de-dup tracker of reportAndBlockUser reads it); gone with the stub.
  "pairLatestReportId",
  "authEnforcementRequired", "authEnforcedAt",
  "investigationRestrictionId", "investigationRestrictionClearedAt",
  "reporterReview", "reporterSanctionId", "reporterSanctionDecision", "reporterSanctionApplied",
  "reporterAuthEnforcementRequired", "reporterAuthEnforcedAt",
] as const;

const STUB_PURPOSE_FIELDS: Readonly<Record<Exclude<ClosureHoldPurpose, "legal_hold">, readonly string[]>> = {
  // The retry addresses the sanctioned account: see planClosedReport (the
  // reported account, or the reporter for the reporter's sign-in block).
  follow_up_pending: [],
  // The reporter is the subject of the follow-up; the statement is its evidence.
  reporter_review: ["reporterId", "reason", "details"],
  pending_appeal_reporter: ["reporterId", "reason", "details"],
  // The basis of the appealed sanction — without the reporter.
  pending_appeal_reported: [
    "reportedId", "reason", "details", "contentSnapshot", "contentId", "parentContentId",
    "ownershipStatus", "interactionEvidence", "reportedAfterWithdrawal",
  ],
};

export type ClosedReportPlan =
  | { action: "delete" }
  /** Legal hold: the document stays whole; `marker` is merged into it. */
  | { action: "keep_whole"; purposes: ClosureHoldPurpose[]; marker: Record<string, unknown> }
  /** `document` REPLACES the report (no merge). */
  | { action: "stub"; purposes: ClosureHoldPurpose[]; document: Record<string, unknown> };

export type ClosureContext = {
  /** null = the report names no hide job. */
  hideJobFinished: boolean | null;
  /** Sides with an OPEN appeal against a sanction of this report. */
  appealSides: ReadonlySet<"reported" | "reporter">;
  nowMs: number;
};

/**
 * What happens to a CLOSED report document (`data` = the document as it is,
 * or as the closing transaction is about to make it).
 */
export function planClosedReport(
  data: Record<string, unknown>,
  context: ClosureContext
): ClosedReportPlan {
  const purposes: ClosureHoldPurpose[] = [];
  if (text(asRecord(data.caseLegalHold).basisCode) || data.legalHold === true) {
    purposes.push("legal_hold");
  }
  const followUps = pendingFollowUps(data, context);
  if (followUps.length > 0) purposes.push("follow_up_pending");
  if (isReporterReviewOpen(data)) purposes.push("reporter_review");
  if (context.appealSides.has("reported")) purposes.push("pending_appeal_reported");
  if (context.appealSides.has("reporter")) purposes.push("pending_appeal_reporter");
  if (purposes.length === 0) return { action: "delete" };

  const previous = asRecord(data.closureHold);
  const closureHold = {
    purposes,
    since: isSet(previous.since) ? previous.since : Timestamp.fromMillis(context.nowMs),
    checkedAt: Timestamp.fromMillis(context.nowMs),
  };
  if (purposes.includes("legal_hold")) {
    return { action: "keep_whole", purposes, marker: { closureHold } };
  }
  const keep = new Set<string>(STUB_BASE_FIELDS);
  for (const purpose of purposes) {
    for (const field of STUB_PURPOSE_FIELDS[purpose as Exclude<ClosureHoldPurpose, "legal_hold">]) {
      keep.add(field);
    }
  }
  if (followUps.includes("reporter_sign_in_block")) keep.add("reporterId");
  if (followUps.some((step) => step !== "reporter_sign_in_block")) keep.add("reportedId");
  const document: Record<string, unknown> = {};
  for (const field of keep) {
    const value = data[field];
    if (value === undefined || value === null) continue;
    // A stub replaces the document: a delete sentinel has nothing to delete.
    if (value instanceof FieldValue && value.isEqual(FieldValue.delete())) continue;
    document[field] = value;
  }
  // An account report is recognised by "no content": keep that shape.
  document.contentSnapshot = document.contentSnapshot ?? null;
  document.closureHold = closureHold;
  document.materialMinimisedAt = isSet(data.materialMinimisedAt)
    ? data.materialMinimisedAt
    : Timestamp.fromMillis(context.nowMs);
  document.updatedAt = Timestamp.fromMillis(context.nowMs);
  return { action: "stub", purposes, document };
}

/** Applies a plan to the report inside the caller's transaction (write only). */
export function applyClosedReportPlan(
  transaction: Transaction,
  reportRef: DocumentReference,
  plan: ClosedReportPlan,
  /** keep_whole only: the closing fields of the decision, merged with the marker. */
  closingFields: Record<string, unknown> = {}
): void {
  if (plan.action === "delete") {
    transaction.delete(reportRef);
  } else if (plan.action === "keep_whole") {
    transaction.set(reportRef, { ...closingFields, ...plan.marker }, { merge: true });
  } else {
    transaction.set(reportRef, plan.document);
  }
}

// ---------------------------------------------------------------------------
// Pending appeals
// ---------------------------------------------------------------------------

/**
 * The ids of the sanctions ONE report instance can have produced: its closing
 * sanction, its investigation restriction and its reporter sanction. Derived
 * from the report itself (deterministic ids + the ids it stores), never from
 * the sanction records: an investigation restriction is purged as soon as it
 * is cleared, while an appeal against it can still be open.
 */
export function reportSanctionIdsOf(reportId: string, data: Record<string, unknown>): string[] {
  const createdAtMs = data.createdAt instanceof Timestamp ? data.createdAt.toMillis() : null;
  const ids = new Set<string>([
    reportDecisionId("rs", reportId, createdAtMs),
    reportDecisionId("ri", reportId, createdAtMs),
    reportDecisionId("rp", reportId, createdAtMs),
  ]);
  for (const field of ["violationRecordId", "investigationRestrictionId", "reporterSanctionId"]) {
    const stored = text(data[field]);
    if (SAFE_ID.test(stored)) ids.add(stored);
  }
  return [...ids];
}

/**
 * Sides with an OPEN appeal against a sanction this report produced. Queries:
 * run it BEFORE a transaction. `data` is the report document.
 */
export async function findPendingAppealSides(
  db: Firestore,
  reportId: string,
  data: Record<string, unknown>
): Promise<Set<"reported" | "reporter">> {
  const sides = new Set<"reported" | "reporter">();
  if (!SAFE_ID.test(reportId)) return sides;
  const reporterSanction = text(data.reporterSanctionId);
  for (const sanctionId of reportSanctionIdsOf(reportId, data)) {
    const appeals = await db
      .collection(SAFETY_APPEAL_COLLECTION)
      .where("sanctionIds", "array-contains", sanctionId)
      .limit(20)
      .get();
    if (appeals.docs.some((doc) => (doc.get("status") ?? "open") === "open")) {
      sides.add(sanctionId.startsWith("rp_") || sanctionId === reporterSanction ? "reporter" : "reported");
    }
  }
  return sides;
}

// ---------------------------------------------------------------------------
// References
// ---------------------------------------------------------------------------

async function deleteByReportId(
  db: Firestore,
  collection: string,
  reportId: string,
  keep: (doc: DocumentSnapshot) => boolean = () => false
): Promise<number> {
  let deleted = 0;
  for (let round = 0; round < 20; round += 1) {
    const page = await db.collection(collection).where("reportId", "==", reportId).limit(300).get();
    const targets = page.docs.filter((doc) => !keep(doc));
    if (targets.length === 0) break;
    const batch = db.batch();
    for (const doc of targets) batch.delete(doc.ref);
    await batch.commit();
    deleted += targets.length;
    if (page.size < 300) break;
  }
  return deleted;
}

/** The sanction record an audit document belongs to, if it names one. */
export function auditSanctionId(auditId: string, data: Record<string, unknown>): string | null {
  const named = text(data.sanctionId);
  if (SAFE_ID.test(named)) return named;
  if (auditId.startsWith("lift_")) return auditId.slice("lift_".length) || null;
  return /^(rs|ri|rp)_[0-9a-f]{40}$/.test(auditId) ? auditId : null;
}

export type ReportReferencePurge = {
  alertsDeleted: number;
  auditsDeleted: number;
  /** Audit records of a sanction that still exists: only `reportId` removed. */
  auditsDetached: number;
  sanctionsDetached: number;
  hideJobsDetached: number;
  casesReleased: number;
};

/**
 * Removes everything that still points at a report that no longer exists.
 * Addressed by report id only; idempotent; every step can be repeated.
 */
export async function purgeReportReferences(
  db: Firestore,
  reportId: string,
  options: { nowMs?: number } = {}
): Promise<ReportReferencePurge> {
  const result: ReportReferencePurge = {
    alertsDeleted: 0, auditsDeleted: 0, auditsDetached: 0,
    sanctionsDetached: 0, hideJobsDetached: 0, casesReleased: 0,
  };
  if (!SAFE_ID.test(reportId)) return result;
  // Order: the surviving records first, the alerts last. Every report has an
  // alert from its intake, so a cleanup that stopped half-way still leaves the
  // document the retention run's orphan scan finds it by.
  const sanctions = await db
    .collection(SAFETY_SANCTION_COLLECTION)
    .where("sourceReportId", "==", reportId)
    .limit(20)
    .get();
  for (const doc of sanctions.docs) {
    await doc.ref.update({ sourceReportId: null });
    result.sanctionsDetached += 1;
  }
  const jobs = await db
    .collection(CONTENT_HIDE_JOB_COLLECTION)
    .where("reportId", "==", reportId)
    .limit(20)
    .get();
  for (const doc of jobs.docs) {
    await doc.ref.update({ reportId: FieldValue.delete() });
    result.hideJobsDetached += 1;
  }
  result.casesReleased = await releaseCaseFromIdentities(db, reportId, options);

  // Audit records. One that belongs to a sanction record that still exists is
  // that sanction's audit (operator, reason, category): it stays for the
  // sanction's retention and only loses the pointer to the report.
  for (let round = 0; round < 20; round += 1) {
    const page = await db
      .collection(MODERATION_AUDIT_COLLECTION)
      .where("reportId", "==", reportId)
      .limit(200)
      .get();
    if (page.empty) break;
    const owners = page.docs.map((doc) => auditSanctionId(doc.id, asRecord(doc.data())));
    const ownerIds = [...new Set(owners.filter((id): id is string => id !== null))];
    const existing = new Set(
      ownerIds.length > 0
        ? (
            await db.getAll(
              ...ownerIds.map((id) => db.collection(SAFETY_SANCTION_COLLECTION).doc(id))
            )
          )
            .filter((snapshot) => snapshot.exists)
            .map((snapshot) => snapshot.id)
        : []
    );
    const batch = db.batch();
    page.docs.forEach((doc, index) => {
      const owner = owners[index];
      if (owner !== null && existing.has(owner)) {
        batch.update(doc.ref, { reportId: FieldValue.delete() });
        result.auditsDetached += 1;
      } else {
        batch.delete(doc.ref);
        result.auditsDeleted += 1;
      }
    });
    await batch.commit();
    if (page.size < 200) break;
  }
  result.alertsDeleted = await deleteByReportId(db, MODERATION_ALERT_COLLECTION, reportId);
  return result;
}

/** Alerts of a closed report that is kept as a stub: all but the follow-up alert. */
async function deleteAlertsOfHeldReport(db: Firestore, reportId: string): Promise<void> {
  const keepId = reporterReviewAlertId(reportId);
  await deleteByReportId(db, MODERATION_ALERT_COLLECTION, reportId, (doc) => doc.id === keepId);
}

// ---------------------------------------------------------------------------
// Settle
// ---------------------------------------------------------------------------

export type ReportClosureOutcome =
  | { state: "absent" }
  | { state: "open" }
  | { state: "held"; purposes: ClosureHoldPurpose[] }
  | { state: "destroyed" };

/**
 * Re-evaluates a closed report: destroys it when nothing holds it any more,
 * otherwise reduces it to the stub its remaining purposes need. Safe to call
 * at any time, repeatedly and concurrently (the document is re-read and
 * written in one transaction; a report that is still open is left alone).
 */
export async function settleClosedReport(
  db: Firestore,
  reportId: string,
  options: { nowMs?: number } = {}
): Promise<ReportClosureOutcome> {
  if (!SAFE_ID.test(reportId)) return { state: "absent" };
  const nowMs = options.nowMs ?? Date.now();
  const reportRef = db.collection(REPORT_COLLECTION).doc(reportId);
  const before = await reportRef.get();
  if (!before.exists) return { state: "absent" };
  const beforeData = asRecord(before.data());
  if (!isClosedReportStatus(beforeData.status)) return { state: "open" };

  // The end condition of the case's investigation restriction is met by the
  // closure itself: finish the clearance here (idempotent in the store).
  const restrictionId = text(beforeData.investigationRestrictionId);
  if (SAFE_ID.test(restrictionId) && !isSet(beforeData.investigationRestrictionClearedAt)) {
    await clearInvestigationRestriction(db, restrictionId, { nowMs });
    await reportRef
      .update({ investigationRestrictionClearedAt: Timestamp.fromMillis(nowMs) })
      .catch((error: unknown) => {
        if ((error as { code?: unknown } | null)?.code !== 5) throw error;
      });
  }

  // A sign-in block that was never confirmed is not waited for once the
  // sanction it enforces no longer stands (lifted, ended, purged).
  const stale: Record<string, unknown> = {};
  const signInSteps = [
    ["authEnforcementRequired", "authEnforcedAt", text(beforeData.sanctionId) || text(beforeData.violationRecordId)],
    ["reporterAuthEnforcementRequired", "reporterAuthEnforcedAt", text(beforeData.reporterSanctionId)],
  ] as const;
  for (const [required, enforced, sanctionId] of signInSteps) {
    if (beforeData[required] !== true || isSet(beforeData[enforced])) continue;
    const sanction = SAFE_ID.test(sanctionId)
      ? await db.collection(SAFETY_SANCTION_COLLECTION).doc(sanctionId).get()
      : null;
    const endsAt: unknown = sanction?.get("endsAt");
    const stands = sanction?.exists === true && sanction.get("liftedAt") == null &&
      !(endsAt instanceof Timestamp && endsAt.toMillis() <= nowMs);
    if (!stands) stale[required] = false;
  }
  if (Object.keys(stale).length > 0) {
    await reportRef.update(stale).catch((error: unknown) => {
      if ((error as { code?: unknown } | null)?.code !== 5) throw error;
    });
  }

  const appealSides = await findPendingAppealSides(db, reportId, beforeData);
  const hideJobId = text(beforeData.hideJobId);
  const hideJobRef = SAFE_ID.test(hideJobId)
    ? db.collection(CONTENT_HIDE_JOB_COLLECTION).doc(hideJobId)
    : null;

  const outcome = await db.runTransaction(async (transaction): Promise<ReportClosureOutcome> => {
    const [current, hideJob] = await transaction.getAll(
      reportRef,
      ...(hideJobRef ? [hideJobRef] : [])
    );
    if (!current.exists) return { state: "absent" };
    const data = asRecord(current.data());
    if (!isClosedReportStatus(data.status)) return { state: "open" };
    const plan = planClosedReport(data, {
      // A job that is gone cannot be waited for.
      hideJobFinished: hideJobRef ? !hideJob?.exists || hideJob.get("status") === "done" : null,
      appealSides,
      nowMs,
    });
    if (plan.action === "delete") {
      transaction.delete(reportRef);
      return { state: "destroyed" };
    }
    const heldPurposes: unknown = asRecord(data.closureHold).purposes;
    const unchanged =
      Array.isArray(heldPurposes) &&
      heldPurposes.length === plan.purposes.length &&
      plan.purposes.every((purpose, index) => heldPurposes[index] === purpose);
    // Nothing to minimise further: leave the document (and its write time) alone.
    if (!unchanged) applyClosedReportPlan(transaction, reportRef, plan);
    return { state: "held", purposes: plan.purposes };
  });

  if (outcome.state === "destroyed") {
    await purgeReportReferences(db, reportId, { nowMs });
  } else if (outcome.state === "held") {
    await deleteAlertsOfHeldReport(db, reportId);
    if (!outcome.purposes.includes("legal_hold") && !outcome.purposes.includes("follow_up_pending")) {
      // The investigation is over: the identity is not retained for it.
      await releaseCaseFromIdentities(db, reportId, { nowMs });
    }
  }
  logger.info("report closure settled", {
    state: outcome.state,
    ...(outcome.state === "held" ? { purposes: outcome.purposes } : {}),
  });
  return outcome;
}

/** `settleClosedReport` for a request path: a failure is logged, never thrown (the daily run repeats it). */
export async function settleClosedReportSafely(
  db: Firestore,
  reportId: string
): Promise<ReportClosureOutcome | null> {
  try {
    return await settleClosedReport(db, reportId);
  } catch (error) {
    logger.warn("report closure: not settled in the request (the daily retention run repeats it)", {
      errorType: error instanceof Error ? error.name : typeof error,
    });
    return null;
  }
}

/** After a reference cleanup step that follows a deletion inside a caller's transaction. */
export async function purgeReportReferencesSafely(db: Firestore, reportId: string): Promise<void> {
  try {
    await purgeReportReferences(db, reportId);
  } catch (error) {
    logger.warn("report closure: references not purged in the request (the daily retention run repeats it)", {
      errorType: error instanceof Error ? error.name : typeof error,
    });
  }
}

// ---------------------------------------------------------------------------
// Closing a report without a decision about the account (dismiss / close)
// ---------------------------------------------------------------------------

export type CloseWithoutSanctionInput = {
  reportId: string;
  decision: "dismiss" | "close";
  /** dismiss: finding code; close: closure code. Validated by the caller. */
  code: string;
  /** Operator free text: written to the audit record of a kept stub only. */
  reason: string;
  actorId: string;
  /** Console queue label for the audit record. */
  reportKind: string;
};

export type CloseWithoutSanctionResult = {
  /** "already_closed": closed by another request, or destroyed since. */
  outcome: "closed" | "not_found" | "already_closed" | "sanction_recorded";
  plan: ClosedReportPlan["action"] | null;
  purposes: ClosureHoldPurpose[];
  restrictedCase: boolean;
};

/**
 * Dismisses / closes an open report: the decision and the fate of the
 * material commit together. Shared by `decideCommunityReport` and the legacy
 * report clean-up script, so both close through the same path.
 *
 * Refused while a closing sanction of this report stands (a crash between its
 * confirmation and the report update is finished by repeating that decision).
 */
export async function closeReportWithoutSanction(
  db: Firestore,
  input: CloseWithoutSanctionInput,
  options: { nowMs?: number } = {}
): Promise<CloseWithoutSanctionResult> {
  const nowMs = options.nowMs ?? Date.now();
  const reportRef = db.collection(REPORT_COLLECTION).doc(input.reportId);
  const before = await reportRef.get();
  const none = (outcome: CloseWithoutSanctionResult["outcome"]): CloseWithoutSanctionResult => ({
    outcome, plan: null, purposes: [], restrictedCase: false,
  });
  if (!before.exists) return none("not_found");
  const beforeData = asRecord(before.data());
  const createdAtMs = beforeData.createdAt instanceof Timestamp ? beforeData.createdAt.toMillis() : null;
  const sanctionRef = db
    .collection(SAFETY_SANCTION_COLLECTION)
    .doc(reportDecisionId("rs", input.reportId, createdAtMs));
  const appealSides = await findPendingAppealSides(db, input.reportId, beforeData);
  const auditRef = db.collection(MODERATION_AUDIT_COLLECTION).doc();

  const result = await db.runTransaction(async (transaction): Promise<CloseWithoutSanctionResult> => {
    const [current, sanction] = await transaction.getAll(reportRef, sanctionRef);
    if (!current.exists || isClosedReportStatus(current.get("status"))) return none("already_closed");
    if (!OPEN_STATUSES.has(text(current.get("status")))) return none("already_closed");
    if (sanction.exists && sanction.get("liftedAt") == null) return none("sanction_recorded");
    const data = asRecord(current.data());
    const at = Timestamp.fromMillis(nowMs);
    const reviewReporter =
      input.decision === "dismiss" &&
      (REPORTER_REVIEW_FINDINGS as readonly string[]).includes(input.code);
    const closingFields: Record<string, unknown> =
      input.decision === "dismiss"
        ? {
            status: "dismissed", dismissalFinding: input.code, dismissedAt: at,
            // The explicit follow-up about the reporter (M4): open until an
            // operator decides a reporter sanction or records "no sanction".
            ...(reviewReporter ? { reporterReview: { status: "open", openedAt: at } } : {}),
          }
        : { status: "closed", closureCode: input.code, closedAt: at };
    const plan = planClosedReport(
      { ...data, ...closingFields },
      { hideJobFinished: null, appealSides, nowMs }
    );
    applyClosedReportPlan(transaction, reportRef, plan, {
      ...closingFields,
      // Whole under a legal hold: the operator and the text stay with the evidence.
      ...(input.decision === "dismiss"
        ? { dismissalReason: input.reason, dismissedBy: input.actorId }
        : { closureReason: input.reason, closedBy: input.actorId }),
      updatedAt: at,
    });
    if (plan.action !== "delete") {
      // The operator's words about a case that is still held; the record is
      // destroyed with the stub.
      transaction.create(auditRef, {
        type: input.decision === "dismiss" ? "report_dismissed" : "report_closed",
        reportId: input.reportId, reportKind: input.reportKind,
        dataPartition: text(data.dataPartition) || "production",
        reason: input.reason,
        ...(input.decision === "dismiss" ? { finding: input.code } : { closureCode: input.code }),
        actorId: input.actorId, createdAt: at,
      });
    }
    return {
      outcome: "closed",
      plan: plan.action,
      purposes: plan.action === "delete" ? [] : plan.purposes,
      restrictedCase: SAFE_ID.test(text(data.investigationRestrictionId)),
    };
  });
  return result;
}
