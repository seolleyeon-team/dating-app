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
  UNSUBSTANTIATED_REMOVED_FIELDS,
  caseHistoryView,
  moderationConsoleInternals,
  moderationQueueOf,
} from "./communityModeration";
import { CONTENT_HIDE_JOB_COLLECTION } from "./communityContentHideJob";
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
  unsubstantiatedRetention,
  type SanctionLiftDisposition,
} from "./safety/retentionPolicy";
import {
  clearIdentityLegalHold,
  liftSafetySanction,
  listIdentityCaseHistory,
  resolveSafetyIdentityForUid,
  retentionFields,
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

  // M4 — the findings of the reports one account filed. A finding is what an
  // operator recorded when closing a report without a violation; it is never
  // a sanction and nothing here adds one up into a decision. Reports that
  // were upheld are counted too, so a reporter is not judged on dismissals
  // alone.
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
    return {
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
    return {
      ok: true, decision,
      // false: decided before; this call only repeated unfinished steps.
      decided: result.decided,
      liftedSanctionIds: result.lifts.filter((lift) => lift.lifted).map((lift) => lift.sanctionId),
      accountsRestored: result.lifts.filter((lift) => lift.restoredUid !== null).length,
      ...(enabled ? { signInRestored: true } : {}),
      // Plain statement: these must be lifted with restoreCommunityAccount /
      // liftDeletedAccountSanction (pre-store sanctions).
      ...(notInStore.length > 0 ? { sanctionsNotInStore: notInStore } : {}),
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
      await subject.reportRef.set({
        caseLegalHold: {
          basisCode, ownerRole, reviewAt: Timestamp.fromMillis(reviewAt),
          setAt: FieldValue.serverTimestamp(), setBy: operatorId,
        },
        legalHold: true, updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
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
        // The destruction the hold deferred: a case that was closed without a
        // confirmed violation loses its unneeded material now.
        const status = text(data.status, 40);
        const destroy = (status === "dismissed" || status === "closed") && data.materialDestroyedAt == null;
        const nowMs = Date.now();
        transaction.set(ref, {
          caseLegalHold: FieldValue.delete(), legalHold: false, materialDestructionDeferred: FieldValue.delete(),
          ...(destroy
            ? {
                ...Object.fromEntries(UNSUBSTANTIATED_REMOVED_FIELDS.map((field) => [field, FieldValue.delete()])),
                materialDestroyedAt: Timestamp.fromMillis(nowMs),
                ...retentionFields(unsubstantiatedRetention(nowMs)),
              }
            : {}),
          updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
        return { caseReleased: true, materialDestroyed: destroy };
      }));
      const hideJobId = text(subject.reportData?.hideJobId, 160);
      if (hideJobId) {
        const job = firestore.collection(CONTENT_HIDE_JOB_COLLECTION).doc(hideJobId);
        if ((await job.get()).exists) await job.update({ legalHold: FieldValue.delete() });
      }
    }
    const identityReleased = subject.identityId ? await clearIdentityLegalHold(firestore, subject.identityId) : false;
    if (caseReleased || identityReleased) {
      await audits().doc().create({
        type: "legal_hold_cleared", [subject.kind === "report" ? "reportId" : "appealId"]: subject.id,
        reason, actorId: operatorId, identityReleased, materialDestroyed,
        dataPartition: subject.dataPartition, createdAt: FieldValue.serverTimestamp(),
      });
    }
    return { ok: true, caseReleased, identityReleased, materialDestroyed };
  });

  return {
    listCommunityReporterFindings, liftCommunitySanction,
    listCommunityAppeals, getCommunityAppeal, decideCommunityAppeal,
    listCommunityRetentionReviews, decideCommunityRetentionReview,
    setCommunityLegalHold, clearCommunityLegalHold,
  };
}
