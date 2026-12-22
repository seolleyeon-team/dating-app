/**
 * 3:3 블라인드 취향 미팅 — 운영(관리자) callable
 * 경로: functions/src/blindMeeting/ops.ts
 *
 * 권한 판정은 클라이언트 필드가 아니라 Firebase Auth custom claim
 * (`admin: true`) 으로만 수행한다. 일반 앱 route와 완전히 분리되어 있다.
 *
 * 운영자 계정에 claim을 부여하는 절차는
 * docs/blind_meeting_operations.md 를 참고한다.
 */

import { FieldPath, FieldValue, Timestamp } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";

import { isSingleDocumentId } from "../shared/docId";
import { NOTIFICATION_DISPATCH_LOG_COLLECTION } from "../shared/notify";
import { BLIND_MEETING_NOTIFICATION_TEMPLATES } from "./notifications";
import { BLIND_MEETING_CALLABLE_OPTIONS } from "./runtime";
import {
  applyRestriction,
  db,
  loadMeeting,
  loadParticipants,
  restrictParticipantOfMeeting,
} from "./store";
import { closeNoShowReports, loadNoShowInputs } from "./noShowClosure";
import { cancelMeeting, handleVacancy, runMatchingForDate } from "./orchestrator";
import {
  BLIND_MEETING_COLLECTIONS,
  asNum,
  asStr,
  asTrimmedOrNull,
  isBlindMeetingId,
  isRecord,
} from "./types";

type AdminRequest = {
  auth?: { uid?: string; token?: Record<string, unknown> } | null;
  data?: unknown;
};

/** 관리자 custom claim 검증 */
function requireAdmin(request: AdminRequest): string {
  const uid = request.auth?.uid;
  const token = request.auth?.token ?? {};
  if (!uid) {
    throw new HttpsError("unauthenticated", "로그인이 필요해요.");
  }
  if (token.admin !== true && token.blindMeetingOps !== true) {
    logger.warn("blindMeeting ops access denied");
    throw new HttpsError("permission-denied", "운영 권한이 없어요.");
  }
  return uid;
}

function getData(request: AdminRequest): Record<string, unknown> {
  return isRecord(request.data) ? request.data : {};
}

/** 상태별 미팅 목록 */
async function listBlindMeetingsForOpsHandler(request: AdminRequest) {
  requireAdmin(request);
  const data = getData(request);
  const status = asTrimmedOrNull(data.serverStatus);
  const limit = Math.min(100, Math.max(1, Math.floor(asNum(data.limit, 50))));

  let query = db()
    .collection(BLIND_MEETING_COLLECTIONS.meetings)
    .orderBy("createdAt", "desc")
    .limit(limit);
  if (status) {
    query = db()
      .collection(BLIND_MEETING_COLLECTIONS.meetings)
      .where("serverStatus", "==", status)
      .orderBy("createdAt", "desc")
      .limit(limit);
  }

  const snap = await query.get();
  return {
    meetings: snap.docs.map((doc) => {
      const raw = doc.data();
      return {
        meetingId: doc.id,
        serverStatus: asStr(raw.serverStatus, ""),
        slotId: asStr(raw.slotId, ""),
        isAlcoholFree: raw.isAlcoholFree === true,
        algorithmVersion: asStr(raw.algorithmVersion, ""),
        participantCount: Array.isArray(raw.participantIds)
          ? raw.participantIds.length
          : 0,
        groupChatId: asTrimmedOrNull(raw.groupChatId),
        fivePersonExceptionApproved: raw.fivePersonExceptionApproved === true,
      };
    }),
  };
}

/** 미팅 상세: 참가자, 대기자, 대체 제안, 안전 flag, 점수 요약 */
async function getBlindMeetingOpsDetailHandler(request: AdminRequest) {
  requireAdmin(request);
  const data = getData(request);
  const meetingId = asTrimmedOrNull(data.meetingId);
  if (!meetingId || !isBlindMeetingId(meetingId)) {
    throw new HttpsError("invalid-argument", "meetingId가 필요해요.");
  }

  const meeting = await loadMeeting(meetingId);
  const participants = await loadParticipants(meetingId);

  const [noShowInputs, offers, safety, scores, feedback] = await Promise.all([
    // D-G (AUD-04): the two independent inputs of the no-show procedure.
    loadNoShowInputs(meetingId),
    db()
      .collection(BLIND_MEETING_COLLECTIONS.replacementOffers)
      .where("meetingId", "==", meetingId)
      .get(),
    db()
      .collection(BLIND_MEETING_COLLECTIONS.safetyFlags)
      .doc(meetingId)
      .get(),
    db()
      .collection(BLIND_MEETING_COLLECTIONS.meetings)
      .doc(meetingId)
      .collection(BLIND_MEETING_COLLECTIONS.matchingResult)
      .doc("summary")
      .get(),
    db()
      .collection(BLIND_MEETING_COLLECTIONS.meetings)
      .doc(meetingId)
      .collection(BLIND_MEETING_COLLECTIONS.feedback)
      .get(),
  ]);

  return {
    meeting: {
      meetingId,
      serverStatus: meeting.status,
      slotId: meeting.slotId,
      isAlcoholFree: meeting.isAlcoholFree,
      algorithmVersion: meeting.algorithmVersion,
      groupChatId: meeting.groupChatId,
      waitlistIds: meeting.waitlistIds,
      fivePersonExceptionApproved: meeting.fivePersonExceptionApproved,
    },
    participants: participants.map((p) => ({
      userId: p.userId,
      team: p.team,
      status: p.status,
      attendance24h: p.attendance24h,
      attendance3h: p.attendance3h,
      checkedIn: p.checkedIn,
      checkedOut: p.checkedOut,
      isReplacement: p.isReplacement,
    })),
    replacementOffers: offers.docs.map((doc) => ({
      offerId: doc.id,
      candidateUid: asStr(doc.data().candidateUid, ""),
      offerStatus: asStr(doc.data().offerStatus, ""),
      qualityRatio: asNum(doc.data().qualityRatio, 0),
    })),
    safetyFlags: safety.data() ?? null,
    noShowInputs,
    scoreSummary: scores.data() ?? null,
    feedbackCount: feedback.size,
  };
}

/** 수동 재매칭: 참가자를 다시 후보군으로 돌리고 매칭을 재시도한다. */
async function forceBlindMeetingRematchHandler(request: AdminRequest) {
  const adminUid = requireAdmin(request);
  const data = getData(request);
  const meetingId = asTrimmedOrNull(data.meetingId);
  if (!meetingId || !isBlindMeetingId(meetingId)) {
    throw new HttpsError("invalid-argument", "meetingId가 필요해요.");
  }
  const meeting = await loadMeeting(meetingId);
  await cancelMeeting(meetingId, `ops_rematch:${adminUid}`);
  const created = await runMatchingForDate(meeting.matchedDateKey);
  logger.info("blindMeeting ops forced rematch", {
    meetingId,
    createdMeetings: created.length,
  });
  return { ok: true, createdMeetings: created.length };
}

/** 참여 제한 부여/해제 */
async function setBlindMeetingRestrictionHandler(request: AdminRequest) {
  const adminUid = requireAdmin(request);
  const data = getData(request);
  const userId = asTrimmedOrNull(data.userId);
  const days = Math.floor(asNum(data.days, -1));
  if (!userId || days < 0) {
    throw new HttpsError("invalid-argument", "userId와 days가 필요해요.");
  }
  // D-I (AUD-10): with a meeting id the same per-person decision also leaves
  // that participant out of the meeting's follow-up. This is the only writer
  // of `restrictedUserIds`; a safety report alone no longer is.
  const meetingId = asTrimmedOrNull(data.meetingId);
  if (meetingId != null) {
    if (!isBlindMeetingId(meetingId) || !isSingleDocumentId(userId)) {
      throw new HttpsError("invalid-argument", "meetingId를 확인해주세요.");
    }
    const meeting = await loadMeeting(meetingId);
    if (!meeting.participantIds.includes(userId)) {
      throw new HttpsError("failed-precondition", "해당 미팅의 참가자가 아니에요.");
    }
  }
  await applyRestriction({
    userId,
    days,
    reason: `ops:${adminUid}:${asStr(data.reason, "manual")}`,
    requiresOpsReview: false,
  });
  if (meetingId != null) {
    await restrictParticipantOfMeeting({ meetingId, userId });
  }
  return { ok: true };
}

/**
 * D-G (AUD-04): the operator closes the no-show case of one seat. The
 * reports about the seat are deleted (the end of their retention as open-case
 * evidence). A finding is not recorded here: that is
 * `setBlindMeetingRestriction`, a separate decision.
 */
async function closeBlindMeetingNoShowReportsHandler(request: AdminRequest) {
  requireAdmin(request);
  const data = getData(request);
  const meetingId = asTrimmedOrNull(data.meetingId);
  const userId = asTrimmedOrNull(data.userId);
  if (!meetingId || !userId || !isBlindMeetingId(meetingId) || !isSingleDocumentId(userId)) {
    throw new HttpsError("invalid-argument", "meetingId와 userId가 필요해요.");
  }
  const closed = await closeNoShowReports({ meetingId, seatUserId: userId });
  logger.info("blindMeeting no-show reports closed", { meetingId, closed });
  return { ok: true, closed };
}

/** 노쇼 수동 처리: 대체 후보 탐색을 다시 시작한다. */
async function triggerBlindMeetingReplacementHandler(request: AdminRequest) {
  requireAdmin(request);
  const data = getData(request);
  const meetingId = asTrimmedOrNull(data.meetingId);
  const userId = asTrimmedOrNull(data.userId);
  if (!meetingId || !userId || !isBlindMeetingId(meetingId) || !isSingleDocumentId(userId)) {
    throw new HttpsError("invalid-argument", "meetingId와 userId가 필요해요.");
  }
  const offered = await handleVacancy({
    meetingId,
    vacantUserId: userId,
    urgent: data.urgent === true,
  });
  return { ok: true, offered };
}

/** 운영 검토 종료 */
async function resolveBlindMeetingOpsReviewHandler(request: AdminRequest) {
  const adminUid = requireAdmin(request);
  const data = getData(request);
  const reviewId = asTrimmedOrNull(data.reviewId);
  if (!reviewId) {
    throw new HttpsError("invalid-argument", "reviewId가 필요해요.");
  }
  await db()
    .collection(BLIND_MEETING_COLLECTIONS.opsReviews)
    .doc(reviewId)
    .set(
      {
        status: "resolved",
        resolvedBy: adminUid,
        resolution: asStr(data.resolution, ""),
        resolvedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  return { ok: true };
}

/** Dispatch records read per query page of the ops view. */
export const DISPATCH_VIEW_PAGE_SIZE = 200;
/** Records of one meeting the ops view returns at most (`truncated` says so). */
export const DISPATCH_VIEW_MAX_RECORDS = 1000;
/**
 * Kinds that no longer have a template but whose records exist
 * (LEGACY_COMPATIBILITY_ONLY: the acceptance step removed on 2026-09-03).
 */
const LEGACY_DISPATCH_KINDS = ["acceptance_request"];

export type BlindMeetingDispatchView = {
  dispatches: { key: string; type: string; createdAtMs: number | null }[];
  truncated: boolean;
};

/**
 * FND-SCHED2-1 — every push dispatch recorded for one meeting, newest first.
 *
 * This used to read the newest 200 records of the WHOLE log (every chat
 * message push included) and keep the ones whose id contained the meeting
 * id: once 200 newer records of any kind existed, the meeting's dispatches
 * silently disappeared from the view. Now the meeting's own records are
 * queried:
 *  1. `meetingId == <id>` (written by notifyBlindMeeting since this change),
 *     paged by document id — an equality filter ordered by document id is
 *     served by the automatic single-field index, no composite index;
 *  2. records written before the field existed, by their id: a blind-meeting
 *     push key is `blind_meeting_push_<kind>_<meetingId>[_...]`, so one
 *     document-id range per kind finds them (default index). A range matches
 *     by prefix, so the id is checked again before it is accepted.
 * Both are bounded by the meeting's own volume (kinds x re-sends), not by
 * the size of the log.
 */
export async function loadBlindMeetingDispatches(
  meetingId: string
): Promise<BlindMeetingDispatchView> {
  const log = db().collection(NOTIFICATION_DISPATCH_LOG_COLLECTION);
  const found = new Map<string, { key: string; type: string; createdAtMs: number | null }>();
  let truncated = false;
  const add = (doc: FirebaseFirestore.QueryDocumentSnapshot) => {
    if (found.size >= DISPATCH_VIEW_MAX_RECORDS) {
      truncated = true;
      return;
    }
    const createdAt = doc.data().createdAt;
    found.set(doc.id, {
      key: doc.id,
      type: asStr(doc.data().type, ""),
      createdAtMs: createdAt instanceof Timestamp ? createdAt.toMillis() : null,
    });
  };

  let cursor: string | null = null;
  while (!truncated) {
    let page = log
      .where("meetingId", "==", meetingId)
      .orderBy(FieldPath.documentId())
      .limit(DISPATCH_VIEW_PAGE_SIZE);
    if (cursor != null) page = page.startAfter(cursor);
    const snap = await page.get();
    snap.docs.forEach(add);
    if (snap.docs.length < DISPATCH_VIEW_PAGE_SIZE) break;
    cursor = snap.docs[snap.docs.length - 1].id;
  }

  const kinds = [
    ...Object.keys(BLIND_MEETING_NOTIFICATION_TEMPLATES),
    ...LEGACY_DISPATCH_KINDS,
  ];
  for (const kind of kinds) {
    if (truncated) break;
    const base = `blind_meeting_push_${kind}_${meetingId}`;
    const snap = await log
      .orderBy(FieldPath.documentId())
      .startAt(base)
      .endAt(`${base}\uf8ff`)
      .limit(DISPATCH_VIEW_PAGE_SIZE)
      .get();
    for (const doc of snap.docs) {
      if (doc.id === base || doc.id.startsWith(`${base}_`)) add(doc);
    }
  }

  return {
    dispatches: [...found.values()].sort(
      (a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0) || a.key.localeCompare(b.key)
    ),
    truncated,
  };
}

/** 알림 발송 상태 확인 */
async function listBlindMeetingNotificationDispatchesHandler(request: AdminRequest) {
    requireAdmin(request);
    const data = getData(request);
    const meetingId = asTrimmedOrNull(data.meetingId);
    if (!meetingId || !isBlindMeetingId(meetingId)) {
      throw new HttpsError("invalid-argument", "meetingId가 필요해요.");
    }
    return loadBlindMeetingDispatches(meetingId);
}

// -----------------------------------------------------------------------------
// 운영 dispatcher
//
// 운영 callable도 단일 함수로 모은다 (region당 CPU 할당량 절약).
// 권한 판정은 각 handler의 requireAdmin이 claim으로 수행한다.
// -----------------------------------------------------------------------------

type OpsHandler = (request: AdminRequest) => Promise<Record<string, unknown>>;

const OPS_HANDLERS: Record<string, OpsHandler> = {
  listBlindMeetingsForOps: listBlindMeetingsForOpsHandler,
  getBlindMeetingOpsDetail: getBlindMeetingOpsDetailHandler,
  forceBlindMeetingRematch: forceBlindMeetingRematchHandler,
  setBlindMeetingRestriction: setBlindMeetingRestrictionHandler,
  closeBlindMeetingNoShowReports: closeBlindMeetingNoShowReportsHandler,
  triggerBlindMeetingReplacement: triggerBlindMeetingReplacementHandler,
  resolveBlindMeetingOpsReview: resolveBlindMeetingOpsReviewHandler,
  listBlindMeetingNotificationDispatches:
    listBlindMeetingNotificationDispatchesHandler,
};

export const BLIND_MEETING_OPS_ACTIONS = Object.keys(OPS_HANDLERS);

/**
 * action 이름을 운영 handler 로 해석한다. 자체 속성만 인정한다.
 *
 * `OPS_HANDLERS[action]` 을 그대로 쓰면 `toString` / `constructor` 같은
 * prototype 속성이 truthy 로 조회되어, requireAdmin 을 가진 handler 가 아닌
 * 함수가 관리자 확인 없이 실행된다 (blindMeetingAction 의
 * resolveBlindMeetingHandler 와 같은 문제, 같은 해법).
 */
export function resolveBlindMeetingOpsHandler(action: string): OpsHandler | null {
  if (!Object.prototype.hasOwnProperty.call(OPS_HANDLERS, action)) return null;
  const handler = OPS_HANDLERS[action];
  return typeof handler === "function" ? handler : null;
}

export const blindMeetingOps = onCall(
  BLIND_MEETING_CALLABLE_OPTIONS,
  async (request) => {
    const data = getData(request);
    const action = asStr(data.action, "");
    const handler = resolveBlindMeetingOpsHandler(action);
    if (handler == null) {
      throw new HttpsError("invalid-argument", "지원하지 않는 운영 요청이에요.");
    }
    logger.info("blindMeetingOps", { action });
    return handler(request);
  }
);
