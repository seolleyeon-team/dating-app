import { createHash } from "crypto";
import {
  FieldValue,
  type DocumentReference,
  type DocumentSnapshot,
  type Firestore,
  type Transaction,
} from "firebase-admin/firestore";
import {
  HttpsError,
  onCall,
  type CallableOptions,
  type CallableRequest,
} from "firebase-functions/v2/https";

import {
  CAMPUS_LIFE_ZONE_MISMATCH_MESSAGE,
  CAMPUS_LIFE_ZONE_REQUIRED_MESSAGE,
  evaluateTeamPairAtCommit,
} from "./campusLifeZoneEligibility";
import { isSeasonAttendanceClosed } from "./seasonMeetingAuthority";
import { canTransitionTeamMeetingRequest } from "./seasonMeetingStateMachine";
import {
  assertExistingSeasonMeetingChatRoom,
  buildSeasonMeetingChatPlan,
  SEASON_MEETING_EVENT_TYPE,
  resolveSeasonMeetingChatParticipants,
  seasonMeetingChatRoomId,
  seasonMeetingChatWelcomeMessage,
} from "./seasonMeetingChat";

export const CREATE_TEAM_MEETING_REQUEST_CALLABLE_OPTIONS: CallableOptions = {
  timeoutSeconds: 30,
  memory: "256MiB",
  invoker: "public",
  enforceAppCheck: true,
};

export const RESPOND_TEAM_MEETING_REQUEST_CALLABLE_OPTIONS: CallableOptions = {
  timeoutSeconds: 30,
  memory: "256MiB",
  invoker: "public",
  enforceAppCheck: true,
};

type ResolvedCallableUser = {
  userId: string;
};

type ResolveCallableUser = (
  request: CallableRequest<unknown>
) => Promise<ResolvedCallableUser>;

type TeamMeetingRequestStatus = "pending" | "accepted" | "declined";

type CreatePlan = {
  requestId: string;
  pairLockId: string;
  responseStatus: TeamMeetingRequestStatus;
  requestData: Record<string, unknown>;
};

type RespondPlan = {
  status: TeamMeetingRequestStatus;
  matchId?: string;
  requestUpdate?: Record<string, unknown>;
  matchData?: Record<string, unknown>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

const SAFE_PATH_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;

function requireSafePathSegment(value: unknown, fieldName: string): string {
  const segment = asString(value);
  if (!SAFE_PATH_SEGMENT.test(segment)) {
    throw new HttpsError("invalid-argument", `${fieldName} is invalid.`);
  }
  return segment;
}

function requireBoolean(value: unknown, fieldName: string): boolean {
  if (typeof value !== "boolean") {
    throw new HttpsError("invalid-argument", `${fieldName} must be a boolean.`);
  }
  return value;
}

function readStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(asString).filter((item) => item.length > 0);
}

function dedupeSorted(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort();
}

function stableHashId(prefix: string, value: string): string {
  return `${prefix}_${createHash("sha256").update(value).digest("hex").slice(0, 32)}`;
}

export function teamMeetingRequestId(
  sourceResultId: string,
  leftTeamId: string,
  rightTeamId: string
): string {
  const pair = [leftTeamId, rightTeamId].sort().join("|");
  return stableHashId("tmr", `${sourceResultId}|${pair}`);
}

export function teamMeetingPairLockId(
  leftTeamId: string,
  rightTeamId: string
): string {
  const pair = [leftTeamId, rightTeamId].sort().join("|");
  return stableHashId("tmpl", pair);
}

export function teamMeetingMatchId(requestId: string): string {
  return stableHashId("tmm", requestId);
}

/**
 * FND-ZONE-9: the per-team "active match" lock. It lives in the same
 * server-only collection as the pair locks (eventTeamMeetingRequestLocks) and
 * names the match the team was last accepted into. Every fresh accept reads
 * and writes the lock of BOTH teams, so two accepts that share a team
 * serialise on one document and the later one sees the earlier match. The
 * lock is never released: it is only a pointer, and the match document it
 * names says whether that match is still active.
 */
export function teamActiveMatchLockId(teamId: string): string {
  return stableHashId("tmtl", teamId);
}

const INACTIVE_MATCH_STATUSES = ["cancelled", "canceled", "expired"];

/** A match that still occupies its teams (the predicate of the accept guard). */
export function isOccupyingTeamMatch(data: Record<string, unknown>): boolean {
  const phase = asString(data.seasonPhase);
  return (
    !INACTIVE_MATCH_STATUSES.includes(asString(data.status).toLowerCase()) &&
    phase !== "cancelled" &&
    phase !== "completed" &&
    // AUD-04: a meeting whose attendance deadline has been processed is over
    // for its teams, whatever the head count was (seasonMeetingAttendance.ts).
    !isSeasonAttendanceClosed(data)
  );
}

/**
 * Matches that occupied one of `teamIds` when this was called. A QUERY, so it
 * runs BEFORE the accept transaction; the transaction re-reads the returned
 * ids by id. It exists for matches created before team locks were written —
 * a match accepted concurrently is found through the team lock instead.
 */
export async function findOccupyingTeamMatchIds(
  firestore: Firestore,
  teamIds: readonly string[]
): Promise<string[]> {
  const matches = firestore.collection("eventThreeVsThreeMatches");
  const snapshots = await Promise.all(
    teamIds.flatMap((teamId) => [
      matches.where("leftTeamId", "==", teamId).get(),
      matches.where("rightTeamId", "==", teamId).get(),
    ])
  );
  const ids = new Set<string>();
  for (const snapshot of snapshots) {
    for (const doc of snapshot.docs) {
      if (isOccupyingTeamMatch((doc.data() ?? {}) as Record<string, unknown>)) {
        ids.add(doc.id);
      }
    }
  }
  return [...ids];
}

export function isPendingTeamPairRequest(
  requestData: Record<string, unknown>,
  leftTeamId: string,
  rightTeamId: string
): boolean {
  if (asString(requestData.status) !== "pending") return false;
  const expectedPair = [leftTeamId, rightTeamId].sort().join("|");
  const requestPair = [
    asString(requestData.fromTeamId),
    asString(requestData.toTeamId),
  ].sort().join("|");
  return requestPair === expectedPair;
}

export function buildPendingPairRepair(params: {
  requestId: string;
  pairLockId: string;
  fromTeamId: string;
  toTeamId: string;
  sourceResultId: string;
}): {
  requestUpdate: Record<string, unknown>;
  pairLockData: Record<string, unknown>;
} {
  return {
    requestUpdate: { pairLockId: params.pairLockId },
    pairLockData: {
      requestId: params.requestId,
      status: "pending",
      fromTeamId: params.fromTeamId,
      toTeamId: params.toTeamId,
      sourceResultId: params.sourceResultId,
    },
  };
}

function readTeamSnapshot(
  matchResultData: Record<string, unknown>,
  groupId: string
): Record<string, unknown> | null {
  const requesting = isRecord(matchResultData.requestingTeamSnapshot)
    ? matchResultData.requestingTeamSnapshot
    : null;
  const matched = isRecord(matchResultData.matchedTeamSnapshot)
    ? matchResultData.matchedTeamSnapshot
    : null;

  if (asString(requesting?.groupId) === groupId) return requesting;
  if (asString(matched?.groupId) === groupId) return matched;
  return null;
}

function memberUidsFromSnapshot(snapshot: Record<string, unknown>): string[] {
  const members = Array.isArray(snapshot.membersSnapshot)
    ? snapshot.membersSnapshot
    : [];
  return dedupeSorted(
    members
      .filter(isRecord)
      .map((member) => asString(member.uid))
  );
}

function requirePendingTargetMember(
  requestData: Record<string, unknown>,
  callerUid: string
): void {
  const toTeamMemberUids = readStringList(requestData.toTeamMemberUids);
  if (!toTeamMemberUids.includes(callerUid)) {
    throw new HttpsError(
      "permission-denied",
      "받은 팀 구성원만 응답할 수 있어요."
    );
  }
}

export function buildCreateTeamMeetingRequestPlan(params: {
  sourceResultId: string;
  viewerGroupId: string;
  callerUid: string;
  matchResultData: Record<string, unknown>;
}): CreatePlan {
  const sourceResultId = requireSafePathSegment(params.sourceResultId, "sourceResultId");
  const viewerGroupId = requireSafePathSegment(params.viewerGroupId, "viewerGroupId");

  const participantUids = readStringList(params.matchResultData.participantUids);
  if (!participantUids.includes(params.callerUid)) {
    throw new HttpsError("permission-denied", "매칭 참여자만 요청할 수 있어요.");
  }

  const groupIds = readStringList(params.matchResultData.groupIds);
  if (!groupIds.includes(viewerGroupId) || groupIds.length < 2) {
    throw new HttpsError("failed-precondition", "매칭 팀 정보를 확인할 수 없어요.");
  }

  const otherTeamId = groupIds.find((groupId) => groupId !== viewerGroupId) ?? "";
  const fromTeamSnapshot = readTeamSnapshot(params.matchResultData, viewerGroupId);
  const toTeamSnapshot = readTeamSnapshot(params.matchResultData, otherTeamId);
  if (!otherTeamId || fromTeamSnapshot == null || toTeamSnapshot == null) {
    throw new HttpsError("failed-precondition", "상대 팀 정보를 찾을 수 없어요.");
  }

  const fromTeamMemberUids = memberUidsFromSnapshot(fromTeamSnapshot);
  const toTeamMemberUids = memberUidsFromSnapshot(toTeamSnapshot);
  if (!fromTeamMemberUids.includes(params.callerUid)) {
    throw new HttpsError("permission-denied", "내 팀에 속한 사용자만 요청할 수 있어요.");
  }
  if (fromTeamMemberUids.length !== 3 || toTeamMemberUids.length !== 3) {
    throw new HttpsError("failed-precondition", "3인 팀끼리만 요청할 수 있어요.");
  }

  const pairLockId = teamMeetingPairLockId(viewerGroupId, otherTeamId);
  return {
    requestId: teamMeetingRequestId(sourceResultId, viewerGroupId, otherTeamId),
    pairLockId,
    responseStatus: "pending",
    requestData: {
      pairLockId,
      source: "slot_result",
      sourceResultId,
      fromTeamId: viewerGroupId,
      toTeamId: otherTeamId,
      fromTeamMemberUids,
      toTeamMemberUids,
      fromTeamSnapshot,
      toTeamSnapshot,
      participantUids: dedupeSorted([...fromTeamMemberUids, ...toTeamMemberUids]),
      createdByUserId: params.callerUid,
      status: "pending",
      respondedByUserId: null,
      respondedAt: null,
      matchId: null,
    },
  };
}

export function buildRespondTeamMeetingRequestPlan(params: {
  requestId: string;
  requestData: Record<string, unknown>;
  callerUid: string;
  accept: unknown;
}): RespondPlan {
  const requestId = requireSafePathSegment(params.requestId, "requestId");
  const accept = requireBoolean(params.accept, "accept");
  requirePendingTargetMember(params.requestData, params.callerUid);

  const status = asString(params.requestData.status) || "pending";
  if (status === "accepted") {
    const matchId = asString(params.requestData.matchId);
    if (!matchId) {
      throw new HttpsError("failed-precondition", "이미 처리된 요청 상태가 올바르지 않아요.");
    }
    return { status: "accepted", matchId };
  }
  if (status === "declined") {
    return { status: "declined" };
  }
  if (status !== "pending") {
    throw new HttpsError("failed-precondition", "이미 처리된 요청이에요.");
  }

  const participantUids = dedupeSorted([
    ...readStringList(params.requestData.fromTeamMemberUids),
    ...readStringList(params.requestData.toTeamMemberUids),
  ]);
  if (participantUids.length !== 6) {
    throw new HttpsError("failed-precondition", "요청 팀 정보가 올바르지 않아요.");
  }

  if (!accept) {
    if (!canTransitionTeamMeetingRequest("pending", "declined")) {
      throw new HttpsError("failed-precondition", "이미 처리된 요청이에요.");
    }
    return {
      status: "declined",
      requestUpdate: {
        status: "declined",
        respondedByUserId: params.callerUid,
      },
    };
  }

  if (!canTransitionTeamMeetingRequest("pending", "accepted")) {
    throw new HttpsError("failed-precondition", "이미 처리된 요청이에요.");
  }

  const matchId = teamMeetingMatchId(requestId);
  return {
    status: "accepted",
    matchId,
    requestUpdate: {
      status: "accepted",
      respondedByUserId: params.callerUid,
      matchId,
    },
    matchData: {
      requestId,
      sourceResultId: asString(params.requestData.sourceResultId),
      leftTeamId: params.requestData.fromTeamId,
      rightTeamId: params.requestData.toTeamId,
      leftTeamSnapshot: params.requestData.fromTeamSnapshot,
      rightTeamSnapshot: params.requestData.toTeamSnapshot,
      leftMemberUids: readStringList(params.requestData.fromTeamMemberUids),
      rightMemberUids: readStringList(params.requestData.toTeamMemberUids),
      participantUids,
      status: "active",
      eventType: SEASON_MEETING_EVENT_TYPE,
      seasonPhase: "matched",
      acceptedByUserId: params.callerUid,
      source: "team_request_accept",
    },
  };
}

function getCallableData(request: CallableRequest<unknown>): Record<string, unknown> {
  return isRecord(request.data) ? request.data : {};
}

/**
 * 두 팀 구성원 사이(3×3, 양방향)의 차단 관계를 트랜잭션 안에서 조회한다.
 * blocks/{uid}/targets/{targetUid} 스키마는 reportAndBlock/contact sync와 공유.
 */
export async function findCrossTeamBlockedPair(
  tx: Transaction,
  firestore: Firestore,
  leftUids: string[],
  rightUids: string[]
): Promise<boolean> {
  const refs: DocumentReference[] = [];
  for (const left of leftUids) {
    for (const right of rightUids) {
      if (!SAFE_PATH_SEGMENT.test(left) || !SAFE_PATH_SEGMENT.test(right)) {
        continue;
      }
      refs.push(
        firestore.collection("blocks").doc(left).collection("targets").doc(right)
      );
      refs.push(
        firestore.collection("blocks").doc(right).collection("targets").doc(left)
      );
    }
  }
  if (refs.length === 0) return false;
  // One getAll: parallel tx.get calls take their locks in no fixed order.
  const snaps = await tx.getAll(...refs);
  return snaps.some((snap) => snap.exists);
}

/**
 * 수락 시점에 파생 스냅샷이 아니라 권위 팀 문서(meetingGroups)를 다시 읽어
 * 팀 구성이 요청 당시와 동일한지 검증한다 (fail-closed).
 */
function assertGroupMembersUnchanged(
  groupSnap: DocumentSnapshot,
  expectedMemberUids: string[],
  teamLabel: string
): void {
  if (!groupSnap.exists || groupSnap.data() == null) {
    throw new HttpsError(
      "failed-precondition",
      `season_meeting_team_missing:${teamLabel}`
    );
  }
  const data = (groupSnap.data() ?? {}) as Record<string, unknown>;
  const liveMembers = dedupeSorted(readStringList(data.memberUids));
  const expected = dedupeSorted(expectedMemberUids);
  if (
    liveMembers.length !== expected.length ||
    liveMembers.join("|") !== expected.join("|")
  ) {
    throw new HttpsError(
      "failed-precondition",
      "팀 구성이 변경되어 매칭을 진행할 수 없어요."
    );
  }
}

export function createTeamMeetingRequestFunction(
  firestore: Firestore,
  resolveUser: ResolveCallableUser
) {
  return onCall(
    CREATE_TEAM_MEETING_REQUEST_CALLABLE_OPTIONS,
    async (request): Promise<Record<string, unknown>> => {
      const user = await resolveUser(request);
      const data = getCallableData(request);
      const sourceResultId = requireSafePathSegment(
        data.sourceResultId,
        "sourceResultId"
      );
      const viewerGroupId = requireSafePathSegment(data.viewerGroupId, "viewerGroupId");
      const resultRef = firestore.collection("eventTeamMatches").doc(sourceResultId);

      const response = await firestore.runTransaction(async (tx: Transaction) => {
        const resultSnap = await tx.get(resultRef);
        if (!resultSnap.exists || resultSnap.data() == null) {
          throw new HttpsError("not-found", "매칭 결과를 찾을 수 없어요.");
        }
        const plan = buildCreateTeamMeetingRequestPlan({
          sourceResultId,
          viewerGroupId,
          callerUid: user.userId,
          matchResultData: (resultSnap.data() ?? {}) as Record<string, unknown>,
        });
        const requests = firestore.collection("eventTeamMeetingRequests");
        const requestRef = requests.doc(plan.requestId);
        const pairLockRef = firestore
          .collection("eventTeamMeetingRequestLocks")
          .doc(plan.pairLockId);
        const pairLockSnap = await tx.get(pairLockRef);
        const pairLockData = (pairLockSnap.data() ?? {}) as Record<string, unknown>;

        // 같은 팀 pair에 이미 성사된(accepted) 매칭이 살아 있으면
        // 날짜가 달라져도 두 번째 match/room을 만들지 않는다.
        if (asString(pairLockData.status) === "accepted") {
          const acceptedRequestId = asString(pairLockData.requestId);
          if (SAFE_PATH_SEGMENT.test(acceptedRequestId)) {
            const acceptedMatchSnap = await tx.get(
              firestore
                .collection("eventThreeVsThreeMatches")
                .doc(teamMeetingMatchId(acceptedRequestId))
            );
            const acceptedMatch =
              (acceptedMatchSnap.data() ?? {}) as Record<string, unknown>;
            // The same predicate as the accept guard (this used to be a copy
            // that did not know `completed`).
            const matchStillActive =
              acceptedMatchSnap.exists && isOccupyingTeamMatch(acceptedMatch);
            if (matchStillActive) {
              throw new HttpsError(
                "failed-precondition",
                "이미 매칭이 성사된 팀이에요."
              );
            }
          }
        }

        // 요청 생성 시점에 두 팀 구성원 간 차단 관계를 재검증한다 (fail-closed).
        const createBlocked = await findCrossTeamBlockedPair(
          tx,
          firestore,
          readStringList(plan.requestData.fromTeamMemberUids),
          readStringList(plan.requestData.toTeamMemberUids)
        );
        if (createBlocked) {
          throw new HttpsError(
            "failed-precondition",
            "차단 관계가 있어 미팅 요청을 보낼 수 없어요."
          );
        }

        const lockedRequestId = asString(pairLockData.status) === "pending"
          ? requireSafePathSegment(pairLockData.requestId, "lockedRequestId")
          : "";
        const lockedRequestRef = lockedRequestId
          ? requests.doc(lockedRequestId)
          : null;
        const lockedRequestSnap = lockedRequestRef
          ? await tx.get(lockedRequestRef)
          : null;
        const existingSnap =
          lockedRequestRef?.id === requestRef.id && lockedRequestSnap != null
            ? lockedRequestSnap
            : await tx.get(requestRef);

        if (lockedRequestSnap?.exists) {
          const lockedRequest = (lockedRequestSnap.data() ?? {}) as Record<string, unknown>;
          if (isPendingTeamPairRequest(
            lockedRequest,
            asString(plan.requestData.fromTeamId),
            asString(plan.requestData.toTeamId)
          )) {
            const repair = buildPendingPairRepair({
              requestId: lockedRequestSnap.id,
              pairLockId: plan.pairLockId,
              fromTeamId: asString(lockedRequest.fromTeamId),
              toTeamId: asString(lockedRequest.toTeamId),
              sourceResultId: asString(lockedRequest.sourceResultId) || sourceResultId,
            });
            tx.set(
              lockedRequestSnap.ref,
              {
                ...repair.requestUpdate,
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
            tx.set(
              pairLockRef,
              {
                ...repair.pairLockData,
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
            return {
              requestId: lockedRequestSnap.id,
              status: "pending",
              matchId: asString(lockedRequest.matchId) || undefined,
            };
          }
        }

        if (existingSnap.exists) {
          const existing = (existingSnap.data() ?? {}) as Record<string, unknown>;
          if (isPendingTeamPairRequest(
            existing,
            asString(plan.requestData.fromTeamId),
            asString(plan.requestData.toTeamId)
          )) {
            const repair = buildPendingPairRepair({
              requestId: requestRef.id,
              pairLockId: plan.pairLockId,
              fromTeamId: asString(plan.requestData.fromTeamId),
              toTeamId: asString(plan.requestData.toTeamId),
              sourceResultId,
            });
            tx.set(
              requestRef,
              {
                ...repair.requestUpdate,
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
            tx.set(
              pairLockRef,
              {
                ...repair.pairLockData,
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
            return {
              requestId: requestRef.id,
              status: "pending",
              matchId: asString(existing.matchId) || undefined,
            };
          }
        }

        const fromTeamId = asString(plan.requestData.fromTeamId);
        const toTeamId = asString(plan.requestData.toTeamId);
        const pendingForward = requests
          .where("fromTeamId", "==", fromTeamId)
          .where("toTeamId", "==", toTeamId)
          .where("status", "==", "pending")
          .limit(1);
        const pendingReverse = requests
          .where("fromTeamId", "==", toTeamId)
          .where("toTeamId", "==", fromTeamId)
          .where("status", "==", "pending")
          .limit(1);
        const [pendingForwardSnap, pendingReverseSnap] = await Promise.all([
          tx.get(pendingForward),
          tx.get(pendingReverse),
        ]);
        const legacyPendingSnap = [
          ...pendingForwardSnap.docs,
          ...pendingReverseSnap.docs,
        ].find((doc) =>
          isPendingTeamPairRequest(
            (doc.data() ?? {}) as Record<string, unknown>,
            fromTeamId,
            toTeamId
          )
        );

        if (legacyPendingSnap) {
          const legacyData = (legacyPendingSnap.data() ?? {}) as Record<string, unknown>;
          tx.set(
            legacyPendingSnap.ref,
            {
              pairLockId: plan.pairLockId,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          tx.set(
            pairLockRef,
            {
              requestId: legacyPendingSnap.id,
              status: "pending",
              fromTeamId: legacyData.fromTeamId,
              toTeamId: legacyData.toTeamId,
              sourceResultId: asString(legacyData.sourceResultId) || sourceResultId,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          return {
            requestId: legacyPendingSnap.id,
            status: "pending",
            matchId: asString(legacyData.matchId) || undefined,
          };
        }

        if (existingSnap.exists) {
          const existing = (existingSnap.data() ?? {}) as Record<string, unknown>;
          return {
            requestId: requestRef.id,
            status: asString(existing.status) || "pending",
            matchId: asString(existing.matchId) || undefined,
          };
        }
        tx.set(requestRef, {
          ...plan.requestData,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        tx.set(pairLockRef, {
          requestId: requestRef.id,
          status: "pending",
          fromTeamId: plan.requestData.fromTeamId,
          toTeamId: plan.requestData.toTeamId,
          sourceResultId,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        return { requestId: requestRef.id, status: plan.responseStatus };
      });

      return response;
    }
  );
}

export function createRespondTeamMeetingRequestFunction(
  firestore: Firestore,
  resolveUser: ResolveCallableUser
) {
  return onCall(
    RESPOND_TEAM_MEETING_REQUEST_CALLABLE_OPTIONS,
    async (request): Promise<Record<string, unknown>> => {
      const user = await resolveUser(request);
      const data = getCallableData(request);
      const requestId = requireSafePathSegment(data.requestId, "requestId");
      const accept = requireBoolean(data.accept, "accept");
      const requestRef = firestore.collection("eventTeamMeetingRequests").doc(requestId);
      const locks = firestore.collection("eventTeamMeetingRequestLocks");

      // FND-ZONE-9: "one active match per team" used to be four queries inside
      // the transaction. The queries now run here; the transaction re-reads
      // their results by id and serialises concurrent accepts on the two team
      // locks. The team ids come from a plain read of the request and are
      // checked against the transactional read below.
      let knownFromTeamId = "";
      let knownToTeamId = "";
      let knownOccupyingMatchIds: string[] = [];
      if (accept) {
        const known = ((await requestRef.get()).data() ?? {}) as Record<string, unknown>;
        knownFromTeamId = asString(known.fromTeamId);
        knownToTeamId = asString(known.toTeamId);
        if (knownFromTeamId && knownToTeamId) {
          knownOccupyingMatchIds = await findOccupyingTeamMatchIds(firestore, [
            knownFromTeamId,
            knownToTeamId,
          ]);
        }
      }

      return firestore.runTransaction(async (tx: Transaction) => {
        const requestSnap = await tx.get(requestRef);
        if (!requestSnap.exists || requestSnap.data() == null) {
          throw new HttpsError("not-found", "요청 문서를 찾을 수 없어요.");
        }
        const requestData = (requestSnap.data() ?? {}) as Record<string, unknown>;
        const plan = buildRespondTeamMeetingRequestPlan({
          requestId,
          requestData,
          callerUid: user.userId,
          accept,
        });
        const rawPairLockId = asString(requestData.pairLockId);
        const pairLockRef = rawPairLockId
          ? firestore
              .collection("eventTeamMeetingRequestLocks")
              .doc(requireSafePathSegment(rawPairLockId, "pairLockId"))
          : null;
        const pairLockSnap = pairLockRef ? await tx.get(pairLockRef) : null;

        // 신규 accept에 한해 (idempotent replay 제외) 추가 재검증을 수행한다.
        const isFreshAccept = plan.status === "accepted" && plan.matchData != null;
        let teamLockRefs: DocumentReference[] = [];
        if (isFreshAccept) {
          const guardLockData =
            (pairLockSnap?.data() ?? {}) as Record<string, unknown>;
          if (
            asString(guardLockData.status) === "accepted" &&
            asString(guardLockData.requestId) !== requestId
          ) {
            throw new HttpsError(
              "failed-precondition",
              "이미 다른 요청으로 매칭이 성사된 팀이에요."
            );
          }

          const fromTeamId = asString(requestData.fromTeamId);
          const toTeamId = asString(requestData.toTeamId);
          const fromTeamMemberUids = readStringList(requestData.fromTeamMemberUids);
          const toTeamMemberUids = readStringList(requestData.toTeamMemberUids);
          let fromGroupData: Record<string, unknown> | null = null;
          let toGroupData: Record<string, unknown> | null = null;
          if (
            SAFE_PATH_SEGMENT.test(fromTeamId) &&
            SAFE_PATH_SEGMENT.test(toTeamId)
          ) {
            const [fromGroupSnap, toGroupSnap] = await tx.getAll(
              firestore.collection("meetingGroups").doc(fromTeamId),
              firestore.collection("meetingGroups").doc(toTeamId)
            );
            assertGroupMembersUnchanged(fromGroupSnap, fromTeamMemberUids, "from");
            assertGroupMembersUnchanged(toGroupSnap, toTeamMemberUids, "to");
            fromGroupData = (fromGroupSnap.data() ?? {}) as Record<string, unknown>;
            toGroupData = (toGroupSnap.data() ?? {}) as Record<string, unknown>;
          }

          // AUD-26: accepting is what creates the match, so the same-zone
          // hard constraint (and the rest of the pair eligibility: no shared
          // member, every member present and unrestricted, one data partition)
          // is decided here, on documents read in this transaction: the two
          // group documents above and the six members' own `users` documents.
          // The zones stored on the roulette result or the request are not
          // consulted. Without both group documents nothing can be verified,
          // so the accept is refused (fail-closed).
          const pairMemberUids = [...fromTeamMemberUids, ...toTeamMemberUids];
          if (
            fromGroupData == null ||
            toGroupData == null ||
            pairMemberUids.some((uid) => !SAFE_PATH_SEGMENT.test(uid))
          ) {
            throw new HttpsError(
              "failed-precondition",
              "팀 구성이 변경되어 매칭을 진행할 수 없어요."
            );
          }
          const pairMemberSnaps =
            pairMemberUids.length === 0
              ? []
              : await tx.getAll(
                  ...pairMemberUids.map((uid) =>
                    firestore.collection("users").doc(uid)
                  )
                );
          const pairMembers = pairMemberSnaps.map((snap) =>
            snap.exists ? ((snap.data() ?? {}) as Record<string, unknown>) : null
          );
          const pairVerdict = evaluateTeamPairAtCommit({
            leftMemberUids: fromTeamMemberUids,
            rightMemberUids: toTeamMemberUids,
            leftGroup: fromGroupData,
            rightGroup: toGroupData,
            leftUsers: pairMembers.slice(0, fromTeamMemberUids.length),
            rightUsers: pairMembers.slice(fromTeamMemberUids.length),
          });
          if (!pairVerdict.ok) {
            throw new HttpsError(
              "failed-precondition",
              pairVerdict.reason === "zone_mismatch"
                ? CAMPUS_LIFE_ZONE_MISMATCH_MESSAGE
                : pairVerdict.reason === "left_zone_missing" ||
                    pairVerdict.reason === "right_zone_missing"
                  ? CAMPUS_LIFE_ZONE_REQUIRED_MESSAGE
                  : "팀 구성이 변경되어 매칭을 진행할 수 없어요."
            );
          }

          const acceptBlocked = await findCrossTeamBlockedPair(
            tx,
            firestore,
            fromTeamMemberUids,
            toTeamMemberUids
          );
          if (acceptBlocked) {
            throw new HttpsError(
              "failed-precondition",
              "차단 관계가 있어 매칭을 진행할 수 없어요."
            );
          }

          // 한 팀은 동시에 하나의 활성 match만 가질 수 있다.
          // A-B / A-C 동시 수락이나 양방향(legacy) 요청 동시 수락에서도 정확히
          // 하나만 커밋된다: both accepts read and write the lock of the team
          // they share, so the later one re-runs and finds the earlier match
          // through that lock. No query runs inside the transaction.
          if (fromTeamId !== knownFromTeamId || toTeamId !== knownToTeamId) {
            // The request named other teams a moment ago; the lookup above
            // was made for the wrong teams. Nothing was written.
            throw new HttpsError(
              "aborted",
              "요청 정보가 변경되었어요. 다시 시도해 주세요."
            );
          }
          teamLockRefs = [fromTeamId, toTeamId].map((teamId) =>
            locks.doc(teamActiveMatchLockId(teamId))
          );
          const teamLockSnaps = await tx.getAll(...teamLockRefs);
          const candidateMatchIds = new Set(knownOccupyingMatchIds);
          for (const lockSnap of teamLockSnaps) {
            const lockedMatchId = asString(lockSnap.get("matchId"));
            if (SAFE_PATH_SEGMENT.test(lockedMatchId)) {
              candidateMatchIds.add(lockedMatchId);
            }
          }
          if (plan.matchId) candidateMatchIds.delete(plan.matchId);
          const matches = firestore.collection("eventThreeVsThreeMatches");
          const candidateMatchSnaps =
            candidateMatchIds.size === 0
              ? []
              : await tx.getAll(
                  ...[...candidateMatchIds].map((id) => matches.doc(id))
                );
          const pairTeamIds = [fromTeamId, toTeamId];
          const conflictingMatch = candidateMatchSnaps.find((doc) => {
            if (!doc.exists) return false;
            const docData = (doc.data() ?? {}) as Record<string, unknown>;
            return (
              (pairTeamIds.includes(asString(docData.leftTeamId)) ||
                pairTeamIds.includes(asString(docData.rightTeamId))) &&
              isOccupyingTeamMatch(docData)
            );
          });
          if (conflictingMatch != null) {
            throw new HttpsError(
              "failed-precondition",
              "이미 진행 중인 매칭이 있는 팀이에요."
            );
          }
        }

        // Read every document needed for the accepted-match side effect before
        // issuing any transaction writes. This keeps retries serializable and
        // lets us validate existing links instead of overwriting them.
        const matchRef = plan.matchId
          ? firestore.collection("eventThreeVsThreeMatches").doc(plan.matchId)
          : null;
        const roomRef = plan.matchId
          ? firestore.collection("chat_rooms").doc(seasonMeetingChatRoomId(plan.matchId))
          : null;
        const matchSnap = matchRef ? await tx.get(matchRef) : null;
        const roomSnap = roomRef ? await tx.get(roomRef) : null;
        const systemMessageRef = roomRef
          ? roomRef.collection("messages").doc("system")
          : null;
        const systemMessageSnap = systemMessageRef
          ? await tx.get(systemMessageRef)
          : null;

        let seasonChatPlan: ReturnType<typeof buildSeasonMeetingChatPlan> | null = null;
        let matchDataForChat: Record<string, unknown> | null = null;
        if (plan.matchId && matchRef && roomRef) {
          const existingMatchData = matchSnap?.exists
            ? ((matchSnap.data() ?? {}) as Record<string, unknown>)
            : null;
          if (existingMatchData) {
            const existingEventType = asString(existingMatchData.eventType);
            const existingSeasonPhase = asString(existingMatchData.seasonPhase);
            const existingStatus = asString(existingMatchData.status).toLowerCase();
            if (
              existingEventType !== SEASON_MEETING_EVENT_TYPE ||
              existingSeasonPhase !== "matched" ||
              ["cancelled", "canceled", "expired"].includes(existingStatus)
            ) {
              throw new HttpsError(
                "failed-precondition",
                "season_meeting_match_contract_conflict"
              );
            }
            const existingRequestId = asString(existingMatchData.requestId);
            if (existingRequestId && existingRequestId !== requestId) {
              throw new HttpsError(
                "failed-precondition",
                "season_meeting_match_request_link_conflict"
              );
            }
            const existingChatRoomId = asString(existingMatchData.chatRoomId);
            if (
              existingChatRoomId &&
              existingChatRoomId !== seasonMeetingChatRoomId(plan.matchId)
            ) {
              throw new HttpsError(
                "failed-precondition",
                "season_meeting_match_chat_link_conflict"
              );
            }
          }

          matchDataForChat = plan.matchData ?? existingMatchData;
          if (!matchDataForChat) {
            throw new HttpsError(
              "failed-precondition",
              "season_meeting_match_missing"
            );
          }
          seasonChatPlan = buildSeasonMeetingChatPlan({
            matchId: plan.matchId,
            matchData: matchDataForChat,
          });

          if (existingMatchData && plan.matchData) {
            const existingParticipants = resolveSeasonMeetingChatParticipants(
              existingMatchData
            );
            if (
              existingParticipants.participantIds.join("|") !==
              seasonChatPlan.participantIds.join("|")
            ) {
              throw new HttpsError(
                "failed-precondition",
                "season_meeting_match_participant_conflict"
              );
            }
          }
          if (roomSnap?.exists) {
            assertExistingSeasonMeetingChatRoom({
              roomData: (roomSnap.data() ?? {}) as Record<string, unknown>,
              matchId: plan.matchId,
              participantIds: seasonChatPlan.participantIds,
            });
          }
        }

        if (plan.requestUpdate) {
          tx.update(requestRef, {
            ...plan.requestUpdate,
            respondedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
          const pairLockData = (pairLockSnap?.data() ?? {}) as Record<string, unknown>;
          if (pairLockRef && asString(pairLockData.requestId) === requestId) {
            tx.set(
              pairLockRef,
              {
                status: plan.status,
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
          }
        }

        if (
          plan.matchId &&
          matchRef &&
          roomRef &&
          seasonChatPlan &&
          matchDataForChat
        ) {
          if (!roomSnap?.exists) {
            tx.set(
              roomRef,
              {
                ...seasonChatPlan.roomPayload,
                lastMessageAt: FieldValue.serverTimestamp(),
                createdAt: FieldValue.serverTimestamp(),
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: false }
            );
          }
          if (!systemMessageSnap?.exists && systemMessageRef) {
            const welcomeMessage = seasonMeetingChatWelcomeMessage();
            tx.set(
              systemMessageRef,
              {
                senderId: "system",
                text: welcomeMessage,
                content: welcomeMessage,
                type: "system",
                createdAt: FieldValue.serverTimestamp(),
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: false }
            );
          }
          // Both teams now point at this match (see teamActiveMatchLockId).
          for (const teamLockRef of teamLockRefs) {
            tx.set(teamLockRef, {
              kind: "team_active_match",
              matchId: plan.matchId,
              updatedAt: FieldValue.serverTimestamp(),
            });
          }
          tx.set(
            matchRef,
            {
              ...matchDataForChat,
              chatRoomId: seasonChatPlan.roomId,
              eventType: SEASON_MEETING_EVENT_TYPE,
              seasonPhase: "matched",
              ...(matchSnap?.exists
                ? {}
                : { createdAt: FieldValue.serverTimestamp() }),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: matchSnap?.exists === true }
          );
        }

        return plan.matchId
          ? {
              status: plan.status,
              matchId: plan.matchId,
              chatRoomId: seasonChatPlan?.roomId ?? null,
            }
          : { status: plan.status };
      });
    }
  );
}