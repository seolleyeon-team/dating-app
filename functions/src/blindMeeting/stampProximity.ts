/**
 * FND-STAMP-1 — the blind 3:3 meeting's own safety stamp under the
 * opposing-side proximity model of safetyStampProximity.ts.
 *
 * Owner policy (2026-12-04): a participant may stamp when at least one
 * participant of the OPPOSING team is in proximity; proximity to a teammate
 * never counts; attendance is per person. Before this change
 * markBlindMeetingSafetyStamp accepted the caller's word: whatever
 * `verification` the client sent (or none) completed the check-in.
 *
 * Nothing of the model is re-implemented here. Sides, eligibility, beacons
 * and the evidence decision are the functions of ../safetyStampProximity:
 *
 *   sides / eligibility  resolveSafetyStampSides with the meeting document,
 *                        its group chat room and the seat documents — the
 *                        same inputs submitSafetyStamp reads for a promise in
 *                        that room. The request carries no team and no uid of
 *                        a counterpart. A replaced / cancelled / no-show seat
 *                        is not eligible (NEW-19), a participant of another
 *                        meeting is not on either team.
 *   evidence             evaluateProximityEvidence against the beacons the
 *                        server issued for THIS meeting.
 *   no evidence          refused, as for a promise stamp: there is one
 *                        contract and no self-attested path.
 *   time                 the arrival stamp is accepted only around the
 *                        meeting's server-recorded start (FND-BLINDX-12):
 *                        evaluateBlindArrivalStampWindow, server clock.
 *
 * The only thing that differs from a promise stamp is where the per-meeting
 * secret lives: blindMeetings/{id}/safetyStampState/proximity (the meeting's
 * stamp is not tied to a chat promise). No client can read it: the rules have
 * no match for that path and end in a deny-all.
 *
 * The limits of the evidence are those stated in safetyStampProximity.ts
 * (relay, collusion, the nameless iOS path): the server never measures
 * distance.
 */
import { randomBytes } from "node:crypto";

import {
  FieldValue,
  Timestamp,
  type DocumentReference,
  type DocumentSnapshot,
} from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";

import { isRestrictedAccountData } from "../accountStatePolicy";
import {
  SAFETY_STAMP_BEACON_REFRESH_AFTER_MS,
  SAFETY_STAMP_BEACON_VERSION,
  SAFETY_STAMP_PROXIMITY_DOC,
  SAFETY_STAMP_STATE_COLLECTION,
  beaconServiceUuid,
  beaconSlot,
  beaconToken,
  blindSeatRefs,
  evaluateProximityEvidence,
  readProximityClaim,
  readProximitySecret,
  resolveSafetyStampSides,
  seatStatusOf,
  type ProximityEvidenceKind,
  type SafetyStampProximityPreparation,
  type SafetyStampSides,
} from "../safetyStampProximity";
import { db } from "./store";
import { BLIND_MEETING_COLLECTIONS, VACATED_SEAT_STATUSES } from "./types";

/** The beacon scope of a meeting's own stamp (the promise part of the HMAC input). */
export const BLIND_MEETING_STAMP_BEACON_SCOPE = "blind_meeting_stamp";
/** Same lifetime as the promise-scoped state document. */
const STATE_EXPIRE_AFTER_MS = 14 * 24 * 60 * 60 * 1000;

export type BlindStampProximityRefusal =
  | "proximity_evidence_required"
  | "proximity_not_verified"
  | "proximity_sides_unavailable";

/**
 * The refusals of submitSafetyStamp, word for word (safetyStamp.ts
 * safetyStampProximityError; pinned by stampProximity.test.ts): a client
 * handles one set of reasons for both stamps.
 */
export const BLIND_STAMP_PROXIMITY_MESSAGES: Record<BlindStampProximityRefusal, string> = {
  proximity_evidence_required: "안전도장을 찍으려면 앱을 최신 버전으로 업데이트해주세요.",
  proximity_not_verified:
    "상대방이 가까이 있는 것이 확인되지 않았어요. 휴대폰을 가까이 두고 다시 시도해주세요.",
  proximity_sides_unavailable: "지금은 안전도장을 찍을 수 없어요.",
};

export function blindStampProximityError(reason: BlindStampProximityRefusal): HttpsError {
  return new HttpsError("failed-precondition", BLIND_STAMP_PROXIMITY_MESSAGES[reason], { reason });
}

type Reader = (...refs: DocumentReference[]) => Promise<DocumentSnapshot[]>;

type StampContext = {
  roomId: string;
  sides: Extract<SafetyStampSides, { ok: true }>;
  state: Record<string, unknown> | null;
  stateRef: DocumentReference;
  scheduleStartMs: number | null;
};

function stampStateRef(meetingId: string): DocumentReference {
  return db()
    .collection(BLIND_MEETING_COLLECTIONS.meetings)
    .doc(meetingId)
    .collection(SAFETY_STAMP_STATE_COLLECTION)
    .doc(SAFETY_STAMP_PROXIMITY_DOC);
}

/**
 * Reads the server records that define the caller's opposing team and
 * resolves them with resolveSafetyStampSides. Two reads (the meeting, then
 * room + state + seats in one getAll); refuses when any of them is missing or
 * does not agree with the others.
 */
async function loadStampContext(
  read: Reader,
  meetingId: string,
  callerUid: string
): Promise<StampContext> {
  const meetingRef = db().collection(BLIND_MEETING_COLLECTIONS.meetings).doc(meetingId);
  const [meetingSnap] = await read(meetingRef);
  if (!meetingSnap.exists) {
    throw new HttpsError("not-found", "미팅 정보를 찾을 수 없어요.");
  }
  const meeting = meetingSnap.data() as Record<string, unknown>;
  const roomId = typeof meeting.groupChatId === "string" ? meeting.groupChatId.trim() : "";
  if (roomId.length === 0) {
    logger.info("blind meeting stamp refused: no group room", { meetingId });
    throw blindStampProximityError("proximity_sides_unavailable");
  }
  const roomRef = db().collection("chat_rooms").doc(roomId);
  const stateRef = stampStateRef(meetingId);
  const seats = blindSeatRefs(meetingId, meeting);
  const [roomSnap, stateSnap, ...seatSnaps] = await read(
    roomRef,
    stateRef,
    ...seats.map((seat) => seat.ref)
  );
  const room = roomSnap.exists ? (roomSnap.data() as Record<string, unknown>) : {};
  const blindSeatStatuses: Record<string, string | null> = {};
  seats.forEach((seat, index) => {
    blindSeatStatuses[seat.uid] = seatStatusOf(seatSnaps[index]?.data());
  });
  // The caller's own seat must be a live one (resolveSafetyStampSides checks
  // that for the opposing team; a vacated seat that an old lifecycle left in
  // participantIds must not stamp either), and the room must be this
  // meeting's group room in the room's own words too.
  const callerSeat = (blindSeatStatuses[callerUid] ?? "").toLowerCase();
  const callerSeatLive =
    callerSeat.length > 0 &&
    callerSeat !== "canceled" &&
    !(VACATED_SEAT_STATUSES as readonly string[]).includes(callerSeat);
  const sides: SafetyStampSides =
    callerSeatLive && room.meetingId === meetingId
      ? resolveSafetyStampSides({
          callerUid,
          roomId,
          room,
          blindMeeting: meeting,
          blindSeatStatuses,
        })
      : { ok: false, reason: "sides_unavailable" };
  if (!sides.ok || sides.mode !== "team") {
    logger.info("blind meeting stamp refused: sides", {
      meetingId,
      reason: sides.ok ? "not_a_team_room" : sides.reason,
    });
    throw blindStampProximityError("proximity_sides_unavailable");
  }
  const scheduledStartAt = meeting.scheduledStartAt;
  return {
    roomId,
    sides,
    state: stateSnap.exists ? (stateSnap.data() as Record<string, unknown>) : null,
    stateRef,
    scheduleStartMs: scheduledStartAt instanceof Timestamp ? scheduledStartAt.toMillis() : null,
  };
}

/**
 * Issues the caller's beacon for this meeting and the service UUIDs of the
 * eligible members of the opposing team. Same answer shape as
 * prepareSafetyStampProximity, so the client's beacon plan parser is shared.
 */
export async function prepareBlindMeetingStampProximity(params: {
  meetingId: string;
  userId: string;
  /** Reported by the advertiser about its own device (nameless iOS path). */
  platform: unknown;
  nowMs?: number;
}): Promise<SafetyStampProximityPreparation> {
  const { meetingId, userId } = params;
  const nameless = params.platform === "ios";
  return db().runTransaction(async (tx) => {
    const context = await loadStampContext((...refs) => tx.getAll(...refs), meetingId, userId);
    const scope = { roomId: context.roomId, promiseId: BLIND_MEETING_STAMP_BEACON_SCOPE };
    const secret = readProximitySecret(context.state) ?? randomBytes(32);
    const nowMs = params.nowMs ?? Date.now();
    const serviceUuid = beaconServiceUuid(secret, scope, userId);
    tx.set(
      context.stateRef,
      {
        v: SAFETY_STAMP_BEACON_VERSION,
        secret: secret.toString("base64"),
        // A server timestamp under the caller's own service UUID; no uid.
        presence: { [serviceUuid]: { issuedAtMs: nowMs, nameless } },
        ...(context.state ? {} : { createdAt: FieldValue.serverTimestamp() }),
        updatedAt: FieldValue.serverTimestamp(),
        expireAt: Timestamp.fromMillis(nowMs + STATE_EXPIRE_AFTER_MS),
      },
      { merge: true }
    );
    return {
      ok: true as const,
      version: SAFETY_STAMP_BEACON_VERSION,
      mode: context.sides.mode,
      self: { serviceUuid, token: beaconToken(secret, scope, userId, beaconSlot(nowMs)) },
      targets: context.sides.opposing.map((id) => beaconServiceUuid(secret, scope, id)).sort(),
      refreshAfterMs: SAFETY_STAMP_BEACON_REFRESH_AFTER_MS,
    };
  });
}

export type BlindStampEvidence = ProximityEvidenceKind;

// ---------------------------------------------------------------------------
// FND-BLINDX-12 — the arrival stamp has a server time window.
//
// The meeting status alone (`schedule_confirmed`) let the arrival stamp be
// recorded days before the meeting. The window is the one the server's own
// lifecycle already uses for the check-in reminders (scheduled.ts: from 15
// minutes before the start until 60 minutes after it) plus the clock-skew
// grace of the promise stamp; it is not a new product period. The goodbye
// stamp keeps its preconditions (own arrival stamp, meeting status).
// ---------------------------------------------------------------------------
export const BLIND_ARRIVAL_STAMP_OPEN_BEFORE_MS = 15 * 60 * 1000;
export const BLIND_ARRIVAL_STAMP_CLOSE_AFTER_MS = 60 * 60 * 1000;
export const BLIND_ARRIVAL_STAMP_CLOCK_GRACE_MS = 5 * 60 * 1000;

export type BlindArrivalStampWindow =
  | { ok: true }
  | { ok: false; reason: "schedule_missing" | "too_early" | "too_late" };

/** `nowMs` is the server clock; `scheduleStartMs` the meeting's scheduledStartAt. */
export function evaluateBlindArrivalStampWindow(params: {
  nowMs: number;
  scheduleStartMs: number | null;
}): BlindArrivalStampWindow {
  const start = params.scheduleStartMs;
  if (start == null || !Number.isFinite(start)) return { ok: false, reason: "schedule_missing" };
  const grace = BLIND_ARRIVAL_STAMP_CLOCK_GRACE_MS;
  if (params.nowMs < start - BLIND_ARRIVAL_STAMP_OPEN_BEFORE_MS - grace) {
    return { ok: false, reason: "too_early" };
  }
  if (params.nowMs > start + BLIND_ARRIVAL_STAMP_CLOSE_AFTER_MS + grace) {
    return { ok: false, reason: "too_late" };
  }
  return { ok: true };
}

export const BLIND_ARRIVAL_STAMP_WINDOW_MESSAGES: Record<
  Exclude<BlindArrivalStampWindow, { ok: true }>["reason"],
  string
> = {
  schedule_missing: "미팅 시간이 확정되지 않아 안전도장을 사용할 수 없어요.",
  too_early: "도착 안전도장은 미팅 15분 전부터 찍을 수 있어요.",
  too_late: "도착 안전도장을 찍을 수 있는 시간이 지났어요.",
};

/**
 * Decides whether `proximity` (what the caller's device observed) shows an
 * eligible member of the opposing team of this meeting. Resolves with the
 * kind of evidence the server accepted; throws the refusal otherwise.
 * Writes nothing.
 */
export async function verifyBlindMeetingStampProximity(params: {
  meetingId: string;
  userId: string;
  phase: "meetup" | "goodbye";
  proximity: unknown;
  nowMs?: number;
}): Promise<BlindStampEvidence> {
  const { meetingId, userId, phase } = params;
  const context = await loadStampContext((...refs) => db().getAll(...refs), meetingId, userId);
  const nowMs = params.nowMs ?? Date.now();
  if (phase === "meetup") {
    const window = evaluateBlindArrivalStampWindow({
      nowMs,
      scheduleStartMs: context.scheduleStartMs,
    });
    if (!window.ok) {
      logger.info("blind meeting stamp refused: outside server time window", {
        meetingId,
        reason: window.reason,
      });
      throw new HttpsError(
        "failed-precondition",
        BLIND_ARRIVAL_STAMP_WINDOW_MESSAGES[window.reason],
        { reason: window.reason }
      );
    }
  }
  const claim = readProximityClaim(params.proximity);
  if (claim == null) {
    // One contract: no evidence the server can check, no stamp.
    logger.info("blind meeting stamp refused: no proximity evidence", { meetingId, phase });
    throw blindStampProximityError("proximity_evidence_required");
  }
  const secret = readProximitySecret(context.state);
  const decision =
    secret == null
      ? ({ ok: false, reason: "unknown_beacon" } as const)
      : evaluateProximityEvidence({
          nowMs,
          phase,
          secret,
          scope: { roomId: context.roomId, promiseId: BLIND_MEETING_STAMP_BEACON_SCOPE },
          callerUid: userId,
          participants: context.sides.participants,
          opposing: context.sides.opposing,
          claim,
          state: context.state,
          scheduleStartMs: context.scheduleStartMs,
        });
  if (!decision.ok) {
    logger.info("blind meeting stamp refused: proximity evidence", {
      meetingId,
      phase,
      reason: decision.reason,
    });
    throw blindStampProximityError("proximity_not_verified");
  }
  // The counterpart must still hold a usable account.
  const counterpart = await db().collection("users").doc(decision.counterpartUid).get();
  if (!counterpart.exists || isRestrictedAccountData(counterpart.data() as Record<string, unknown>)) {
    logger.info("blind meeting stamp refused: counterpart account not eligible", { meetingId, phase });
    throw blindStampProximityError("proximity_not_verified");
  }
  return decision.evidence;
}
