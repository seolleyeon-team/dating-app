/**
 * Safety retention / purge engine (09 §2.3) — a stage of the daily
 * accountDeletionRetentionPurge schedule. Not a Firestore TTL: an identity
 * carries several obligations and each one ends on its own.
 *
 * Paged by document id, time-budgeted and checkpointed with the RES-07
 * pattern (`shared/scanCheckpoint.ts`): an interrupted run resumes behind its
 * cursor, a failed document is retried first in the next run and never holds
 * the cursor back. Every step is idempotent, so two overlapping runs end in
 * the same state (review items have deterministic ids and are created inside
 * a transaction).
 *
 * Per identity
 *   - an ended timed suspension on the live account is normalised;
 *   - closed / missing reports leave `openCaseIds`;
 *   - a sanction whose retention ended is deleted (document + summary);
 *   - a permanent ban that reached `reviewRequiredAt`, and a legal hold that
 *     reached its review date, get ONE `safetyRetentionReviews` item; the ban
 *     is neither lifted nor silently extended;
 *   - a pending block carry-over is applied;
 *   - when NO obligation is left (and before deleting, the reports against
 *     every prior uid are checked once more), the identity is deleted with
 *     what depends on it: carry-over edges, appeals, review items.
 *   `legalHold` blocks every deletion above.
 *
 * Orphan sweeps (sanctions without an identity, appeals and review items
 * whose identity is gone) run as further checkpointed scans.
 *
 * Logs carry counts and stage labels only.
 */
import { createHash } from "crypto";
import {
  FieldPath,
  Timestamp,
  type DocumentReference,
  type Firestore,
} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";

import {
  readIdScanCheckpoint,
  writeIdScanCheckpoint,
} from "../shared/scanCheckpoint";
import { purgeSafetyAppealTickets, purgeSafetyAppealsOfIdentity } from "./appeals";
import { applyPendingBlockCarryover, purgeBlockCarryover } from "./blockCarryover";
import {
  SAFETY_APPEAL_COLLECTION,
  SAFETY_IDENTITY_COLLECTION,
  SAFETY_RETENTION_REVIEW_COLLECTION,
  SAFETY_SANCTION_COLLECTION,
  isSafetyIdentityDocId,
  toMillis,
} from "./identity";
import {
  confirmedViolationRetention,
  evaluateRetention,
  isRetentionEnded,
  isRetentionReviewDue,
  legalHoldRetention,
  sanctionRetention,
  validateReviewExtension,
} from "./retentionPolicy";
import {
  MODERATION_ALERT_COLLECTION,
  MODERATION_AUDIT_COLLECTION,
  REPORTER_REVIEW_ALERT_AFTER_MS,
  REPORT_COLLECTION,
  isClosedReportStatus,
  isReporterReviewOpen,
  purgeReportReferences,
  reporterReviewAlertId,
  settleClosedReport,
} from "./reportClosure";
import {
  findIdentityRefsByUid,
  findOpenReportIdsAgainst,
  identityRetention,
  isOpenReportData,
  parseIdentityState,
  retentionFields,
  serializeIdentityState,
  syncUserRestrictionInTransaction,
  type IdentityState,
  type SanctionSummary,
} from "./store";

export const SAFETY_RETENTION_CHECKPOINTS = {
  identities: "safetyRetentionIdentities",
  sanctions: "safetyRetentionSanctions",
  appeals: "safetyRetentionAppeals",
  reviews: "safetyRetentionReviews",
  hideJobs: "safetyRetentionContentHideJobs",
  reports: "safetyRetentionReports",
  moderationAlerts: "safetyRetentionModerationAlerts",
  moderationAudits: "safetyRetentionModerationAudits",
} as const;

/** The audit records that belong to one sanction record and go with it. */
function sanctionAuditRefs(db: Firestore, sanctionId: string): DocumentReference[] {
  const audits = db.collection(MODERATION_AUDIT_COLLECTION);
  return [audits.doc(sanctionId), audits.doc(`lift_${sanctionId}`.slice(0, 128))];
}

/**
 * `moderation_content_hide_jobs` (communityContentHideJob.ts; the name is
 * repeated here so this module does not import the moderation code).
 */
export const RETAINED_CONTENT_HIDE_JOB_COLLECTION = "moderation_content_hide_jobs";

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DEFAULT_PAGE = 100;
const DEFAULT_BUDGET_MS = 120_000;

export type SafetyRetentionOptions = {
  nowMs?: number;
  pageSize?: number;
  /** Wall-clock budget of the whole run. */
  budgetMs?: number;
  /** Injected for tests; the wall clock that enforces `budgetMs`. */
  clock?: () => number;
};

export type ScanSummary = {
  scanned: number;
  failed: number;
  /** true when the scan reached the end of the collection in this run. */
  passComplete: boolean;
};

async function scanCollection(
  db: Firestore,
  collection: string,
  checkpointName: string,
  handle: (ref: DocumentReference) => Promise<void>,
  limits: { pageSize: number; deadlineMs: number; clock: () => number }
): Promise<ScanSummary> {
  const checkpoint = await readIdScanCheckpoint(db, checkpointName);
  const failedIds: string[] = [];
  let scanned = 0;
  const run = async (ref: DocumentReference) => {
    scanned += 1;
    try {
      await handle(ref);
    } catch (error) {
      failedIds.push(ref.id);
      logger.error("safety retention: a document failed and will be retried", {
        collection,
        errorType: error instanceof Error ? error.name : typeof error,
      });
    }
  };
  for (const id of checkpoint.retryIds) {
    if (limits.clock() >= limits.deadlineMs) {
      failedIds.push(id);
      continue;
    }
    await run(db.collection(collection).doc(id));
  }
  let cursor = checkpoint.cursor;
  let passComplete = false;
  while (limits.clock() < limits.deadlineMs) {
    let query = db.collection(collection).orderBy(FieldPath.documentId()).limit(limits.pageSize);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    for (const doc of page.docs) {
      await run(doc.ref);
      cursor = doc.id;
      if (limits.clock() >= limits.deadlineMs) break;
    }
    if (page.size < limits.pageSize && limits.clock() < limits.deadlineMs) {
      passComplete = true;
      cursor = null;
      break;
    }
  }
  await writeIdScanCheckpoint(
    db,
    checkpointName,
    { cursor, retryIds: failedIds },
    { scanned, failed: failedIds.length, passComplete }
  );
  return { scanned, failed: failedIds.length, passComplete };
}

/** Deterministic: one review item per (ban, review date). */
export function permanentBanReviewId(sanctionId: string, reviewAtMs: number): string {
  const digest = createHash("sha256").update(sanctionId, "utf8").digest("hex").slice(0, 32);
  return `pb_${digest}_${reviewAtMs}`;
}

export function legalHoldReviewId(identityId: string, reviewAtMs: number): string {
  return `lh_${identityId}_${reviewAtMs}`;
}

function reviewDocument(params: {
  kind: "permanent_ban_review" | "legal_hold_review";
  identityId: string;
  sanctionId: string | null;
  partition: string;
  reviewRequiredAtMs: number;
  nowMs: number;
}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: params.kind,
    identityId: params.identityId,
    sanctionId: params.sanctionId,
    dataPartition: params.partition,
    status: "open",
    reviewRequiredAt: Timestamp.fromMillis(params.reviewRequiredAtMs),
    decision: null,
    decidedAt: null,
    createdAt: Timestamp.fromMillis(params.nowMs),
    updatedAt: Timestamp.fromMillis(params.nowMs),
  };
}

type IdentityCounters = {
  identitiesDeleted: number;
  sanctionsDeleted: number;
  casesReleased: number;
  reviewsCreated: number;
  suspensionsNormalised: number;
  carryoversApplied: number;
  heldByLegalHold: number;
  keptForOpenCase: number;
};

function sanctionIsDue(summary: SanctionSummary, nowMs: number): boolean {
  return isRetentionEnded(sanctionRetention(summary), nowMs);
}

/** One identity; every write happens in a transaction that re-reads it. */
async function handleIdentity(
  db: Firestore,
  ref: DocumentReference,
  nowMs: number,
  counters: IdentityCounters,
  /** true for the second pass, after the dependents of this identity went. */
  dependentsPurged = false
): Promise<void> {
  const first = await ref.get();
  if (!first.exists) return;
  const before = parseIdentityState((first.data() ?? {}) as Record<string, unknown>, nowMs);

  if (before.blockCarryoverPendingUid) {
    const applied = await applyPendingBlockCarryover(db, ref, { nowMs });
    counters.carryoversApplied += applied.applied;
  }

  // Would the identity be due once ended sanctions and closed cases are
  // gone? Then check the reports against every uid it knows once more (a
  // report accepted between the deletion's own check and now).
  const preview: IdentityState = {
    ...before,
    sanctions: Object.fromEntries(
      Object.entries(before.sanctions).filter(([, summary]) => !sanctionIsDue(summary, nowMs))
    ),
  };
  const lateCaseIds: string[] = [];
  let lateCaseTruncated = false;
  if (!before.legalHold && identityRetention({ ...preview, openCaseIds: [] }, nowMs) === null) {
    for (const uid of before.priorUids) {
      const open = await findOpenReportIdsAgainst(db, uid);
      lateCaseIds.push(...open.ids);
      lateCaseTruncated = lateCaseTruncated || open.truncated;
    }
  }

  const outcome = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) return "gone" as const;
    const state = parseIdentityState((snapshot.data() ?? {}) as Record<string, unknown>, nowMs);
    const local = {
      sanctionsDeleted: 0,
      casesReleased: 0,
      reviewsCreated: 0,
      suspensionsNormalised: 0,
    };

    // ---- reads ---------------------------------------------------------
    const caseIds = [...new Set([...state.openCaseIds, ...lateCaseIds])].filter((id) =>
      SAFE_ID.test(id)
    );
    const reviewTargets: Array<{ ref: DocumentReference; data: Record<string, unknown>; sanctionId: string | null }> = [];
    for (const [sanctionId, summary] of Object.entries(state.sanctions)) {
      if (summary.kind !== "permanent_ban" || summary.liftedAtMs !== null) continue;
      const retention = evaluateRetention(sanctionRetention(summary), nowMs);
      if (!isRetentionReviewDue(retention, nowMs) || retention.reviewRequiredAtMs === null) continue;
      reviewTargets.push({
        ref: db
          .collection(SAFETY_RETENTION_REVIEW_COLLECTION)
          .doc(permanentBanReviewId(sanctionId, retention.reviewRequiredAtMs)),
        data: reviewDocument({
          kind: "permanent_ban_review",
          identityId: ref.id,
          sanctionId,
          partition: state.partition,
          reviewRequiredAtMs: retention.reviewRequiredAtMs,
          nowMs,
        }),
        sanctionId,
      });
    }
    if (state.legalHold && isRetentionReviewDue(legalHoldRetention(state.legalHold), nowMs)) {
      reviewTargets.push({
        ref: db
          .collection(SAFETY_RETENTION_REVIEW_COLLECTION)
          .doc(legalHoldReviewId(ref.id, state.legalHold.reviewAtMs)),
        data: reviewDocument({
          kind: "legal_hold_review",
          identityId: ref.id,
          sanctionId: null,
          partition: state.partition,
          reviewRequiredAtMs: state.legalHold.reviewAtMs,
          nowMs,
        }),
        sanctionId: null,
      });
    }
    const userRef = state.currentUid ? db.collection("users").doc(state.currentUid) : null;
    const refs = [
      ...caseIds.map((id) => db.collection("reports").doc(id)),
      ...reviewTargets.map((target) => target.ref),
      ...(userRef ? [userRef] : []),
    ];
    const snapshots = refs.length > 0 ? await transaction.getAll(...refs) : [];
    const caseSnapshots = snapshots.slice(0, caseIds.length);
    const reviewSnapshots = snapshots.slice(caseIds.length, caseIds.length + reviewTargets.length);
    const userSnapshot = userRef ? snapshots[snapshots.length - 1] : null;

    // ---- open cases ----------------------------------------------------
    const stillOpen = caseIds.filter((_, index) =>
      isOpenReportData(caseSnapshots[index].data() as Record<string, unknown> | undefined)
    );
    local.casesReleased = state.openCaseIds.filter((id) => !stillOpen.includes(id)).length;
    state.openCaseIds = stillOpen;
    if (stillOpen.length === 0) state.openCaseSinceMs = null;
    else if (state.openCaseSinceMs === null) state.openCaseSinceMs = nowMs;

    // ---- sanctions -----------------------------------------------------
    if (!state.legalHold) {
      for (const [sanctionId, summary] of Object.entries(state.sanctions)) {
        if (!sanctionIsDue(summary, nowMs)) continue;
        delete state.sanctions[sanctionId];
        transaction.delete(db.collection(SAFETY_SANCTION_COLLECTION).doc(sanctionId));
        // The sanction's audit record (operator, reason, the sanctioned uid)
        // is part of the sanction record: it does not outlive it.
        for (const auditRef of sanctionAuditRefs(db, sanctionId)) transaction.delete(auditRef);
        local.sanctionsDeleted += 1;
      }
    }

    // ---- reviews -------------------------------------------------------
    reviewTargets.forEach((target, index) => {
      if (target.sanctionId && state.sanctions[target.sanctionId]) {
        state.sanctions[target.sanctionId].reviewStatus = "pending";
        transaction.set(
          db.collection(SAFETY_SANCTION_COLLECTION).doc(target.sanctionId),
          {
            ...retentionFields(
              evaluateRetention(sanctionRetention(state.sanctions[target.sanctionId]), nowMs)
            ),
            updatedAt: Timestamp.fromMillis(nowMs),
          },
          { merge: true }
        );
      }
      if (reviewSnapshots[index].exists) return;
      transaction.create(target.ref, target.data);
      local.reviewsCreated += 1;
    });

    // ---- live account --------------------------------------------------
    if (userRef && userSnapshot?.exists) {
      const synced = syncUserRestrictionInTransaction(
        transaction,
        userRef,
        (userSnapshot.data() ?? {}) as Record<string, unknown>,
        state.sanctions,
        nowMs
      );
      if (synced === "restored") local.suspensionsNormalised += 1;
    } else if (userRef && userSnapshot && !userSnapshot.exists) {
      // The account is gone without a recorded withdrawal (an operator-side
      // deletion): the uid stays resolvable as a prior uid.
      if (!state.priorUids.includes(userRef.id)) state.priorUids.push(userRef.id);
      state.currentUid = null;
    }

    const retention = identityRetention(state, nowMs);
    if (retention === null && !lateCaseTruncated) {
      // The identity goes only after what depends on it went (second pass).
      if (!dependentsPurged) {
        transaction.set(ref, serializeIdentityState(state, nowMs));
        return { purgeDependents: true as const, ...local };
      }
      transaction.delete(ref);
      return { purgeDependents: false as const, deleted: true, held: false, keptForCase: false, ...local };
    }
    transaction.set(ref, serializeIdentityState(state, nowMs));
    return {
      purgeDependents: false as const,
      deleted: false,
      held: state.legalHold !== null,
      keptForCase: stillOpen.length > 0 || lateCaseTruncated,
      ...local,
    };
  });

  if (outcome === "gone") return;
  counters.sanctionsDeleted += outcome.sanctionsDeleted;
  counters.casesReleased += outcome.casesReleased;
  counters.reviewsCreated += outcome.reviewsCreated;
  counters.suspensionsNormalised += outcome.suspensionsNormalised;
  if (outcome.purgeDependents) {
    const edges = await purgeBlockCarryover(db, ref.id);
    await purgeSafetyAppealsOfIdentity(db, ref.id);
    await purgeReviewsOfIdentity(db, ref.id);
    // Left for the next run (the document is retried first).
    if (!edges.complete) throw new Error("safety_retention_dependents_incomplete");
    await handleIdentity(db, ref, nowMs, counters, true);
    return;
  }
  if (outcome.deleted) counters.identitiesDeleted += 1;
  else {
    if (outcome.held) counters.heldByLegalHold += 1;
    if (outcome.keptForCase) counters.keptForOpenCase += 1;
  }
}

async function purgeReviewsOfIdentity(db: Firestore, identityId: string): Promise<number> {
  const found = await db
    .collection(SAFETY_RETENTION_REVIEW_COLLECTION)
    .where("identityId", "==", identityId)
    .limit(200)
    .get();
  if (found.empty) return 0;
  const batch = db.batch();
  for (const doc of found.docs) batch.delete(doc.ref);
  await batch.commit();
  return found.size;
}

async function identityExists(db: Firestore, identityId: unknown): Promise<boolean> {
  if (!isSafetyIdentityDocId(identityId)) return false;
  return (await db.collection(SAFETY_IDENTITY_COLLECTION).doc(identityId).get()).exists;
}

export type SafetyRetentionSummary = IdentityCounters & {
  identities: ScanSummary;
  sanctions: ScanSummary;
  appeals: ScanSummary;
  reviews: ScanSummary;
  orphanSanctionsDeleted: number;
  orphanAppealsDeleted: number;
  orphanReviewsDeleted: number;
  hideJobs: ScanSummary;
  hideJobsDeleted: number;
  appealTicketsDeleted: number;
  /** Report closure (safety/reportClosure.ts). */
  reports: ScanSummary;
  closedReportsDestroyed: number;
  closedReportsHeld: number;
  reporterReviewAlerts: number;
  moderationAlerts: ScanSummary;
  moderationAudits: ScanSummary;
  /** Reports that were already gone and whose leftover references were removed. */
  orphanReportReferencesPurged: number;
};

export async function runSafetyRetention(
  db: Firestore,
  options: SafetyRetentionOptions = {}
): Promise<SafetyRetentionSummary> {
  const nowMs = options.nowMs ?? Date.now();
  const clock = options.clock ?? Date.now;
  const limits = {
    pageSize: Math.min(Math.max(options.pageSize ?? DEFAULT_PAGE, 1), 300),
    deadlineMs: clock() + Math.max(options.budgetMs ?? DEFAULT_BUDGET_MS, 1),
    clock,
  };
  const counters: IdentityCounters = {
    identitiesDeleted: 0,
    sanctionsDeleted: 0,
    casesReleased: 0,
    reviewsCreated: 0,
    suspensionsNormalised: 0,
    carryoversApplied: 0,
    heldByLegalHold: 0,
    keptForOpenCase: 0,
  };
  const identities = await scanCollection(
    db,
    SAFETY_IDENTITY_COLLECTION,
    SAFETY_RETENTION_CHECKPOINTS.identities,
    (ref) => handleIdentity(db, ref, nowMs, counters),
    limits
  );

  // ---- report closure ----------------------------------------------------
  // A closed report is destroyed with its material unless a purpose holds it
  // (legal hold, unfinished follow-up, open reporter review, pending appeal);
  // the request that closed it normally did this already. Here: every closed
  // report that still exists is re-evaluated (a hold ended, a request died),
  // and references to a report that is gone are removed (a cleanup that did
  // not finish). An OPEN report is not touched, whatever its age and whether
  // or not its target has withdrawn: it keeps the target's identity as an
  // open case until an operator closes it.
  const goneChecked = new Map<string, boolean>();
  let orphanReportReferencesPurged = 0;
  const purgeIfReportGone = async (reportId: string): Promise<boolean> => {
    const known = goneChecked.get(reportId);
    if (known !== undefined) return known;
    const gone = !(await db.collection(REPORT_COLLECTION).doc(reportId).get()).exists;
    goneChecked.set(reportId, gone);
    if (gone) {
      await purgeReportReferences(db, reportId, { nowMs });
      orphanReportReferencesPurged += 1;
    }
    return gone;
  };
  let closedReportsDestroyed = 0;
  let closedReportsHeld = 0;
  let reporterReviewAlerts = 0;
  const reports = await scanCollection(
    db,
    REPORT_COLLECTION,
    SAFETY_RETENTION_CHECKPOINTS.reports,
    async (ref) => {
      const snapshot = await ref.get();
      if (!snapshot.exists) return;
      const data = (snapshot.data() ?? {}) as Record<string, unknown>;
      if (!isClosedReportStatus(data.status)) return;
      const outcome = await settleClosedReport(db, ref.id, { nowMs });
      if (outcome.state === "destroyed") {
        closedReportsDestroyed += 1;
        goneChecked.set(ref.id, true);
        return;
      }
      if (outcome.state !== "held") return;
      closedReportsHeld += 1;
      // The follow-up about the reporter has no automatic end (no period is
      // decided): an operator is reminded once when it is open past the SLA.
      const openedAtMs = toMillis((data.reporterReview as { openedAt?: unknown } | undefined)?.openedAt);
      if (
        isReporterReviewOpen(data) && openedAtMs !== null &&
        nowMs - openedAtMs >= REPORTER_REVIEW_ALERT_AFTER_MS
      ) {
        try {
          await db.collection(MODERATION_ALERT_COLLECTION).doc(reporterReviewAlertId(ref.id)).create({
            reportId: ref.id, level: "reporter_review",
            // Same split as the console (communityModeration.moderationQueueOf):
            // an account report carries a `source` too ("profile", "chat").
            queue: [data.contentType, data.source].some((v) => typeof v === "string" && v.trim().startsWith("bamboo")) ||
              data.reportKind === "community" ? "bamboo" : "account",
            dataPartition: data.dataPartition === "play_review" ? "play_review" : "production",
            createdAt: Timestamp.fromMillis(nowMs), unread: true,
          });
          reporterReviewAlerts += 1;
        } catch (error) {
          if ((error as { code?: unknown } | null)?.code !== 6) throw error;
        }
      }
    },
    limits
  );
  const referenceScan = (collection: string, checkpoint: string) => scanCollection(
    db, collection, checkpoint,
    async (ref) => {
      const reportId: unknown = (await ref.get()).get("reportId");
      if (typeof reportId === "string" && SAFE_ID.test(reportId)) await purgeIfReportGone(reportId);
    },
    limits
  );
  const moderationAlerts = await referenceScan(MODERATION_ALERT_COLLECTION, SAFETY_RETENTION_CHECKPOINTS.moderationAlerts);
  const moderationAudits = await referenceScan(MODERATION_AUDIT_COLLECTION, SAFETY_RETENTION_CHECKPOINTS.moderationAudits);

  // Sanctions that no identity owns: an account without a verified mailbox,
  // or an identity that is gone. Their own retention decides.
  let orphanSanctionsDeleted = 0;
  const sanctions = await scanCollection(
    db,
    SAFETY_SANCTION_COLLECTION,
    SAFETY_RETENTION_CHECKPOINTS.sanctions,
    async (ref) => {
      const snapshot = await ref.get();
      if (!snapshot.exists) return;
      const data = (snapshot.data() ?? {}) as Record<string, unknown>;
      if (data.legalHold === true) return;
      // A pointer to a report that was destroyed (its cleanup did not finish).
      const sourceReportId = data.sourceReportId;
      if (typeof sourceReportId === "string" && SAFE_ID.test(sourceReportId)) await purgeIfReportGone(sourceReportId);
      if (await identityExists(db, data.identityId)) return;
      const expiresAtMs = toMillis(data.expiresAt);
      if (expiresAtMs === null || nowMs < expiresAtMs) return;
      await ref.delete();
      const batch = db.batch();
      for (const auditRef of sanctionAuditRefs(db, ref.id)) batch.delete(auditRef);
      await batch.commit();
      orphanSanctionsDeleted += 1;
    },
    limits
  );

  let orphanAppealsDeleted = 0;
  const appeals = await scanCollection(
    db,
    SAFETY_APPEAL_COLLECTION,
    SAFETY_RETENTION_CHECKPOINTS.appeals,
    async (ref) => {
      const snapshot = await ref.get();
      if (!snapshot.exists) return;
      const data = (snapshot.data() ?? {}) as Record<string, unknown>;
      if (data.identityId != null) {
        if (await identityExists(db, data.identityId)) return;
      } else {
        const uid = typeof data.uid === "string" && SAFE_ID.test(data.uid) ? data.uid : null;
        if (uid && (await db.collection("users").doc(uid).get()).exists) return;
        // The account withdrew after it appealed: the appeal follows the
        // identity the withdrawal left (and goes with it), not the uid.
        const identityRef = uid ? (await findIdentityRefsByUid(db, uid))[0] : undefined;
        if (identityRef) {
          await ref.set(
            { identityId: identityRef.id, updatedAt: Timestamp.fromMillis(nowMs) },
            { merge: true }
          );
          return;
        }
      }
      await ref.delete();
      orphanAppealsDeleted += 1;
    },
    limits
  );

  let orphanReviewsDeleted = 0;
  const reviews = await scanCollection(
    db,
    SAFETY_RETENTION_REVIEW_COLLECTION,
    SAFETY_RETENTION_CHECKPOINTS.reviews,
    async (ref) => {
      const snapshot = await ref.get();
      if (!snapshot.exists) return;
      if (await identityExists(db, snapshot.get("identityId"))) return;
      await ref.delete();
      orphanReviewsDeleted += 1;
    },
    limits
  );

  // Content-hide jobs: the enforcement record of a confirmed sanction (the
  // author's uid on the job, the hidden documents' paths in `items`).
  //   - a job that follows a sanction record lives exactly as long as
  //     `safetySanctions/{sanctionId}` (1 year after a suspension ends, the
  //     3-year review of a permanent ban, at once for an overturned one);
  //   - a job from before the safety store has no such record: the
  //     confirmed-violation period (1 year) from its creation;
  //   - an unfinished job is left to the moderation schedule; a legal hold
  //     on the job keeps it.
  // The job is deleted with its `items` subcollection.
  let hideJobsDeleted = 0;
  const hideJobs = await scanCollection(
    db,
    RETAINED_CONTENT_HIDE_JOB_COLLECTION,
    SAFETY_RETENTION_CHECKPOINTS.hideJobs,
    async (ref) => {
      const snapshot = await ref.get();
      if (!snapshot.exists) return;
      const data = (snapshot.data() ?? {}) as Record<string, unknown>;
      const jobReportId = data.reportId;
      if (typeof jobReportId === "string" && SAFE_ID.test(jobReportId)) await purgeIfReportGone(jobReportId);
      if (data.legalHold === true || data.status !== "done") return;
      // FND-MOD-4: the content of an overturned sanction waits for an
      // operator decision (restore / keep hidden); the record is needed for it.
      if (data.contentReview === "pending" || data.contentReview === "restoring") return;
      const sanctionId =
        typeof data.sanctionId === "string" && SAFE_ID.test(data.sanctionId)
          ? data.sanctionId
          : null;
      if (
        sanctionId &&
        (await db.collection(SAFETY_SANCTION_COLLECTION).doc(sanctionId).get()).exists
      ) {
        return;
      }
      if (data.retentionFollowsSanction !== true) {
        const createdAtMs = toMillis(data.createdAt);
        if (
          createdAtMs === null ||
          !isRetentionEnded(confirmedViolationRetention(createdAtMs), nowMs)
        ) {
          return;
        }
      }
      await db.recursiveDelete(ref);
      // The decisions about this record go with it.
      const batch = db.batch();
      for (const kind of ["restore", "keep"]) {
        batch.delete(db.collection(MODERATION_AUDIT_COLLECTION).doc(`hc_${kind}_${ref.id}`.slice(0, 128)));
      }
      await batch.commit();
      hideJobsDeleted += 1;
    },
    limits
  );

  // Used / expired appeal tickets (30-minute, single-use).
  const appealTicketsDeleted = await purgeSafetyAppealTickets(db, { nowMs });

  const summary: SafetyRetentionSummary = {
    ...counters,
    identities,
    sanctions,
    appeals,
    reviews,
    orphanSanctionsDeleted,
    orphanAppealsDeleted,
    orphanReviewsDeleted,
    hideJobs,
    hideJobsDeleted,
    appealTicketsDeleted,
    reports,
    closedReportsDestroyed,
    closedReportsHeld,
    reporterReviewAlerts,
    moderationAlerts,
    moderationAudits,
    orphanReportReferencesPurged,
  };
  logger.info("safety retention run", summary);
  return summary;
}

// ---------------------------------------------------------------------------
// Operator review (store functions for the moderation module)
// ---------------------------------------------------------------------------

export type RetentionReviewDecision =
  | { action: "extend"; reasonCode: string; newReviewAtMs: number }
  | { action: "end"; reasonCode: string };

export type RetentionReviewResult = {
  /** false = unknown review or already decided (idempotent). */
  decided: boolean;
  action: "extend" | "end" | null;
};

const CODE = /^[a-z0-9_]{1,40}$/;

/**
 * Decides a retention review item.
 *
 *   extend  the guard (or the hold) stays; a reason code and a NEW review
 *           date are required (later than now, at most one review period
 *           away) — never an open-ended extension.
 *   end     retention ends: the permanent-ban guard expires now (the mailbox
 *           can register again; the next purge run deletes the record), or
 *           the legal hold is released (the other obligations decide).
 *
 * The operator's free-text reasoning belongs in moderation_audit_logs.
 */
export async function decideRetentionReview(
  db: Firestore,
  params: { reviewId: string; operatorId: string; decision: RetentionReviewDecision },
  options: { nowMs?: number } = {}
): Promise<RetentionReviewResult> {
  const nowMs = options.nowMs ?? Date.now();
  const { decision } = params;
  if (!SAFE_ID.test(params.reviewId) || !SAFE_ID.test(params.operatorId)) {
    throw new Error("retention_review_argument_invalid");
  }
  if (!CODE.test(decision.reasonCode)) throw new Error("retention_review_reason_code_invalid");
  const newReviewAtMs =
    decision.action === "extend"
      ? validateReviewExtension({ nowMs, newReviewAtMs: decision.newReviewAtMs })
      : null;
  const reviewRef = db.collection(SAFETY_RETENTION_REVIEW_COLLECTION).doc(params.reviewId);
  const before = await reviewRef.get();
  if (!before.exists) return { decided: false, action: null };
  const identityId = before.get("identityId");
  if (!isSafetyIdentityDocId(identityId)) return { decided: false, action: null };
  const identityRef = db.collection(SAFETY_IDENTITY_COLLECTION).doc(identityId);
  const sanctionId = before.get("sanctionId");
  const sanctionRef =
    typeof sanctionId === "string" && SAFE_ID.test(sanctionId)
      ? db.collection(SAFETY_SANCTION_COLLECTION).doc(sanctionId)
      : null;
  return db.runTransaction(async (transaction) => {
    const [review, identity] = await transaction.getAll(reviewRef, identityRef);
    if (!review.exists || review.get("status") !== "open") {
      return { decided: false, action: null };
    }
    if (identity.exists) {
      const state = parseIdentityState((identity.data() ?? {}) as Record<string, unknown>, nowMs);
      if (review.get("kind") === "legal_hold_review") {
        if (state.legalHold) {
          state.legalHold =
            newReviewAtMs !== null ? { ...state.legalHold, reviewAtMs: newReviewAtMs } : null;
        }
      } else if (sanctionRef && state.sanctions[sanctionRef.id]) {
        const summary = state.sanctions[sanctionRef.id];
        if (newReviewAtMs !== null) {
          summary.reviewRequiredAtMs = newReviewAtMs;
          summary.reviewStatus = "extended";
        } else {
          summary.retentionEndedAtMs = nowMs;
          summary.reviewStatus = "ended";
        }
        transaction.set(
          sanctionRef,
          {
            reviewRequiredAt:
              summary.reviewRequiredAtMs === null
                ? null
                : Timestamp.fromMillis(summary.reviewRequiredAtMs),
            reviewStatus: summary.reviewStatus,
            retentionEndedAt:
              summary.retentionEndedAtMs === null
                ? null
                : Timestamp.fromMillis(summary.retentionEndedAtMs),
            ...retentionFields(evaluateRetention(sanctionRetention(summary), nowMs)),
            updatedAt: Timestamp.fromMillis(nowMs),
          },
          { merge: true }
        );
      }
      transaction.set(identityRef, serializeIdentityState(state, nowMs));
    }
    transaction.set(
      reviewRef,
      {
        status: decision.action === "extend" ? "extended" : "ended",
        decision: {
          action: decision.action,
          reasonCode: decision.reasonCode,
          newReviewAt: newReviewAtMs === null ? null : Timestamp.fromMillis(newReviewAtMs),
          operatorId: params.operatorId,
        },
        decidedAt: Timestamp.fromMillis(nowMs),
        updatedAt: Timestamp.fromMillis(nowMs),
      },
      { merge: true }
    );
    return { decided: true, action: decision.action };
  });
}

/** Open review items, paged by document id (operator queue). */
export async function listOpenRetentionReviews(
  db: Firestore,
  params: { limit?: number; startAfterId?: string | null } = {}
): Promise<Array<{ reviewId: string; kind: string; identityId: string; sanctionId: string | null; reviewRequiredAtMs: number | null }>> {
  const limit = Math.min(Math.max(params.limit ?? 50, 1), 100);
  let query = db
    .collection(SAFETY_RETENTION_REVIEW_COLLECTION)
    .where("status", "==", "open")
    .orderBy(FieldPath.documentId())
    .limit(limit);
  if (params.startAfterId) query = query.startAfter(params.startAfterId);
  const page = await query.get();
  return page.docs.map((doc) => ({
    reviewId: doc.id,
    kind: String(doc.get("kind") ?? ""),
    identityId: String(doc.get("identityId") ?? ""),
    sanctionId: typeof doc.get("sanctionId") === "string" ? (doc.get("sanctionId") as string) : null,
    reviewRequiredAtMs: toMillis(doc.get("reviewRequiredAt")),
  }));
}
