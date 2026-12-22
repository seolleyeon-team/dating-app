/**
 * 3:3 블라인드 취향 미팅 — Firestore 접근 레이어
 * 경로: functions/src/blindMeeting/store.ts
 *
 * 클라이언트는 미팅 상태·팀 배열·결제·참석 상태를 직접 쓸 수 없다.
 * 모든 쓰기는 이 모듈을 통해 서버에서만 수행된다.
 */

import { readPersistedCampusLifeZones } from "../campusLifeZones";
import { createHash } from "crypto";
import {
  DocumentSnapshot,
  FieldPath,
  FieldValue,
  getFirestore,
  Timestamp,
} from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { assertEligibleForDatingFeatures } from "../adultEligibility";

import {
  hasRequiredLifestyle,
  isStrictStudentVerification,
} from "./eligibility";
import {
  readBlindMeetingGender,
  validateBlindThreeVsThreeParticipants,
  type BlindMeetingGender,
} from "./genderBalance";
import {
  buildBlindMeetingApplicationEditPatch,
  BlindMeetingApplicationEditState,
} from "./editPolicy";
import { Candidate } from "./matching";
import { BLIND_MEETING_MATCHING_TICK_LIMITS } from "./runtime";
import {
  BlindMeetingPolicy,
  DEFAULT_POLICY,
  policyFromConfigDoc,
} from "./policy";
import {
  ACTIVE_APPLICATION_STATUSES,
  ALCOHOL_PREFERENCES,
  BLIND_MEETING_AVAILABILITY_MODE_DATE_ONLY,
  BLIND_MEETING_COLLECTIONS,
  CANCEL_ALREADY_MATCHED_CODE,
  CANCELLABLE_APPLICATION_STATUSES,
  BLIND_MEETING_SCHEMA_VERSION,
  BLIND_MEETING_SCHEDULE_SELECTION_VERSION,
  BLIND_MEETING_TYPE,
  BlindMeetingStatus,
  CONVERSATION_ATMOSPHERES,
  CONVERSATION_INITIATIVES,
  DRINKING_LEVELS,
  MEETING_BOUND_APPLICATION_STATUSES,
  MEETING_PURPOSES,
  MEETING_STATUS_TO_APP,
  MATCHING_STAGES,
  MatchingStage,
  PARTICIPANT_STATUS_TO_APP,
  ParticipantStatus,
  SMOKING_PREFERENCES,
  SMOKING_STATUSES,
  asNum,
  asStr,
  asStrArray,
  asTrimmedOrNull,
  canTransitionApplication,
  canTransitionMeeting,
  canTransitionParticipant,
  hasVacatedSeat,
  isVacatedSeatServerStatus,
  holdsChatMembership,
  isMeetingSettled,
  isRecord,
  isValidDateKey,
  legacySlotIdsForDate,
  oneOf,
  oneOfOrNull,
  readDateKeys,
  slotStartAt,
} from "./types";
import {
  normalizeLegacyMeetingStatus,
  normalizeLegacyParticipantStatus,
} from "./legacyDepositStatus";

export function db() {
  return getFirestore();
}

// -----------------------------------------------------------------------------
// 인증
// -----------------------------------------------------------------------------

export type BlindMeetingUser = {
  userId: string;
  data: Record<string, unknown>;
};

/**
 * 블라인드 미팅 callable 공통 인증.
 *
 * 비공개 DNA와 후속 선택을 다루므로 Firebase Auth 세션(uid == kakaoUserId)을
 * 반드시 요구한다. 앱은 호출 전에 ensureFirebaseSessionForKakao로 세션을 만든다.
 */
export async function requireVerifiedUser(request: {
  auth?: { uid?: string } | null;
}): Promise<BlindMeetingUser> {
  const uid = request.auth?.uid;
  if (!uid) {
    throw new HttpsError("unauthenticated", "로그인이 필요해요.");
  }
  const snap = await db().collection("users").doc(uid).get();
  if (!snap.exists) {
    throw new HttpsError("failed-precondition", "가입 정보를 찾을 수 없어요.");
  }
  const data = (snap.data() ?? {}) as Record<string, unknown>;
  if (!isStrictStudentVerification(data.isStudentVerified)) {
    throw new HttpsError(
      "failed-precondition",
      "학교 인증을 완료한 계정만 참가할 수 있어요."
    );
  }
  if (data.isWithdrawn === true || data.loginDisabled === true) {
    throw new HttpsError("permission-denied", "현재 계정으로는 참가할 수 없어요.");
  }
  // P1-7: the blind meeting is a dating feature — server-side adult
  // verification is required, not only the client's route guard.
  assertEligibleForDatingFeatures(data);
  return { userId: uid, data };
}

// -----------------------------------------------------------------------------
// 정책
// -----------------------------------------------------------------------------

export async function loadPolicy(): Promise<BlindMeetingPolicy> {
  try {
    const snap = await db()
      .collection(BLIND_MEETING_COLLECTIONS.config)
      .doc("current")
      .get();
    return policyFromConfigDoc(snap.data(), DEFAULT_POLICY);
  } catch (error) {
    logger.warn("blindMeeting policy load failed, using defaults", { error });
    return DEFAULT_POLICY;
  }
}

// -----------------------------------------------------------------------------
// 후보 로딩
// -----------------------------------------------------------------------------

export type ApplicationDoc = {
  userId: string;
  status: ParticipantStatus;
  stage: MatchingStage;
  /** 신청한 참여 가능 날짜 (KST `yyyy-MM-dd`, 오름차순) */
  requestedDateKeys: string[];
  prefersAlcoholFree: boolean;
  waitlistOptIn: boolean;
  meetingId: string | null;
  appliedAtMs: number;
  /** 잠긴 친구 파티. legacy 신청은 자기 자신만 든 가상 파티로 읽는다. */
  partyId: string;
  partyMemberIds: string[];
};

export function readApplicationDoc(
  userId: string,
  raw: unknown
): ApplicationDoc | null {
  if (!isRecord(raw)) return null;
  const appliedAt = raw.appliedAt;
  const partyMemberIds = asStrArray(raw.partyMemberIds);
  return {
    userId,
    status: oneOf(
      [
        "applied",
        "waitlisted",
        "invited",
        "accepted",
        "confirmed",
        "cancel_requested",
        "cancelled",
        "replacement_pending",
        "replaced",
        "no_show",
        "attended",
        "completed",
        "restricted",
      ] as ParticipantStatus[],
      // legacy 결제 대기 상태는 읽기 시점에 canonical 로 정규화한다.
      normalizeLegacyParticipantStatus(asStr(raw.serverStatus ?? raw.status, "")),
      "applied"
    ),
    stage: oneOf(
      MATCHING_STAGES,
      raw.stage,
      "searchingCandidates"
    ),
    // 날짜 전용 필드를 우선 읽고, 없으면 legacy 슬롯에서 날짜만 복원한다.
    requestedDateKeys: readDateKeys(
      raw.requestedDateKeys,
      raw.requestedSlotIds
    ),
    prefersAlcoholFree: raw.prefersAlcoholFree === true,
    waitlistOptIn: raw.waitlistOptIn !== false,
    meetingId: asTrimmedOrNull(raw.meetingId),
    appliedAtMs:
      appliedAt instanceof Timestamp ? appliedAt.toMillis() : Date.now(),
    partyId: asTrimmedOrNull(raw.partyId) ?? `legacy:${userId}`,
    partyMemberIds: partyMemberIds.length > 0 ? partyMemberIds : [userId],
  };
}

// 차단·제재 조회는 안전 게이트다. Firestore 오류를 삼켜 빈 목록/false 로
// 되돌리면(fail-open) 서로 차단한 사용자가 매칭되거나 제재 사용자가 게이트를
// 통과한다. 그래서 오류를 그대로 전파해(fail-closed) 후보 로딩과 매칭 실행을
// 중단시키고 다음 스케줄 tick 에서 재시도하게 한다.
// (dna/user 문서 read 도 이미 같은 방식으로 예외를 전파한다.)
// database 인자는 테스트에서 오류 주입을 위한 seam 이며 기본값은 실제 db() 다.
export async function loadBlockedUserIds(
  userId: string,
  database: ReturnType<typeof db> = db()
): Promise<string[]> {
  const snap = await database
    .collection("blocks")
    .doc(userId)
    .collection("targets")
    .get();
  return snap.docs.map((d) => d.id).filter((id) => id.length > 0);
}

export async function loadRecentlyMetUserIds(
  userId: string,
  lookbackMs: number,
  database: ReturnType<typeof db> = db()
): Promise<string[]> {
  const since = Timestamp.fromMillis(Date.now() - lookbackMs);
  const snap = await database
    .collection(BLIND_MEETING_COLLECTIONS.matchHistory)
    .doc(userId)
    .collection("metUsers")
    .where("metAt", ">=", since)
    .get();
  return snap.docs.map((d) => d.id);
}

export async function isRestricted(
  userId: string,
  database: ReturnType<typeof db> = db()
): Promise<boolean> {
  const snap = await database
    .collection(BLIND_MEETING_COLLECTIONS.restrictions)
    .doc(userId)
    .get();
  if (!snap.exists) return false;
  const until = snap.data()?.restrictedUntil;
  if (until instanceof Timestamp) {
    return until.toMillis() > Date.now();
  }
  return snap.data()?.restricted === true;
}

/**
 * 비공개 DNA + 프로필 + 차단/제재 정보를 합쳐 매칭 후보를 만든다.
 *
 * DNA가 없거나 필수 값이 빠져 있으면 null (후보에서 제외).
 */
export async function loadCandidate(
  userId: string,
  policy: BlindMeetingPolicy,
  nowMs: number,
  appliedAtMs: number,
  partyId: string = `legacy:${userId}`,
  partyMemberIds: string[] = [userId]
): Promise<Candidate | null> {
  const [dnaSnap, userSnap, blocked, recentlyMet, restricted] =
    await Promise.all([
      db().collection(BLIND_MEETING_COLLECTIONS.dna).doc(userId).get(),
      db().collection("users").doc(userId).get(),
      loadBlockedUserIds(userId),
      loadRecentlyMetUserIds(userId, policy.recentlyMetLookbackMs),
      isRestricted(userId),
    ]);

  return buildCandidate({
    userId,
    dna: dnaSnap.data(),
    user: userSnap.data(),
    blockedUserIds: blocked,
    recentlyMetUserIds: recentlyMet,
    restricted,
    nowMs,
    appliedAtMs,
    partyId,
    partyMemberIds,
  });
}

/**
 * 읽어온 문서들로 매칭 후보를 만든다 (순수 함수, I/O 없음).
 *
 * 여기가 후보 hydration 의 fail-closed 관문이다. 성별·안전 조건을 확인할 수
 * 없는 사용자는 점수 계산과 상위 랭킹 이전에 여기서 제외된다
 * (filter-before-rank).
 */
export function buildCandidate(params: {
  userId: string;
  dna: unknown;
  user: unknown;
  blockedUserIds: string[];
  recentlyMetUserIds: string[];
  restricted: boolean;
  nowMs: number;
  appliedAtMs: number;
  partyId?: string;
  partyMemberIds?: string[];
}): Candidate | null {
  const {
    userId,
    blockedUserIds: blocked,
    recentlyMetUserIds: recentlyMet,
    restricted,
    nowMs,
    appliedAtMs,
  } = params;
  const dna = params.dna;
  const user = params.user;
  if (!isRecord(dna) || !isRecord(user)) return null;

  // 3:3 은 3남 + 3녀가 상품 정의다. canonical 성별을 확인할 수 없으면
  // 어느 팀에도 임의로 배정하지 않고 후보에서 제외한다 (fail-closed).
  // 여기서 걸러야 점수 계산과 상위 랭킹 이전에 부적격자가 사라진다.
  const gender = readBlindMeetingGender(user);
  if (gender == null) {
    logger.info("blindMeeting candidate skipped: gender not canonical", {
      code: "blindMeetingGenderNotCanonical",
    });
    return null;
  }

  const atmosphere = oneOfOrNull(
    CONVERSATION_ATMOSPHERES,
    dna.conversationAtmosphere
  );
  const initiative = oneOfOrNull(
    CONVERSATION_INITIATIVES,
    dna.conversationInitiative
  );
  const purpose = oneOfOrNull(MEETING_PURPOSES, dna.meetingPurpose);
  if (!atmosphere || !initiative || !purpose) return null;

  const eligible =
    user.isStudentVerified === true &&
    user.isWithdrawn !== true &&
    user.loginDisabled !== true &&
    !restricted;

  // 음주·흡연 관련 네 필드는 안전 조건이다. 값이 없거나 손상됐을 때
  // 가장 관대한 기본값으로 보정하면 (실제 흡연자 → nonSmoker,
  // allSober 사용자 → noPreference) 잘못된 자리에 앉힐 수 있다.
  // 하나라도 canonical 이 아니면 후보에서 제외한다 (fail-closed).
  const onboarding = isRecord(user.onboarding)
    ? (user.onboarding as Record<string, unknown>)
    : {};
  const lifestyle = isRecord(onboarding.lifestyle)
    ? (onboarding.lifestyle as Record<string, unknown>)
    : {};

  const alcoholPreference = oneOfOrNull(
    ALCOHOL_PREFERENCES,
    dna.alcoholCompanionPreference
  );
  const smokingPreference = oneOfOrNull(
    SMOKING_PREFERENCES,
    dna.smokingCompanionPreference
  );
  // 음주 정도·흡연 여부는 프로필이 원본이고 DNA 문서는 신청 시점 사본이다.
  // 신청 이후 프로필을 바꿔도 사본은 갱신되지 않으므로 live 값을 먼저 본다
  // (users 문서는 위에서 이미 읽었으므로 추가 read 비용이 없다).
  const drinkingLevel =
    oneOfOrNull(DRINKING_LEVELS, lifestyle.drinking) ??
    oneOfOrNull(DRINKING_LEVELS, dna.drinkingLevelSnapshot);
  const smokingStatus =
    oneOfOrNull(SMOKING_STATUSES, lifestyle.smoking) ??
    oneOfOrNull(SMOKING_STATUSES, dna.smokingStatusSnapshot);

  if (
    alcoholPreference == null ||
    smokingPreference == null ||
    drinkingLevel == null ||
    smokingStatus == null
  ) {
    logger.info("blindMeeting candidate skipped: safety fields not canonical", {
      code: "blindMeetingSafetyFieldNotCanonical",
      hasAlcoholPreference: alcoholPreference != null,
      hasSmokingPreference: smokingPreference != null,
      hasDrinkingLevel: drinkingLevel != null,
      hasSmokingStatus: smokingStatus != null,
    });
    return null;
  }

  // 신청 시점에는 "전원 비음주"를 고를 수 있는 조건(본인도 비음주)이었지만
  // 그 뒤 프로필을 음주로 바꾼 경우. 여기서 그냥 넘기면 requiresAlcoholFreeGroup
  // 이 false 가 되어 일반(음주) 미팅에 배정되는데, 신청서와 앱 화면은 여전히
  // 무알코올 미팅을 약속하고 있다. 조용히 등급을 낮추지 않고 제외한다.
  // (사용자가 DNA 를 다시 제출하면 정상 후보로 돌아온다.)
  if (alcoholPreference === "allSober" && drinkingLevel !== "none") {
    logger.info("blindMeeting candidate skipped: alcohol-free promise broken", {
      code: "blindMeetingAlcoholFreePromiseBroken",
    });
    return null;
  }

  return {
    userId,
    partyId: params.partyId ?? `legacy:${userId}`,
    partyMemberIds:
      params.partyMemberIds && params.partyMemberIds.length > 0
        ? params.partyMemberIds
        : [userId],
    gender,
    atmosphere,
    initiative,
    purpose,
    alcoholPreference,
    smokingPreference,
    drinkingLevel,
    smokingStatus,
    interestIds: asStrArray(dna.interestIds),
    mbti: asTrimmedOrNull(dna.mbtiSnapshot),
    // 생활권은 온보딩에서 계산되어 users/{uid}.onboarding 에 저장된 값을
    // 그대로 읽는다 (grade/department 로 재계산하지 않는다).
    // users 문서는 위에서 이미 읽었으므로 추가 read 비용이 없다.
    campusLifeZones: blindMeetingCampusLifeZones(user),
    // 날짜 전용 필드를 우선 읽고, 없으면 legacy 슬롯에서 날짜만 복원한다.
    availableDateKeys: readDateKeys(
      dna.availableDateKeys,
      dna.availableSlotIds ?? dna.availableSlots
    ),
    schoolVerified: user.isStudentVerified === true,
    eligible,
    blockedUserIds: blocked,
    recentlyMetUserIds: recentlyMet,
    waitedMinutes: Math.max(0, Math.floor((nowMs - appliedAtMs) / 60000)),
  };
}

/** A waiting application: open and still applied / waitlisted. */
function readWaitingApplication(
  docId: string,
  raw: FirebaseFirestore.DocumentData | undefined
): ApplicationDoc | null {
  if (raw?.open !== true) return null;
  const application = readApplicationDoc(docId, raw);
  if (application == null) return null;
  if (application.status !== "applied" && application.status !== "waitlisted") {
    return null;
  }
  return application;
}

/**
 * RES-08: a capped load can cut a friend party in two, and a party is only
 * ever matched as its complete declared roster. The members a capped page
 * missed are read by id (at most two per party) and added when they are still
 * waiting and `accept` holds (the same date filter the page applied).
 */
async function completePartyApplications(
  applications: ApplicationDoc[],
  accept: (application: ApplicationDoc) => boolean
): Promise<ApplicationDoc[]> {
  const present = new Set(applications.map((application) => application.userId));
  const missing = new Set<string>();
  for (const application of applications) {
    for (const memberId of application.partyMemberIds) {
      if (!present.has(memberId)) missing.add(memberId);
    }
  }
  if (missing.size === 0) return applications;
  const ids = [...missing];
  const result = [...applications];
  for (let i = 0; i < ids.length; i += 300) {
    const snaps = await db().getAll(
      ...ids
        .slice(i, i + 300)
        .map((id) => db().collection(BLIND_MEETING_COLLECTIONS.applications).doc(id))
    );
    for (const snap of snaps) {
      const application = readWaitingApplication(snap.id, snap.data());
      if (application != null && accept(application)) result.push(application);
    }
  }
  return result;
}

export type OpenApplicationsPage = {
  applications: ApplicationDoc[];
  /** The date has more waiting applications than the cap. */
  truncated: boolean;
  /** Where the next page of this date starts (null when nothing was cut). */
  lastUserId: string | null;
};

/**
 * 특정 날짜에 신청한 활성 지원자 목록 (RES-08: 상한 있는 한 페이지).
 *
 * 신규 문서는 `requestedDateKeys`로 색인되고, legacy 문서(`requestedSlotIds`만
 * 가진 문서)는 별도 쿼리로 모아 날짜로 정규화한 뒤 합친다.
 *
 * The page is ordered by document id (the order the composite index
 * `requestedDateKeys CONTAINS, open` already has) and holds at most `limit`
 * applications. When a date has more, `startAfterUserId` (the previous page's
 * `lastUserId`) moves the window on by half its size; a window that runs off
 * the end is topped up from the beginning, so every waiting application is in
 * some run's pool and neighbouring pools overlap.
 */
export async function loadOpenApplicationsPage(
  dateKey: string,
  options: {
    limit?: number;
    startAfterUserId?: string | null;
    /** The policy the caller already loaded (saves one read per date). */
    policy?: BlindMeetingPolicy;
  } = {}
): Promise<OpenApplicationsPage> {
  if (!isValidDateKey(dateKey)) {
    return { applications: [], truncated: false, lastUserId: null };
  }
  const limit = Math.max(
    1,
    Math.floor(options.limit ?? BLIND_MEETING_MATCHING_TICK_LIMITS.maxApplicationsPerDate)
  );
  const startAfter = options.startAfterUserId ?? null;
  const base = db()
    .collection(BLIND_MEETING_COLLECTIONS.applications)
    .where("requestedDateKeys", "array-contains", dateKey)
    .where("open", "==", true)
    .orderBy(FieldPath.documentId());

  let docs = (
    await (startAfter ? base.startAfter(startAfter) : base).limit(limit).get()
  ).docs;
  if (startAfter && docs.length < limit) {
    const head = (await base.limit(limit - docs.length).get()).docs.filter(
      (doc) => doc.id <= startAfter
    );
    docs = [...docs, ...head];
  }
  const truncated = docs.length >= limit;
  // The window advances by half its size, so consecutive pools overlap:
  // applicants who sit next to a pool boundary still meet each other.
  const lastUserId = truncated
    ? docs[Math.max(0, Math.floor(limit / 2) - 1)].id
    : null;

  const byId = new Map<string, ApplicationDoc>();
  const collect = (docId: string, raw: FirebaseFirestore.DocumentData | undefined) => {
    const application = readWaitingApplication(docId, raw);
    if (application == null) return;
    // legacy 슬롯에서 복원한 날짜가 실제로 이 날짜를 포함하는지 확인한다.
    if (!application.requestedDateKeys.includes(dateKey)) return;
    byId.set(docId, application);
  };

  for (const doc of docs) collect(doc.id, doc.data());

  // LEGACY_READ_ONLY_COMPATIBILITY
  const policy = options.policy ?? (await loadPolicy());
  if (policy.legacySlotCompatEnabled > 0) {
    const legacy = await db()
      .collection(BLIND_MEETING_COLLECTIONS.applications)
      .where(
        "requestedSlotIds",
        "array-contains-any",
        legacySlotIdsForDate(dateKey)
      )
      .where("open", "==", true)
      .limit(limit)
      .get();
    for (const doc of legacy.docs) {
      if (byId.has(doc.id)) continue;
      collect(doc.id, doc.data());
    }
  }

  let applications = [...byId.values()];
  if (truncated) {
    applications = await completePartyApplications(applications, (application) =>
      application.requestedDateKeys.includes(dateKey)
    );
  }
  return {
    applications: applications.sort((a, b) => a.userId.localeCompare(b.userId)),
    truncated,
    lastUserId,
  };
}

export async function loadOpenApplications(
  dateKey: string
): Promise<ApplicationDoc[]> {
  return (await loadOpenApplicationsPage(dateKey)).applications;
}

/**
 * The applications of `applications` that are still waiting for `dateKey`,
 * re-read by id (bounded by the page that was loaded, not by the collection).
 */
export async function reloadWaitingApplications(
  dateKey: string,
  applications: ApplicationDoc[]
): Promise<ApplicationDoc[]> {
  const result: ApplicationDoc[] = [];
  for (let i = 0; i < applications.length; i += 300) {
    const snaps = await db().getAll(
      ...applications
        .slice(i, i + 300)
        .map((application) =>
          db().collection(BLIND_MEETING_COLLECTIONS.applications).doc(application.userId)
        )
    );
    for (const snap of snaps) {
      const application = readWaitingApplication(snap.id, snap.data());
      if (application != null && application.requestedDateKeys.includes(dateKey)) {
        result.push(application);
      }
    }
  }
  return result.sort((a, b) => a.userId.localeCompare(b.userId));
}

/**
 * 자동 대타 충원 전용 활성 신청서 조회 (RES-08).
 *
 * A replacement has to share at least one future date with the members who
 * stay, so only the applications that requested one of `dateKeys` can fill a
 * seat. Before this the fill read EVERY open application (and five documents
 * per applicant) for every meeting with an open search. One
 * `array-contains-any` query per 30 dates on the existing index
 * (`requestedDateKeys CONTAINS, open`), at most `limit` applications each;
 * friend parties cut by the cap are completed by id. 반환값은 신청 시각 순으로
 * 결정적이다.
 */
export async function loadOpenApplicationsForDates(
  dateKeys: string[],
  limit: number = BLIND_MEETING_MATCHING_TICK_LIMITS.maxReplacementCandidates
): Promise<ApplicationDoc[]> {
  const wanted = [...new Set(dateKeys.filter((key) => isValidDateKey(key)))].sort();
  if (wanted.length === 0) return [];
  const cap = Math.max(1, Math.floor(limit));
  const sharesDate = (application: ApplicationDoc) =>
    application.requestedDateKeys.some((key) => wanted.includes(key));
  const byId = new Map<string, ApplicationDoc>();
  let truncated = false;
  const collect = (docs: FirebaseFirestore.QueryDocumentSnapshot[]) => {
    if (docs.length >= cap) truncated = true;
    for (const doc of docs) {
      const application = readWaitingApplication(doc.id, doc.data());
      if (application != null && sharesDate(application)) byId.set(doc.id, application);
    }
  };
  for (let i = 0; i < wanted.length; i += 30) {
    const snap = await db()
      .collection(BLIND_MEETING_COLLECTIONS.applications)
      .where("requestedDateKeys", "array-contains-any", wanted.slice(i, i + 30))
      .where("open", "==", true)
      .limit(cap)
      .get();
    collect(snap.docs);
  }
  // LEGACY_READ_ONLY_COMPATIBILITY: slot-only documents, one query per date.
  const policy = await loadPolicy();
  if (policy.legacySlotCompatEnabled > 0) {
    for (const dateKey of wanted) {
      const legacy = await db()
        .collection(BLIND_MEETING_COLLECTIONS.applications)
        .where("requestedSlotIds", "array-contains-any", legacySlotIdsForDate(dateKey))
        .where("open", "==", true)
        .limit(cap)
        .get();
      collect(legacy.docs);
    }
  }
  let applications = [...byId.values()];
  if (truncated) {
    applications = await completePartyApplications(applications, sharesDate);
  }
  return applications.sort(
    (a, b) => a.appliedAtMs - b.appliedAtMs || a.userId.localeCompare(b.userId)
  );
}

// -----------------------------------------------------------------------------
// 공개 프로필 스냅샷
// -----------------------------------------------------------------------------

/** 얼굴 사진을 쓰지 않는 결정적 아바타 seed */
export function avatarSeedFor(userId: string): string {
  return createHash("sha256").update(userId).digest("hex").slice(0, 16);
}

export type PublicProfileSnapshot = {
  userId: string;
  nickname: string;
  department: string | null;
  mbti: string | null;
  topInterestIds: string[];
  avatarSeed: string;
  schoolVerified: boolean;
  safetyStampSummary: {
    completedMeetings: number;
    allCheckinsCompleted: boolean;
    allCheckoutsCompleted: boolean;
  };
  oneLineIntro: string | null;
};

/**
 * 공개용 스냅샷 생성.
 *
 * 실제 사진 URL, 비공개 DNA, 음주·흡연 상세, 매칭 점수, 연락처,
 * 학교 이메일, 신고 정보, 내부 신뢰 점수는 절대 포함하지 않는다.
 */
export async function buildPublicProfile(
  userId: string
): Promise<PublicProfileSnapshot> {
  const [userSnap, statsSnap] = await Promise.all([
    db().collection("users").doc(userId).get(),
    db().collection(BLIND_MEETING_COLLECTIONS.stats).doc(userId).get(),
  ]);
  const user = (userSnap.data() ?? {}) as Record<string, unknown>;
  const onboarding = isRecord(user.onboarding) ? user.onboarding : {};
  const stats = (statsSnap.data() ?? {}) as Record<string, unknown>;

  const completedMeetings = Math.max(0, Math.floor(asNum(stats.completedMeetings, 0)));
  const checkins = Math.max(0, Math.floor(asNum(stats.checkinCompleted, 0)));
  const checkouts = Math.max(0, Math.floor(asNum(stats.checkoutCompleted, 0)));

  return {
    userId,
    nickname: asStr(onboarding.nickname ?? user.nickname ?? "익명", "익명"),
    department:
      asTrimmedOrNull(onboarding.department) ??
      asTrimmedOrNull(onboarding.major),
    mbti: asTrimmedOrNull(onboarding.mbti)?.toUpperCase() ?? null,
    topInterestIds: asStrArray(onboarding.interests).slice(0, 3),
    avatarSeed: avatarSeedFor(userId),
    schoolVerified: user.isStudentVerified === true,
    safetyStampSummary: {
      completedMeetings,
      allCheckinsCompleted:
        completedMeetings > 0 && checkins >= completedMeetings,
      allCheckoutsCompleted:
        completedMeetings > 0 && checkouts >= completedMeetings,
    },
    oneLineIntro: asTrimmedOrNull(onboarding.selfIntroduction),
  };
}

// -----------------------------------------------------------------------------
// 미팅 문서
// -----------------------------------------------------------------------------

export type MeetingDoc = {
  meetingId: string;
  status: BlindMeetingStatus;

  /** 단체 채팅방 약속잡기로 확정된 최종 시간. 확정 전에는 빈 문자열. */
  slotId: string;

  /** 매칭 기준 날짜 (KST `yyyy-MM-dd`) */
  matchedDateKey: string;

  /** 여섯 명이 공통으로 가능한 날짜 (약속잡기 후보) */
  commonAvailableDateKeys: string[];

  isAlcoholFree: boolean;
  teamAUserIds: string[];
  teamBUserIds: string[];
  participantIds: string[];
  waitlistIds: string[];
  groupChatId: string | null;
  algorithmVersion: string;
  scheduledStartAtMs: number | null;
  fivePersonExceptionApproved: boolean;
  raw: Record<string, unknown>;
};

function toServerStatus(raw: unknown): BlindMeetingStatus {
  // legacy 결제 대기 상태는 읽기 시점에 canonical 로 정규화한다.
  const appValue = normalizeLegacyMeetingStatus(asStr(raw, ""));
  for (const [server, app] of Object.entries(MEETING_STATUS_TO_APP)) {
    if (app === appValue || server === appValue) {
      return server as BlindMeetingStatus;
    }
  }
  return "application_open";
}

export function readMeetingDoc(
  meetingId: string,
  raw: unknown
): MeetingDoc | null {
  if (!isRecord(raw)) return null;
  const scheduledStartAt = raw.scheduledStartAt;
  return {
    meetingId,
    status: toServerStatus(raw.status),
    slotId: asStr(raw.slotId, ""),
    // legacy 미팅 문서는 매칭 날짜를 slotId 안에만 갖고 있다.
    matchedDateKey:
      readDateKeys([raw.matchedDateKey], [raw.slotId])[0] ?? "",
    commonAvailableDateKeys: readDateKeys(
      raw.commonAvailableDateKeys,
      raw.candidateSlotIds
    ),
    isAlcoholFree: raw.isAlcoholFree === true,
    teamAUserIds: asStrArray(raw.teamAUserIds),
    teamBUserIds: asStrArray(raw.teamBUserIds),
    participantIds: asStrArray(raw.participantIds),
    waitlistIds: asStrArray(raw.waitlistIds),
    groupChatId: asTrimmedOrNull(raw.groupChatId),
    algorithmVersion: asStr(raw.algorithmVersion, "unknown"),
    scheduledStartAtMs:
      scheduledStartAt instanceof Timestamp
        ? scheduledStartAt.toMillis()
        : slotStartAt(asStr(raw.slotId, ""))?.getTime() ?? null,
    fivePersonExceptionApproved: raw.fivePersonExceptionApproved === true,
    raw,
  };
}

export async function loadMeeting(meetingId: string): Promise<MeetingDoc> {
  const snap = await db()
    .collection(BLIND_MEETING_COLLECTIONS.meetings)
    .doc(meetingId)
    .get();
  const meeting = readMeetingDoc(meetingId, snap.data());
  if (meeting == null) {
    throw new HttpsError("not-found", "미팅 정보를 찾을 수 없어요.");
  }
  return meeting;
}

export function assertParticipant(meeting: MeetingDoc, userId: string): void {
  if (!meeting.participantIds.includes(userId)) {
    throw new HttpsError("permission-denied", "참가 중인 미팅이 아니에요.");
  }
}

/**
 * 미팅 상태를 검증된 전환만 허용해 변경한다.
 *
 * `gate` (optional): documents read by id in the SAME transaction and a
 * verdict on them; `allows() === false` refuses the transition and nothing is
 * written. The legacy confirmation uses it for the campus-life-zone gate
 * (T03), so the check and the transition cannot be separated by a concurrent
 * profile change.
 */
export async function transitionMeetingStatus(
  meetingId: string,
  to: BlindMeetingStatus,
  extra: Record<string, unknown> = {},
  gate?: {
    refs: FirebaseFirestore.DocumentReference[];
    allows: (snaps: FirebaseFirestore.DocumentSnapshot[]) => boolean;
  }
): Promise<boolean> {
  const ref = db().collection(BLIND_MEETING_COLLECTIONS.meetings).doc(meetingId);
  return db().runTransaction(async (tx) => {
    const [snap, ...gateSnaps] = await tx.getAll(ref, ...(gate?.refs ?? []));
    const meeting = readMeetingDoc(meetingId, snap.data());
    if (meeting == null) return false;
    if (meeting.status === to) return false;
    if (gate != null && !gate.allows(gateSnaps)) return false;
    if (!canTransitionMeeting(meeting.status, to)) {
      logger.warn("blindMeeting illegal transition blocked", {
        meetingId,
        from: meeting.status,
        to,
      });
      return false;
    }
    tx.update(ref, {
      status: MEETING_STATUS_TO_APP[to],
      serverStatus: to,
      ...extra,
      updatedAt: FieldValue.serverTimestamp(),
    });
    return true;
  });
}

function buildParticipantPatchPayload(patch: {
  status?: ParticipantStatus;
  extra?: Record<string, unknown>;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    ...(patch.extra ?? {}),
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (patch.status) {
    payload.status = PARTICIPANT_STATUS_TO_APP[patch.status];
    payload.serverStatus = patch.status;
  }
  return payload;
}

/**
 * 참가자 문서의 유일한 사후 status writer (choke point).
 *
 * status가 포함된 patch는 단일 트랜잭션 안에서
 *   participant/meeting read → 상태 파싱(fail-closed) → 참가자 FSM 검증
 *   → terminal meeting 게이트 → write
 * 를 수행한다. status가 없는 patch(extra)는 기존처럼 merge.
 *
 * 예외(참가자 FSM을 통과하지 않는 write)는 두 곳뿐이다:
 * - createMeetingFromProposal: 참가자 문서 최초 생성 (invited)
 * - respondReplacementOffer tx: 대체 합류(confirmed 생성) + 이탈자(replaced)
 * 둘 다 자체 트랜잭션에서 선행 검증을 마친 INITIAL/전용 경로다.
 */
export async function updateParticipant(
  meetingId: string,
  userId: string,
  patch: {
    status?: ParticipantStatus;
    extra?: Record<string, unknown>;
  }
): Promise<void> {
  const participantRef = db()
    .collection(BLIND_MEETING_COLLECTIONS.meetings)
    .doc(meetingId)
    .collection(BLIND_MEETING_COLLECTIONS.participants)
    .doc(userId);

  if (!patch.status) {
    await participantRef.set(buildParticipantPatchPayload(patch), {
      merge: true,
    });
    return;
  }

  const to = patch.status;
  const meetingRef = db()
    .collection(BLIND_MEETING_COLLECTIONS.meetings)
    .doc(meetingId);

  await db().runTransaction(async (tx) => {
    const [meetingSnap, participantSnap] = await Promise.all([
      tx.get(meetingRef),
      tx.get(participantRef),
    ]);
    if (!meetingSnap.exists) {
      throw new HttpsError("failed-precondition", "blind_meeting_missing");
    }
    if (!participantSnap.exists) {
      throw new HttpsError("failed-precondition", "blind_participant_missing");
    }

    const rawFrom = normalizeLegacyParticipantStatus(
      String(participantSnap.data()?.serverStatus ?? "")
    );
    if (!(rawFrom in PARTICIPANT_STATUS_TO_APP)) {
      // 알 수 없는 상태는 정상 상태로 보정하지 않는다 (fail-closed).
      logger.error("blindMeeting participant status unknown", {
        meetingId,
        rawStatusLength: rawFrom.length,
      });
      throw new HttpsError(
        "failed-precondition",
        `blind_participant_status_unknown:${rawFrom}`
      );
    }
    const from = rawFrom as ParticipantStatus;

    // terminal meeting 게이트: 보관된 미팅은 어떤 참가자 전이도 불가,
    // 취소된 미팅은 취소 정산 계열 전이만 허용한다.
    const meetingRaw = String(
      meetingSnap.data()?.serverStatus ?? meetingSnap.data()?.status ?? ""
    );
    if (meetingRaw === "archived") {
      throw new HttpsError(
        "failed-precondition",
        "blind_meeting_archived_participant_frozen"
      );
    }
    if (
      meetingRaw === "cancelled" &&
      to !== "cancelled" &&
      to !== "no_show"
    ) {
      throw new HttpsError(
        "failed-precondition",
        `blind_meeting_cancelled_participant_transition_rejected:${from}->${to}`
      );
    }

    if (from === to) {
      // idempotent 재시도: 동반 필드(extra)만 갱신한다.
      tx.set(participantRef, buildParticipantPatchPayload(patch), {
        merge: true,
      });
      return;
    }
    if (!canTransitionParticipant(from, to)) {
      throw new HttpsError(
        "failed-precondition",
        `blind_participant_transition_rejected:${from}->${to}`
      );
    }
    tx.set(participantRef, buildParticipantPatchPayload(patch), {
      merge: true,
    });
  });
}

export type ParticipantDoc = {
  userId: string;
  status: ParticipantStatus;
  team: "teamA" | "teamB";
  checkedIn: boolean;
  checkedOut: boolean;
  attendance24h: string;
  attendance3h: string;
  isReplacement: boolean;
  /**
   * RES-08: a settlement (settleCancellation) that started and has not
   * recorded its completion yet — "no_show" or "cancelled", null otherwise.
   */
  settlementPending: "no_show" | "cancelled" | null;
  /** The settlement of this seat has been counted in the member's statistics. */
  settlementCounted: boolean;
};

export function readParticipantDoc(
  userId: string,
  raw: unknown
): ParticipantDoc | null {
  if (!isRecord(raw)) return null;
  return {
    userId,
    status: oneOf(
      Object.keys(PARTICIPANT_STATUS_TO_APP) as ParticipantStatus[],
      // legacy 결제 대기 상태는 읽기 시점에 canonical 로 정규화한다.
      normalizeLegacyParticipantStatus(asStr(raw.serverStatus, "")),
      "applied"
    ),
    team: raw.team === "teamB" ? "teamB" : "teamA",
    checkedIn: raw.checkInStatus === "completed",
    checkedOut: raw.checkOutStatus === "completed",
    attendance24h: asStr(raw.attendanceConfirmation24h, "pending"),
    attendance3h: asStr(raw.attendanceConfirmation3h, "pending"),
    isReplacement: raw.isReplacement === true,
    settlementPending:
      raw.settlementPending === "no_show" || raw.settlementPending === "cancelled"
        ? raw.settlementPending
        : null,
    settlementCounted: typeof raw.settlementStatsCounter === "string",
  };
}

export async function loadParticipants(
  meetingId: string
): Promise<ParticipantDoc[]> {
  const snap = await db()
    .collection(BLIND_MEETING_COLLECTIONS.meetings)
    .doc(meetingId)
    .collection(BLIND_MEETING_COLLECTIONS.participants)
    .get();
  const result: ParticipantDoc[] = [];
  for (const doc of snap.docs) {
    const participant = readParticipantDoc(doc.id, doc.data());
    if (participant) result.push(participant);
  }
  result.sort((a, b) => a.userId.localeCompare(b.userId));
  return result;
}

// -----------------------------------------------------------------------------
// 신청 문서
// -----------------------------------------------------------------------------

/** camelCase(앱 표기) → snake_case(서버 표기) 역매핑. 레거시 문서 파싱용. */
export const APP_STATUS_TO_SERVER: Record<string, ParticipantStatus> = Object.fromEntries(
  (Object.entries(PARTICIPANT_STATUS_TO_APP) as [ParticipantStatus, string][])
    .flatMap(([server, app]) => [
      [server, server],
      [app, server],
    ])
) as Record<string, ParticipantStatus>;

function buildApplicationPatchPayload(patch: {
  status?: ParticipantStatus;
  stage?: MatchingStage;
  open?: boolean;
  meetingId?: string | null;
  extra?: Record<string, unknown>;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    ...(patch.extra ?? {}),
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (patch.status) {
    payload.status = PARTICIPANT_STATUS_TO_APP[patch.status];
    payload.serverStatus = patch.status;
  }
  if (patch.stage) payload.stage = patch.stage;
  if (patch.open !== undefined) payload.open = patch.open;
  if (patch.meetingId !== undefined) payload.meetingId = patch.meetingId;
  return payload;
}

/**
 * 신청서 문서의 유일한 status writer (choke point).
 *
 * status가 포함된 patch는 단일 트랜잭션 안에서
 *   read → 상태 파싱(fail-closed) → 신청서 FSM 검증 → write
 * 를 수행한다. 문서가 없으면 최초 신청(`applied`)만 생성을 허용한다.
 * status가 없는 patch(stage/open/extra)는 기존처럼 merge.
 *
 * FSM을 통과하지 않는 예외는 자체 트랜잭션에서 검증을 마친 곳뿐:
 * - createMeetingFromProposal (open 신청 6개의 원자적 confirmed 클레임 —
 *   수락 단계가 없으므로 매칭 commit 이 곧 확정이다)
 * - respondReplacementOffer (open 신청의 confirmed 직접 합류)
 * - cancelOpenApplication (아래 전용 helper — applied/waitlisted→cancelled
 *   + 하트 환불 1회, 같은 트랜잭션)
 * - submitNewApplication (아래 전용 helper — 신규 submit 의 재신청
 *   invariant + FSM 검증을 연결 미팅 read 와 같은 트랜잭션에서 수행)
 */
export async function setApplication(
  userId: string,
  patch: {
    status?: ParticipantStatus;
    stage?: MatchingStage;
    open?: boolean;
    meetingId?: string | null;
    extra?: Record<string, unknown>;
  }
): Promise<void> {
  const ref = db()
    .collection(BLIND_MEETING_COLLECTIONS.applications)
    .doc(userId);

  if (!patch.status) {
    await ref.set(buildApplicationPatchPayload(patch), { merge: true });
    return;
  }

  const to = patch.status;
  await db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      // 최초 신청만 문서 생성을 허용한다.
      if (to !== "applied") {
        throw new HttpsError(
          "failed-precondition",
          `blind_application_missing_for_transition:${to}`
        );
      }
      tx.set(ref, buildApplicationPatchPayload(patch), { merge: true });
      return;
    }

    const rawFrom = normalizeLegacyParticipantStatus(
      String(snap.data()?.serverStatus ?? snap.data()?.status ?? "")
    );
    const from = APP_STATUS_TO_SERVER[rawFrom];
    if (from == null) {
      logger.error("blindMeeting application status unknown", {
        rawStatusLength: rawFrom.length,
      });
      throw new HttpsError(
        "failed-precondition",
        `blind_application_status_unknown:${rawFrom}`
      );
    }

    if (from === to) {
      tx.set(ref, buildApplicationPatchPayload(patch), { merge: true });
      return;
    }
    if (!canTransitionApplication(from, to)) {
      throw new HttpsError(
        "failed-precondition",
        `blind_application_transition_rejected:${from}->${to}`
      );
    }
    tx.set(ref, buildApplicationPatchPayload(patch), { merge: true });
  });
}

export const BLIND_MEETING_HEART_COST = 30;

// -----------------------------------------------------------------------------
// FND-ZONE-4 — apply-time campus life zone (생활권) gate
//
// The zone constraint is always enforced by the matcher (checkGroupConstraints:
// campusLifeZoneMissing / campusLifeZoneMismatch), so an applicant without a
// usable zone — or a friend party one of whose members has none, or whose
// members share none — can never be matched. Before this gate such an
// applicant paid 30H and waited forever. The refusal happens inside the paying
// transaction, before any write.
// -----------------------------------------------------------------------------

/**
 * Zones the matcher sees for a `users/{uid}` document. buildCandidate uses the
 * same function, so the gate and the matcher cannot disagree about who has a
 * usable zone.
 */
export function blindMeetingCampusLifeZones(user: unknown): string[] {
  if (!isRecord(user)) return [];
  const onboarding = isRecord(user.onboarding) ? user.onboarding : {};
  return readPersistedCampusLifeZones(onboarding.campusLifeZones);
}

/**
 * The applicant has no usable zone. The word "생활권" is what the client's
 * zone repair prompt keys on (see CAMPUS_LIFE_ZONE_REQUIRED_MESSAGE).
 */
export const BLIND_MEETING_ZONE_REQUIRED_MESSAGE =
  "생활권 정보가 필요해요. 프로필에서 학년·학과 정보를 먼저 등록해주세요.";

/** A friend-party member (not the caller) has no usable zone. */
export const BLIND_MEETING_PARTY_ZONE_REQUIRED_MESSAGE =
  "팀원 중 생활권 정보가 없는 친구가 있어요. 친구가 학년·학과 정보를 등록한 뒤 다시 시도해주세요.";

/**
 * Every member has a zone but the party shares none. Nothing to repair, so it
 * avoids the word the repair prompt keys on (as CAMPUS_LIFE_ZONE_MISMATCH_MESSAGE).
 */
export const BLIND_MEETING_PARTY_ZONE_MISMATCH_MESSAGE =
  "팀원들이 함께 만날 수 있는 캠퍼스가 달라 팀 신청을 진행할 수 없어요.";

/**
 * Pure verdict: the refusal message, or null when the applicant (and the
 * friend party, when there is one) can be matched as far as zones go.
 * `partyMembers` holds the OTHER members' users documents (undefined / null
 * for a missing document: fail closed).
 */
export function blindMeetingZoneRefusal(params: {
  applicant: unknown;
  partyMembers: unknown[];
}): string | null {
  const own = blindMeetingCampusLifeZones(params.applicant);
  if (own.length === 0) return BLIND_MEETING_ZONE_REQUIRED_MESSAGE;
  let shared = own;
  for (const member of params.partyMembers) {
    const zones = new Set(blindMeetingCampusLifeZones(member));
    if (zones.size === 0) return BLIND_MEETING_PARTY_ZONE_REQUIRED_MESSAGE;
    shared = shared.filter((zone) => zones.has(zone));
  }
  return shared.length === 0 ? BLIND_MEETING_PARTY_ZONE_MISMATCH_MESSAGE : null;
}

/**
 * Transaction read step of the gate: re-reads the other party members' users
 * documents and throws the `failed-precondition` before the caller charges.
 * Must run before the first write of the transaction.
 */
async function assertBlindMeetingZonesInTx(
  tx: FirebaseFirestore.Transaction,
  params: { userId: string; userData: unknown; partyMemberIds: string[] }
): Promise<void> {
  const firestore = db();
  const otherIds = [...new Set(params.partyMemberIds)].filter(
    (id) => id.length > 0 && id !== params.userId
  );
  const otherSnaps =
    otherIds.length > 0
      ? await tx.getAll(
          ...otherIds.map((id) => firestore.collection("users").doc(id))
        )
      : [];
  const refusal = blindMeetingZoneRefusal({
    applicant: params.userData,
    partyMembers: otherSnaps.map((snap) => snap.data() ?? null),
  });
  if (refusal != null) throw new HttpsError("failed-precondition", refusal);
}

// -----------------------------------------------------------------------------
// D-H (AUD-03): the caller's friend-party binding, decided before any charge
//
// A party stays `matched` (and its memberships active) for as long as its
// meeting lives. The end of the meeting releases it
// (releasePartiesOfEndedMeeting). The paying transactions do not rely on that
// having happened: they read the binding themselves and
//  - a party matched to a meeting that is over (or gone) is released in the
//    same transaction, and the caller applies alone;
//  - a caller whose own seat in a still-running meeting was vacated is
//    detached from that party (the others keep it until the meeting ends);
//  - a caller who still holds a seat in a running meeting is refused BEFORE
//    the charge, with a stable code.
// -----------------------------------------------------------------------------

export const REAPPLICATION_BLOCKED_ACTIVE_MEETING_CODE =
  "BLIND_REAPPLICATION_BLOCKED_ACTIVE_MEETING";

export type PartyBindingPlan = {
  /** The caller's live (forming / locked / ready) party; null = applies alone. */
  partyId: string | null;
  /** Accepted members of that party (empty when the caller applies alone). */
  memberIds: string[];
  /**
   * A `matched` party that no longer binds the caller: released as a whole
   * (its meeting is over) or left by the caller alone (seat vacated).
   */
  staleMatchedPartyId: string | null;
  /** Write step. Call it after the last read of the transaction. */
  write: () => void;
};

/** The write of "this matched party is over": party, memberships, matching doc. */
function releaseMatchedPartyInTx(
  tx: FirebaseFirestore.Transaction,
  firestore: FirebaseFirestore.Firestore,
  params: {
    partyId: string;
    meetingId: string | null;
    reason: string;
    membershipSnaps: readonly FirebaseFirestore.DocumentSnapshot[];
  }
): void {
  tx.set(
    firestore.collection(BLIND_MEETING_COLLECTIONS.parties).doc(params.partyId),
    {
      status: "cancelled",
      meetingId: null,
      releasedFromMeetingId: params.meetingId,
      cancelReason: params.reason,
      cancelledAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
  for (const snap of params.membershipSnaps) {
    // Only a membership that exists and still points at this party: a deleted
    // account's membership document must not come back.
    if (!snap.exists || snap.data()?.partyId !== params.partyId) continue;
    tx.set(
      snap.ref,
      { active: false, updatedAt: FieldValue.serverTimestamp() },
      { merge: true }
    );
  }
  tx.delete(
    firestore
      .collection(BLIND_MEETING_COLLECTIONS.partyMatching)
      .doc(params.partyId)
  );
}

/**
 * Transaction read step. Every document is read by id; nothing is written
 * until the caller invokes `write()`.
 */
export async function planPartyBindingInTx(
  tx: FirebaseFirestore.Transaction,
  userId: string,
  firestore: FirebaseFirestore.Firestore = db()
): Promise<PartyBindingPlan> {
  const none: PartyBindingPlan = {
    partyId: null,
    memberIds: [],
    staleMatchedPartyId: null,
    write: () => undefined,
  };
  const membershipRef = firestore
    .collection(BLIND_MEETING_COLLECTIONS.partyMemberships)
    .doc(userId);
  const membershipSnap = await tx.get(membershipRef);
  const partyId = asTrimmedOrNull(membershipSnap.data()?.partyId);
  if (!partyId || membershipSnap.data()?.active !== true) return none;
  const partySnap = await tx.get(
    firestore.collection(BLIND_MEETING_COLLECTIONS.parties).doc(partyId)
  );
  const party = partySnap.data() ?? {};
  if (!partySnap.exists || party.status === "cancelled") return none;
  const accepted = asStrArray(party.acceptedUserIds);
  if (!accepted.includes(userId)) return none;
  if (party.status !== "matched") {
    return { ...none, partyId, memberIds: accepted };
  }

  const meetingId = asTrimmedOrNull(party.meetingId);
  const meetingRef =
    meetingId == null
      ? null
      : firestore.collection(BLIND_MEETING_COLLECTIONS.meetings).doc(meetingId);
  const membershipRefs = accepted.map((id) =>
    firestore.collection(BLIND_MEETING_COLLECTIONS.partyMemberships).doc(id)
  );
  const snaps = await tx.getAll(
    ...(meetingRef == null
      ? []
      : [
          meetingRef,
          meetingRef
            .collection(BLIND_MEETING_COLLECTIONS.participants)
            .doc(userId),
        ]),
    ...membershipRefs
  );
  const meetingSnap = meetingRef == null ? null : snaps[0];
  const seatSnap = meetingRef == null ? null : snaps[1];
  const membershipSnaps = snaps.slice(meetingRef == null ? 0 : 2);
  const meeting =
    meetingId != null && meetingSnap?.exists
      ? readMeetingDoc(meetingId, meetingSnap.data())
      : null;

  if (meeting == null || isMeetingSettled(meeting.status)) {
    return {
      ...none,
      staleMatchedPartyId: partyId,
      write: () =>
        releaseMatchedPartyInTx(tx, firestore, {
          partyId,
          meetingId,
          reason: "meeting_ended",
          membershipSnaps,
        }),
    };
  }
  if (
    seatSnap == null ||
    !seatSnap.exists ||
    isVacatedSeatServerStatus(seatSnap.data()?.serverStatus)
  ) {
    return {
      ...none,
      staleMatchedPartyId: partyId,
      write: () => {
        tx.set(
          membershipRef,
          { active: false, updatedAt: FieldValue.serverTimestamp() },
          { merge: true }
        );
      },
    };
  }
  throw new HttpsError(
    "failed-precondition",
    "이미 진행 중인 미팅이 있어 새로 신청할 수 없어요. " +
      `(${REAPPLICATION_BLOCKED_ACTIVE_MEETING_CODE})`,
    { code: REAPPLICATION_BLOCKED_ACTIVE_MEETING_CODE, meetingId }
  );
}

/**
 * The caller's binding to a `matched` party, resolved outside a paying
 * transaction (party entry points, the submit handler): "free" when the
 * caller has no such binding any more (a party of an ended meeting was
 * released, or the caller's vacated seat was detached), "live" when the
 * caller still holds a seat in a running meeting. Nothing is charged here.
 */
export async function resolveMatchedPartyBinding(
  userId: string
): Promise<"free" | "live"> {
  const firestore = db();
  try {
    await firestore.runTransaction(async (tx) => {
      const plan = await planPartyBindingInTx(tx, userId, firestore);
      plan.write();
    });
    return "free";
  } catch (error) {
    const details = (error as { details?: { code?: string } }).details;
    if (details?.code === REAPPLICATION_BLOCKED_ACTIVE_MEETING_CODE) return "live";
    throw error;
  }
}

/**
 * D-H (AUD-03): after a meeting ended — normal completion, the system's
 * cancellation, the closure after the attendance deadline — no friend party
 * matched to it stays in the active set. Each party is released in its own
 * transaction (found by a query OUTSIDE it, re-read by id inside); a party
 * that is not `matched` to this meeting any more is left alone. No
 * application is touched and no heart moves. Idempotent.
 */
export async function releasePartiesOfEndedMeeting(
  meetingId: string,
  reason: string
): Promise<number> {
  const firestore = db();
  const bound = await firestore
    .collection(BLIND_MEETING_COLLECTIONS.parties)
    .where("meetingId", "==", meetingId)
    .where("status", "==", "matched")
    .get();
  let released = 0;
  for (const doc of bound.docs) {
    const done = await firestore.runTransaction(async (tx) => {
      const partySnap = await tx.get(doc.ref);
      const party = partySnap.data() ?? {};
      if (
        !partySnap.exists ||
        party.status !== "matched" ||
        asTrimmedOrNull(party.meetingId) !== meetingId
      ) {
        return false;
      }
      const memberIds = asStrArray(party.acceptedUserIds);
      const membershipSnaps =
        memberIds.length > 0
          ? await tx.getAll(
              ...memberIds.map((id) =>
                firestore
                  .collection(BLIND_MEETING_COLLECTIONS.partyMemberships)
                  .doc(id)
              )
            )
          : [];
      releaseMatchedPartyInTx(tx, firestore, {
        partyId: doc.id,
        meetingId,
        reason,
        membershipSnaps,
      });
      return true;
    });
    if (done) released += 1;
  }
  return released;
}

/**
 * D-H (AUD-03): the part of the re-application eligibility that looks at the
 * meeting an application is still linked to. One check for both paying
 * transactions — the DNA start (where the hearts are deducted) and the
 * submit — so a member who still holds a seat is refused BEFORE the charge
 * and never after it. Reads by id only; writes nothing.
 */
async function assertNoMeetingLinkedApplicationInTx(
  tx: FirebaseFirestore.Transaction,
  firestore: FirebaseFirestore.Firestore,
  previous: ParticipantStatus,
  existingMeetingId: string | null
): Promise<void> {
  if (!ACTIVE_APPLICATION_STATUSES.includes(previous)) return;
  if (existingMeetingId == null) {
    if (MEETING_BOUND_APPLICATION_STATUSES.includes(previous)) {
      logger.error(
        "blindMeeting submit blocked: active application without meeting link",
        { status: previous }
      );
      throw new HttpsError(
        "failed-precondition",
        `blind_application_active_without_meeting:${previous}`
      );
    }
    return;
  }
  const meetingSnap = await tx.get(
    firestore
      .collection(BLIND_MEETING_COLLECTIONS.meetings)
      .doc(existingMeetingId)
  );
  const meeting = readMeetingDoc(existingMeetingId, meetingSnap.data());
  if (meeting == null) {
    logger.error("blindMeeting submit blocked: linked meeting missing", {
      status: previous,
    });
    throw new HttpsError(
      "failed-precondition",
      `blind_application_meeting_link_missing:${previous}`
    );
  }
  if (!isMeetingSettled(meeting.status)) {
    // 진행 중 미팅(확정 포함)에 귀속된 신청서는 덮어쓰지 않는다. D-G: the
    // text no longer points at a cancel request (there is none once the room
    // is open).
    throw new HttpsError(
      "failed-precondition",
      "이미 진행 중인 미팅이 있어 새로 신청할 수 없어요. " +
        `(blind_reapplication_blocked_active_meeting:${previous})`,
      {
        code: REAPPLICATION_BLOCKED_ACTIVE_MEETING_CODE,
        meetingId: existingMeetingId,
      }
    );
  }
  // settle 된 미팅인데 신청서가 active 로 남은 불일치 — 자동 수선하지 않고
  // 차단 + 로그로 드러낸다.
  logger.error(
    "blindMeeting submit blocked: active application on settled meeting",
    { applicationStatus: previous, meetingStatus: meeting.status }
  );
  throw new HttpsError(
    "failed-precondition",
    `blind_application_stale_meeting_link:${previous}->${meeting.status}`
  );
}

function heartBalanceFromSnapshot(snapshot: DocumentSnapshot): number {
  const raw = snapshot.get("heartBalance");
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0
    ? Math.floor(raw)
    : 0;
}

type BlindMeetingDnaDraftFields = {
  conversationAtmosphere?: string;
  conversationInitiative?: string;
  meetingPurpose?: string;
  alcoholCompanionPreference?: string;
  smokingCompanionPreference?: string;
};

/**
 * DNA 작성 시작 시 30H를 한 번만 차감하고, 작성 진행 문서를 만든다.
 *
 * 이 상태는 실제 신청(open 후보군)과 분리되어 있어 작성 중인 사용자가
 * 매칭에 노출되지 않는다. 같은 진행 문서로 재시도하면 잔액을 다시
 * 차감하지 않고 기존 상태를 반환한다.
 */
export async function startPaidBlindMeetingDna(userId: string): Promise<{
  charged: boolean;
  heartBalance: number;
  heartChargeCount: number;
}> {
  const firestore = db();
  const draftRef = firestore
    .collection(BLIND_MEETING_COLLECTIONS.dnaDrafts)
    .doc(userId);
  const applicationRef = firestore
    .collection(BLIND_MEETING_COLLECTIONS.applications)
    .doc(userId);
  const userRef = firestore.collection("users").doc(userId);

  return firestore.runTransaction(async (tx) => {
    const [draftSnap, applicationSnap, userSnap] = await Promise.all([
      tx.get(draftRef),
      tx.get(applicationRef),
      tx.get(userRef),
    ]);
    if (!userSnap.exists) {
      throw new HttpsError("not-found", "사용자 정보를 찾을 수 없어요.");
    }
    const userData = (userSnap.data() ?? {}) as Record<string, unknown>;
    // 결제 트랜잭션 안에서 최신 프로필을 확인한다. 이 검사를 차감보다 먼저
    // 수행해야 음주·흡연 정보가 비어 있는 사용자의 하트가 줄지 않는다.
    if (!hasRequiredLifestyle(userData.onboarding)) {
      throw new HttpsError(
        "failed-precondition",
        "프로필의 음주·흡연 정보를 먼저 등록해주세요."
      );
    }
    // D-H (AUD-03): the friend-party binding is decided before the charge. A
    // caller who still holds a seat in a running meeting is refused here; a
    // party of an ended meeting is released by this transaction.
    const partyBinding = await planPartyBindingInTx(tx, userId, firestore);
    // FND-ZONE-4: a zone-less applicant (or party) is never matched; refuse
    // before the 30H charge below.
    await assertBlindMeetingZonesInTx(tx, {
      userId,
      userData,
      partyMemberIds: partyBinding.memberIds,
    });

    const existingApplication =
      (applicationSnap.data() ?? {}) as Record<string, unknown>;
    const applicationMeetingId = asTrimmedOrNull(
      existingApplication.meetingId
    );
    if (applicationSnap.exists && existingApplication.open === true && !applicationMeetingId) {
      throw new HttpsError(
        "failed-precondition",
        "이미 진행 중인 블라인드 미팅 신청이 있어요."
      );
    }

    const existingDraft = (draftSnap.data() ?? {}) as Record<string, unknown>;
    const existingDraftStatus = asStr(existingDraft.status, "");
    const existingDraftChargeCount = Math.max(
      0,
      Math.floor(asNum(existingDraft.heartChargeCount, 0))
    );
    // "최종 신청 완료" 플래그는 아직 살아 있는 신청에서만 의미가 있다. 취소·
    // 완료·노쇼 등 terminal 신청에 남은 플래그를 그대로 믿으면 이어쓰기 초안을
    // 매번 지우고 새로 차감해 재진입마다 이중 차감된다.
    const existingApplicationStatus =
      APP_STATUS_TO_SERVER[
        normalizeLegacyParticipantStatus(
          asStr(existingApplication.serverStatus ?? existingApplication.status, "")
        )
      ] ?? null;
    const applicationCompleted =
      existingApplication.dnaApplicationCompleted === true &&
      existingApplicationStatus != null &&
      ACTIVE_APPLICATION_STATUSES.includes(existingApplicationStatus);
    // 살아 있는 최종 신청이 이미 있다 (미팅에 묶였거나, 파티원을 기다리는 중).
    // 신청서는 사용자당 하나라 여기서 새 DNA 를 시작할 수 없는데, 위의 open
    // 검사는 그 둘을 걸러내지 못한다 (둘 다 open 이 아니다). 그대로 내려가면
    // 호출할 때마다 새 spend id 로 30H 가 다시 차감되고, 이어지는 최종 신청은
    // 거부되므로 돌려받을 경로도 없다. 차감 전에 거부한다. DNA·날짜 수정은
    // 차감 없는 수정 경로(updatePaidBlindMeetingApplication)를 쓴다.
    if (applicationCompleted) {
      throw new HttpsError(
        "failed-precondition",
        "이미 진행 중인 블라인드 미팅 신청이 있어요."
      );
    }
    // D-H (AUD-03): eligibility before the deduction. An application that is
    // still linked to a meeting is refused here with the submit's own check;
    // it used to be charged for the DNA start and refused at the submit.
    if (applicationSnap.exists && existingApplicationStatus != null) {
      await assertNoMeetingLinkedApplicationInTx(
        tx,
        firestore,
        existingApplicationStatus,
        applicationMeetingId
      );
    }
    if (
      draftSnap.exists &&
      existingDraftStatus === "in_progress" &&
      existingDraftChargeCount > 0
    ) {
      partyBinding.write();
      return {
        charged: false,
        heartBalance: heartBalanceFromSnapshot(userSnap),
        heartChargeCount: existingDraftChargeCount,
      };
    }

    const previousApplicationChargeCount = Math.max(
      0,
      Math.floor(asNum(existingApplication.heartChargeCount, 0))
    );
    const chargeCount = Math.max(
      previousApplicationChargeCount,
      existingDraftChargeCount
    ) + 1;
    const spendRef = firestore
      .collection("heartTransactions")
      .doc(
        createHash("sha256")
          .update(`blind_meeting:${userId}:${chargeCount}`)
          .digest("hex")
      );
    const spendSnap = await tx.get(spendRef);
    if (spendSnap.exists) {
      throw new HttpsError(
        "already-exists",
        "이미 처리된 블라인드 미팅 결제가 있어요. 잠시 후 다시 시도해주세요."
      );
    }

    let heartBalance = Math.max(0, Math.floor(heartBalanceFromSnapshot(userSnap)));
    if (heartBalance < BLIND_MEETING_HEART_COST) {
      throw new HttpsError(
        "resource-exhausted",
        `하트가 부족해요. 3:3 블라인드 신청에는 ${BLIND_MEETING_HEART_COST}H가 필요해요.`
      );
    }
    heartBalance -= BLIND_MEETING_HEART_COST;
    // Every read of the transaction is done.
    partyBinding.write();
    tx.set(
      userRef,
      {
        heartBalance,
        heartBalanceUpdatedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    tx.create(spendRef, {
      uid: userId,
      feature: "blind_meeting",
      resourceId: userId,
      amount: BLIND_MEETING_HEART_COST,
      heartBalanceAfter: heartBalance,
      createdAt: FieldValue.serverTimestamp(),
    });
    tx.set(
      draftRef,
      {
        userId,
        status: "in_progress",
        heartCost: BLIND_MEETING_HEART_COST,
        heartChargeCount: chargeCount,
        updatedAt: FieldValue.serverTimestamp(),
        ...(!draftSnap.exists
          ? { createdAt: FieldValue.serverTimestamp() }
          : {}),
      },
      { merge: true }
    );
    return {
      charged: true,
      heartBalance,
      heartChargeCount: chargeCount,
    };
  });
}

/** 작성 중인 DNA 답변을 저장한다. 결제·신청 상태는 이 함수에서 변경하지 않는다. */
export async function saveBlindMeetingDnaDraft(
  userId: string,
  fields: BlindMeetingDnaDraftFields
): Promise<void> {
  const draftRef = db()
    .collection(BLIND_MEETING_COLLECTIONS.dnaDrafts)
    .doc(userId);
  await db().runTransaction(async (tx) => {
    const draftSnap = await tx.get(draftRef);
    const raw = (draftSnap.data() ?? {}) as Record<string, unknown>;
    if (
      !draftSnap.exists ||
      asStr(raw.status, "") !== "in_progress" ||
      asNum(raw.heartChargeCount, 0) <= 0
    ) {
      throw new HttpsError(
        "failed-precondition",
        "진행 중인 미팅 DNA 작성을 찾을 수 없어요."
      );
    }
    tx.set(
      draftRef,
      {
        ...fields,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  });
}

/**
 * 신규 블라인드 미팅 신청·DNA 저장·30H 차감을 하나의 트랜잭션으로
 * 처리한다. 네트워크 재시도로 이미 열린 신청을 다시 제출하면 재차감하지
 * 않고, 취소/완료 후 새 신청은 새로 차감한다.
 */
export async function createPaidBlindMeetingApplication(params: {
  userId: string;
  dnaPayload: Record<string, unknown>;
  requestedDateKeys: string[];
  prefersAlcoholFree: boolean;
  waitlistOptIn: boolean;
  partyId?: string | null;
  partyMemberIds?: string[];
}): Promise<void> {
  const heartCost = BLIND_MEETING_HEART_COST;
  const firestore = db();
  const applicationRef = firestore
    .collection(BLIND_MEETING_COLLECTIONS.applications)
    .doc(params.userId);
  const dnaRef = firestore
    .collection(BLIND_MEETING_COLLECTIONS.dna)
    .doc(params.userId);
  const draftRef = firestore
    .collection(BLIND_MEETING_COLLECTIONS.dnaDrafts)
    .doc(params.userId);
  const userRef = firestore.collection("users").doc(params.userId);

  await firestore.runTransaction(async (tx) => {
    const [applicationSnap, userSnap, draftSnap] = await Promise.all([
      tx.get(applicationRef),
      tx.get(userRef),
      tx.get(draftRef),
    ]);
    if (!userSnap.exists) {
      throw new HttpsError("not-found", "사용자 정보를 찾을 수 없어요.");
    }
    // D-H (AUD-03): eligibility before any deduction. The handler read the
    // caller's party outside this transaction; a party that was matched to a
    // meeting that is over is released here and the application is a solo
    // one, and a caller who still holds a seat in a running meeting is
    // refused before the charge.
    const partyBinding = await planPartyBindingInTx(tx, params.userId, firestore);
    const partyIsStale =
      params.partyId != null &&
      params.partyId === partyBinding.staleMatchedPartyId;
    const partyId = partyIsStale ? null : params.partyId ?? null;
    const declaredMemberIds = partyIsStale
      ? [params.userId]
      : params.partyMemberIds ?? [];
    // FND-ZONE-4: refuse before the charge and before the application is
    // written. The party roster is the one the application records.
    await assertBlindMeetingZonesInTx(tx, {
      userId: params.userId,
      userData: userSnap.data(),
      partyMemberIds: partyId ? declaredMemberIds : [],
    });

    const existing = (applicationSnap.data() ?? {}) as Record<string, unknown>;
    const existingMeetingId = asTrimmedOrNull(existing.meetingId);
    const isOpenRetry =
      applicationSnap.exists && existing.open === true && !existingMeetingId;
    const isSamePartyWaitingRetry =
      applicationSnap.exists &&
      existing.open !== true &&
      !existingMeetingId &&
      typeof partyId === "string" &&
      partyId.length > 0 &&
      existing.partyId === partyId &&
      (existing.stage === "waitingForPartyMembers" ||
        existing.stage === "waitingForCommonDates");
    if (applicationSnap.exists && !isOpenRetry && !isSamePartyWaitingRetry) {
      const rawStatus = asStr(existing.serverStatus ?? existing.status, "");
      const previous = APP_STATUS_TO_SERVER[rawStatus];
      if (previous == null) {
        throw new HttpsError(
          "failed-precondition",
          "현재 신청 상태에서는 새로 신청할 수 없어요."
        );
      }
      // 재신청 invariant: FSM 전이표만 보면 invited/accepted/confirmed→applied
      // 가 합법이지만(초대 거절·미팅 취소 재오픈 경로), 신규 유료 신청이 이
      // edge 를 타면 active invitation/meeting 에 귀속된 신청이 덮어써져
      // 미팅과 신청 lifecycle 이 분리된다. 신청서와 연결 미팅을 같은
      // 트랜잭션에서 읽어 business invariant 를 먼저 fail-closed 로 검증한다.
      await assertNoMeetingLinkedApplicationInTx(
        tx,
        firestore,
        previous,
        existingMeetingId
      );
      if (!canTransitionApplication(previous, "applied")) {
        throw new HttpsError(
          "failed-precondition",
          "현재 신청 상태에서는 새로 신청할 수 없어요."
        );
      }
    }

    let heartBalance = asNum(userSnap.get("heartBalance"), 0);
    let chargeCount = Math.max(
      0,
      Math.floor(asNum(existing.heartChargeCount, 0))
    );
    const draft = (draftSnap.data() ?? {}) as Record<string, unknown>;
    const draftChargeCount = Math.max(
      0,
      Math.floor(asNum(draft.heartChargeCount, 0))
    );
    const hasPaidDraft =
      draftSnap.exists &&
      asStr(draft.status, "") === "in_progress" &&
      draftChargeCount > 0;
    chargeCount = Math.max(chargeCount, draftChargeCount);
    // Every read of the transaction is done.
    partyBinding.write();
    if (!isOpenRetry && !isSamePartyWaitingRetry && !hasPaidDraft) {
      heartBalance = Math.max(0, Math.floor(heartBalance));
      if (heartBalance < heartCost) {
        throw new HttpsError(
          "resource-exhausted",
          `하트가 부족해요. 3:3 블라인드 신청에는 ${heartCost}H가 필요해요.`
        );
      }
      heartBalance -= heartCost;
      chargeCount += 1;
      tx.set(
        userRef,
        {
          heartBalance,
          heartBalanceUpdatedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      const spendRef = firestore
        .collection("heartTransactions")
        .doc(
          createHash("sha256")
            .update(`blind_meeting:${params.userId}:${chargeCount}`)
            .digest("hex")
        );
      tx.create(spendRef, {
        uid: params.userId,
        feature: "blind_meeting",
        resourceId: params.userId,
        amount: heartCost,
        heartBalanceAfter: heartBalance,
        createdAt: FieldValue.serverTimestamp(),
      });
    }

    tx.set(
      dnaRef,
      {
        ...params.dnaPayload,
        updatedAt: FieldValue.serverTimestamp(),
        ...(!applicationSnap.exists
          ? { createdAt: FieldValue.serverTimestamp() }
          : {}),
      },
      { merge: true }
    );
    tx.set(
      applicationRef,
      buildApplicationPatchPayload({
        status: "applied",
        stage: partyId ? "waitingForPartyMembers" : "searchingCandidates",
        open: !partyId,
        meetingId: null,
        extra: {
          // 이전 취소/매칭 기록은 새 신청에 이어지면 안 된다 (stale 환불 표시 방지).
          heartRefundedAmount: FieldValue.delete(),
          heartRefundedChargeCount: FieldValue.delete(),
          heartRefundedAt: FieldValue.delete(),
          cancelledAt: FieldValue.delete(),
          matchedAt: FieldValue.delete(),
          userId: params.userId,
          requestedDateKeys: params.requestedDateKeys,
          availabilityMode: BLIND_MEETING_AVAILABILITY_MODE_DATE_ONLY,
          scheduleSelectionVersion: BLIND_MEETING_SCHEDULE_SELECTION_VERSION,
          prefersAlcoholFree: params.prefersAlcoholFree,
          waitlistOptIn: params.waitlistOptIn,
          appliedAt: FieldValue.serverTimestamp(),
          heartCost,
          heartChargeCount: chargeCount,
          dnaApplicationCompleted: true,
          partyId,
          partyMemberIds:
            declaredMemberIds.length > 0 ? declaredMemberIds : [params.userId],
          partySize: Math.max(1, declaredMemberIds.length),
          partyReady: !partyId,
        },
      }),
      { merge: true }
    );
    if (draftSnap.exists) {
      // 최종 신청이 완료되면 작성 중 상태를 제거해 다음 신청은 새 결제로
      // 시작하도록 한다. 트랜잭션 안에서 신청 저장과 함께 처리된다.
      tx.delete(draftRef);
    }
  });
}

/**
 * 미팅에 귀속된 신청서를 시스템이 open pool 로 재오픈한다 (초대 거절·미팅
 * 취소 경로). 이미 재오픈됐거나 다른 미팅에 귀속됐으면 덮어쓰지 않고,
 * terminal 상태는 사용자가 직접 재신청해야 하며 시스템이 되살리지 않는다.
 */
export async function reopenApplicationIfBoundTo(
  userId: string,
  meetingId: string,
  extra: Record<string, unknown> = {}
): Promise<boolean> {
  const ref = db()
    .collection(BLIND_MEETING_COLLECTIONS.applications)
    .doc(userId);
  return db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return false;
    const raw = (snap.data() ?? {}) as Record<string, unknown>;

    const boundMeetingId =
      typeof raw.meetingId === "string" ? raw.meetingId.trim() : "";
    if (boundMeetingId !== meetingId) {
      logger.info("blindMeeting application reopen skipped: not bound", {
        stillBound: boundMeetingId.length > 0,
      });
      return false;
    }

    const rawStatus = normalizeLegacyParticipantStatus(
      String(raw.serverStatus ?? raw.status ?? "")
    );
    const from = APP_STATUS_TO_SERVER[rawStatus];
    if (from == null) {
      logger.error("blindMeeting application status unknown", {
        rawStatusLength: rawStatus.length,
      });
      throw new HttpsError(
        "failed-precondition",
        `blind_application_status_unknown:${rawStatus}`
      );
    }
    if (
      !MEETING_BOUND_APPLICATION_STATUSES.includes(from) ||
      !canTransitionApplication(from, "applied")
    ) {
      logger.info("blindMeeting application reopen skipped", { from });
      return false;
    }

    tx.set(
      ref,
      buildApplicationPatchPayload({
        status: "applied",
        stage: "searchingCandidates",
        open: true,
        meetingId: null,
        extra,
      }),
      { merge: true }
    );
    return true;
  });
}

// -----------------------------------------------------------------------------
// 하트 환불 (신청 취소 전용)
//
// 신청에 쓴 하트(DNA 시작 시 30H, ledger `heartTransactions/{spendId}`)는
// 매칭 전 신청 취소가 성공할 때 정확히 한 번 돌려준다.
//  - 환불 ledger id 는 spend 와 같은 chargeCount 에서 결정된다 → 중복 취소·
//    네트워크 재시도에도 두 번째 환불이 생기지 않는다.
//  - 원래 spend ledger 가 없으면(과거 무료 신청 등) 환불하지 않는다 (fail-closed).
//  - 신청 취소 tx 와 같은 트랜잭션에서 write 하므로 "취소됐는데 환불 없음" /
//    "환불됐는데 취소 안 됨" 상태가 생기지 않는다.
// -----------------------------------------------------------------------------

export function blindMeetingHeartSpendId(
  userId: string,
  chargeCount: number
): string {
  return createHash("sha256")
    .update(`blind_meeting:${userId}:${chargeCount}`)
    .digest("hex");
}

export function blindMeetingHeartRefundId(
  userId: string,
  chargeCount: number
): string {
  return createHash("sha256")
    .update(`blind_meeting_heart_refund:${userId}:${chargeCount}`)
    .digest("hex");
}

/**
 * D-I (AUD-10) — what a refund is measured against.
 *
 * A refund returns hearts of ONE identified deduction: the spend ledger entry
 * of the application (`heartTransactions/{blindMeetingHeartSpendId}`). The
 * amount is `max(0, actual deduction − refunds already made for it)`, never a
 * constant. Each refund REQUEST has its own deterministic ledger id (same
 * request = no second entry); the cumulative `refundedAmount` kept on the
 * spend entry caps the total across request ids and across every refund path
 * (application cancel, party cancel / dissolution, replacement-timeout
 * cancel). Free participation, a deduction that cannot be identified and a
 * deduction that is already fully returned get nothing.
 */
export type HeartRefundRequest =
  /** The applicant's own cancel before a match (also party cancel / dissolution). */
  | { kind: "application_cancel" }
  /** The system cancelled the meeting because no replacement was found. */
  | { kind: "replacement_cancel"; meetingId: string };

const APPLICATION_CANCEL_REFUND: HeartRefundRequest = {
  kind: "application_cancel",
};

export function blindMeetingReplacementCancelRefundId(
  meetingId: string,
  userId: string
): string {
  return createHash("sha256")
    .update(`blind_meeting_replacement_cancel:${meetingId}:${userId}`)
    .digest("hex");
}

/** Ledger id of one refund request (the ids both paths have always used). */
export function blindMeetingRefundRequestId(
  userId: string,
  chargeCount: number,
  request: HeartRefundRequest
): string {
  return request.kind === "replacement_cancel"
    ? blindMeetingReplacementCancelRefundId(request.meetingId, userId)
    : blindMeetingHeartRefundId(userId, chargeCount);
}

export type HeartRefundDecision = {
  applicable: boolean;
  reason:
    | "refund"
    | "no_charge"
    | "spend_missing"
    | "already_refunded"
    | "fully_refunded";
  chargeCount: number;
  amount: number;
};

function nonNegativeInt(value: unknown): number {
  return Math.max(0, Math.floor(asNum(value, 0)));
}

/**
 * 순수 판정: 신청서 raw 와 ledger 상태만으로 환불 여부와 금액을 정한다.
 * (unit test 대상. 트랜잭션 read 는 readHeartRefundContext 가 한다.)
 *
 *  - `spendAmount`: `amount` of the spend ledger entry — the actual deduction.
 *    Missing, not a number or not positive = the original deduction cannot be
 *    identified (`spend_missing`).
 *  - `refundExists`: the ledger entry of THIS request already exists.
 *  - `refundedAmount`: hearts already returned for that deduction by any
 *    request.
 */
export function decideHeartRefund(params: {
  applicationRaw: Record<string, unknown>;
  spendExists: boolean;
  refundExists: boolean;
  spendAmount: unknown;
  refundedAmount?: number;
}): HeartRefundDecision {
  const chargeCount = nonNegativeInt(params.applicationRaw.heartChargeCount);
  const recordedCost = nonNegativeInt(params.applicationRaw.heartCost);
  if (chargeCount <= 0 || recordedCost <= 0) {
    return { applicable: false, reason: "no_charge", chargeCount, amount: 0 };
  }
  const deducted = nonNegativeInt(params.spendAmount);
  if (!params.spendExists || deducted <= 0) {
    return { applicable: false, reason: "spend_missing", chargeCount, amount: 0 };
  }
  if (params.refundExists) {
    return {
      applicable: false,
      reason: "already_refunded",
      chargeCount,
      amount: 0,
    };
  }
  const amount = Math.max(0, deducted - nonNegativeInt(params.refundedAmount));
  if (amount <= 0) {
    return { applicable: false, reason: "fully_refunded", chargeCount, amount: 0 };
  }
  return { applicable: true, reason: "refund", chargeCount, amount };
}

export type HeartRefundContext = {
  userId: string;
  decision: HeartRefundDecision;
  heartBalanceBefore: number;
  userExists: boolean;
  spendId: string | null;
  /** The request this context was read for. */
  request: HeartRefundRequest;
  /** Ledger id of this request (null when nothing was charged). */
  refundId: string | null;
  /** Hearts already returned for the deduction when the context was read. */
  refundedBefore: number;
};

/** Ledger documents one refund decision reads (all by id). */
function heartRefundLedgerRefs(
  firestore: FirebaseFirestore.Firestore,
  userId: string,
  chargeCount: number,
  request: HeartRefundRequest
): FirebaseFirestore.DocumentReference[] {
  const ledger = firestore.collection("heartTransactions");
  const refs = [
    ledger.doc(blindMeetingHeartSpendId(userId, chargeCount)),
    ledger.doc(blindMeetingHeartRefundId(userId, chargeCount)),
  ];
  if (request.kind !== "application_cancel") {
    refs.push(ledger.doc(blindMeetingRefundRequestId(userId, chargeCount, request)));
  }
  return refs;
}

/**
 * The decision from the documents heartRefundLedgerRefs listed
 * ([spend, application-cancel refund, this request's refund?]).
 *
 * `refundedAmount` on the spend entry is the running total. Refund entries
 * written before that counter existed are counted from the entries
 * themselves (the application-cancel entry and this request's own entry are
 * the only ones a deduction could have), and the larger of the two wins.
 */
function heartRefundContextFrom(params: {
  userId: string;
  applicationRaw: Record<string, unknown>;
  request: HeartRefundRequest;
  userSnap: FirebaseFirestore.DocumentSnapshot;
  ledgerSnaps: readonly FirebaseFirestore.DocumentSnapshot[];
}): HeartRefundContext {
  const chargeCount = nonNegativeInt(params.applicationRaw.heartChargeCount);
  const [spendSnap, cancelRefundSnap, requestRefundSnap] = params.ledgerSnaps;
  const ownRefundSnap =
    params.request.kind === "application_cancel"
      ? cancelRefundSnap
      : requestRefundSnap;
  const refundedByEntries =
    (cancelRefundSnap?.exists ? nonNegativeInt(cancelRefundSnap.get("amount")) : 0) +
    (params.request.kind !== "application_cancel" && requestRefundSnap?.exists
      ? nonNegativeInt(requestRefundSnap.get("amount"))
      : 0);
  const refundedBefore = Math.max(
    spendSnap?.exists ? nonNegativeInt(spendSnap.get("refundedAmount")) : 0,
    refundedByEntries
  );
  return {
    userId: params.userId,
    decision: decideHeartRefund({
      applicationRaw: params.applicationRaw,
      spendExists: spendSnap?.exists === true,
      refundExists: ownRefundSnap?.exists === true,
      spendAmount: spendSnap?.exists ? spendSnap.get("amount") : null,
      refundedAmount: refundedBefore,
    }),
    heartBalanceBefore: heartBalanceFromSnapshot(params.userSnap),
    userExists: params.userSnap.exists,
    spendId:
      chargeCount > 0 ? blindMeetingHeartSpendId(params.userId, chargeCount) : null,
    request: params.request,
    refundId:
      chargeCount > 0
        ? blindMeetingRefundRequestId(params.userId, chargeCount, params.request)
        : null,
    refundedBefore,
  };
}

/**
 * 트랜잭션 read 단계. write 보다 먼저 호출해야 한다 (Firestore tx 규칙).
 */
export async function readHeartRefundContext(
  tx: FirebaseFirestore.Transaction,
  userId: string,
  applicationRaw: Record<string, unknown>
): Promise<HeartRefundContext> {
  const [context] = await readHeartRefundContexts(tx, [{ userId, applicationRaw }]);
  return context;
}

/**
 * readHeartRefundContext for several members at once (friend-party
 * cancellation / dissolution, replacement-timeout cancel): the same decision
 * (decideHeartRefund), the same deterministic ledger ids, but every document
 * is read with ONE tx.getAll instead of parallel tx.get calls (lock-order
 * safety when two transactions touch the same members). `firestore` is the
 * handle the caller's transaction belongs to (the account-deletion cleanup
 * passes its own). `request` names the refund path (default: the applicant's
 * own cancel).
 */
export async function readHeartRefundContexts(
  tx: FirebaseFirestore.Transaction,
  entries: Array<{ userId: string; applicationRaw: Record<string, unknown> }>,
  firestore: FirebaseFirestore.Firestore = db(),
  request: HeartRefundRequest = APPLICATION_CANCEL_REFUND
): Promise<HeartRefundContext[]> {
  if (entries.length === 0) return [];
  const refs: FirebaseFirestore.DocumentReference[] = [];
  const indexOf: Array<{ user: number; ledger: number; ledgerCount: number }> = [];
  entries.forEach((entry) => {
    const user = refs.push(firestore.collection("users").doc(entry.userId)) - 1;
    const chargeCount = nonNegativeInt(entry.applicationRaw.heartChargeCount);
    const ledgerRefs =
      chargeCount > 0
        ? heartRefundLedgerRefs(firestore, entry.userId, chargeCount, request)
        : [];
    indexOf.push({ user, ledger: refs.length, ledgerCount: ledgerRefs.length });
    refs.push(...ledgerRefs);
  });
  const snaps = await tx.getAll(...refs);
  return entries.map((entry, i) => {
    const at = indexOf[i];
    return heartRefundContextFrom({
      userId: entry.userId,
      applicationRaw: entry.applicationRaw,
      request,
      userSnap: snaps[at.user],
      ledgerSnaps: snaps.slice(at.ledger, at.ledger + at.ledgerCount),
    });
  });
}

/**
 * 트랜잭션 write 단계. 환불 대상이면 잔액 증가 + 환불 ledger 를 쓰고 환불액을
 * 돌려준다. 대상이 아니면 아무것도 쓰지 않고 0 을 돌려준다.
 *
 * The same transaction raises `refundedAmount` on the spend entry: that
 * document is what serialises two refund requests for one deduction, so
 * their total can never exceed it.
 */
export function applyHeartRefund(
  tx: FirebaseFirestore.Transaction,
  ctx: HeartRefundContext,
  firestore: FirebaseFirestore.Firestore = db()
): { refunded: number; heartBalance: number } {
  if (
    !ctx.decision.applicable ||
    !ctx.userExists ||
    ctx.refundId == null ||
    ctx.spendId == null
  ) {
    return { refunded: 0, heartBalance: ctx.heartBalanceBefore };
  }
  const amount = ctx.decision.amount;
  const heartBalance = ctx.heartBalanceBefore + amount;
  const ledger = firestore.collection("heartTransactions");
  tx.set(
    firestore.collection("users").doc(ctx.userId),
    {
      heartBalance,
      heartBalanceUpdatedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
  tx.create(ledger.doc(ctx.refundId), {
    uid: ctx.userId,
    feature: "blind_meeting",
    ...(ctx.request.kind === "replacement_cancel"
      ? { type: "meeting_cancel_refund", resourceId: ctx.request.meetingId }
      : { type: "heart_refund", resourceId: ctx.userId }),
    amount,
    refundOfTransactionId: ctx.spendId,
    heartChargeCount: ctx.decision.chargeCount,
    heartBalanceAfter: heartBalance,
    createdAt: FieldValue.serverTimestamp(),
  });
  tx.set(
    ledger.doc(ctx.spendId),
    {
      refundedAmount: ctx.refundedBefore + amount,
      refundedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
  return { refunded: amount, heartBalance };
}

/** 취소 tx 가 신청서에 남기는 환불 기록 필드 (idempotency 감사용). */
export function cancelledApplicationRefundFields(
  ctx: HeartRefundContext,
  refunded: number
): Record<string, unknown> {
  if (refunded <= 0) return {};
  return {
    heartRefundedChargeCount: ctx.decision.chargeCount,
    heartRefundedAmount: refunded,
    heartRefundedAt: FieldValue.serverTimestamp(),
  };
}

/**
 * 신청서 raw 가 "매칭 전 사용자 취소 가능" 상태인지 (applied/waitlisted ∧
 * meetingId 없음). 파티 취소처럼 여러 신청서를 한 번에 정리하는 경로가
 * 개별 취소(cancelOpenApplication)와 같은 게이트를 쓰게 한다. 매칭 후
 * cancelled/no_show 로 정산된 신청은 여기서 false → 건드리지도, 환불하지도 않는다.
 */
export function isApplicationCancellableRaw(
  raw: Record<string, unknown> | undefined
): boolean {
  if (raw == null) return false;
  if (asTrimmedOrNull(raw.meetingId) != null) return false;
  const status =
    APP_STATUS_TO_SERVER[
      normalizeLegacyParticipantStatus(asStr(raw.serverStatus ?? raw.status, ""))
    ] ?? null;
  return status != null && CANCELLABLE_APPLICATION_STATUSES.includes(status);
}

export type ApplicationCancellationResult = {
  outcome: "cancelled" | "already_cancelled" | "not_active" | "not_found";
  /** 이번 호출이 돌려준 하트 (0 이면 환불 없음 — 이미 환불됐거나 대상 아님) */
  heartRefunded: number;
  heartBalance: number | null;
};

/**
 * 신청 취소 (매칭 전 전용, transaction 게이트) + 하트 환불 1회.
 *
 * 허용: status ∈ CANCELLABLE_APPLICATION_STATUSES(applied/waitlisted) 이고
 * meetingId 가 없는 신청. 매칭 tx 가 이미 commit 된 신청(meetingId 존재 또는
 * confirmed 등 meeting-bound 상태)은 CANNOT_CANCEL_ALREADY_MATCHED 로
 * deterministic 하게 거부한다 — 매칭 tx 와 같은 문서를 read-modify-write 하므로
 * "취소 성공 + 매칭 성공" 이 동시에 성립할 수 없다 (cancel-vs-match race 는
 * Firestore 직렬화가 한쪽만 통과시킨다).
 *
 * 이미 취소된 신청/terminal 신청은 idempotent 하게 no-op 이며 환불도 다시
 * 발생하지 않는다.
 */
export async function cancelOpenApplication(
  userId: string
): Promise<ApplicationCancellationResult> {
  const ref = db()
    .collection(BLIND_MEETING_COLLECTIONS.applications)
    .doc(userId);
  return db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      return { outcome: "not_found", heartRefunded: 0, heartBalance: null };
    }
    const raw = (snap.data() ?? {}) as Record<string, unknown>;
    const rawStatus = normalizeLegacyParticipantStatus(
      asStr(raw.serverStatus ?? raw.status, "")
    );
    const status = APP_STATUS_TO_SERVER[rawStatus] ?? null;
    if (status === "cancelled") {
      return {
        outcome: "already_cancelled",
        heartRefunded: 0,
        heartBalance: null,
      };
    }
    const meetingId = asTrimmedOrNull(raw.meetingId);
    const meetingBound =
      meetingId != null ||
      (status != null && MEETING_BOUND_APPLICATION_STATUSES.includes(status));
    if (meetingBound) {
      throw new HttpsError(
        "failed-precondition",
        `이미 매칭된 미팅이 있어 신청을 취소할 수 없어요. (${CANCEL_ALREADY_MATCHED_CODE})`,
        { code: CANCEL_ALREADY_MATCHED_CODE, meetingId }
      );
    }
    if (status == null || !CANCELLABLE_APPLICATION_STATUSES.includes(status)) {
      // completed / no_show / restricted / replaced 등 terminal — 취소할 활성
      // 신청이 아니다. 환불 대상도 아니다.
      return { outcome: "not_active", heartRefunded: 0, heartBalance: null };
    }

    // read 단계 (write 전에 끝낸다)
    const refundCtx = await readHeartRefundContext(tx, userId, raw);

    const { refunded, heartBalance } = applyHeartRefund(tx, refundCtx);
    tx.set(
      ref,
      {
        status: PARTICIPANT_STATUS_TO_APP.cancelled,
        serverStatus: "cancelled",
        stage: "cancelled",
        open: false,
        meetingId: null,
        // 취소된 신청은 더 이상 "최종 신청 완료" 가 아니다. 남겨두면 다음
        // DNA 시작이 이어쓰기 초안을 지우고 매번 새로 차감한다.
        dnaApplicationCompleted: false,
        cancelledAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        ...cancelledApplicationRefundFields(refundCtx, refunded),
      },
      { merge: true }
    );
    return { outcome: "cancelled", heartRefunded: refunded, heartBalance };
  });
}

/**
 * Updates an open application and its private DNA atomically.
 *
 * The application document is read inside the transaction so a concurrent
 * matcher claim causes a retry and is rejected instead of being overwritten.
 */
export async function updateApplicationForDnaEdit(params: {
  userId: string;
  dnaPayload: Record<string, unknown>;
  requestedDateKeys: string[];
  prefersAlcoholFree: boolean;
  waitlistOptIn: boolean;
}): Promise<void> {
  const applicationRef = db()
    .collection(BLIND_MEETING_COLLECTIONS.applications)
    .doc(params.userId);
  const dnaRef = db()
    .collection(BLIND_MEETING_COLLECTIONS.dna)
    .doc(params.userId);

  await db().runTransaction(async (tx) => {
    const applicationSnap = await tx.get(applicationRef);
    if (!applicationSnap.exists) {
      throw new HttpsError(
        "failed-precondition",
        "수정할 진행 중인 신청을 찾을 수 없어요."
      );
    }

    const raw = (applicationSnap.data() ?? {}) as Record<string, unknown>;
    const status = oneOfOrNull(
      [
        "applied",
        "waitlisted",
        "invited",
        "accepted",
        "confirmed",
        "cancel_requested",
        "cancelled",
        "replacement_pending",
        "replaced",
        "no_show",
        "attended",
        "completed",
        "restricted",
      ] as ParticipantStatus[],
      normalizeLegacyParticipantStatus(asStr(raw.serverStatus ?? raw.status, ""))
    );
    const stage = oneOfOrNull(MATCHING_STAGES, raw.stage);
    if (status == null || stage == null) {
      throw new HttpsError(
        "failed-precondition",
        "현재 신청 상태를 확인할 수 없어 미팅 DNA를 수정할 수 없어요."
      );
    }

    const current: BlindMeetingApplicationEditState = {
      status,
      stage,
      open: raw.open === true,
      meetingId: asTrimmedOrNull(raw.meetingId),
    };
    const patch = buildBlindMeetingApplicationEditPatch(current, {
      requestedDateKeys: params.requestedDateKeys,
      prefersAlcoholFree: params.prefersAlcoholFree,
      waitlistOptIn: params.waitlistOptIn,
    });
    if (patch == null) {
      throw new HttpsError(
        "failed-precondition",
        "현재 신청 상태에서는 미팅 DNA를 수정할 수 없어요."
      );
    }

    tx.set(
      dnaRef,
      {
        ...params.dnaPayload,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    tx.set(
      applicationRef,
      {
        status: PARTICIPANT_STATUS_TO_APP[patch.status],
        serverStatus: patch.status,
        stage: patch.stage,
        open: patch.open,
        meetingId: patch.meetingId,
        requestedDateKeys: patch.requestedDateKeys,
        availabilityMode: BLIND_MEETING_AVAILABILITY_MODE_DATE_ONLY,
        scheduleSelectionVersion: BLIND_MEETING_SCHEDULE_SELECTION_VERSION,
        prefersAlcoholFree: patch.prefersAlcoholFree,
        waitlistOptIn: patch.waitlistOptIn,
        appliedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  });
}

// -----------------------------------------------------------------------------
// 단체 채팅
// -----------------------------------------------------------------------------

export function groupChatIdFor(meetingId: string): string {
  return `blind_${meetingId}`;
}

/** 3:3 블라인드 단체 채팅방의 roomType (firestore.rules blindMeetingRoomTypes 와 동일). */
export const BLIND_MEETING_GROUP_ROOM_TYPE = "blind_meeting_group";

/** 매칭 직후 채팅방에 남기는 첫 시스템 메시지. */
export const BLIND_MEETING_GROUP_CHAT_WELCOME =
  "3:3 미팅이 매칭됐어요! 여섯 명이 모두 확정됐어요. 시간과 장소를 함께 정해보세요.";

/** 채팅방 participantInfo (얼굴 사진 없음, 닉네임 + 아바타 seed 만). */
export function groupChatParticipantInfo(
  profiles: readonly PublicProfileSnapshot[]
): Record<string, unknown> {
  const participantInfo: Record<string, unknown> = {};
  for (const profile of profiles) {
    participantInfo[profile.userId] = {
      nickname: profile.nickname,
      // 블라인드 미팅에서는 얼굴 사진을 공유하지 않는다.
      avatarUrl: "",
      avatarSeed: profile.avatarSeed,
    };
  }
  return participantInfo;
}

/**
 * 서버 소유 3:3 채팅방 문서 (신규 생성용 payload).
 *
 * 매칭 tx(createMeetingFromProposal)와 복구 경로(ensureGroupChat)가 같은
 * 모양을 쓰도록 한 곳에 둔다. roomId 는 meetingId 에서 결정되므로
 * 재시도에도 방은 하나만 생긴다.
 */
export function groupChatRoomDocument(params: {
  meetingId: string;
  memberIds: readonly string[];
  participantInfo: Record<string, unknown>;
  isAlcoholFree: boolean;
}): Record<string, unknown> {
  return {
    roomId: groupChatIdFor(params.meetingId),
    roomType: BLIND_MEETING_GROUP_ROOM_TYPE,
    meetingId: params.meetingId,
    status: "active",
    isAlcoholFree: params.isAlcoholFree,
    participantIds: [...params.memberIds],
    participantInfo: params.participantInfo,
    writable: true,
    lastMessage: "",
    lastMessageAt: null,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };
}

/** 좌석 성별 근거의 출처 (신뢰도 순). */
export type RosterGenderEvidenceSource =
  | "meeting_snapshot"
  | "participant_snapshot"
  | "current_profile";

export type RosterGenderEvidence = {
  genders: { userId: string; gender: BlindMeetingGender | null }[];
  sources: Record<string, RosterGenderEvidenceSource>;
  /** 어떤 근거로도 성별을 알 수 없는 좌석 */
  missing: string[];
};

/**
 * 확정된 미팅 좌석의 성별 근거를 신뢰도 순으로 모은다.
 *
 *   1. 미팅 문서 `participantGenders` (매칭 tx 가 확정 시점에 쓴 불변 스냅샷)
 *   2. 참가자 문서 `gender` (같은 tx 의 좌석별 스냅샷)
 *   3. 현재 users 문서 (legacy 미팅 전용 fallback — 사용자가 바꿀 수 있는 값)
 *
 * 이미 서버 트랜잭션이 3남+3녀를 검증하고 확정한 미팅의 불변식을, 이후
 * 사용자가 프로필을 수정·삭제했다고 복구 불가능하게 만들지 않기 위한 것이다.
 * 반대로 확정 시점 스냅샷이 있으면 현재 프로필이 어떻게 바뀌었든 스냅샷이
 * 우선한다 (mutable 값으로 명부를 다시 짜지 않는다).
 */
export async function resolveRosterGenderEvidence(
  meetingId: string,
  memberIds: readonly string[]
): Promise<RosterGenderEvidence> {
  const firestore = db();
  const meetingRef = firestore
    .collection(BLIND_MEETING_COLLECTIONS.meetings)
    .doc(meetingId);
  const [meetingSnap, participantSnaps, userSnaps] = await Promise.all([
    meetingRef.get(),
    memberIds.length > 0
      ? firestore.getAll(
          ...memberIds.map((userId) =>
            meetingRef
              .collection(BLIND_MEETING_COLLECTIONS.participants)
              .doc(userId)
          )
        )
      : Promise.resolve([] as DocumentSnapshot[]),
    memberIds.length > 0
      ? firestore.getAll(
          ...memberIds.map((userId) => firestore.collection("users").doc(userId))
        )
      : Promise.resolve([] as DocumentSnapshot[]),
  ]);
  const snapshot = isRecord(meetingSnap.data()?.participantGenders)
    ? (meetingSnap.data()!.participantGenders as Record<string, unknown>)
    : {};

  const genders: RosterGenderEvidence["genders"] = [];
  const sources: Record<string, RosterGenderEvidenceSource> = {};
  const missing: string[] = [];
  memberIds.forEach((userId, index) => {
    const fromMeeting = readBlindMeetingGender({ gender: snapshot[userId] });
    if (fromMeeting != null) {
      genders.push({ userId, gender: fromMeeting });
      sources[userId] = "meeting_snapshot";
      return;
    }
    const fromParticipant = readBlindMeetingGender({
      gender: participantSnaps[index]?.data()?.gender,
    });
    if (fromParticipant != null) {
      genders.push({ userId, gender: fromParticipant });
      sources[userId] = "participant_snapshot";
      return;
    }
    const fromUser = readBlindMeetingGender(userSnaps[index]?.data());
    if (fromUser != null) {
      genders.push({ userId, gender: fromUser });
      sources[userId] = "current_profile";
      return;
    }
    genders.push({ userId, gender: null });
    missing.push(userId);
  });
  return { genders, sources, missing };
}

/**
 * 단체 채팅방을 보장한다 (idempotent, 복구 경로).
 *
 * 신규 매칭은 createMeetingFromProposal 의 트랜잭션이 미팅과 함께 방을
 * 만들므로 여기서는 이미 있는 방을 확인·보정만 하게 된다. legacy 미팅
 * 확정(legacyAcceptance.ts)과 스케줄러 복구가 이 경로로 방을 만든다.
 * participantIds는 서버만 설정하며, 교체된 참가자는 즉시 제외된다.
 *
 * 3남+3녀 재검증은 확정 시점 스냅샷을 우선 근거로 쓴다
 * (resolveRosterGenderEvidence). 근거로도 성별을 알 수 없거나 불변식이
 * 깨져 있으면 fail-closed 로 거부한다 — 호출자(meetingConfirmation)가 이를
 * 재시도 불가 오류로 분류해 repair 표시를 남긴다.
 */
export async function ensureGroupChat(params: {
  meetingId: string;
  memberIds: string[];
  isAlcoholFree: boolean;
}): Promise<string> {
  const roomId = groupChatIdFor(params.meetingId);
  const roomRef = db().collection("chat_rooms").doc(roomId);

  // 최상위 불변식 3차 그물: 채팅방도 canonical 6인(3남 + 3녀)에서만 만든다.
  // 미팅 문서가 손상됐거나 수동으로 편집됐다면 여기서 멈춘다.
  // (채팅방이 열리면 참가자들이 서로를 보게 되므로 되돌리기 어렵다.)
  const evidence = await resolveRosterGenderEvidence(
    params.meetingId,
    params.memberIds
  );
  const balance = validateBlindThreeVsThreeParticipants(evidence.genders);
  if (!balance.ok) {
    logger.error("blindMeeting group chat rejected: roster is not 3M+3F", {
      code: "blindMeetingGenderInvariantViolated",
      meetingId: params.meetingId,
      violations: balance.violations,
      maleCount: balance.counts.male,
      femaleCount: balance.counts.female,
      unknownGenderCount: balance.counts.unknown,
      uniqueParticipantCount: balance.uniqueUserCount,
      missingEvidenceCount: evidence.missing.length,
      evidenceSources: Object.values(evidence.sources),
    });
    throw new HttpsError(
      "failed-precondition",
      "미팅 구성이 올바르지 않아 채팅방을 만들 수 없어요.",
      {
        code: "blindMeetingGenderInvariantViolated",
        violations: balance.violations,
        missingEvidence: evidence.missing,
      }
    );
  }

  // FND-BLINDX-3: the roster above is the meeting's `participantIds`, which
  // keeps a vacated seat (left / account deleted, waiting for a replacement)
  // until it is filled. Such a member is NOT a room member: the seat release
  // took them and their display snapshot out of the room. The repair of a
  // `confirmed` meeting must not put them back, so the room is built from the
  // seats that are still held. The seat documents are read by id — before the
  // transaction to skip the profile read of somebody who is gone, and again
  // inside it (one tx.getAll with the room) so a release that commits in
  // between is honoured. The 3M+3F check above stays on the full roster (the
  // genders recorded at confirmation).
  const seatsRef = db()
    .collection(BLIND_MEETING_COLLECTIONS.meetings)
    .doc(params.meetingId)
    .collection(BLIND_MEETING_COLLECTIONS.participants);
  const seatRefs = params.memberIds.map((userId) => seatsRef.doc(userId));
  const vacatedIn = (snaps: readonly DocumentSnapshot[]): Set<string> =>
    new Set(
      snaps
        .filter((seat) => isVacatedSeatServerStatus(seat.data()?.serverStatus))
        .map((seat) => seat.id)
    );
  const vacatedBefore = vacatedIn(
    seatRefs.length > 0 ? await db().getAll(...seatRefs) : []
  );
  const participantInfoOfAll = groupChatParticipantInfo(
    await Promise.all(
      params.memberIds
        .filter((userId) => !vacatedBefore.has(userId))
        .map((userId) => buildPublicProfile(userId))
    )
  );

  const created = await db().runTransaction(async (tx) => {
    const [snap, ...seatSnaps] = await tx.getAll(roomRef, ...seatRefs);
    const vacated = vacatedIn(seatSnaps);
    const memberIds = params.memberIds.filter(
      (userId) => !vacated.has(userId) && !vacatedBefore.has(userId)
    );
    const participantInfo: Record<string, unknown> = {};
    for (const userId of memberIds) {
      if (userId in participantInfoOfAll) {
        participantInfo[userId] = participantInfoOfAll[userId];
      }
    }
    if (snap.exists) {
      // 방 id 는 meetingId 에서 결정되므로 불일치는 손상 신호다.
      const existingMeetingId = snap.data()?.meetingId;
      if (
        typeof existingMeetingId === "string" &&
        existingMeetingId.length > 0 &&
        existingMeetingId !== params.meetingId
      ) {
        throw new HttpsError(
          "failed-precondition",
          "채팅방 정보가 올바르지 않아요."
        );
      }
      // RES-21: a merge of the six current entries removes nobody. An entry
      // of somebody who is no longer a member (a room written before the
      // seat release removed it) is deleted explicitly.
      const existingInfo = isRecord(snap.data()?.participantInfo)
        ? (snap.data()!.participantInfo as Record<string, unknown>)
        : {};
      const staleInfo: Record<string, unknown> = {};
      for (const key of Object.keys(existingInfo)) {
        if (!memberIds.includes(key)) staleInfo[key] = FieldValue.delete();
      }
      tx.set(
        roomRef,
        {
          participantIds: memberIds,
          participantInfo: { ...staleInfo, ...participantInfo },
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return false;
    }
    tx.set(
      roomRef,
      groupChatRoomDocument({
        meetingId: params.meetingId,
        memberIds,
        participantInfo,
        isAlcoholFree: params.isAlcoholFree,
      })
    );
    return true;
  });

  if (created) {
    await appendSystemMessage(roomId, BLIND_MEETING_GROUP_CHAT_WELCOME);
  }

  return roomId;
}

export async function appendSystemMessage(
  roomId: string,
  text: string
): Promise<void> {
  const roomRef = db().collection("chat_rooms").doc(roomId);
  const messageRef = roomRef.collection("messages").doc();
  const batch = db().batch();
  batch.set(messageRef, {
    senderId: "system",
    text,
    type: "system",
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });
  batch.set(
    roomRef,
    {
      lastMessage: text,
      lastMessageAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
  await batch.commit();
}

/**
 * 참가자 교체·취소·노쇼 시 채팅 멤버십과 프로필 사본을 좌석 상태에 맞춘다.
 *
 * RES-21: this used to rewrite `participantIds` only. The departed member's
 * `participantInfo` entry (nickname, avatar seed) stayed in the room document
 * and the `publicProfiles/{uid}` snapshot stayed under the meeting, both
 * readable by the remaining members for as long as the documents exist. And
 * a member who joined through the legacy replacement offer never got an
 * entry. Now, in one transaction on the room:
 *  - `participantIds` = the seats that hold chat membership (unchanged rule);
 *  - every `participantInfo` key that is not one of them is removed with the
 *    delete sentinel (a merge of a map that merely lacks the key removes
 *    nothing; the keys are field NAMES under set({merge:true}), never paths);
 *  - a member without an entry gets one (nickname + avatar seed, no photo).
 * Entries of the members who stay are not rewritten, messages are not
 * touched (the client renders a sender without an entry as "참여자").
 *
 * The profile snapshot of a vacated seat (types.VACATED_SEAT_STATUSES) is
 * deleted under the meeting whether or not the meeting has a room.
 */
export async function syncGroupChatMembership(
  meetingId: string
): Promise<void> {
  const meeting = await loadMeeting(meetingId);
  const participants = await loadParticipants(meetingId);
  await deletePublicProfilesOfVacatedSeats(
    meetingId,
    participants
      .filter((p) => hasVacatedSeat(p.status))
      .map((p) => p.userId)
  );
  if (!meeting.groupChatId) return;
  const memberIds = participants
    .filter((p) => holdsChatMembership(p.status))
    .map((p) => p.userId)
    .sort();
  const memberSet = new Set(memberIds);
  const roomRef = db().collection("chat_rooms").doc(meeting.groupChatId);

  // Profiles are built before the transaction (they read other documents);
  // which of them is written is decided on the room read inside it.
  const before = await roomRef.get();
  const knownBefore = isRecord(before.data()?.participantInfo)
    ? (before.data()!.participantInfo as Record<string, unknown>)
    : {};
  const joinerInfo = groupChatParticipantInfo(
    await Promise.all(
      memberIds
        .filter((userId) => !isRecord(knownBefore[userId]))
        .map((userId) => buildPublicProfile(userId))
    )
  );

  await db().runTransaction(async (tx) => {
    const roomSnap = await tx.get(roomRef);
    const info = isRecord(roomSnap.data()?.participantInfo)
      ? (roomSnap.data()!.participantInfo as Record<string, unknown>)
      : {};
    const infoPatch: Record<string, unknown> = {};
    for (const key of Object.keys(info)) {
      if (!memberSet.has(key)) infoPatch[key] = FieldValue.delete();
    }
    for (const userId of memberIds) {
      if (!isRecord(info[userId]) && joinerInfo[userId] != null) {
        infoPatch[userId] = joinerInfo[userId];
      }
    }
    tx.set(
      roomRef,
      {
        participantIds: memberIds,
        ...(Object.keys(infoPatch).length > 0
          ? { participantInfo: infoPatch }
          : {}),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  });
}

/**
 * RES-21: removes `blindMeetings/{meetingId}/publicProfiles/{uid}` of members
 * whose seat is vacated. Deleting a document that is not there is a no-op, so
 * this is idempotent. The snapshots of the members who stay are not read.
 */
export async function deletePublicProfilesOfVacatedSeats(
  meetingId: string,
  userIds: readonly string[]
): Promise<void> {
  if (userIds.length === 0) return;
  const profiles = db()
    .collection(BLIND_MEETING_COLLECTIONS.meetings)
    .doc(meetingId)
    .collection(BLIND_MEETING_COLLECTIONS.publicProfiles);
  const batch = db().batch();
  for (const userId of new Set(userIds)) batch.delete(profiles.doc(userId));
  await batch.commit();
}

/**
 * FND-BLINDX-7: the participant profile snapshots of a meeting that will not
 * take place. `publicProfiles/{uid}` (nickname, department, MBTI, interests)
 * stayed readable by everybody in `participantIds` for as long as the
 * cancelled meeting document existed — until each account was deleted. No
 * server path reads them after the cancellation (reports carry their own
 * evidence; the cancelled result screen shows no team), so they go with it.
 *
 * Bounded and idempotent: a meeting has at most its six seats plus the seats
 * replaced during its life; the ids are listed (document references only,
 * no field is read) and deleted in batches. Safe to call again.
 */
export const CANCELLED_MEETING_PROFILE_PURGE_LIMIT = 100;

export async function deletePublicProfilesOfCancelledMeeting(
  meetingId: string
): Promise<number> {
  const profiles = db()
    .collection(BLIND_MEETING_COLLECTIONS.meetings)
    .doc(meetingId)
    .collection(BLIND_MEETING_COLLECTIONS.publicProfiles);
  const refs = (
    await profiles.limit(CANCELLED_MEETING_PROFILE_PURGE_LIMIT).select().get()
  ).docs.map((doc) => doc.ref);
  if (refs.length === 0) return 0;
  const batch = db().batch();
  for (const ref of refs) batch.delete(ref);
  await batch.commit();
  return refs.length;
}

export async function setGroupChatWritable(
  roomId: string,
  writable: boolean,
  status: "active" | "read_only" | "archived"
): Promise<void> {
  await db()
    .collection("chat_rooms")
    .doc(roomId)
    .set(
      {
        writable,
        status,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
}

/** 상호 선택 성공 시 1:1 채팅방을 만든다 (idempotent). */
export async function ensureDirectChat(
  userA: string,
  userB: string
): Promise<string> {
  const ids = [userA, userB].sort();
  const roomId = `dm_${ids[0]}_${ids[1]}`;
  const roomRef = db().collection("chat_rooms").doc(roomId);

  const [profileA, profileB] = await Promise.all([
    buildPublicProfile(ids[0]),
    buildPublicProfile(ids[1]),
  ]);

  await db().runTransaction(async (tx) => {
    const snap = await tx.get(roomRef);
    if (snap.exists) return;
    tx.set(roomRef, {
      roomId,
      roomType: "blind_meeting_direct",
      status: "active",
      participantIds: ids,
      participantInfo: {
        [ids[0]]: { nickname: profileA.nickname, avatarUrl: "" },
        [ids[1]]: { nickname: profileB.nickname, avatarUrl: "" },
      },
      writable: true,
      // 단체 채팅 메시지는 복사하지 않는다.
      lastMessage: "",
      lastMessageAt: null,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });

  return roomId;
}

// -----------------------------------------------------------------------------
// 안전 / 제재 / 이력
// -----------------------------------------------------------------------------

/**
 * 실제로 만난 관계를 기록한다 (pair 문서 id 고정 → 중복 생성 없음).
 *
 * [arrivedUserId] 를 주면 그 사용자가 새로 만드는 pair 만 쓰고, 이미 같은
 * 미팅으로 기록된 pair 는 건너뛴다. 따라서
 *  - 각 관계의 `metAt` 은 두 사람이 함께 있게 된 시각으로 한 번만 고정되고
 *    이후 도착·재도장에 갱신되지 않으며,
 *  - 멱등성이 호출자의 상태 플래그가 아니라 pair 문서 자체에서 오므로 write 가
 *    한 번 실패해도 다음 호출이 빠진 pair 만 다시 채운다 (self-healing).
 * 다른 미팅으로 기록된 pair 는 이번 미팅 기준으로 갱신한다 (재매칭 제외 기간을
 * 실제로 만난 최신 시점부터 다시 센다).
 */
export async function recordMetUsers(
  meetingId: string,
  userIds: string[],
  arrivedUserId?: string
): Promise<void> {
  if (arrivedUserId != null) {
    const others = userIds.filter((userId) => userId !== arrivedUserId);
    if (others.length === 0) return;
    const arrivedHistory = db()
      .collection(BLIND_MEETING_COLLECTIONS.matchHistory)
      .doc(arrivedUserId)
      .collection("metUsers");
    const existing = await db().getAll(
      ...others.map((otherId) => arrivedHistory.doc(otherId))
    );
    const pending = others.filter(
      (otherId, index) =>
        !existing[index].exists ||
        asStr(existing[index].data()?.meetingId, "") !== meetingId
    );
    if (pending.length === 0) return;
    const scoped = db().batch();
    for (const otherId of pending) {
      for (const [ownerId, targetId] of [
        [arrivedUserId, otherId],
        [otherId, arrivedUserId],
      ]) {
        scoped.set(
          db()
            .collection(BLIND_MEETING_COLLECTIONS.matchHistory)
            .doc(ownerId)
            .collection("metUsers")
            .doc(targetId),
          { meetingId, metAt: FieldValue.serverTimestamp() },
          { merge: true }
        );
      }
    }
    await scoped.commit();
    return;
  }

  const batch = db().batch();
  for (const userId of userIds) {
    for (const otherId of userIds) {
      if (userId === otherId) continue;
      batch.set(
        db()
          .collection(BLIND_MEETING_COLLECTIONS.matchHistory)
          .doc(userId)
          .collection("metUsers")
          .doc(otherId),
        {
          meetingId,
          metAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }
  }
  await batch.commit();
}

export async function applyRestriction(params: {
  userId: string;
  days: number;
  reason: string;
  requiresOpsReview: boolean;
}): Promise<void> {
  const until = Timestamp.fromMillis(
    Date.now() + params.days * 24 * 60 * 60 * 1000
  );
  await db()
    .collection(BLIND_MEETING_COLLECTIONS.restrictions)
    .doc(params.userId)
    .set(
      {
        restricted: params.days > 0,
        restrictedUntil: until,
        reason: params.reason,
        requiresOpsReview: params.requiresOpsReview,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
}

export async function incrementStats(
  userId: string,
  patch: Record<string, number>
): Promise<void> {
  const payload: Record<string, unknown> = {
    updatedAt: FieldValue.serverTimestamp(),
  };
  for (const [key, value] of Object.entries(patch)) {
    payload[key] = FieldValue.increment(value);
  }
  await db()
    .collection(BLIND_MEETING_COLLECTIONS.stats)
    .doc(userId)
    .set(payload, { merge: true });
}

export async function loadRecentNoShowCount(
  userId: string,
  lookbackMs: number
): Promise<number> {
  const since = Timestamp.fromMillis(Date.now() - lookbackMs);
  const snap = await db()
    .collection(BLIND_MEETING_COLLECTIONS.stats)
    .doc(userId)
    .collection("noShows")
    .where("occurredAt", ">=", since)
    .get();
  return snap.size;
}

export async function recordNoShow(
  userId: string,
  meetingId: string
): Promise<void> {
  const ref = db()
    .collection(BLIND_MEETING_COLLECTIONS.stats)
    .doc(userId)
    .collection("noShows")
    .doc(meetingId);
  // RES-08: one record per meeting, written once. A repeated settlement (an
  // overlapping tick, a resumed one) must not move `occurredAt` forward and
  // stretch the sanction look-back.
  await db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) return;
    tx.create(ref, { meetingId, occurredAt: FieldValue.serverTimestamp() });
  });
}

/**
 * RES-08 — the statistics side of a settlement, exactly once per
 * (meeting, participant).
 *
 * settleCancellation is a sequence of separate writes, and its last step was
 * an unconditional FieldValue.increment: a second call for the same seat (two
 * overlapping lifecycle runs that both read the participant as `confirmed`, a
 * retried run) counted the no-show / early cancellation twice. The counter
 * now moves in the transaction that records, on the participant document,
 * that this settlement has been counted; the claim also closes the
 * `settlementPending` marker the settlement opened.
 */
export async function claimSettlementStats(params: {
  meetingId: string;
  userId: string;
  counter: "noShowCount" | "earlyCancellationCount";
}): Promise<boolean> {
  const participantRef = db()
    .collection(BLIND_MEETING_COLLECTIONS.meetings)
    .doc(params.meetingId)
    .collection(BLIND_MEETING_COLLECTIONS.participants)
    .doc(params.userId);
  const statsRef = db().collection(BLIND_MEETING_COLLECTIONS.stats).doc(params.userId);
  return db().runTransaction(async (tx) => {
    const snap = await tx.get(participantRef);
    if (!snap.exists) return false;
    const counted = typeof snap.data()?.settlementStatsCounter === "string";
    tx.set(
      participantRef,
      {
        settlementPending: FieldValue.delete(),
        ...(counted
          ? {}
          : {
              settlementStatsCounter: params.counter,
              settlementStatsAppliedAt: FieldValue.serverTimestamp(),
            }),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    if (counted) return false;
    tx.set(
      statsRef,
      {
        [params.counter]: FieldValue.increment(1),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return true;
  });
}

export type SafetyFlags = {
  restrictedUserIds: string[];
  blockedPairs: string[];
};

export function pairKey(a: string, b: string): string {
  return [a, b].sort().join("|");
}

export async function loadSafetyFlags(
  meetingId: string
): Promise<SafetyFlags> {
  const snap = await db()
    .collection(BLIND_MEETING_COLLECTIONS.safetyFlags)
    .doc(meetingId)
    .get();
  const data = snap.data();
  return {
    restrictedUserIds: asStrArray(data?.restrictedUserIds),
    blockedPairs: asStrArray(data?.blockedPairs),
  };
}

/**
 * D-I (AUD-10): the immediate protection of somebody who reported a safety
 * concern about a meeting. Nothing here is a finding about anybody else:
 *  - `blockedPairs` (reporter ↔ each other participant) keeps the two from
 *    choosing each other in the follow-up, from a mutual match and from a
 *    1:1 room of this meeting;
 *  - the reporter's OWN re-match history gets each other participant, so the
 *    matcher does not put them in one group again (the existing
 *    recently-met exclusion and its lookback; matching checks either side).
 * `restrictedUserIds` is NOT written: excluding a participant from the
 * follow-up for everybody is a per-person decision of an operator
 * (restrictParticipantOfMeeting).
 */
export async function recordReporterProtection(params: {
  meetingId: string;
  reporterId: string;
  otherIds: string[];
}): Promise<void> {
  const otherIds = [...new Set(params.otherIds)].filter(
    (id) => id.length > 0 && id !== params.reporterId
  );
  if (otherIds.length === 0) return;
  const batch = db().batch();
  batch.set(
    db().collection(BLIND_MEETING_COLLECTIONS.safetyFlags).doc(params.meetingId),
    {
      meetingId: params.meetingId,
      blockedPairs: FieldValue.arrayUnion(
        ...otherIds.map((otherId) => pairKey(params.reporterId, otherId))
      ),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
  const history = db()
    .collection(BLIND_MEETING_COLLECTIONS.matchHistory)
    .doc(params.reporterId)
    .collection("metUsers");
  for (const otherId of otherIds) {
    batch.set(
      history.doc(otherId),
      {
        meetingId: params.meetingId,
        metAt: FieldValue.serverTimestamp(),
        exclusionReason: "safety_report",
      },
      { merge: true }
    );
  }
  await batch.commit();
}

/**
 * An operator's per-person decision for one meeting: that participant is
 * left out of the meeting's follow-up for everybody (openFollowUp,
 * loadSelectableTargets, resolveMutualMatches read `restrictedUserIds`).
 * Never written from a report alone.
 */
export async function restrictParticipantOfMeeting(params: {
  meetingId: string;
  userId: string;
}): Promise<void> {
  await db()
    .collection(BLIND_MEETING_COLLECTIONS.safetyFlags)
    .doc(params.meetingId)
    .set(
      {
        meetingId: params.meetingId,
        restrictedUserIds: FieldValue.arrayUnion(params.userId),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
}

export async function createOpsReview(params: {
  meetingId: string;
  userId: string;
  kind: string;
  detail: Record<string, unknown>;
}): Promise<void> {
  await db()
    .collection(BLIND_MEETING_COLLECTIONS.opsReviews)
    .doc(`${params.meetingId}_${params.userId}_${params.kind}`)
    .set(
      {
        meetingId: params.meetingId,
        userId: params.userId,
        kind: params.kind,
        detail: params.detail,
        status: "open",
        createdAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
}

/** 두 사용자가 서로 차단했는지 */
export async function isMutuallyBlocked(
  userA: string,
  userB: string
): Promise<boolean> {
  const [a, b] = await Promise.all([
    db().collection("blocks").doc(userA).collection("targets").doc(userB).get(),
    db().collection("blocks").doc(userB).collection("targets").doc(userA).get(),
  ]);
  return a.exists || b.exists;
}

export const BLIND_MEETING_DEFAULTS = {
  type: BLIND_MEETING_TYPE,
  schemaVersion: BLIND_MEETING_SCHEMA_VERSION,
};
