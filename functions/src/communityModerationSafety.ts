/**
 * Moderation console, second file (2026-12, MOD M4 / M5): the operator side
 * of the safety lifecycle store.
 *
 *   listCommunityReporterFindings    M4  a reporter's earlier findings
 *   liftCommunitySanction            M1  lift any sanction of the store by id
 *   listCommunityAppeals / getCommunityAppeal / decideCommunityAppeal      M5
 *   listCommunityRetentionReviews / decideCommunityRetentionReview         M5
 *   setCommunityLegalHold / clearCommunityLegalHold                        M5
 *
 * Same gate as communityModeration.ts (operations claim, admin/{uid}.active,
 * operator account not restricted), App Check enforced.
 *
 * Kept from the console's contracts:
 *   - operator free text only in `moderation_audit_logs` (the store documents
 *     carry codes);
 *   - the operator's uid only on server-only documents (audit record, report,
 *     retention review); a legal hold on an identity names a ROLE code;
 *   - no response carries an identity id or a list of prior uids. A hold is
 *     addressed by the report or appeal it concerns, the identity is resolved
 *     on the server;
 *   - every step that cannot share a transaction is idempotent and can be
 *     repeated by calling the same decision again (Auth re-enable is tracked
 *     by `authEnablePending` on the decision's audit record).
 */
import type { Auth } from "firebase-admin/auth";
import { FieldValue, Timestamp, type DocumentReference, type Firestore } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { HttpsError, onCall } from "firebase-functions/v2/https";

import { withAppCheck } from "./appCheckPolicy";
import {
  REPORT_FINDING_CODES,
  UNSPECIFIED_REPORT_FINDING,
  caseHistoryView,
  moderationConsoleInternals,
  moderationQueueOf,
} from "./communityModeration";
import { classifyAccountState } from "./accountStatePolicy";
import {
  CONTENT_HIDE_ITEM_COLLECTION,
  CONTENT_HIDE_JOB_COLLECTION,
  CONTENT_KEEP_HIDDEN_BASIS_CODES,
  CONTENT_RESTORE_BASIS_CODES,
  contentHideJobId,
  contentHideRecordView,
  restoreCommunityContentHiddenByJob,
} from "./communityContentHideJob";
import { liftSanctionIdentityForUser } from "./sanctionIdentityRegistry";
import { settleClosedReport, settleClosedReportSafely } from "./safety/reportClosure";
import {
  decideSafetyAppeal,
  listSafetyAppeals,
  type SafetyAppealRecord,
  type SafetyAppealStatus,
} from "./safety/appeals";
import {
  SAFETY_APPEAL_COLLECTION,
  SAFETY_RETENTION_REVIEW_COLLECTION,
  SAFETY_SANCTION_COLLECTION,
  isSafetyIdentityDocId,
} from "./safety/identity";
import { decideRetentionReview, listOpenRetentionReviews } from "./safety/retentionEngine";
import {
  PERMANENT_BAN_REVIEW_YEARS,
  RetentionReviewError,
  addYearsMs,
  type SanctionLiftDisposition,
} from "./safety/retentionPolicy";
import {
  clearIdentityLegalHold,
  liftSafetySanction,
  listIdentityCaseHistory,
  resolveSafetyIdentityForUid,
  setIdentityLegalHold,
} from "./safety/store";

const {
  requireOperations, record, text, requestData, safeUid, partition, scope, timestampMs,
  AUDIT_COLLECTION, MAX_ACTION_REASON_LENGTH,
} = moderationConsoleInternals;

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const REPORTER_HISTORY_LIMIT = 200;

/** Why a legal hold is set (09 §2.3 `serious_incident_evidence`). */
export const LEGAL_HOLD_BASIS_CODES = [
  "serious_incident_evidence", "law_enforcement_request", "litigation_hold", "regulatory_inquiry",
] as const;
/** The role that answers for a hold. A role code — never an operator uid. */
export const LEGAL_HOLD_OWNER_ROLES = ["safety_lead", "privacy_officer", "legal_counsel"] as const;
/** Reason codes of a retention review decision. */
export const RETENTION_REVIEW_EXTEND_CODES = ["continued_risk", "legal_obligation", "pending_proceeding"] as const;
export const RETENTION_REVIEW_END_CODES = ["no_longer_necessary", "appeal_upheld", "retention_purpose_ended"] as const;

type Dependencies = { firestore: Firestore; auth: Auth };

function oneOf<T extends string>(list: readonly T[], value: unknown): T | null {
  return (list as readonly unknown[]).includes(value) ? value as T : null;
}

function requiredReason(value: unknown): string {
  const reason = text(value, MAX_ACTION_REASON_LENGTH);
  if (!reason) throw new HttpsError("invalid-argument", "처리 사유를 입력해주세요.");
  return reason;
}

function appealView(appeal: SafetyAppealRecord) {
  return {
    appealId: appeal.appealId,
    // The account the appeal concerns, if it was filed for one.
    uid: appeal.uid,
    proof: appeal.proof,
    dataPartition: appeal.dataPartition,
    subjectKind: appeal.subjectKind,
    sanctionIds: appeal.sanctionIds,
    text: appeal.text,
    status: appeal.status,
    createdAt: appeal.createdAtMs,
    decidedAt: appeal.decidedAtMs,
    identityBound: appeal.identityId !== null,
  };
}

export function createCommunitySafetyConsoleCallables(deps: Dependencies) {
  const { firestore, auth } = deps;
  const audits = () => firestore.collection(AUDIT_COLLECTION);
  const reports = () => firestore.collection("reports");

  /**
   * Re-enables Firebase Auth for accounts a lift restored. The uids are
   * written to the decision's audit record first and removed when every one
   * succeeded, so a repeated call finishes an interrupted step even though
   * the lift itself (idempotent) no longer reports them.
   */
  const finishAuthEnable = async (auditRef: DocumentReference, uids: string[]): Promise<boolean> => {
    if (uids.length > 0) {
      await auditRef.set({ authEnablePending: FieldValue.arrayUnion(...uids) }, { merge: true });
    }
    const stored = (await auditRef.get()).get("authEnablePending");
    const pending = Array.isArray(stored)
      ? stored.filter((uid): uid is string => typeof uid === "string" && SAFE_ID.test(uid))
      : [];
    if (pending.length === 0) return false;
    try {
      for (const uid of pending) {
        try {
          await auth.updateUser(uid, { disabled: false });
        } catch (error) {
          // The Auth user is gone (the account withdrew): nothing to enable.
          if ((error as { code?: unknown } | null)?.code !== "auth/user-not-found") throw error;
        }
      }
    } catch (error) {
      logger.error("communityModeration.lift: sign-in was not re-enabled after the sanction was lifted", {
        error: String(error),
      });
      throw new HttpsError("unavailable", "제재는 해제됐지만 로그인 복구를 완료하지 못했어요. 같은 처리를 다시 시도해주세요.");
    }
    await auditRef.update({ authEnablePending: FieldValue.delete() });
    return true;
  };

  /**
   * FND-MOD-4 — lifting a sanction never un-hides content. When a sanction is
   * OVERTURNED (the decision was wrong) the content its decision hid has lost
   * its basis: the hide record is marked for an explicit operator decision
   * (`decideCommunityHiddenContent`: restore, or keep hidden on a basis of its
   * own). Clemency and an ended suspension leave the record alone. Returns the
   * records that now wait for that decision.
   */
  const openHiddenContentReview = async (sanctionIds: string[]): Promise<string[]> => {
    const pending: string[] = [];
    for (const sanctionId of sanctionIds.filter((id) => SAFE_ID.test(id))) {
      const jobRef = firestore.collection(CONTENT_HIDE_JOB_COLLECTION).doc(contentHideJobId(sanctionId));
      const opened = await firestore.runTransaction(async (transaction) => {
        const job = await transaction.get(jobRef);
        if (!job.exists || job.get("contentRestoredAt") != null) return false;
        const review = text(job.get("contentReview"), 20);
        if (review === "pending") return true;
        if (review) return false;
        transaction.update(jobRef, { contentReview: "pending", contentReviewOpenedAt: FieldValue.serverTimestamp() });
        return true;
      });
      if (opened) pending.push(jobRef.id);
    }
    return pending;
  };

  /** The reports the given sanctions came from are re-evaluated (an appeal ended, a sanction was lifted). */
  const settleSourceReports = async (sanctionIds: string[]): Promise<void> => {
    const ids = [...new Set(sanctionIds.filter((id) => SAFE_ID.test(id)))];
    if (ids.length === 0) return;
    const sanctions = await firestore.getAll(...ids.map((id) => firestore.collection(SAFETY_SANCTION_COLLECTION).doc(id)));
    const reportIds = new Set(sanctions.map((doc) => text(doc.get("sourceReportId"), 128)).filter((id) => SAFE_ID.test(id)));
    // A cleared investigation restriction is purged while an appeal against it
    // can still be open (reportSanctionIdsOf): the held report is then found
    // by the decision ids it stores (single-field lookups; kept on every stub).
    for (const id of ids) {
      for (const field of ["investigationRestrictionId", "violationRecordId", "reporterSanctionId"]) {
        const held = await firestore.collection("reports").where(field, "==", id).limit(5).select().get();
        for (const doc of held.docs) reportIds.add(doc.id);
      }
    }
    for (const reportId of reportIds) await settleClosedReportSafely(firestore, reportId);
  };

  /**
   * FND-MOD-7 — an accepted appeal against a sanction the safety store does
   * not hold (decided before the store existed, written only on the users
   * document). The store's lift finds nothing to lift; this lifts the
   * document-borne restriction of the appeal's own account, and only that:
   *   - the account is restricted NOW and its restriction is not a store
   *     record (those were lifted by the store a moment ago);
   *   - the appeal names it (`moderationSanctionId`), or — a sanction older
   *     than that field — it was applied before the appeal was filed;
   *   - nothing else would keep the account restricted (deletion lock,
   *     another flag): then nothing is written.
   * Returns true when the account document was restored.
   */
  const liftDocBorneSanction = async (
    uid: string, appeal: Record<string, unknown>, auditRef: DocumentReference,
  ): Promise<boolean> => {
    if (!SAFE_ID.test(uid)) return false;
    const userRef = firestore.collection("users").doc(uid);
    const before = await userRef.get();
    const storedId = text(before.get("moderationSanctionId"), 128);
    const storeRef = SAFE_ID.test(storedId) ? firestore.collection(SAFETY_SANCTION_COLLECTION).doc(storedId) : null;
    const named = Array.isArray(appeal.sanctionIds) ? appeal.sanctionIds : [];
    const appealAt = timestampMs(appeal.createdAt);
    return firestore.runTransaction(async (transaction) => {
      const [user, stored] = await transaction.getAll(userRef, ...(storeRef ? [storeRef] : []));
      if (!user.exists) return false;
      const data = record(user.data());
      const state = classifyAccountState(data);
      if (state !== "suspended" && state !== "banned") return false;
      const currentId = text(data.moderationSanctionId, 128);
      if (currentId !== storedId || stored?.exists === true) return false;
      const actionedAt = timestampMs(data.moderationActionedAt);
      const appealed = currentId
        ? named.includes(currentId)
        : actionedAt !== null && appealAt !== null && actionedAt <= appealAt;
      if (!appealed) return false;
      const restored = { status: "active", loginDisabled: false, isActive: true };
      if (classifyAccountState({ ...data, ...restored }) !== "active") return false;
      transaction.set(userRef, {
        ...restored,
        moderationRestoredAt: FieldValue.serverTimestamp(), moderationRestoreId: auditRef.id,
        moderationSanctionId: FieldValue.delete(), moderationActionReason: FieldValue.delete(),
        moderationRestoreReason: FieldValue.delete(), moderationCategoryCode: FieldValue.delete(),
        moderationAppealChannel: FieldValue.delete(), suspensionEndsAt: FieldValue.delete(),
        moderationActionedBy: FieldValue.delete(), moderationRestoredBy: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      return true;
    });
  };

  // M4 — the findings of the reports one account filed. A finding is what an
  // operator recorded when closing a report without a violation; it is never
  // a sanction and nothing here adds one up into a decision. Reports that
  // were upheld are counted too, so a reporter is not judged on dismissals
  // alone.
  //
  // 2026-12-12: a closed report is destroyed with its material, so this lists
  // only what still exists — open reports and reports held for an open
  // follow-up. A dismissal leaves no history; a reporter SANCTION does (it is
  // a record of the safety store and shows in the reporter's case history).
  const listCommunityReporterFindings = onCall(withAppCheck(), async (request) => {
    await requireOperations(firestore, request.auth);
    const input = requestData(request);
    let reporterId = input.reporterId == null ? "" : safeUid(input.reporterId, "reporterId");
    let dataPartition = input.dataPartition == null ? null : partition(input.dataPartition);
    if (!reporterId) {
      const reportId = safeUid(input.reportId, "reportId");
      const anchor = await reports().doc(reportId).get();
      if (!anchor.exists || !moderationQueueOf(record(anchor.data()))) {
        throw new HttpsError("not-found", "신고를 찾을 수 없어요.");
      }
      reporterId = safeUid(anchor.get("reporterId"), "reporterId");
      dataPartition = partition(anchor.get("dataPartition"));
    }
    const found = await reports().where("reporterId", "==", reporterId)
      .select("status", "source", "contentType", "contentId", "reportKind", "dataPartition", "dismissalFinding",
        "dismissedAt", "createdAt", "reporterSanctionDecision")
      .limit(REPORTER_HISTORY_LIMIT).get();
    const counts: Record<string, number> = Object.fromEntries(
      [...REPORT_FINDING_CODES, UNSPECIFIED_REPORT_FINDING].map((code) => [code, 0]));
    let open = 0;
    let upheld = 0;
    let closedWithoutDecision = 0;
    const findings: Array<Record<string, unknown>> = [];
    for (const doc of found.docs) {
      const data = record(doc.data());
      const queue = moderationQueueOf(data);
      // Partition isolation: review fixtures never mix with production.
      if (!queue || (dataPartition !== null && partition(data.dataPartition) !== dataPartition)) continue;
      const status = text(data.status, 40);
      if (status === "actioned") upheld += 1;
      else if (status === "closed") closedWithoutDecision += 1;
      else if (status !== "dismissed") open += 1;
      if (status !== "dismissed") continue;
      const finding = oneOf(REPORT_FINDING_CODES, data.dismissalFinding) ?? UNSPECIFIED_REPORT_FINDING;
      counts[finding] += 1;
      findings.push({
        reportId: doc.id, queue, finding, dataPartition: partition(data.dataPartition),
        createdAt: timestampMs(data.createdAt), dismissedAt: timestampMs(data.dismissedAt),
        reporterSanctionDecision: text(data.reporterSanctionDecision, 40) || null,
      });
    }
    findings.sort((a, b) => Number(a.dismissedAt ?? 0) - Number(b.dismissedAt ?? 0));
    return {
      serverNow: Date.now(), reporterId, dataPartition,
      findings, counts, openReports: open, upheldReports: upheld, closedWithoutDecision,
      truncated: found.size >= REPORTER_HISTORY_LIMIT,
    };
  });

  // M1 — lift one sanction of the safety store by id (the ids are in the
  // case history of a report or an appeal). A permanent ban only with the
  // explicit flag; an investigation restriction is "cleared" (its end
  // condition was met) or "overturned".
  const liftCommunitySanction = onCall(withAppCheck(), async (request) => {
    const operatorId = await requireOperations(firestore, request.auth);
    const input = requestData(request);
    const sanctionId = safeUid(input.sanctionId, "sanctionId");
    const reason = requiredReason(input.reason);
    const disposition = oneOf<SanctionLiftDisposition>(["clemency", "overturned", "cleared"], input.disposition);
    if (!disposition) throw new HttpsError("invalid-argument", "disposition is invalid.");
    const sanction = await firestore.collection(SAFETY_SANCTION_COLLECTION).doc(sanctionId).get();
    if (!sanction.exists) throw new HttpsError("not-found", "제재 기록을 찾을 수 없어요.");
    const kind = text(sanction.get("kind"), 40);
    if (kind === "permanent_ban" && input.includePermanentBan !== true) {
      throw new HttpsError("failed-precondition", "영구 정지는 includePermanentBan 을 명시해야 해제할 수 있어요.");
    }
    // An investigation restriction is "cleared" (end condition met) or
    // "overturned"; every other sanction is lifted by "clemency" or "overturned".
    const fits = kind === "investigation_restriction" ? disposition !== "clemency" : disposition !== "cleared";
    if (!fits) throw new HttpsError("invalid-argument", "disposition does not fit this sanction.");
    const subjectUid = text(sanction.get("subjectUid"), 128);
    // The record first (no lift without one); created once per sanction.
    const auditRef = audits().doc(`lift_${sanctionId}`.slice(0, 128));
    try {
      await auditRef.create({
        type: kind === "investigation_restriction" ? "investigation_restriction_cleared" : "sanction_lifted",
        sanctionId, kind, disposition, reason, actorId: operatorId,
        // `userId`: the report view joins lift records to a report through it.
        userId: SAFE_ID.test(subjectUid) ? subjectUid : null,
        reportId: text(sanction.get("sourceReportId"), 128) || null,
        dataPartition: partition(sanction.get("dataPartition")),
        createdAt: FieldValue.serverTimestamp(),
      });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code !== 6 && code !== "already-exists") throw error;
    }
    const lift = await liftSafetySanction(firestore, { sanctionId, disposition });
    const enabled = await finishAuthEnable(
      auditRef, lift.enforcement === "enable_sign_in" && lift.restoredUid ? [lift.restoredUid] : []);
    // FND-MOD-4: an overturned sanction leaves its hidden content for an
    // explicit decision; nothing is un-hidden here.
    const reviewPending = disposition === "overturned" ? await openHiddenContentReview([sanctionId]) : [];
    await settleSourceReports([sanctionId]);
    return {
      ...(reviewPending.length > 0 ? { hiddenContentReviewPending: reviewPending } : {}),
      ok: true, kind,
      // false: it had been lifted before; this call only repeated the follow-up.
      lifted: lift.lifted,
      accountRestored: lift.restoredUid !== null,
      ...(enabled ? { signInRestored: true } : {}),
    };
  });

  // ---- M5: appeals ---------------------------------------------------------
  const listCommunityAppeals = onCall(withAppCheck(), async (request) => {
    await requireOperations(firestore, request.auth);
    const input = requestData(request);
    const status = oneOf<SafetyAppealStatus>(["open", "accepted", "rejected"], input.status) ?? "open";
    const requestedScope = scope(input.scope);
    const cursor = input.cursor == null ? null : safeUid(input.cursor, "cursor");
    const limit = typeof input.limit === "number" && Number.isFinite(input.limit) ? input.limit : 50;
    const page = await listSafetyAppeals(firestore, { status, limit, startAfterId: cursor });
    return {
      serverNow: Date.now(), status,
      appeals: page.appeals
        .filter((appeal) => requestedScope === "all" || appeal.dataPartition === requestedScope)
        .map(appealView),
      nextCursor: page.nextCursor,
    };
  });

  const readAppeal = async (appealId: string) => {
    const snapshot = await firestore.collection(SAFETY_APPEAL_COLLECTION).doc(appealId).get();
    if (!snapshot.exists) throw new HttpsError("not-found", "이의 신청을 찾을 수 없어요.");
    return record(snapshot.data());
  };

  const getCommunityAppeal = onCall(withAppCheck(), async (request) => {
    await requireOperations(firestore, request.auth);
    const appealId = safeUid(requestData(request).appealId, "appealId");
    const data = await readAppeal(appealId);
    const identityId = isSafetyIdentityDocId(data.identityId) ? data.identityId : null;
    const uid = text(data.uid, 128);
    const [history, trail] = await Promise.all([
      identityId
        ? listIdentityCaseHistory(firestore, { identityId })
        : SAFE_ID.test(uid) ? listIdentityCaseHistory(firestore, { uid }) : null,
      audits().where("appealId", "==", appealId).limit(20).get(),
    ]);
    return {
      serverNow: Date.now(),
      appeal: {
        appealId, uid: SAFE_ID.test(uid) ? uid : null,
        proof: text(data.proof, 40), dataPartition: partition(data.dataPartition),
        subjectKind: text(data.subjectKind, 40),
        sanctionIds: Array.isArray(data.sanctionIds) ? data.sanctionIds.filter((id) => typeof id === "string") : [],
        text: text(data.text, 2000), status: text(data.status, 40) || "open",
        createdAt: timestampMs(data.createdAt), decidedAt: timestampMs(data.decidedAt),
        identityBound: identityId !== null,
      },
      caseHistory: caseHistoryView(history, uid),
      history: trail.docs.map((doc) => ({
        auditId: doc.id, type: text(doc.get("type"), 60), actorId: text(doc.get("actorId"), 128) || null,
        reason: text(doc.get("reason"), MAX_ACTION_REASON_LENGTH) || null, createdAt: timestampMs(doc.get("createdAt")),
      })),
    };
  });

  // `accepted` lifts the sanctions the appeal names that the store holds
  // (disposition "overturned" when the decision was wrong, otherwise
  // "clemency") and re-enables the sign-in of an account a lift restored.
  // `rejected` changes nothing but the appeal. Repeating the same decision
  // finishes interrupted steps and decides nothing twice.
  const decideCommunityAppeal = onCall(withAppCheck(), async (request) => {
    const operatorId = await requireOperations(firestore, request.auth);
    const input = requestData(request);
    const appealId = safeUid(input.appealId, "appealId");
    const decision = oneOf(["accepted", "rejected"] as const, input.decision);
    if (!decision) throw new HttpsError("invalid-argument", "decision is invalid.");
    const reason = requiredReason(input.reason);
    const liftDisposition = input.liftDisposition == null
      ? "clemency"
      : oneOf(["clemency", "overturned"] as const, input.liftDisposition);
    if (!liftDisposition) throw new HttpsError("invalid-argument", "liftDisposition is invalid.");
    const data = await readAppeal(appealId);
    const status = text(data.status, 40) || "open";
    if (status !== "open" && status !== decision) {
      throw new HttpsError("failed-precondition", "이미 다른 결과로 처리된 이의 신청이에요.");
    }
    const auditRef = audits().doc(`appeal_${appealId}`.slice(0, 128));
    try {
      await auditRef.create({
        type: decision === "accepted" ? "appeal_accepted" : "appeal_rejected", appealId,
        ...(decision === "accepted" ? { liftDisposition } : {}),
        reason, actorId: operatorId, dataPartition: partition(data.dataPartition),
        // Joins the record to the account's history when the appeal has one.
        userId: SAFE_ID.test(text(data.uid, 128)) ? text(data.uid, 128) : null,
        createdAt: FieldValue.serverTimestamp(),
      });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code !== 6 && code !== "already-exists") throw error;
    }
    const result = await decideSafetyAppeal(firestore, {
      appealId, decision, liftDisposition: decision === "accepted" ? liftDisposition : undefined, auditLogId: auditRef.id,
    });
    if (result.status !== decision) {
      throw new HttpsError("failed-precondition", "이미 다른 결과로 처리된 이의 신청이에요.");
    }
    const enabled = await finishAuthEnable(
      auditRef,
      result.lifts.flatMap((lift) => lift.enforcement === "enable_sign_in" && lift.restoredUid ? [lift.restoredUid] : []));
    // Sanctions the appeal names that the store does not hold (decided before
    // it existed): nothing was lifted for them here.
    const stored = result.lifts.length > 0
      ? await firestore.getAll(...result.lifts.map((lift) => firestore.collection(SAFETY_SANCTION_COLLECTION).doc(lift.sanctionId)))
      : [];
    const notInStore = stored.filter((snapshot) => !snapshot.exists).map((snapshot) => snapshot.id);
    // FND-MOD-7: the restriction of the appeal's own account that only its
    // users document carries is lifted here as well (see liftDocBorneSanction).
    let legacyRestored = false;
    let legacyEnabled = false;
    const appealUid = text(data.uid, 128);
    if (decision === "accepted" && SAFE_ID.test(appealUid)) {
      legacyRestored = await liftDocBorneSanction(appealUid, data, auditRef);
      if (legacyRestored) {
        legacyEnabled = await finishAuthEnable(auditRef, [appealUid]);
        try {
          // The pre-store registry entry of this mailbox (re-registration guard).
          await liftSanctionIdentityForUser(firestore, appealUid);
        } catch (error) {
          logger.error("communityModeration.appeal: legacy registry entry not lifted", {
            errorType: error instanceof Error ? error.name : typeof error,
          });
          throw new HttpsError("unavailable", "제재는 해제됐지만 재가입 제한 해제를 완료하지 못했어요. 같은 처리를 다시 시도해주세요.");
        }
      }
    }
    const namedSanctionIds = Array.isArray(data.sanctionIds)
      ? data.sanctionIds.filter((id): id is string => typeof id === "string" && SAFE_ID.test(id))
      : [];
    // FND-MOD-4: content hidden by an overturned sanction waits for an
    // explicit operator decision.
    const reviewPending = decision === "accepted" && liftDisposition === "overturned"
      ? await openHiddenContentReview(result.lifts.map((lift) => lift.sanctionId))
      : [];
    // The appeal is decided: a report that was kept only for it is destroyed.
    await settleSourceReports(namedSanctionIds);
    // Still unlifted: sanctions the appeal names that neither the store nor
    // the account document holds (a deleted account's pre-store entry).
    const unresolved = legacyRestored ? [] : notInStore;
    return {
      ...(legacyRestored ? { legacySanctionLifted: true } : {}),
      ...(legacyEnabled ? { signInRestored: true } : {}),
      ...(reviewPending.length > 0 ? { hiddenContentReviewPending: reviewPending } : {}),
      ok: true, decision,
      // false: decided before; this call only repeated unfinished steps.
      decided: result.decided,
      liftedSanctionIds: result.lifts.filter((lift) => lift.lifted).map((lift) => lift.sanctionId),
      accountsRestored: result.lifts.filter((lift) => lift.restoredUid !== null).length,
      ...(enabled ? { signInRestored: true } : {}),
      // Plain statement: nothing was lifted for these (a pre-store sanction
      // of an account that no longer exists: liftDeletedAccountSanction).
      ...(decision === "accepted" && unresolved.length > 0 ? { sanctionsNotInStore: unresolved } : {}),
    };
  });

  // ---- M5: retention reviews (3-year permanent-ban review, legal hold) -----
  const listCommunityRetentionReviews = onCall(withAppCheck(), async (request) => {
    await requireOperations(firestore, request.auth);
    const input = requestData(request);
    const cursor = input.cursor == null ? null : safeUid(input.cursor, "cursor");
    const limit = typeof input.limit === "number" && Number.isFinite(input.limit) ? input.limit : 50;
    const reviews = await listOpenRetentionReviews(firestore, { limit, startAfterId: cursor });
    return {
      serverNow: Date.now(),
      reviews: reviews.map((review) => ({
        reviewId: review.reviewId, kind: review.kind, sanctionId: review.sanctionId,
        reviewRequiredAt: review.reviewRequiredAtMs,
      })),
      nextCursor: reviews.length > 0 && reviews.length >= Math.min(Math.max(limit, 1), 100)
        ? reviews[reviews.length - 1].reviewId
        : null,
    };
  });

  // extend: a reason code AND a new review date (never open-ended).
  // end:    retention ends (the ban guard expires / the hold is released).
  const decideCommunityRetentionReview = onCall(withAppCheck(), async (request) => {
    const operatorId = await requireOperations(firestore, request.auth);
    const input = requestData(request);
    const reviewId = safeUid(input.reviewId, "reviewId");
    const action = oneOf(["extend", "end"] as const, input.action);
    if (!action) throw new HttpsError("invalid-argument", "action is invalid.");
    const reasonCode = action === "extend"
      ? oneOf(RETENTION_REVIEW_EXTEND_CODES, input.reasonCode)
      : oneOf(RETENTION_REVIEW_END_CODES, input.reasonCode);
    if (!reasonCode) throw new HttpsError("invalid-argument", "reasonCode is invalid.");
    const reason = requiredReason(input.reason);
    const newReviewAt = input.newReviewAt;
    if (action === "extend" && (typeof newReviewAt !== "number" || !Number.isSafeInteger(newReviewAt))) {
      throw new HttpsError("invalid-argument", "연장하려면 다음 검토일(newReviewAt)이 필요해요.");
    }
    const review = await firestore.collection(SAFETY_RETENTION_REVIEW_COLLECTION).doc(reviewId).get();
    if (!review.exists) throw new HttpsError("not-found", "보존 검토 항목을 찾을 수 없어요.");
    let result;
    try {
      result = await decideRetentionReview(firestore, {
        reviewId, operatorId,
        decision: action === "extend"
          ? { action, reasonCode, newReviewAtMs: newReviewAt as number }
          : { action, reasonCode },
      });
    } catch (error) {
      if (error instanceof RetentionReviewError) {
        throw new HttpsError("invalid-argument", "다음 검토일을 확인해주세요. (지금 이후, 최대 3년 이내)", { detail: error.message });
      }
      throw error;
    }
    if (result.decided) {
      await audits().doc().create({
        type: action === "extend" ? "retention_review_extended" : "retention_review_ended",
        reviewId, reviewKind: text(review.get("kind"), 60), sanctionId: text(review.get("sanctionId"), 128) || null,
        reasonCode, reason, actorId: operatorId,
        ...(action === "extend" ? { newReviewAt: Timestamp.fromMillis(newReviewAt as number) } : {}),
        createdAt: FieldValue.serverTimestamp(),
      });
    }
    // decided false: the item was decided before (idempotent).
    return { ok: true, action, decided: result.decided };
  });

  // ---- M5: legal hold on a case / an identity -------------------------------
  // Addressed by the report or the appeal it concerns. On a report, the hold
  // is written to the server-only report (the material destruction at
  // closure waits for its release) and to the content-hide job of the
  // report's sanction; when the reported account (or the appellant) has a
  // safety identity, the identity is held too, so nothing of it is purged.
  const holdSubject = async (input: Record<string, unknown>) => {
    if ((input.reportId == null) === (input.appealId == null)) {
      throw new HttpsError("invalid-argument", "reportId 또는 appealId 중 하나가 필요해요.");
    }
    if (input.reportId != null) {
      const reportId = safeUid(input.reportId, "reportId");
      const ref = reports().doc(reportId);
      const snapshot = await ref.get();
      const data = record(snapshot.data());
      if (!snapshot.exists || !moderationQueueOf(data)) throw new HttpsError("not-found", "신고를 찾을 수 없어요.");
      const reportedId = text(data.reportedId, 128);
      const identity = SAFE_ID.test(reportedId) ? await resolveSafetyIdentityForUid(firestore, reportedId) : null;
      return {
        kind: "report" as const, id: reportId, reportRef: ref, reportData: data,
        identityId: identity?.identityId ?? null, dataPartition: partition(data.dataPartition),
      };
    }
    const appealId = safeUid(input.appealId, "appealId");
    const data = await readAppeal(appealId);
    return {
      kind: "appeal" as const, id: appealId, reportRef: null, reportData: null,
      identityId: isSafetyIdentityDocId(data.identityId) ? data.identityId : null,
      dataPartition: partition(data.dataPartition),
    };
  };

  const setCommunityLegalHold = onCall(withAppCheck(), async (request) => {
    const operatorId = await requireOperations(firestore, request.auth);
    const input = requestData(request);
    const basisCode = oneOf(LEGAL_HOLD_BASIS_CODES, input.basisCode);
    const ownerRole = oneOf(LEGAL_HOLD_OWNER_ROLES, input.ownerRole);
    if (!basisCode) throw new HttpsError("invalid-argument", "basisCode is invalid.");
    if (!ownerRole) throw new HttpsError("invalid-argument", "ownerRole is invalid.");
    const reason = requiredReason(input.reason);
    const nowMs = Date.now();
    const reviewAt = input.reviewAt;
    if (
      typeof reviewAt !== "number" || !Number.isSafeInteger(reviewAt) || reviewAt <= nowMs ||
      reviewAt > addYearsMs(nowMs, PERMANENT_BAN_REVIEW_YEARS)
    ) {
      throw new HttpsError("invalid-argument", "검토일(reviewAt)을 확인해주세요. (지금 이후, 최대 3년 이내)");
    }
    const subject = await holdSubject(input);
    if (subject.kind === "appeal" && !subject.identityId) {
      throw new HttpsError("failed-precondition", "안전 식별 정보가 없는 이의 신청에는 보존 조치를 걸 수 없어요.", { detail: "target_unbindable" });
    }
    if (subject.reportRef) {
      try {
        // update, not set: a report that was destroyed in the meantime is not
        // re-created by a hold.
        await subject.reportRef.update({
          caseLegalHold: {
            basisCode, ownerRole, reviewAt: Timestamp.fromMillis(reviewAt),
            setAt: FieldValue.serverTimestamp(), setBy: operatorId,
          },
          legalHold: true, updatedAt: FieldValue.serverTimestamp(),
        });
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code !== 5) throw error;
        throw new HttpsError("not-found", "신고를 찾을 수 없어요. 종결된 신고는 자료가 파기되어 보존 조치를 걸 수 없어요.", { detail: "report_not_found_or_destroyed" });
      }
      const hideJobId = text(subject.reportData?.hideJobId, 160);
      if (hideJobId) {
        await firestore.collection(CONTENT_HIDE_JOB_COLLECTION).doc(hideJobId).set({ legalHold: true }, { merge: true });
      }
    }
    const identityHeld = subject.identityId
      ? await setIdentityLegalHold(firestore, {
          identityId: subject.identityId, basisCode, ownerId: ownerRole, reviewAtMs: reviewAt,
        })
      : false;
    await audits().doc().create({
      type: "legal_hold_set", [subject.kind === "report" ? "reportId" : "appealId"]: subject.id,
      basisCode, ownerRole, reviewAt: Timestamp.fromMillis(reviewAt), reason, actorId: operatorId,
      identityHeld, dataPartition: subject.dataPartition, createdAt: FieldValue.serverTimestamp(),
    });
    return {
      ok: true, caseHeld: subject.kind === "report",
      // false: the target has no safety identity; only the report is held.
      identityHeld,
    };
  });

  const clearCommunityLegalHold = onCall(withAppCheck(), async (request) => {
    const operatorId = await requireOperations(firestore, request.auth);
    const input = requestData(request);
    const reason = requiredReason(input.reason);
    const subject = await holdSubject(input);
    let caseReleased = false;
    let materialDestroyed = false;
    if (subject.reportRef) {
      const ref = subject.reportRef;
      ({ caseReleased, materialDestroyed } = await firestore.runTransaction(async (transaction) => {
        const current = await transaction.get(ref);
        const data = record(current.data());
        if (!current.exists || !record(data.caseLegalHold).basisCode) {
          return { caseReleased: false, materialDestroyed: false };
        }
        transaction.update(ref, {
          caseLegalHold: FieldValue.delete(), legalHold: false, materialDestructionDeferred: FieldValue.delete(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        return { caseReleased: true, materialDestroyed: false };
      }));
      if (caseReleased) {
        // The destruction the hold deferred: a closed report is destroyed now
        // (or reduced to what another open purpose still needs). Not caught:
        // the operator sees a failure and repeats; the daily run does too.
        materialDestroyed = (await settleClosedReport(firestore, ref.id)).state === "destroyed";
      }
      const hideJobId = text(subject.reportData?.hideJobId, 160);
      if (hideJobId) {
        const job = firestore.collection(CONTENT_HIDE_JOB_COLLECTION).doc(hideJobId);
        if ((await job.get()).exists) await job.update({ legalHold: FieldValue.delete() });
      }
    }
    const identityReleased = subject.identityId ? await clearIdentityLegalHold(firestore, subject.identityId) : false;
    if (caseReleased || identityReleased) {
      await audits().doc().create({
        type: "legal_hold_cleared",
        // No pointer to a report that has just been destroyed.
        ...(subject.kind !== "report" ? { appealId: subject.id } : materialDestroyed ? {} : { reportId: subject.id }),
        reason, actorId: operatorId, identityReleased, materialDestroyed,
        dataPartition: subject.dataPartition, createdAt: FieldValue.serverTimestamp(),
      });
    }
    return { ok: true, caseReleased, identityReleased, materialDestroyed };
  });

  // -------------------------------------------------------------------------
  // FND-MOD-3 / FND-MOD-4 — hidden content: the records and the decision.
  // -------------------------------------------------------------------------

  // What was hidden, on which basis, and what was decided about it since.
  // By author (`userId`), by record (`hideJobId`, with the hidden documents
  // and the decision trail) or everything that waits for a decision
  // (`pendingReview: true`). Operator console only: the author of anonymous
  // content is never part of a user-facing response.
  const listCommunityHiddenContent = onCall(withAppCheck(), async (request) => {
    await requireOperations(firestore, request.auth);
    const input = requestData(request);
    const jobs = firestore.collection(CONTENT_HIDE_JOB_COLLECTION);
    if (input.hideJobId != null) {
      const hideJobId = safeUid(input.hideJobId, "hideJobId");
      const job = await jobs.doc(hideJobId).get();
      if (!job.exists) throw new HttpsError("not-found", "숨김 기록을 찾을 수 없어요.");
      const [items, trail] = await Promise.all([
        job.ref.collection(CONTENT_HIDE_ITEM_COLLECTION).limit(200).get(),
        audits().where("hideJobId", "==", hideJobId).limit(20).get(),
      ]);
      return {
        serverNow: Date.now(),
        record: contentHideRecordView(job.id, record(job.data())),
        items: items.docs.map((item) => ({
          path: text(item.get("path"), 400), kind: text(item.get("kind"), 20),
          hiddenAt: timestampMs(item.get("hiddenAt")), restoredAt: timestampMs(item.get("restoredAt")),
          // Hidden by another record first / still hidden on another basis.
          alreadyHidden: item.get("alreadyHidden") === true,
          releasedToOtherBasis: item.get("releasedToOtherBasis") === true,
          // FND-MOD-1: a comment under a post of the same record; not rewritten.
          underHeldPost: item.get("underHeldPost") === true,
        })),
        itemsTruncated: items.size >= 200,
        history: trail.docs.map((doc) => ({
          auditId: doc.id, type: text(doc.get("type"), 60), actorId: text(doc.get("actorId"), 128) || null,
          reason: text(doc.get("reason"), MAX_ACTION_REASON_LENGTH) || null,
          basisCode: text(doc.get("contentBasisCode"), 60) || text(doc.get("basisCode"), 60) || null,
          createdAt: timestampMs(doc.get("createdAt")),
        })).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)),
      };
    }
    const found = input.pendingReview === true
      ? await jobs.where("contentReview", "==", "pending").limit(100).get()
      : await jobs.where("userId", "==", safeUid(input.userId, "userId")).limit(100).get();
    const requested = input.dataPartition == null ? null : partition(input.dataPartition);
    return {
      serverNow: Date.now(),
      records: found.docs
        .map((doc) => contentHideRecordView(doc.id, record(doc.data())))
        .filter((item) => requested === null || item.dataPartition === requested)
        .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)),
      truncated: found.size >= 100,
    };
  });

  // The decision about hidden content. Never implied by a lift:
  //   restore      the documents this record hid become readable again
  //                (those their author had deleted stay deleted; one that
  //                another record still holds stays hidden). Basis
  //                "sanction_overturned" requires the record's sanction to
  //                be lifted as overturned; the other bases stand alone.
  //   keep_hidden  only for a record whose sanction was overturned: the
  //                content stays hidden on a basis of its own, and the record
  //                no longer follows the (overturned) sanction's retention.
  // One audit record per decision (operator, basis code, reason).
  const decideCommunityHiddenContent = onCall(withAppCheck(), async (request) => {
    const operatorId = await requireOperations(firestore, request.auth);
    const input = requestData(request);
    const hideJobId = safeUid(input.hideJobId, "hideJobId");
    const decision = oneOf(["restore", "keep_hidden"] as const, input.decision);
    if (!decision) throw new HttpsError("invalid-argument", "decision is invalid.");
    const basisCode = decision === "restore"
      ? oneOf(CONTENT_RESTORE_BASIS_CODES, input.basisCode)
      : oneOf(CONTENT_KEEP_HIDDEN_BASIS_CODES, input.basisCode);
    if (!basisCode) throw new HttpsError("invalid-argument", "basisCode is invalid.");
    const reason = requiredReason(input.reason);
    const jobRef = firestore.collection(CONTENT_HIDE_JOB_COLLECTION).doc(hideJobId);
    const job = await jobRef.get();
    if (!job.exists) throw new HttpsError("not-found", "숨김 기록을 찾을 수 없어요.");
    if (job.get("status") !== "done") {
      throw new HttpsError("failed-precondition", "숨김 처리가 아직 끝나지 않았어요. 잠시 후 다시 시도해주세요.", { detail: "hide_job_not_finished" });
    }
    const sanctionId = text(job.get("sanctionId"), 128);
    const sanction = SAFE_ID.test(sanctionId)
      ? await firestore.collection(SAFETY_SANCTION_COLLECTION).doc(sanctionId).get()
      : null;
    const overturned = sanction?.exists === true && sanction.get("liftedAt") != null &&
      sanction.get("liftDisposition") === "overturned";
    // A review is only ever opened for an overturned sanction (see
    // openHiddenContentReview); its mark outlives the sanction record, which
    // the retention run purges as soon as it is overturned.
    const reviewOpened = job.get("contentReviewOpenedAt") != null;
    if ((decision === "keep_hidden" || basisCode === "sanction_overturned") && !overturned && !reviewOpened) {
      throw new HttpsError("failed-precondition", "제재가 번복(overturned)된 숨김 기록에만 할 수 있는 결정이에요.", { detail: "sanction_not_overturned" });
    }
    const auditRef = audits().doc(`hc_${decision === "restore" ? "restore" : "keep"}_${hideJobId}`.slice(0, 128));
    // The record first (no restore without one); created once per record and decision.
    try {
      await auditRef.create({
        type: decision === "restore" ? "hidden_content_restored" : "hidden_content_kept",
        hideJobId, sanctionId: sanctionId || null, basisCode, reason, actorId: operatorId,
        dataPartition: partition(job.get("dataPartition")), createdAt: FieldValue.serverTimestamp(),
      });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code !== 6 && code !== "already-exists") throw error;
    }
    if (decision === "keep_hidden") {
      const kept = await firestore.runTransaction(async (transaction) => {
        const current = await transaction.get(jobRef);
        if (!current.exists) return false;
        if (current.get("contentRestoredAt") != null || current.get("contentReview") === "restoring") return false;
        transaction.update(jobRef, {
          contentReview: "kept", contentReviewBasisCode: basisCode, contentReviewedAt: FieldValue.serverTimestamp(),
          // An independent record from now on (its sanction is overturned).
          retentionFollowsSanction: false,
        });
        return true;
      });
      if (!kept) throw new HttpsError("failed-precondition", "이미 복구된 숨김 기록이에요.", { detail: "already_restored" });
      return { ok: true, decision, hideJobId };
    }
    await jobRef.update({ contentReview: "restoring", contentReviewBasisCode: basisCode });
    let restored;
    try {
      restored = await restoreCommunityContentHiddenByJob(firestore, hideJobId);
    } catch (error) {
      logger.error("communityModeration.hiddenContent: restore failed", {
        errorType: error instanceof Error ? error.name : typeof error,
      });
      throw new HttpsError("unavailable", "콘텐츠 복구를 완료하지 못했어요. 같은 처리를 다시 시도해주세요.");
    }
    if (restored.complete) {
      await jobRef.update({ contentReview: "restored", contentReviewedAt: FieldValue.serverTimestamp() });
    }
    return {
      ok: true, decision, hideJobId,
      restored: restored.restored, stillHiddenOnOtherBasis: restored.stillHeldByOtherBasis,
      // false: the time budget ran out; repeat the same decision to continue.
      complete: restored.complete,
    };
  });

  return {
    listCommunityHiddenContent, decideCommunityHiddenContent,
    listCommunityReporterFindings, liftCommunitySanction,
    listCommunityAppeals, getCommunityAppeal, decideCommunityAppeal,
    listCommunityRetentionReviews, decideCommunityRetentionReview,
    setCommunityLegalHold, clearCommunityLegalHold,
  };
}
