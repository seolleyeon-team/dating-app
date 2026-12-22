/**
 * 3:3 블라인드 취향 미팅 — legacy 수락 대기 미팅 정규화 (LEGACY_COMPATIBILITY_ONLY)
 * 경로: functions/src/blindMeeting/legacyAcceptance.ts
 *
 * 2026-09-03 정책 변경으로 매칭 후 참가 수락/거절 단계가 사라졌다. 매칭이
 * commit 되면 미팅은 곧바로 confirmed 이고 같은 트랜잭션에서 6인 채팅방이
 * 생긴다. 이 모듈은 그 변경 이전에 `awaiting_acceptance` 로 남아 있는
 * 미팅 문서를 새 계약(매칭 = 확정)으로 옮기는 **유일한** 자리다.
 *
 * 신규 business flow 는 이 파일을 호출하지 않는다. 호출자는
 *  - scheduled.ts 의 legacyAcceptance 단계
 *  - legacyDepositNormalizer.ts (과거 결제 대기 문서 → 확정)
 *  - orchestrator.respondReplacementOffer (legacy 수락 대기 미팅에 대체
 *    참가자가 합류해 좌석이 모두 찼을 때)
 * 뿐이다.
 *
 * fail-closed / 수락 타임아웃 없음 (FINAL RELEASE CLOSURE ②):
 *  - canonical match 가 온전할 때만 확정한다 (inspectLegacyMatch: 좌석 6,
 *    uid 6 unique, 3남+3녀, 좌석마다 invited/accepted/confirmed 참가자 문서,
 *    신청서 6개가 이 미팅에 귀속). 응답 창이 얼마나 지났는지는 판단 기준이
 *    아니다 — 사용자 수락을 다시 기다리지도, 창 만료로 취소하지도 않는다.
 *  - 대체 충원이 진행 중(replacement_pending/cancel_requested 좌석 또는 열린
 *    대체 제안)이면 replacement FSM 에 맡기고 건드리지 않는다.
 *  - 그 외(빈 좌석·좌석 수/성비 오류·문서 누락·신청서 이탈)는 취소가 아니라
 *    `legacyRepairRequired` 를 한 번만 표시하고 운영 검토 문서 1건을 남긴다.
 *    이후 tick 은 표시된 문서를 다시 건드리지 않는다.
 *  - 성비·좌석 검증은 상태 전이 **이전**에 한다 — confirmed 인데 방이 없는
 *    미팅을 만들지 않는다. 확정 시 성별 스냅샷(participantGenders)을 남겨
 *    이후 채팅방 복구가 mutable 프로필에 의존하지 않게 한다.
 *  - 참가자 write 는 store 의 FSM choke point 를 그대로 탄다
 *    (invited → accepted → confirmed, 신규 FSM edge 추가 없음).
 *  - 수락 기한/수락 창 같은 수락 단계 필드는 새로 만들지 않는다
 *    (참가자 acceptedBy 는 legacy 좌석 자동 승격 감사 표시).
 */

import { FieldValue } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";

import {
  readBlindMeetingGender,
  validateBlindThreeVsThreeParticipants,
} from "./genderBalance";
import { finalRosterSharesCampusLifeZone } from "./automaticReplacement";
import { openGroupChatForConfirmedMeeting } from "./meetingConfirmation";
import { notifyBlindMeeting } from "./notifications";
import {
  MeetingDoc,
  createOpsReview,
  db,
  loadMeeting,
  loadParticipants,
  resolveRosterGenderEvidence,
  setApplication,
  transitionMeetingStatus,
  updateParticipant,
} from "./store";
import { normalizeLegacyParticipantStatus } from "./legacyDepositStatus";
import { LEGACY_REPAIR_BATCH_LIMIT } from "./runtime";
import { BLIND_MEETING_COLLECTIONS, ParticipantStatus, asStr } from "./types";

/**
 * legacy 미팅을 복구 불가로 표시한다 (fail-closed, 1회).
 * 상태는 바꾸지 않고 `legacyRepairRequired` + 운영 검토 문서만 남긴다.
 * legacyDepositNormalizer 와 공유한다.
 */
export async function markLegacyRepairRequired(
  meetingId: string,
  reasons: string[]
): Promise<void> {
  logger.error("blindMeeting legacy status repair required", {
    meetingId,
    reasons,
  });
  await db()
    .collection(BLIND_MEETING_COLLECTIONS.meetings)
    .doc(meetingId)
    .set(
      {
        legacyRepairRequired: true,
        legacyRepairReasons: reasons,
        legacyRepairFlaggedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  await createOpsReview({
    meetingId,
    userId: "meeting",
    kind: "legacy_status_repair",
    detail: { reasons },
  });
}

/** 대체 충원이 실제로 진행 중인지 (좌석 상태 또는 열린 대체 제안). */
export async function isReplacementInProgress(
  meetingId: string
): Promise<boolean> {
  const participants = await loadParticipants(meetingId);
  if (
    participants.some(
      (p) => p.status === "replacement_pending" || p.status === "cancel_requested"
    )
  ) {
    return true;
  }
  const offers = await db()
    .collection(BLIND_MEETING_COLLECTIONS.replacementOffers)
    .where("meetingId", "==", meetingId)
    .where("offerStatus", "==", "offered")
    .limit(1)
    .get();
  return offers.size > 0;
}

/** legacy 수락 대기 미팅에서 좌석을 여전히 쥐고 있는 상태 */
const LEGACY_HELD_SEAT_STATUSES = new Set<ParticipantStatus>([
  "invited",
  "accepted",
  "confirmed",
]);

/**
 * 확정으로 승격할 수 있는 신청서 상태 (서버 표기 / 앱 표기 모두).
 * 이 밖의 값이면 FSM 이 승격을 거부하므로 확정을 시작하지 않는다.
 */
const LEGACY_PROMOTABLE_APPLICATION_STATUSES = new Set<string>([
  "invited",
  "accepted",
  "confirmed",
]);

/**
 * legacy 미팅의 canonical match 무결성 검사. 위반 사유 목록을 돌려준다
 * (비어 있으면 온전). legacyDepositNormalizer 와 공유한다.
 *
 * 과거 참가자 상태의 "수락 수"는 기준이 아니다 — 사용자에게 수락을 다시
 * 요구하지 않으므로 좌석이 유지되고 있는지(invited/accepted/confirmed)만 본다.
 *
 * 검사 항목은 신규 매칭 tx(createMeetingFromProposal)의 불변식과 같은 강도여야
 * 한다: 좌석 6·중복 없음·팀 분할(3+3, 각 팀 단일 성별, 두 팀 성별 상이)·총원
 * 3남+3녀·좌석별 참가자 문서·신청서 귀속과 승격 가능 상태. 하나라도 약하면
 * legacy 경로가 canonical 경로보다 헐거워져 손상된 미팅이 자동 확정된다.
 */
export async function inspectLegacyMatch(meeting: MeetingDoc): Promise<string[]> {
  const meetingId = meeting.meetingId;
  const participantIds = meeting.participantIds;
  const reasons: string[] = [];

  if (participantIds.length !== 6) {
    reasons.push("seat_count:" + participantIds.length);
  }
  if (new Set(participantIds).size !== participantIds.length) {
    reasons.push("duplicate_seat");
  }

  // 팀 분할. 신규 매칭 tx 는 각 팀이 단일 성별이고 서로 다른 성별인지 확인한다
  // (teamA=[남,남,여] / teamB=[여,여,남] 도 총원으로는 3:3 이 된다).
  const teamA = meeting.teamAUserIds;
  const teamB = meeting.teamBUserIds;
  if (teamA.length !== 3 || teamB.length !== 3) {
    reasons.push("team_size:" + teamA.length + "+" + teamB.length);
  }
  const teamUnion = new Set([...teamA, ...teamB]);
  if (
    teamUnion.size !== participantIds.length ||
    participantIds.some((userId) => !teamUnion.has(userId))
  ) {
    reasons.push("team_roster_mismatch");
  }

  // 좌석마다 참가자 문서가 있고 좌석을 쥔 상태여야 한다.
  const participants = await loadParticipants(meetingId);
  const byId = new Map(participants.map((p) => [p.userId, p]));
  for (const userId of participantIds) {
    const participant = byId.get(userId);
    if (participant == null) {
      reasons.push("participant_missing");
      continue;
    }
    if (!LEGACY_HELD_SEAT_STATUSES.has(participant.status)) {
      reasons.push("participant_status:" + participant.status);
    }
  }

  // 3남 + 3녀 (authoritative users 문서 기준). 성별을 모르면 실패.
  if (participantIds.length > 0) {
    const userSnaps = await db().getAll(
      ...participantIds.map((userId) => db().collection("users").doc(userId))
    );
    const genderByUserId = new Map(
      participantIds.map((userId, index) => [
        userId,
        readBlindMeetingGender(userSnaps[index]?.data()),
      ])
    );
    const balance = validateBlindThreeVsThreeParticipants(
      participantIds.map((userId) => ({
        userId,
        gender: genderByUserId.get(userId) ?? null,
      }))
    );
    if (!balance.ok) {
      reasons.push(
        "gender_balance:" +
          balance.violations.join("+") +
          ":m" + balance.counts.male +
          "f" + balance.counts.female +
          "u" + balance.counts.unknown
      );
    }
    // 각 팀은 단일 성별이고, 두 팀의 성별은 서로 달라야 한다.
    const teamGenders = [teamA, teamB].map(
      (team) => new Set(team.map((userId) => genderByUserId.get(userId) ?? null))
    );
    const singleGenderTeams =
      teamGenders.every((genders) => genders.size === 1 && !genders.has(null)) &&
      [...teamGenders[0]][0] !== [...teamGenders[1]][0];
    // T03 / FND-ZONE: the campus-life-zone gate of the canonical match
    // (every member has a valid zone and all six share one). Only for a
    // meeting this path is about to confirm; the commit-time check is the
    // gate of the transition in confirmLegacyAwaitingAcceptanceMeeting.
    if (
      meeting.status === "awaiting_acceptance" &&
      !finalRosterSharesCampusLifeZone({
        users: userSnaps,
        newcomerIds: new Set(),
        vacatedSeatIds: new Set(),
      })
    ) {
      reasons.push("campus_life_zone");
    }
    if (!singleGenderTeams) {
      reasons.push("team_gender_split");
    }
  }

  // 신청서 6개가 모두 이 미팅에 귀속돼 있고, 확정으로 승격할 수 있는 상태여야
  // 한다. 귀속 여부만 보면 이미 confirmed 인 신청서가 섞였을 때 확정 루프가
  // FSM 거부로 중간에 멈춰 "confirmed 인데 방 없음" 이 남는다.
  if (participantIds.length > 0) {
    const applicationSnaps = await db().getAll(
      ...participantIds.map((userId) =>
        db().collection(BLIND_MEETING_COLLECTIONS.applications).doc(userId)
      )
    );
    for (const snap of applicationSnaps) {
      const bound =
        snap.exists && asStr(snap.data()?.meetingId, "").trim() === meetingId;
      if (!bound) {
        // No id: an application id is the applicant's uid, and the reasons
        // are logged and stored (meeting document, operator review).
        reasons.push("application_detached");
        continue;
      }
      const status = normalizeLegacyParticipantStatus(
        asStr(snap.data()?.serverStatus ?? snap.data()?.status, "")
      );
      if (!LEGACY_PROMOTABLE_APPLICATION_STATUSES.has(status)) {
        reasons.push("application_status:" + status);
      }
    }
  }

  return reasons;
}

/**
 * legacy `awaiting_acceptance` 미팅 하나를 confirmed → chat_open 으로 옮긴다.
 *
 * canonical match 가 온전할 때만 진행한다 (아니면 false, 아무 write 없음).
 * idempotent: confirmed/chat_open 에서 다시 불러도 안전하다.
 */
export async function confirmLegacyAwaitingAcceptanceMeeting(
  meetingId: string
): Promise<boolean> {
  const meeting = await loadMeeting(meetingId);
  if (
    meeting.status !== "awaiting_acceptance" &&
    meeting.status !== "confirmed" &&
    meeting.status !== "chat_open"
  ) {
    return false;
  }
  // 상태 전이 전에 검증한다. 손상된 legacy 문서를 confirmed 로 옮겨 놓고
  // 채팅방 생성에서 막히면 "confirmed 인데 방 없음" 상태가 남는다.
  const integrity = await inspectLegacyMatch(meeting);
  if (integrity.length > 0) {
    logger.warn("blindMeeting legacy confirm skipped: match not intact", {
      meetingId,
      reasons: integrity,
    });
    return false;
  }
  const participants = await loadParticipants(meetingId);
  const participantsById = new Map(
    participants.map((participant) => [participant.userId, participant])
  );

  const wasAwaiting = meeting.status === "awaiting_acceptance";
  if (wasAwaiting) {
    // FSM 전이를 먼저 통과시킨다. 동시 실행이면 최신 상태를 재확인한다.
    // T03: the campus-life-zone gate of the canonical match is re-checked in
    // the SAME transaction as the transition, on the six users documents read
    // by id (what createMeetingFromProposal and the replacement fill check at
    // commit time). A missing document, a missing / non-canonical zone or an
    // empty intersection refuses the confirmation and writes nothing.
    let zoneRefused = false;
    const confirmed = await transitionMeetingStatus(
      meetingId,
      "confirmed",
      {
        confirmedAt: FieldValue.serverTimestamp(),
        legacyAcceptanceNormalizedAt: FieldValue.serverTimestamp(),
      },
      {
        refs: meeting.participantIds.map((userId) =>
          db().collection("users").doc(userId)
        ),
        allows: (users) => {
          zoneRefused = !finalRosterSharesCampusLifeZone({
            users,
            newcomerIds: new Set(),
            vacatedSeatIds: new Set(),
          });
          return !zoneRefused;
        },
      }
    );
    if (zoneRefused) {
      logger.warn("blindMeeting legacy confirm skipped: match not intact", {
        meetingId,
        reasons: ["campus_life_zone"],
      });
      return false;
    }
    if (!confirmed) {
      const latest = await loadMeeting(meetingId);
      if (latest.status !== "confirmed" && latest.status !== "chat_open") {
        return false;
      }
    }
  }

  // 좌석 명부(participantIds)에 있는 여섯 명만 확정한다. 거절·대체로 빠진
  // 사람의 참가자 문서(cancelled/replaced, terminal)도 같은 subcollection 에
  // 남아 있으므로 전체를 돌면 FSM 이 거부해 확정 전체가 멈춘다.
  for (const userId of meeting.participantIds) {
    const participant = participantsById.get(userId);
    if (participant == null) continue;
    // 신청서는 아직 이 미팅에 귀속된 경우에만 따라간다. 재오픈(meetingId 없음)
    // 되거나 다른 미팅에 재클레임된 신청서에 confirmed 를 찍으면 미팅 link
    // 없는 confirmed 신청이 생긴다 (reopenApplicationIfBoundTo 와 같은 guard).
    const applicationSnap = await db()
      .collection(BLIND_MEETING_COLLECTIONS.applications)
      .doc(userId)
      .get();
    const applicationBound =
      applicationSnap.exists &&
      asStr(applicationSnap.data()?.meetingId, "").trim() === meetingId;
    // 신청서 승격은 현재 상태에서 FSM 이 허용하는 단계만 밟는다. 이미 confirmed
    // 인 신청서에 accepted 를 다시 쓰면 FSM 이 거부해 루프가 상태 전이 뒤에서
    // 멈추고 "confirmed 인데 방 없음" 이 남는다.
    const applicationStatus = normalizeLegacyParticipantStatus(
      asStr(
        applicationSnap.data()?.serverStatus ?? applicationSnap.data()?.status,
        ""
      )
    );
    // 참가자와 신청서는 예전에 두 번의 await 로 승격됐으므로 한쪽만 앞서 있는
    // 문서가 실제로 존재한다. 각자의 현재 상태에서 FSM 이 허용하는 단계만
    // 밟는다 — 한쪽 기준으로 다른 쪽을 승격하면 불법 전이로 루프가 상태 전이
    // 뒤에서 멈추고 "confirmed 인데 방 없음" 이 남는다.
    if (participant.status === "invited") {
      // 수락 단계가 없어졌으므로 legacy invited 좌석은 시스템이 대신 수락한다.
      await updateParticipant(meetingId, userId, {
        status: "accepted",
        extra: { acceptedAt: FieldValue.serverTimestamp(), acceptedBy: "legacy_normalizer" },
      });
    }
    if (applicationBound && applicationStatus === "invited") {
      await setApplication(userId, { status: "accepted" });
    }
    await updateParticipant(meetingId, userId, {
      status: "confirmed",
      extra: { confirmedAt: FieldValue.serverTimestamp() },
    });
    if (applicationBound && applicationStatus !== "confirmed") {
      await setApplication(userId, { status: "confirmed", stage: "matched" });
    } else if (!applicationBound) {
      logger.warn("blindMeeting legacy confirm: application not bound, skipped", {
        meetingId,
      });
    }
  }

  if (wasAwaiting) {
    await notifyBlindMeeting({
      userIds: meeting.participantIds,
      meetingId,
      kind: "confirmed",
    });
  }

  // 확정 시점 성별 스냅샷을 고정한다 (inspectLegacyMatch 가 방금 3남+3녀를
  // 검증한 근거). 이후 채팅방 복구는 이 스냅샷을 1순위 근거로 쓴다.
  const evidence = await resolveRosterGenderEvidence(
    meetingId,
    meeting.participantIds
  );
  if (evidence.missing.length === 0) {
    const participantGenders: Record<string, string> = {};
    for (const entry of evidence.genders) {
      if (entry.gender != null) participantGenders[entry.userId] = entry.gender;
    }
    await db()
      .collection(BLIND_MEETING_COLLECTIONS.meetings)
      .doc(meetingId)
      .set(
        { participantGenders, updatedAt: FieldValue.serverTimestamp() },
        { merge: true }
      );
  }

  await openGroupChatForConfirmedMeeting(meetingId);
  return true;
}

export type LegacyAcceptanceOutcome =
  /** canonical match 온전 → confirmed → chat_open */
  | "confirmed"
  /** 대체 충원 진행 중 → replacement FSM 에 맡김 (취소·타이머 없음) */
  | "replacement_in_progress"
  /** 빈 좌석/손상 → legacyRepairRequired 1회 (취소 아님) */
  | "repair_required"
  /** 이미 repair 표시됨 → 건드리지 않음 */
  | "repair_pending"
  /** 다른 실행이 먼저 canonical 로 옮김 */
  | "not_legacy";

/**
 * legacy `awaiting_acceptance` 미팅 하나를 새 계약으로 옮긴다.
 *
 * 응답 창 만료로 취소하는 경로는 존재하지 않는다. 온전하면 확정, 대체 충원이
 * 진행 중이면 그대로 두고, 그 외는 repair 표시 1회.
 */
export async function normalizeLegacyAwaitingAcceptanceMeeting(
  meetingId: string
): Promise<LegacyAcceptanceOutcome> {
  const ref = db().collection(BLIND_MEETING_COLLECTIONS.meetings).doc(meetingId);
  const snap = await ref.get();
  const raw = snap.data();
  if (!snap.exists || raw == null) return "not_legacy";
  if (asStr(raw.serverStatus ?? raw.status, "") !== "awaiting_acceptance") {
    return "not_legacy";
  }
  if (raw.legacyRepairRequired === true) return "repair_pending";

  if (await confirmLegacyAwaitingAcceptanceMeeting(meetingId)) {
    return "confirmed";
  }
  // 확정 경로가 false 를 돌려줬다 = 동시 실행이 먼저 옮겼거나 match 가 온전하지 않다.
  const latest = (await ref.get()).data();
  if (asStr(latest?.serverStatus ?? latest?.status, "") !== "awaiting_acceptance") {
    return "not_legacy";
  }
  if (await isReplacementInProgress(meetingId)) {
    return "replacement_in_progress";
  }
  const meeting = await loadMeeting(meetingId);
  const reasons = await inspectLegacyMatch(meeting);
  await markLegacyRepairRequired(
    meetingId,
    reasons.length > 0 ? reasons : ["confirm_declined_by_fsm"]
  );
  return "repair_required";
}

/**
 * 스케줄러용: 아직 `awaiting_acceptance` 로 남은 legacy 미팅을 모두 새 계약으로
 * 옮긴다. 한 미팅의 실패가 나머지를 막지 않는다.
 */
export async function repairLegacyAwaitingAcceptanceMeetings(): Promise<
  { meetingId: string; outcome: LegacyAcceptanceOutcome }[]
> {
  const snap = await db()
    .collection(BLIND_MEETING_COLLECTIONS.meetings)
    .where("serverStatus", "==", "awaiting_acceptance")
    // RES-08: a legacy set that should be empty; never an unbounded read.
    .limit(LEGACY_REPAIR_BATCH_LIMIT)
    .get();
  const results: { meetingId: string; outcome: LegacyAcceptanceOutcome }[] = [];
  for (const doc of snap.docs) {
    try {
      const outcome = await normalizeLegacyAwaitingAcceptanceMeeting(doc.id);
      results.push({ meetingId: doc.id, outcome });
    } catch (error) {
      logger.error("blindMeeting legacy acceptance normalization failed", {
        meetingId: doc.id,
        error,
      });
    }
  }
  return results;
}
