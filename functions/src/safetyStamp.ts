/**
 * 안전도장 (Safe Stamp) — 서버 권위 write
 * 경로: functions/src/safetyStamp.ts
 *
 * 예전에는 클라이언트가 `chat_rooms/{roomId}/promises/{promiseId}.safetyStamp`
 * 를 직접 트랜잭션으로 갱신했다. 도장을 찍는 주체(uid)가 클라이언트 파라미터였고,
 * 기존 도장 목록을 방 문서의 `activePromise` 미러에서 읽었기 때문에
 * 미러를 조작하면 약속 문서의 도장 상태까지 흔들 수 있었다.
 *
 * 이제 도장은 서버만 쓴다.
 *
 *   auth.uid          → 도장 주인 (클라이언트가 지정할 수 없다)
 *   promise 문서      → 기존 도장 목록의 유일한 source of truth (미러 아님)
 *   participantIds    → 방 문서에서 읽는다 (약속 문서의 사본을 믿지 않는다)
 *   idempotency       → 같은 사람이 같은 단계를 다시 눌러도 side effect 1회
 *
 * 보장 범위: SERVER_AUTHENTICATED + OPPOSING_SIDE_BEACON_EVIDENCE.
 * 서버는 "이 도장을 찍은 사람이 인증된 방 참가자 본인"임을 보장하고,
 * 호출자가 제출한 근접 증거(관측한 비콘)가 같은 약속의 상대편 참가자에게
 * 서버가 발급한 값인지 확인한다 (safetyStampProximity.ts). 서버는 거리를
 * 재지 않는다: 중계(relay)와 참가자 간 공모는 막지 못한다. 이를 대면 증명으로
 * 표현하지 않는다.
 */

import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";

import { isRestrictedAccountData } from "./accountStatePolicy";
import { requireParticipationAccount } from "./participationGate";
import { withAppCheck } from "./appCheckPolicy";
import {
  blindSeatRefs,
  evaluateProximityEvidence,
  proximityStateRef,
  readProximityClaim,
  readProximitySecret,
  resolveSafetyStampSides,
  roomIdForLog,
  seatStatusOf,
  sidesSourceRef,
} from "./safetyStampProximity";
import { isSingleDocumentId } from "./shared/docId";
import {
  SEASON_MATCHES,
  SEASON_SCHEDULE_LOCK_DOC,
  SEASON_SERVER_STATE,
  readScheduleLock,
  type ScheduleLock,
} from "./seasonMeetingAuthority";

/**
 * 안전도장 callable 실행 옵션.
 *
 * region 을 함수마다 명시한다. index.ts 의 setGlobalOptions 는 이 모듈보다
 * 늦게 실행되므로(ES re-export 는 hoisting 되어 먼저 평가된다) 여기에
 * 적지 않으면 기본 region 으로 배포되고, 클라이언트가 부르는
 * asia-northeast3 와 어긋나 callable 을 찾지 못한다.
 * blindMeeting/runtime.ts, meetingIcebreaker/runtime.ts 와 같은 이유다.
 */
const SAFETY_STAMP_CALLABLE_OPTIONS = {
  region: "asia-northeast3",
  cpu: "gcf_gen1" as const,
  concurrency: 1,
  memory: "256MiB" as const,
  maxInstances: 5,
};

export type SafetyStampPhase = "meetup" | "goodbye";

export const SAFETY_STAMP_PHASES: SafetyStampPhase[] = ["meetup", "goodbye"];

/** 도장을 더 이상 받을 수 없는 약속 상태. */
export const SAFETY_STAMP_TERMINAL_PROMISE_STATUSES = [
  "cancelled",
  "canceled",
  "rejected",
  "completed",
  "expired",
];

function db() {
  return getFirestore();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asTrimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asIdSet(value: unknown): Set<string> {
  if (!Array.isArray(value)) return new Set<string>();
  const out = new Set<string>();
  for (const entry of value) {
    const id = asTrimmed(entry);
    if (id.length > 0) out.add(id);
  }
  return out;
}

export function normalizeSafetyStampPhase(value: unknown): SafetyStampPhase | null {
  const text = asTrimmed(value).toLowerCase();
  return (SAFETY_STAMP_PHASES as readonly string[]).includes(text)
    ? (text as SafetyStampPhase)
    : null;
}

/**
 * 기존 도장 목록.
 *
 * `meetupStampedUserIds` 가 비어 있으면 legacy `stampedUserIds` 를 쓴다
 * (클라이언트가 쓰던 마이그레이션 규칙과 동일하다).
 */
export function effectiveMeetupStamps(
  safetyStamp: Record<string, unknown>
): Set<string> {
  const meetup = asIdSet(safetyStamp.meetupStampedUserIds);
  return meetup.size > 0 ? meetup : asIdSet(safetyStamp.stampedUserIds);
}

/**
 * 약속 시각을 밀리초로 정규화한다 (Timestamp / Date / number 모두 허용).
 */
export function promiseDateTimeMs(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  const maybe = value as { toMillis?: () => number };
  if (typeof maybe.toMillis === "function") {
    const ms = maybe.toMillis();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/**
 * 기존 도장이 "지금 이 약속"에 대한 것인지.
 *
 * 약속을 수정하면 시간·장소가 바뀌지만 safetyStamp 는 그대로 남는다.
 * (클라이언트가 지울 수 없고, 서버도 지우지 않는다.) 그대로 이어 쓰면
 * 예전 약속에서 찍은 도장이 새 약속의 출석으로 계산돼서, 실제로는 오지 않은
 * 사람이 참석한 것처럼 기록된다. 도장을 찍을 때 대상 약속 시각을 함께
 * 남겨두고, 시각이 달라졌으면 이전 도장을 무시한다.
 */
export function stampsMatchCurrentPromise(
  safetyStamp: Record<string, unknown>,
  promiseDateTime: unknown
): boolean {
  const stampedFor = safetyStamp.stampedForDateTimeMs;
  const current = promiseDateTimeMs(promiseDateTime);
  if (current == null) return true;
  // 예전 문서에는 이 표식이 없다. 그 경우는 기존 도장을 그대로 인정한다
  // (마이그레이션 중 정상 진행을 막지 않기 위해서다).
  if (typeof stampedFor !== "number") return true;
  return stampedFor === current;
}

/** 도장을 찍을 수 있는 약속 상태 (클라이언트 isOpenableSafetyStampStatus 와 같다). */
export const SAFETY_STAMP_OPENABLE_PROMISE_STATUSES = ["confirmed", "in_progress"];

// ---------------------------------------------------------------------------
// B-12 — 도장 가능 시간은 서버 시계로 판정한다.
//
// 시간 창은 클라이언트(safety_stamp_availability.dart)가 단말 시계로만
// 확인했다. 단말 시계를 약속 시각으로 돌리거나 callable 을 직접 부르면
// 약속 며칠 전에도 "도착" 도장을 찍을 수 있었고, 그 도장은 시즌 미팅의
// 노쇼 판정(accused_checked_in)과 룰렛 게이트가 그대로 신뢰한다.
//
// 창 자체는 제품 정책 그대로다 (약속 10분 전 ~ 약속 후 1시간, 헤어짐 도장은
// 만남 확인 후 24시간). 단말 시계가 조금 어긋난 정상 사용자가 버튼은 열렸는데
// 서버에서 거절되는 일을 줄이기 위해 양쪽에 짧은 허용 오차만 둔다.
// ---------------------------------------------------------------------------
export const SAFETY_STAMP_MEETUP_OPEN_BEFORE_MS = 10 * 60 * 1000;
export const SAFETY_STAMP_MEETUP_CLOSE_AFTER_MS = 60 * 60 * 1000;
export const SAFETY_STAMP_GOODBYE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const SAFETY_STAMP_CLOCK_SKEW_GRACE_MS = 5 * 60 * 1000;

// ---------------------------------------------------------------------------
// RES-06 follow-up — a season meeting's ACTIVE schedule while a replacement is
// pending.
//
// A re-request puts the one promise document back to `requested` with the
// PROPOSED time; the confirmed schedule stays in force on the server lock
// (seasonMeetingScheduleLock.ts) and is what a no-show report is judged
// against. B-12 below refuses a stamp on a promise that is not confirmed, so
// somebody who really arrived at the active time could not check in and could
// then be reported as a no-show — by the very party that re-requested a
// minute before the meeting.
//
// For a season room only, and only for the promise the server lock was
// observed on, the stamps follow the lock: the arrival window is computed from
// the lock's time and the stamp is recorded for that time. The promise status
// is not advanced, and an ordinary (1:1 / blind) promise never takes this
// path — it has no lock. The lock is server-written and unreadable to clients.
//
// The GOODBYE stamp follows the lock as well. It used to need a confirmed
// promise, so a meeting held on the active schedule while the replacement was
// never answered (or was rejected / withdrawn) could be checked in but never
// be closed: the goodbye stamp was refused for good. Its own preconditions are
// unchanged — everybody's arrival stamp for the active time, within 24 hours
// of the server-recorded arrival completion.
// ---------------------------------------------------------------------------
const SEASON_ROOM_PREFIX = "season_";
const SEASON_PENDING_REPLACEMENT_STATUSES = ["requested", "rejected", "cancelled", "canceled"];

export type SafetyStampSchedule =
  /** The promise itself is confirmed: B-12 on its own dateTime (unchanged). */
  | { kind: "promise" }
  /** Season meeting, replacement pending: the server lock's active time. */
  | { kind: "season_active_lock"; startMs: number }
  | { kind: "refused"; reason: "terminal" | "not_confirmed" };

export function resolveSafetyStampSchedule(params: {
  phase: SafetyStampPhase;
  promiseId: string;
  promiseStatus: string;
  isSeasonRoom: boolean;
  lock: ScheduleLock | null;
}): SafetyStampSchedule {
  const { promiseStatus, lock } = params;
  if (SAFETY_STAMP_OPENABLE_PROMISE_STATUSES.includes(promiseStatus)) {
    return { kind: "promise" };
  }
  if (
    params.isSeasonRoom &&
    lock != null &&
    lock.promiseId === params.promiseId &&
    SEASON_PENDING_REPLACEMENT_STATUSES.includes(promiseStatus)
  ) {
    return { kind: "season_active_lock", startMs: lock.meetupStartAtMs };
  }
  return SAFETY_STAMP_TERMINAL_PROMISE_STATUSES.includes(promiseStatus)
    ? { kind: "refused", reason: "terminal" }
    : { kind: "refused", reason: "not_confirmed" };
}

export type SafetyStampWindowDecision =
  | { ok: true }
  | {
    ok: false;
    reason:
      | "promise_time_missing"
      | "too_early"
      | "too_late"
      | "meetup_not_completed";
  };

/**
 * 서버 시각 `nowMs` 에 이 단계의 도장을 받을 수 있는지.
 *
 * 입력은 모두 서버가 가진 값이다: 약속 문서의 dateTime, 서버가 기록한
 * meetupCompletedAt, 서버 시계. 요청에 실린 시각은 쓰지 않는다.
 */
export function evaluateSafetyStampWindow(params: {
  phase: SafetyStampPhase;
  nowMs: number;
  promiseDateTime: unknown;
  meetupCompletedAt: unknown;
}): SafetyStampWindowDecision {
  const grace = SAFETY_STAMP_CLOCK_SKEW_GRACE_MS;
  if (params.phase === "goodbye") {
    const completedMs = promiseDateTimeMs(params.meetupCompletedAt);
    if (completedMs == null) return { ok: false, reason: "meetup_not_completed" };
    if (params.nowMs > completedMs + SAFETY_STAMP_GOODBYE_WINDOW_MS + grace) {
      return { ok: false, reason: "too_late" };
    }
    return { ok: true };
  }
  const startMs = promiseDateTimeMs(params.promiseDateTime);
  if (startMs == null) return { ok: false, reason: "promise_time_missing" };
  if (params.nowMs < startMs - SAFETY_STAMP_MEETUP_OPEN_BEFORE_MS - grace) {
    return { ok: false, reason: "too_early" };
  }
  if (params.nowMs > startMs + SAFETY_STAMP_MEETUP_CLOSE_AFTER_MS + grace) {
    return { ok: false, reason: "too_late" };
  }
  return { ok: true };
}

function safetyStampWindowError(
  reason: Exclude<SafetyStampWindowDecision, { ok: true }>["reason"]
): HttpsError {
  const message =
    reason === "too_early"
      ? "안전도장은 약속 10분 전부터 사용할 수 있어요."
      : reason === "too_late"
        ? "안전도장을 사용할 수 있는 시간이 지났어요."
        : reason === "promise_time_missing"
          ? "약속 시간이 확인되지 않아 안전도장을 사용할 수 없어요."
          : "만남 인증이 아직 완료되지 않았습니다.";
  return new HttpsError("failed-precondition", message, { reason });
}

export type SafetyStampProximityRefusal =
  | "proximity_evidence_required"
  | "proximity_not_verified"
  | "proximity_sides_unavailable";

function safetyStampProximityError(reason: SafetyStampProximityRefusal): HttpsError {
  const message =
    reason === "proximity_evidence_required"
      ? "안전도장을 찍으려면 앱을 최신 버전으로 업데이트해주세요."
      : reason === "proximity_not_verified"
        ? "상대방이 가까이 있는 것이 확인되지 않았어요. 휴대폰을 가까이 두고 다시 시도해주세요."
        : "지금은 안전도장을 찍을 수 없어요.";
  return new HttpsError("failed-precondition", message, { reason });
}

/**
 * What is kept about one participant's stamp, next to the stamp lists
 * (promise document + room mirror — both readable by every participant).
 * Server-built only; the request's `verification` blob of older builds is
 * neither read nor stored.
 */
export function buildSafetyStampVerificationRecord(params: {
  uid: string;
  proximityEvidence: string;
  nowMs: number;
}): { verifierUserId: string; proximityEvidence: string; verifiedAtMs: number } {
  return {
    verifierUserId: params.uid,
    proximityEvidence: params.proximityEvidence,
    verifiedAtMs: params.nowMs,
  };
}

export type SafetyStampResult = {
  ok: true;
  /** 이미 찍혀 있어 side effect 없이 끝난 경우. */
  alreadyStamped: boolean;
  phase: SafetyStampPhase;
  /** 이 도장으로 해당 단계가 전원 완료되었는지. */
  phaseCompleted: boolean;
};

/**
 * 안전도장을 찍는다.
 *
 * 도장 주인은 항상 호출자(auth.uid)다. 클라이언트가 대상 uid나 도장 배열
 * 전체를 보낼 수 없다.
 */
export const submitSafetyStamp = onCall(
  withAppCheck(SAFETY_STAMP_CALLABLE_OPTIONS),
  async (request): Promise<SafetyStampResult> => {
    const uid = asTrimmed(request.auth?.uid);
    if (uid.length === 0) {
      throw new HttpsError("unauthenticated", "로그인이 필요해요.");
    }
    // NEW-24: state is read from Firestore on every call, never from the token.
    // OWNER-Q-07: a verified school mailbox is part of that state.
    await requireParticipationAccount(db(), request.auth);

    const data = isRecord(request.data) ? request.data : {};
    const roomId = asTrimmed(data.roomId);
    const promiseId = asTrimmed(data.promiseId);
    const phase = normalizeSafetyStampPhase(data.phase);
    // The advertisement the caller says it observed: the only client input
    // the server checks (safetyStampProximity.ts). Nothing else the device
    // reports about the check (signal strength, location, its own clock) is
    // read or stored: the promise document and the room mirror are readable
    // by every participant of the room (FND-BLINDX-12).
    const proximityClaim = readProximityClaim(data.proximity);

    if (!isSingleDocumentId(roomId) || !isSingleDocumentId(promiseId) || phase == null) {
      throw new HttpsError("invalid-argument", "요청 정보가 올바르지 않아요.");
    }

    const roomRef = db().collection("chat_rooms").doc(roomId);
    const promiseRef = roomRef.collection("promises").doc(promiseId);
    const inProgressMessageRef = roomRef.collection("messages").doc();
    const completedMessageRef = roomRef.collection("messages").doc();

    // RES-06 follow-up: a season room's server-observed schedule (server-only
    // document). Read for season rooms only; every other room is unchanged.
    const isSeasonRoom = roomId.startsWith(SEASON_ROOM_PREFIX);
    const seasonLockRef = isSeasonRoom
      ? db()
          .collection(SEASON_MATCHES)
          .doc(roomId.slice(SEASON_ROOM_PREFIX.length))
          .collection(SEASON_SERVER_STATE)
          .doc(SEASON_SCHEDULE_LOCK_DOC)
      : null;

    const proximityRef = proximityStateRef(roomId, promiseId);

    return db().runTransaction<SafetyStampResult>(async (tx) => {
      // One batched read (no lock-order differences between concurrent runs).
      const [roomSnap, promiseSnap, proximitySnap, seasonLockSnap] = await tx.getAll(
        roomRef,
        promiseRef,
        proximityRef,
        ...(seasonLockRef ? [seasonLockRef] : []),
      );

      if (!roomSnap.exists) {
        throw new HttpsError("not-found", "채팅방이 존재하지 않습니다.");
      }
      if (!promiseSnap.exists) {
        throw new HttpsError("not-found", "약속이 존재하지 않습니다.");
      }

      const room = roomSnap.data() ?? {};
      const promise = promiseSnap.data() ?? {};

      // 참가자 명단은 방 문서에서만 읽는다. 약속 문서의 participantIds 는
      // 예전 클라이언트가 쓰던 사본이라 신뢰하지 않는다.
      const participantIds = asIdSet(room.participantIds);
      if (!participantIds.has(uid)) {
        throw new HttpsError(
          "permission-denied",
          "이 채팅방의 참여자가 아니에요."
        );
      }
      if (participantIds.size === 0) {
        throw new HttpsError("failed-precondition", "참여자 정보가 없습니다.");
      }
      if (room.writable === false) {
        throw new HttpsError(
          "failed-precondition",
          "지금은 안전도장을 찍을 수 없어요."
        );
      }

      const promiseStatus = asTrimmed(promise.status).toLowerCase();
      const schedule = resolveSafetyStampSchedule({
        phase,
        promiseId,
        promiseStatus,
        isSeasonRoom,
        lock: seasonLockSnap?.exists
          ? readScheduleLock(seasonLockSnap.data() as Record<string, unknown>)
          : null,
      });
      if (schedule.kind === "refused" && schedule.reason === "terminal") {
        throw new HttpsError(
          "failed-precondition",
          "이미 종료된 약속이에요."
        );
      }
      // B-12: 확정되지 않은 약속(requested)에는 도장을 받지 않는다. 방의
      // activePromise 미러는 참가자가 쓸 수 있으므로, 미러만 맞춰 놓고
      // 수락되지 않은 약속에 도장을 찍는 경로를 닫는다.
      // (RES-06 follow-up: the one exception is a season meeting whose
      // confirmed schedule is still in force on the server lock while a
      // replacement is pending — see resolveSafetyStampSchedule.)
      if (schedule.kind === "refused") {
        throw new HttpsError(
          "failed-precondition",
          "확정된 약속에서만 안전도장을 사용할 수 있어요."
        );
      }
      const onActiveLock = schedule.kind === "season_active_lock";
      // The time this stamp is for: the promise's own dateTime, or the server
      // lock's active time while a season replacement is pending.
      const stampDateTime: unknown = onActiveLock
        ? schedule.startMs
        : promise.dateTime;

      // 활성 약속과 일치하는지 확인한다 (미러를 권한 판단에 쓰지는 않는다).
      const activePromiseRaw = room.activePromise;
      const mirrorPromise = isRecord(activePromiseRaw)
        ? { ...activePromiseRaw }
        : null;
      const mirrorMatches =
        mirrorPromise != null && asTrimmed(mirrorPromise.promiseId) === promiseId;
      // On the active-lock path the authority is the server lock (it names
      // this promise); the participant-writable mirror may already point at a
      // new proposal, or at nothing after a rejection.
      if (!mirrorMatches && !onActiveLock) {
        throw new HttpsError(
          "failed-precondition",
          "현재 활성 약속과 일치하지 않습니다."
        );
      }
      const activePromise: Record<string, unknown> = mirrorMatches
        ? (mirrorPromise as Record<string, unknown>)
        : {};

      // 도장 목록의 source of truth 는 약속 문서다 (방 미러가 아니다).
      const storedStamp = isRecord(promise.safetyStamp)
        ? { ...(promise.safetyStamp as Record<string, unknown>) }
        : {};
      // 약속이 수정돼 시각이 바뀌었다면 이전 도장은 이 약속의 것이 아니다.
      // (Active-lock path: stamps recorded for the active time carry over, a
      // stamp for any other time — or an unmarked legacy one — does not.)
      const carryOver = onActiveLock
        ? storedStamp.stampedForDateTimeMs === schedule.startMs
        : stampsMatchCurrentPromise(storedStamp, promise.dateTime);
      const safetyStamp = carryOver ? storedStamp : {};
      if (!carryOver) {
        logger.info("safety stamps reset: promise was rescheduled", {
          room: roomIdForLog(roomId),
          promiseId,
        });
      }
      const meetupStamped = effectiveMeetupStamps(safetyStamp);
      const goodbyeStamped = asIdSet(safetyStamp.goodbyeStampedUserIds);

      if (phase === "goodbye") {
        for (const participantId of participantIds) {
          if (!meetupStamped.has(participantId)) {
            throw new HttpsError(
              "failed-precondition",
              "만남 인증이 아직 완료되지 않았습니다."
            );
          }
        }
      }

      const target = phase === "goodbye" ? goodbyeStamped : meetupStamped;
      if (target.has(uid)) {
        // 같은 도장을 다시 보내도 카운터가 두 번 오르지 않는다.
        return {
          ok: true as const,
          alreadyStamped: true,
          phase,
          phaseCompleted: [...participantIds].every((id) => target.has(id)),
        };
      }

      // B-12: 새 도장은 서버 시계 기준 시간 창 안에서만 받는다. 이미 찍힌
      // 도장의 재전송(위)은 창이 닫힌 뒤에도 같은 결과를 돌려준다.
      const window = evaluateSafetyStampWindow({
        phase,
        nowMs: Date.now(),
        promiseDateTime: stampDateTime,
        // Active-lock path: only the completion recorded for the active time.
        meetupCompletedAt: onActiveLock
          ? safetyStamp.meetupCompletedAt
          : safetyStamp.meetupCompletedAt ?? promise.meetupCompletedAt,
      });
      if (!window.ok) {
        logger.info("safety stamp refused: outside server time window", {
          room: roomIdForLog(roomId),
          promiseId,
          phase,
          reason: window.reason,
        });
        throw safetyStampWindowError(window.reason);
      }

      // Owner policy: a new stamp needs an eligible participant of the OTHER
      // side nearby. Sides and eligibility come from server records; the
      // caller only supplies what it observed.
      const sidesSource = sidesSourceRef(roomId, room);
      const sidesSnap = sidesSource.ref ? await tx.get(sidesSource.ref) : null;
      const sidesData = sidesSnap?.exists
        ? (sidesSnap.data() as Record<string, unknown>)
        : null;
      let blindSeatStatuses: Record<string, string | null> | undefined;
      if (
        sidesSource.classified.kind === "blind_team" &&
        sidesData != null &&
        sidesSource.classified.blindMeetingId
      ) {
        const seats = blindSeatRefs(sidesSource.classified.blindMeetingId, sidesData);
        const seatSnaps =
          seats.length > 0 ? await tx.getAll(...seats.map((seat) => seat.ref)) : [];
        const statuses: Record<string, string | null> = {};
        seats.forEach((seat, index) => {
          statuses[seat.uid] = seatStatusOf(seatSnaps[index]?.data());
        });
        blindSeatStatuses = statuses;
      }
      const sides = resolveSafetyStampSides({
        callerUid: uid,
        roomId,
        room,
        seasonMatch: sidesSource.classified.kind === "season_team" ? sidesData : null,
        blindMeeting: sidesSource.classified.kind === "blind_team" ? sidesData : null,
        blindSeatStatuses,
      });
      if (!sides.ok) {
        logger.info("safety stamp refused: sides unavailable", {
          room: roomIdForLog(roomId),
          promiseId,
          reason: sides.reason,
        });
        throw safetyStampProximityError("proximity_sides_unavailable");
      }
      let proximityEvidence: string;
      if (proximityClaim == null) {
        // One contract (owner decision, 2026-12-12): a new stamp without
        // evidence the server can check is refused, in every kind of room.
        logger.info("safety stamp refused: no proximity evidence", {
          room: roomIdForLog(roomId),
          promiseId,
          phase,
        });
        throw safetyStampProximityError("proximity_evidence_required");
      } else {
        const proximityState = proximitySnap.exists
          ? (proximitySnap.data() as Record<string, unknown>)
          : null;
        const secret = readProximitySecret(proximityState);
        const decision =
          secret == null
            ? ({ ok: false, reason: "unknown_beacon" } as const)
            : evaluateProximityEvidence({
                nowMs: Date.now(),
                phase,
                secret,
                scope: { roomId, promiseId },
                callerUid: uid,
                participants: sides.participants,
                opposing: sides.opposing,
                claim: proximityClaim,
                state: proximityState,
                scheduleStartMs: promiseDateTimeMs(stampDateTime),
              });
        if (!decision.ok) {
          logger.info("safety stamp refused: proximity evidence", {
            room: roomIdForLog(roomId),
            promiseId,
            phase,
            reason: decision.reason,
          });
          throw safetyStampProximityError("proximity_not_verified");
        }
        // The counterpart must still hold a usable account (withdrawn,
        // suspended and banned accounts are not valid counterparts).
        const counterpartSnap = await tx.get(
          db().collection("users").doc(decision.counterpartUid)
        );
        if (
          !counterpartSnap.exists ||
          isRestrictedAccountData(counterpartSnap.data() as Record<string, unknown>)
        ) {
          logger.info("safety stamp refused: counterpart account not eligible", {
            room: roomIdForLog(roomId),
            promiseId,
            phase,
          });
          throw safetyStampProximityError("proximity_not_verified");
        }
        proximityEvidence = decision.evidence;
      }
      target.add(uid);

      const nextSafetyStamp: Record<string, unknown> = {
        ...safetyStamp,
        meetupStampedUserIds: [...meetupStamped].sort(),
        goodbyeStampedUserIds: [...goodbyeStamped].sort(),
      };
      const currentDateTimeMs = promiseDateTimeMs(stampDateTime);
      if (currentDateTimeMs != null) {
        nextSafetyStamp.stampedForDateTimeMs = currentDateTimeMs;
      }
      {
        const recordKey =
          phase === "goodbye"
            ? "goodbyeVerificationByUserId"
            : "meetupVerificationByUserId";
        const existing = isRecord(nextSafetyStamp[recordKey])
          ? { ...(nextSafetyStamp[recordKey] as Record<string, unknown>) }
          : {};
        // 본인 키만 쓴다. 다른 참가자의 검증 기록은 건드리지 않는다.
        // The record is built by the server alone: the authenticated uid,
        // the SERVER's verdict on the evidence (which kind was accepted) and
        // the server clock. No client-supplied field is copied.
        existing[uid] = buildSafetyStampVerificationRecord({
          uid,
          proximityEvidence,
          nowMs: Date.now(),
        });
        nextSafetyStamp[recordKey] = existing;
      }
      // legacy 배열은 meetupStampedUserIds 로 흡수됐으므로 남기지 않는다.
      delete nextSafetyStamp.stampedUserIds;

      const phaseCompleted = [...participantIds].every((id) => target.has(id));

      const mirror: Record<string, unknown> = {
        ...activePromise,
        participantIds: [...participantIds].sort(),
        safetyStamp: nextSafetyStamp,
      };

      const promisePatch: Record<string, unknown> = {
        participantIds: [...participantIds].sort(),
        safetyStamp: nextSafetyStamp,
        updatedAt: FieldValue.serverTimestamp(),
      };

      if (onActiveLock && phaseCompleted) {
        // Everybody arrived at (or left after) the active time while the
        // replacement was still unanswered. Record that on the stamp (it is
        // tied to stampedForDateTimeMs, so it only counts for the active
        // schedule); the promise is NOT advanced to in_progress / completed —
        // it is not confirmed, and its dateTime is the proposed time.
        const completedStamp = {
          ...nextSafetyStamp,
          [phase === "goodbye" ? "completedAt" : "meetupCompletedAt"]:
            FieldValue.serverTimestamp(),
        };
        mirror.safetyStamp = completedStamp;
        promisePatch.safetyStamp = completedStamp;
      } else if (phase === "meetup" && phaseCompleted) {
        const completedStamp = {
          ...nextSafetyStamp,
          meetupCompletedAt: FieldValue.serverTimestamp(),
        };
        mirror.status = "in_progress";
        mirror.safetyStamp = completedStamp;
        promisePatch.safetyStamp = completedStamp;
        promisePatch.status = "in_progress";
        promisePatch.meetupCompletedAt = FieldValue.serverTimestamp();

        tx.set(inProgressMessageRef, {
          senderId: uid,
          text: "약속을 진행중입니다",
          type: "promise_in_progress",
          promiseId,
          dateTime: FieldValue.serverTimestamp(),
          place: activePromise.place ?? null,
          placeCategory: activePromise.placeCategory ?? null,
          status: "in_progress",
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      } else if (phase === "goodbye" && phaseCompleted) {
        const completedStamp = {
          ...nextSafetyStamp,
          completedAt: FieldValue.serverTimestamp(),
        };
        mirror.status = "completed";
        mirror.safetyStamp = completedStamp;
        promisePatch.safetyStamp = completedStamp;
        promisePatch.status = "completed";
        promisePatch.completedAt = FieldValue.serverTimestamp();

        tx.set(completedMessageRef, {
          senderId: uid,
          text: "약속이 완료되었어요",
          type: "promise_completed",
          promiseId,
          dateTime: FieldValue.serverTimestamp(),
          place: activePromise.place ?? null,
          placeCategory: activePromise.placeCategory ?? null,
          status: "completed",
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }

      tx.update(promiseRef, promisePatch);

      const roomPatch: Record<string, unknown> = {
        // The mirror is only rewritten when it is the mirror of THIS promise.
        ...(mirrorMatches ? { activePromise: mirror } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      };
      if (onActiveLock) {
        // no status change, so no room preview change either
      } else if (phase === "meetup" && phaseCompleted) {
        roomPatch.lastMessage = "약속을 진행중입니다";
        roomPatch.lastMessageAt = FieldValue.serverTimestamp();
      } else if (phase === "goodbye" && phaseCompleted) {
        roomPatch.lastMessage = "약속이 완료되었어요";
        roomPatch.lastMessageAt = FieldValue.serverTimestamp();
      }
      tx.update(roomRef, roomPatch);

      logger.info("safety stamp recorded", {
        room: roomIdForLog(roomId),
        promiseId,
        phase,
        phaseCompleted,
      });

      return {
        ok: true as const,
        alreadyStamped: false,
        phase,
        phaseCompleted,
      };
    });
  }
);

/** 헤어짐 도장을 찍지 않은 사유. 클라이언트가 고르는 값이다. */
// lib/features/chat/services/safety_stamp_follow_up_service.dart 의
// SafetyStampFollowUpReason 과 같은 값이어야 한다.
export const SAFETY_STAMP_FOLLOW_UP_REASONS = [
  "phone_off",
  "forgot_to_stamp",
  "other",
];

export function normalizeFollowUpReason(value: unknown): string | null {
  const text = asTrimmed(value);
  return SAFETY_STAMP_FOLLOW_UP_REASONS.includes(text) ? text : null;
}

/**
 * 헤어짐 안전도장 미완료 사유를 제출한다.
 *
 * 이 값도 safetyStamp 맵 안에 살기 때문에, 도장을 서버 권위로 옮긴 뒤에도
 * 클라이언트가 safetyStamp 를 직접 쓸 수 있으면 잠금이 뚫린다.
 * 따라서 사유 제출도 서버가 받아 본인 키에만 기록한다.
 */
export const submitSafetyStampFollowUp = onCall(
  withAppCheck(SAFETY_STAMP_CALLABLE_OPTIONS),
  async (request): Promise<{ ok: true }> => {
    const uid = asTrimmed(request.auth?.uid);
    if (uid.length === 0) {
      throw new HttpsError("unauthenticated", "로그인이 필요해요.");
    }
    // NEW-24: state is read from Firestore on every call, never from the token.
    // OWNER-Q-07: a verified school mailbox is part of that state.
    await requireParticipationAccount(db(), request.auth);

    const data = isRecord(request.data) ? request.data : {};
    const roomId = asTrimmed(data.roomId);
    const promiseId = asTrimmed(data.promiseId);
    const reasonCode = normalizeFollowUpReason(data.reasonCode);
    const reasonText =
      reasonCode === "other" ? asTrimmed(data.reasonText).slice(0, 500) : null;
    const notificationId = asTrimmed(data.notificationId);

    if (roomId.length === 0 || promiseId.length === 0 || reasonCode == null) {
      throw new HttpsError("invalid-argument", "요청 정보가 올바르지 않아요.");
    }

    const roomRef = db().collection("chat_rooms").doc(roomId);
    const promiseRef = roomRef.collection("promises").doc(promiseId);

    await db().runTransaction(async (tx) => {
      const [roomSnap, promiseSnap] = await Promise.all([
        tx.get(roomRef),
        tx.get(promiseRef),
      ]);
      if (!roomSnap.exists || !promiseSnap.exists) {
        throw new HttpsError("not-found", "약속 정보를 찾을 수 없어요.");
      }
      const room = roomSnap.data() ?? {};
      if (!asIdSet(room.participantIds).has(uid)) {
        throw new HttpsError(
          "permission-denied",
          "이 채팅방의 참여자가 아니에요."
        );
      }
      // 사유를 남기는 것은 그 약속의 당사자뿐이다. 6인 방에서 약속과 무관한
      // 참가자가 남의 약속 문서에 기록을 만들 수 있으면 안 된다.
      const promise = promiseSnap.data() ?? {};
      if (
        asTrimmed(promise.requestedBy) !== uid &&
        asTrimmed(promise.requestedTo) !== uid
      ) {
        throw new HttpsError(
          "permission-denied",
          "이 약속의 당사자가 아니에요."
        );
      }

      const entry = {
        status: "submitted",
        reasonCode,
        reasonText,
        respondedAt: FieldValue.serverTimestamp(),
        notificationId: notificationId.length > 0 ? notificationId : null,
      };

      // 본인 키에만 merge 한다. 다른 참가자의 응답은 건드리지 않는다.
      tx.set(
        promiseRef,
        {
          safetyStamp: { goodbyeFollowUpByUserId: { [uid]: entry } },
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      const activePromise = isRecord(room.activePromise)
        ? (room.activePromise as Record<string, unknown>)
        : null;
      if (activePromise != null && asTrimmed(activePromise.promiseId) === promiseId) {
        tx.set(
          roomRef,
          {
            activePromise: {
              safetyStamp: { goodbyeFollowUpByUserId: { [uid]: entry } },
            },
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }

      if (notificationId.length > 0) {
        tx.set(
          db()
            .collection("users")
            .doc(uid)
            .collection("notifications")
            .doc(notificationId),
          { isRead: true, readAt: FieldValue.serverTimestamp() },
          { merge: true }
        );
      }
    });

    return { ok: true as const };
  }
);
