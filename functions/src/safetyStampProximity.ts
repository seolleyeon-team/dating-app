/**
 * Safety stamp — opposing-side proximity evidence (owner policy, 2026-12-04).
 *
 * Policy. A participant may stamp when at least one participant of the OTHER
 * side is in proximity: the counterpart in a 1:1 meeting, a member of the
 * opposing team in a team meeting. Proximity to a member of one's own team
 * never counts, and attendance is per person (one member's evidence stamps
 * that member only).
 *
 * What the server decides, from its own records only:
 *
 *   sides        who is on which side (resolveSafetyStampSides): the two
 *                participants of a two-person room; left / right of
 *                eventThreeVsThreeMatches/{id}; teamA / teamB of
 *                blindMeetings/{id}. A request never carries a team id.
 *   eligibility  the counterpart is a current participant of THIS meeting,
 *                on the opposing side, not the caller, not replaced /
 *                cancelled / no-show, and its account is not withdrawn,
 *                suspended or banned.
 *   evidence     the caller reports the advertisement it observed. The server
 *                maps it to an eligible counterpart or refuses.
 *
 * Evidence model. Every participant advertises a beacon the SERVER issued for
 * this promise (prepareSafetyStampProximity):
 *
 *   service UUID  HMAC(promise secret, room, promise, uid) — fixed for the
 *                 promise. It is what a scanner filters on, so the opposing
 *                 side is told it in advance: it identifies, it proves nothing.
 *   token         HMAC(promise secret, room, promise, uid, 5-minute slot),
 *                 28 bits. Only the advertiser is given its own token; it is
 *                 carried in the advertisement (iOS: local name `SYN<token>`,
 *                 Android: manufacturer data) and rotates with the slot. An
 *                 observer can only learn it from the air.
 *
 * The promise secret is random, per promise, server-only
 * (chat_rooms/{room}/promises/{promise}/safetyStampState/proximity). So a
 * token of another promise, another meeting or an older slot never verifies,
 * and nobody can compute a token from ids they know.
 *
 * Limits — stated, not hidden. The server never measures distance. It checks
 * that the caller presents a value that was on the air near an eligible
 * counterpart's phone a few minutes ago. That does not hold against:
 *   - a relay (somebody near the counterpart forwards the token),
 *   - collusion (the counterpart, or anyone who observed it, passes the token
 *     on; a teammate who really observed it can share it),
 *   - the nameless path below.
 * The slot clock is the server clock; a device clock is never read.
 *
 * Nameless sightings (RES-15). An iOS app advertising from the background
 * drops its local name, so the scanner sees the service UUID only — the part
 * it was told in advance. Such a sighting is accepted only in the situation
 * the client produces it in: an arrival stamp, the counterpart registered an
 * iOS presence recently, and the server clock is within ten minutes of the
 * promise time. Inside those bounds it is as weak as a client assertion and is
 * recorded as `beacon_nameless`; SAFETY_STAMP_ACCEPT_NAMELESS_SIGHTING turns
 * it off.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { FieldValue, getFirestore, Timestamp } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";

import { requireActiveAccount } from "./accountStatePolicy";
import { withAppCheck } from "./appCheckPolicy";
import { BLIND_MEETING_COLLECTIONS } from "./blindMeeting/types";
import { isSingleDocumentId } from "./shared/docId";

export const SAFETY_STAMP_BEACON_VERSION = 1;
/** A token is valid for the slot it was issued in and the two after it. */
export const SAFETY_STAMP_BEACON_SLOT_MS = 5 * 60 * 1000;
export const SAFETY_STAMP_BEACON_ACCEPTED_PAST_SLOTS = 2;
/** The client asks for a new beacon after this long (a duration, not a time). */
export const SAFETY_STAMP_BEACON_REFRESH_AFTER_MS = 4 * 60 * 1000;
/** A nameless sighting needs a presence the counterpart registered this recently. */
export const SAFETY_STAMP_PRESENCE_FRESH_MS = 30 * 60 * 1000;
/** RES-15: the iOS background advertisement exists only this close to the promise time. */
export const SAFETY_STAMP_NAMELESS_WINDOW_MS = 10 * 60 * 1000;
export const SAFETY_STAMP_NAMELESS_CLOCK_GRACE_MS = 5 * 60 * 1000;
/** One switch for the nameless (iOS background) path. */
export const SAFETY_STAMP_ACCEPT_NAMELESS_SIGHTING = true;

/**
 * A request without evidence comes from a client built before this contract.
 *
 *   refuse                   fail safe: no stamp without server-checked
 *                            evidence (the default).
 *   accept_two_person_rooms  transition only: a two-person room keeps the old
 *                            self-attested behaviour; the stamp is recorded as
 *                            `legacy_client_unverified`. A team room is refused
 *                            either way (an old client cannot tell the sides
 *                            apart).
 */
export type SafetyStampLegacyClientPolicy = "refuse" | "accept_two_person_rooms";
export const SAFETY_STAMP_LEGACY_CLIENT_POLICY: SafetyStampLegacyClientPolicy = "refuse";

export const SAFETY_STAMP_STATE_COLLECTION = "safetyStampState";
export const SAFETY_STAMP_PROXIMITY_DOC = "proximity";
const STATE_EXPIRE_AFTER_MS = 14 * 24 * 60 * 60 * 1000;

const SEASON_ROOM_PREFIX = "season_";
const SEASON_MATCHES = "eventThreeVsThreeMatches";
const SEASON_MEETING_EVENT_TYPE = "season_meeting";
const BLIND_MEETING_GROUP_ROOM_TYPE = "blind_meeting_group";
/** Blind-meeting seats that are no longer part of the meeting (NEW-19). */
const BLIND_INACTIVE_SEAT_STATUSES = new Set(["no_show", "cancelled", "canceled", "replaced"]);

const SERVICE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TOKEN = /^[0-9a-f]{7}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function idList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    const id = typeof entry === "string" ? entry.trim() : "";
    if (id.length > 0 && !out.includes(id)) out.push(id);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Sides (pure)
// ---------------------------------------------------------------------------

export type SafetyStampMeetingKind = "two_person" | "season_team" | "blind_team" | "unsupported";

/** Which server record defines the sides of this room. */
export function classifySafetyStampRoom(
  roomId: string,
  room: Record<string, unknown>,
): { kind: SafetyStampMeetingKind; seasonMatchId?: string; blindMeetingId?: string } {
  if (roomId.startsWith(SEASON_ROOM_PREFIX)) {
    const seasonMatchId = roomId.slice(SEASON_ROOM_PREFIX.length);
    return isSingleDocumentId(seasonMatchId)
      ? { kind: "season_team", seasonMatchId }
      : { kind: "unsupported" };
  }
  if (room.roomType === BLIND_MEETING_GROUP_ROOM_TYPE) {
    const blindMeetingId = typeof room.meetingId === "string" ? room.meetingId.trim() : "";
    return isSingleDocumentId(blindMeetingId)
      ? { kind: "blind_team", blindMeetingId }
      : { kind: "unsupported" };
  }
  // No team record. Two participants are each other's counterpart; a larger
  // room without a team record has no "other side" and cannot be stamped.
  return idList(room.participantIds).length === 2 ? { kind: "two_person" } : { kind: "unsupported" };
}

export type SafetyStampSides =
  | {
    ok: true;
    mode: "one_to_one" | "team";
    /** Everybody whose advertisement the caller could mistake for evidence. */
    participants: string[];
    /** Current participants on the OTHER side — the only valid counterparts. */
    opposing: string[];
  }
  | { ok: false; reason: "caller_not_participant" | "sides_unavailable" };

/**
 * Who is on the other side of `callerUid`.
 *
 * Every input is a server-written document. A record that is missing, does
 * not link back to this room, or does not contain the caller on exactly one
 * side refuses (fail closed): a team room never degrades to "any participant".
 */
export function resolveSafetyStampSides(params: {
  callerUid: string;
  roomId: string;
  room: Record<string, unknown>;
  seasonMatch?: Record<string, unknown> | null;
  blindMeeting?: Record<string, unknown> | null;
  /** blindMeetings/{id}/participants/{uid}.serverStatus, when read. */
  blindSeatStatuses?: Record<string, string | null>;
}): SafetyStampSides {
  const { callerUid, roomId, room } = params;
  const roomParticipants = idList(room.participantIds);
  if (!roomParticipants.includes(callerUid)) return { ok: false, reason: "caller_not_participant" };
  const classified = classifySafetyStampRoom(roomId, room);

  if (classified.kind === "two_person") {
    const opposing = roomParticipants.filter((id) => id !== callerUid);
    if (opposing.length !== 1) return { ok: false, reason: "sides_unavailable" };
    return { ok: true, mode: "one_to_one", participants: roomParticipants, opposing };
  }

  let sideA: string[];
  let sideB: string[];
  let current: Set<string>;
  if (classified.kind === "season_team") {
    const match = params.seasonMatch;
    if (!match || match.eventType !== SEASON_MEETING_EVENT_TYPE || match.chatRoomId !== roomId) {
      return { ok: false, reason: "sides_unavailable" };
    }
    sideA = idList(match.leftMemberUids);
    sideB = idList(match.rightMemberUids);
    current = new Set(idList(match.participantUids));
  } else if (classified.kind === "blind_team") {
    const meeting = params.blindMeeting;
    if (!meeting || meeting.groupChatId !== roomId) return { ok: false, reason: "sides_unavailable" };
    sideA = idList(meeting.teamAUserIds);
    sideB = idList(meeting.teamBUserIds);
    current = new Set(idList(meeting.participantIds));
  } else {
    return { ok: false, reason: "sides_unavailable" };
  }

  // A participant on both sides, or on neither, means the record is broken.
  if (sideA.some((id) => sideB.includes(id))) return { ok: false, reason: "sides_unavailable" };
  const callerOnA = sideA.includes(callerUid);
  const callerOnB = sideB.includes(callerUid);
  if (callerOnA === callerOnB || !current.has(callerUid)) {
    return { ok: false, reason: "sides_unavailable" };
  }
  const seatStatuses = params.blindSeatStatuses ?? {};
  const isCurrent = (id: string) =>
    current.has(id) && roomParticipants.includes(id) &&
    !BLIND_INACTIVE_SEAT_STATUSES.has((seatStatuses[id] ?? "").toLowerCase());
  const opposing = (callerOnA ? sideB : sideA).filter(isCurrent);
  const own = (callerOnA ? sideA : sideB).filter((id) => roomParticipants.includes(id));
  return {
    ok: true,
    mode: "team",
    participants: [...new Set([...own, ...opposing, ...roomParticipants])],
    opposing,
  };
}

// ---------------------------------------------------------------------------
// Beacons (pure)
// ---------------------------------------------------------------------------

export type SafetyStampBeaconScope = { roomId: string; promiseId: string };

function mac(secret: Buffer, parts: string[]): Buffer {
  // NUL-separated: no delimiter collision between the parts.
  return createHmac("sha256", secret).update(parts.join("\u0000")).digest();
}

/** The promise-scoped service UUID of one participant (version 4 / variant 1 bits set). */
export function beaconServiceUuid(secret: Buffer, scope: SafetyStampBeaconScope, uid: string): string {
  const hex = mac(secret, ["ssb1", "uuid", scope.roomId, scope.promiseId, uid]).toString("hex");
  const variant = ((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function beaconSlot(nowMs: number): number {
  return Math.floor(nowMs / SAFETY_STAMP_BEACON_SLOT_MS);
}

/** Seven lowercase hex characters (28 bits): fits the 10-byte iOS local name as `SYN<token>`. */
export function beaconToken(
  secret: Buffer,
  scope: SafetyStampBeaconScope,
  uid: string,
  slot: number,
): string {
  const digest = mac(secret, ["ssb1", "token", scope.roomId, scope.promiseId, uid, String(slot)]);
  return (digest.readUInt32BE(0) & 0x0fffffff).toString(16).padStart(7, "0");
}

export type ProximityClaim = { serviceUuid: string; token: string | null };

/** The observed advertisement as sent by the client; null when absent or malformed. */
export function readProximityClaim(value: unknown): ProximityClaim | null {
  if (!isRecord(value)) return null;
  const serviceUuid = typeof value.serviceUuid === "string" ? value.serviceUuid.trim().toLowerCase() : "";
  if (!SERVICE_UUID.test(serviceUuid)) return null;
  const rawToken = typeof value.token === "string" ? value.token.trim().toLowerCase() : "";
  if (rawToken.length > 0 && !TOKEN.test(rawToken)) return null;
  return { serviceUuid, token: rawToken.length > 0 ? rawToken : null };
}

export type ProximityPresence = { issuedAtMs: number; nameless: boolean };

export function readPresence(state: Record<string, unknown> | null, serviceUuid: string): ProximityPresence | null {
  const all = state && isRecord(state.presence) ? state.presence : null;
  const entry = all && isRecord(all[serviceUuid]) ? (all[serviceUuid] as Record<string, unknown>) : null;
  if (!entry) return null;
  const issuedAtMs = typeof entry.issuedAtMs === "number" && Number.isFinite(entry.issuedAtMs)
    ? entry.issuedAtMs : null;
  if (issuedAtMs == null) return null;
  return { issuedAtMs, nameless: entry.nameless === true };
}

export function readProximitySecret(state: Record<string, unknown> | null): Buffer | null {
  const raw = state && typeof state.secret === "string" ? state.secret : "";
  if (raw.length === 0) return null;
  const secret = Buffer.from(raw, "base64");
  return secret.length === 32 ? secret : null;
}

export type ProximityEvidenceKind = "beacon_token" | "beacon_nameless";

export type ProximityRefusal =
  /** The observed beacon is the caller's own. */
  | "own_signal"
  /** A participant of this meeting, but not an eligible opposing-side one. */
  | "not_opposing_side"
  /** Not a beacon of this promise (another meeting, another promise, made up). */
  | "unknown_beacon"
  /** The token is not one of the counterpart's current tokens. */
  | "token_invalid"
  /** A nameless sighting outside the bounds it is accepted in. */
  | "nameless_not_accepted";

export type ProximityDecision =
  | { ok: true; evidence: ProximityEvidenceKind; counterpartUid: string }
  | { ok: false; reason: ProximityRefusal };

function sameToken(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Does `claim` show an eligible opposing-side participant of this promise?
 *
 * `nowMs` is the server clock; `scheduleStartMs` the time the stamp is for
 * (the promise time, or the season lock's active time).
 */
export function evaluateProximityEvidence(params: {
  nowMs: number;
  phase: "meetup" | "goodbye";
  secret: Buffer;
  scope: SafetyStampBeaconScope;
  callerUid: string;
  /** Everybody in the room (to tell "same side" from "unknown"). */
  participants: readonly string[];
  /** Eligible counterparts: current, opposing side. */
  opposing: readonly string[];
  claim: ProximityClaim;
  state: Record<string, unknown> | null;
  scheduleStartMs: number | null;
  acceptNameless?: boolean;
}): ProximityDecision {
  const { secret, scope, claim, nowMs } = params;
  const uuidOf = (uid: string) => beaconServiceUuid(secret, scope, uid);
  const counterpartUid = params.opposing.find((uid) => uid !== params.callerUid && uuidOf(uid) === claim.serviceUuid);
  if (counterpartUid == null) {
    if (uuidOf(params.callerUid) === claim.serviceUuid) return { ok: false, reason: "own_signal" };
    return params.participants.some((uid) => uuidOf(uid) === claim.serviceUuid)
      ? { ok: false, reason: "not_opposing_side" }
      : { ok: false, reason: "unknown_beacon" };
  }

  if (claim.token != null) {
    const current = beaconSlot(nowMs);
    for (let back = 0; back <= SAFETY_STAMP_BEACON_ACCEPTED_PAST_SLOTS; back += 1) {
      if (sameToken(claim.token, beaconToken(secret, scope, counterpartUid, current - back))) {
        return { ok: true, evidence: "beacon_token", counterpartUid };
      }
    }
    return { ok: false, reason: "token_invalid" };
  }

  const acceptNameless = params.acceptNameless ?? SAFETY_STAMP_ACCEPT_NAMELESS_SIGHTING;
  const presence = readPresence(params.state, claim.serviceUuid);
  const start = params.scheduleStartMs;
  const insideWindow = start != null &&
    Math.abs(nowMs - start) <= SAFETY_STAMP_NAMELESS_WINDOW_MS + SAFETY_STAMP_NAMELESS_CLOCK_GRACE_MS;
  const presenceFresh = presence != null && presence.nameless &&
    nowMs - presence.issuedAtMs >= 0 && nowMs - presence.issuedAtMs <= SAFETY_STAMP_PRESENCE_FRESH_MS;
  if (acceptNameless && params.phase === "meetup" && insideWindow && presenceFresh) {
    return { ok: true, evidence: "beacon_nameless", counterpartUid };
  }
  return { ok: false, reason: "nameless_not_accepted" };
}

/** What happens to a request that carries no evidence at all. */
export function decideLegacySubmission(params: {
  policy: SafetyStampLegacyClientPolicy;
  mode: "one_to_one" | "team";
}): "accept_unverified" | "refuse" {
  return params.policy === "accept_two_person_rooms" && params.mode === "one_to_one"
    ? "accept_unverified"
    : "refuse";
}

// ---------------------------------------------------------------------------
// Firestore
// ---------------------------------------------------------------------------

function db() {
  return getFirestore();
}

export function proximityStateRef(roomId: string, promiseId: string) {
  return db().collection("chat_rooms").doc(roomId).collection("promises").doc(promiseId)
    .collection(SAFETY_STAMP_STATE_COLLECTION).doc(SAFETY_STAMP_PROXIMITY_DOC);
}

/** The document that defines the sides of this room, when there is one. */
export function sidesSourceRef(roomId: string, room: Record<string, unknown>) {
  const classified = classifySafetyStampRoom(roomId, room);
  if (classified.kind === "season_team" && classified.seasonMatchId) {
    return { classified, ref: db().collection(SEASON_MATCHES).doc(classified.seasonMatchId) };
  }
  if (classified.kind === "blind_team" && classified.blindMeetingId) {
    return {
      classified,
      ref: db().collection(BLIND_MEETING_COLLECTIONS.meetings).doc(classified.blindMeetingId),
    };
  }
  return { classified, ref: null };
}

/** Seat documents of a blind meeting's two teams (for the replaced / no-show check). */
export function blindSeatRefs(meetingId: string, meeting: Record<string, unknown>) {
  const ids = [...new Set([...idList(meeting.teamAUserIds), ...idList(meeting.teamBUserIds)])];
  const seats = db().collection(BLIND_MEETING_COLLECTIONS.meetings).doc(meetingId)
    .collection(BLIND_MEETING_COLLECTIONS.participants);
  return ids.map((uid) => ({ uid, ref: seats.doc(uid) }));
}

export function seatStatusOf(data: Record<string, unknown> | undefined): string | null {
  return data && typeof data.serverStatus === "string" ? data.serverStatus : null;
}

const PROXIMITY_CALLABLE_OPTIONS = {
  region: "asia-northeast3",
  cpu: "gcf_gen1" as const,
  concurrency: 1,
  memory: "256MiB" as const,
  maxInstances: 5,
};

export type SafetyStampProximityPreparation = {
  ok: true;
  version: number;
  mode: "one_to_one" | "team";
  /** The caller's own beacon for the current slot. */
  self: { serviceUuid: string; token: string };
  /** Service UUIDs of the eligible opposing-side participants. No uids. */
  targets: string[];
  refreshAfterMs: number;
};

/**
 * Issues the caller's beacon for a promise and the service UUIDs to scan for.
 *
 * Registers the caller's presence (a server timestamp under its own service
 * UUID — no uid is stored in the state document).
 *
 * NEW-24: the account state is read from Firestore on every call, never from
 * the token.
 */
export const prepareSafetyStampProximity = onCall(
  withAppCheck(PROXIMITY_CALLABLE_OPTIONS),
  async (request): Promise<SafetyStampProximityPreparation> => {
    const uid = (request.auth?.uid ?? "").trim();
    if (uid.length === 0) throw new HttpsError("unauthenticated", "로그인이 필요해요.");
    await requireActiveAccount(db(), uid);

    const data = isRecord(request.data) ? request.data : {};
    const roomId = typeof data.roomId === "string" ? data.roomId.trim() : "";
    const promiseId = typeof data.promiseId === "string" ? data.promiseId.trim() : "";
    if (!isSingleDocumentId(roomId) || !isSingleDocumentId(promiseId)) {
      throw new HttpsError("invalid-argument", "요청 정보가 올바르지 않아요.");
    }
    // Reported by the advertiser about its own device. It only says whether
    // this device can produce a nameless (background) advertisement.
    const nameless = data.platform === "ios";

    const roomRef = db().collection("chat_rooms").doc(roomId);
    const promiseRef = roomRef.collection("promises").doc(promiseId);
    const stateRef = proximityStateRef(roomId, promiseId);
    const scope = { roomId, promiseId };

    return db().runTransaction<SafetyStampProximityPreparation>(async (tx) => {
      const [roomSnap, promiseSnap, stateSnap] = await tx.getAll(roomRef, promiseRef, stateRef);
      if (!roomSnap.exists || !promiseSnap.exists) {
        throw new HttpsError("not-found", "약속이 존재하지 않습니다.");
      }
      const room = roomSnap.data() ?? {};
      if (!idList(room.participantIds).includes(uid)) {
        throw new HttpsError("permission-denied", "이 채팅방의 참여자가 아니에요.");
      }
      const source = sidesSourceRef(roomId, room);
      const sourceSnap = source.ref ? await tx.get(source.ref) : null;
      const sourceData = sourceSnap?.exists ? (sourceSnap.data() as Record<string, unknown>) : null;
      let blindSeatStatuses: Record<string, string | null> | undefined;
      if (source.classified.kind === "blind_team" && sourceData && source.classified.blindMeetingId) {
        const seats = blindSeatRefs(source.classified.blindMeetingId, sourceData);
        const seatSnaps = seats.length > 0 ? await tx.getAll(...seats.map((seat) => seat.ref)) : [];
        blindSeatStatuses = {};
        seats.forEach((seat, index) => {
          blindSeatStatuses![seat.uid] = seatStatusOf(seatSnaps[index]?.data());
        });
      }
      const sides = resolveSafetyStampSides({
        callerUid: uid,
        roomId,
        room,
        seasonMatch: source.classified.kind === "season_team" ? sourceData : null,
        blindMeeting: source.classified.kind === "blind_team" ? sourceData : null,
        blindSeatStatuses,
      });
      if (!sides.ok) {
        logger.info("safety stamp proximity refused: sides", { roomId, promiseId, reason: sides.reason });
        throw new HttpsError(
          "failed-precondition",
          "지금은 안전도장을 찍을 수 없어요.",
          { reason: "proximity_sides_unavailable" },
        );
      }

      const existing = stateSnap.exists ? (stateSnap.data() as Record<string, unknown>) : null;
      const secret = readProximitySecret(existing) ?? randomBytes(32);
      const nowMs = Date.now();
      const serviceUuid = beaconServiceUuid(secret, scope, uid);
      tx.set(
        stateRef,
        {
          v: SAFETY_STAMP_BEACON_VERSION,
          secret: secret.toString("base64"),
          presence: { [serviceUuid]: { issuedAtMs: nowMs, nameless } },
          ...(existing ? {} : { createdAt: FieldValue.serverTimestamp() }),
          updatedAt: FieldValue.serverTimestamp(),
          // Not personal data; lets an operator-configured TTL collect it.
          expireAt: Timestamp.fromMillis(nowMs + STATE_EXPIRE_AFTER_MS),
        },
        { merge: true },
      );
      return {
        ok: true as const,
        version: SAFETY_STAMP_BEACON_VERSION,
        mode: sides.mode,
        self: { serviceUuid, token: beaconToken(secret, scope, uid, beaconSlot(nowMs)) },
        targets: sides.opposing.map((id) => beaconServiceUuid(secret, scope, id)).sort(),
        refreshAfterMs: SAFETY_STAMP_BEACON_REFRESH_AFTER_MS,
      };
    });
  },
);
