/**
 * AUD-07 — either party of a CONFIRMED promise proposes a schedule change.
 *
 * Owner decision (2026-12-22). Both parties of a confirmed promise may propose
 * a new time / place. Until the other party accepts, the confirmed schedule,
 * the stamp / no-show basis, the season schedule lock and the reminder stay
 * exactly as they are. On accept the promise, its chat card, the room mirror,
 * the season lock (with its match mirror) change in ONE transaction; the
 * reminder task follows through the promise write trigger
 * (schedulePromiseReminderTask), which starts exactly one new chain for the
 * new time and drops the old one. On decline, withdrawal or expiry nothing of
 * the schedule changes.
 *
 * The client used to "edit" a confirmed promise by writing it back to
 * `requested` (and swapping requestedBy / requestedTo when the recipient did
 * it). The rules allowed the swap on the promise and refused the card's
 * `senderId` change, so the recipient's edit failed as a whole, and the
 * proposer's edit un-confirmed the schedule on its own. Both are replaced by
 * the two callables here; the rules stop accepting `confirmed -> requested`
 * and the swap (see the round's rule requests). Who may CONFIRM a first
 * (`requested`) promise is unchanged and not handled here.
 *
 * State. One proposal per promise, on the promise document itself
 * (`scheduleChange`, a server-only field: it is in neither client key
 * allow-list), plus one server-written chat message of type
 * `schedule_change_request` (deliberately not `promise_*`: the rules let
 * participants update `promise_*` cards). No card's `senderId` is ever
 * changed and nobody else's card is rewritten by a client.
 *
 * Second proposal: REFUSED while one is pending (`schedule_change_pending`).
 * The other party declines first, or the proposer withdraws.
 *
 * Refused when the schedule is locked: the promise is not `confirmed`, the
 * arrival-stamp window of the confirmed time has opened (15 minutes before the
 * start, the same instant the server starts accepting stamps), an arrival
 * stamp for that time already exists, or — season meeting — the match is
 * cancelled / completed or its attendance is closed.
 *
 * Expiry is decided by the server clock only: a pending proposal expires 24
 * hours after it was made or when the confirmed schedule locks, whichever is
 * first. An expired proposal is marked on the next call that touches it and
 * answered with `status: "expired"` (not an error), so the stored state and
 * the card show it; the device clock is never asked.
 */
import { createHash } from "node:crypto";

import {
  FieldValue,
  Timestamp,
  type DocumentReference,
  type DocumentSnapshot,
  type Firestore,
} from "firebase-admin/firestore";
import { HttpsError, onCall, type CallableRequest } from "firebase-functions/v2/https";

import { assertActiveAccountState } from "./accountStatePolicy";
import { ADULT_VERIFICATION_REQUIRED_MESSAGE, isEligibleForDatingFeatures } from "./adultEligibility";
import { dataPartitionOf } from "./playReviewAccess";
import {
  SEASON_MATCHES,
  SEASON_SCHEDULE_LOCK_DOC,
  SEASON_SERVER_STATE,
  isSeasonAttendanceClosed,
} from "./seasonMeetingAuthority";
import { applyAcceptedScheduleChangeToLock } from "./seasonMeetingScheduleLock";

type AppUser = { userId: string; data?: Record<string, unknown> };
type ResolveUser = (request: CallableRequest<unknown>) => Promise<AppUser>;

export const SCHEDULE_CHANGE_FIELD = "scheduleChange";
export const SCHEDULE_CHANGE_MESSAGE_TYPE = "schedule_change_request";
/** A pending proposal lives at most this long (server clock). */
export const SCHEDULE_CHANGE_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * The confirmed schedule locks when its arrival-stamp window opens
 * (safetyStamp.ts: 10 minutes before the start plus the 5-minute skew grace).
 * promiseScheduleChange.test.ts pins this to those constants.
 */
export const SCHEDULE_CHANGE_LOCK_BEFORE_START_MS = 15 * 60 * 1000;
/** The client lets a promise be set up to 180 days ahead. */
export const SCHEDULE_CHANGE_MAX_AHEAD_MS = 181 * 24 * 60 * 60 * 1000;

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const CLIENT_KEY = /^[A-Za-z0-9_-]{8,64}$/;
const SEASON_ROOM_PREFIX = "season_";

export type ScheduleChangeStatus = "pending" | "accepted" | "declined" | "withdrawn" | "expired";
export type ScheduleChangeAction = "accept" | "decline" | "withdraw";

export type ScheduleChangeCode =
  | "schedule_change_args_invalid"
  | "promise_missing"
  | "not_room_participant"
  | "not_promise_party"
  | "room_not_active"
  | "blocked"
  | "promise_not_confirmed"
  | "schedule_locked"
  | "schedule_change_pending"
  | "schedule_change_no_change"
  | "schedule_change_time_invalid"
  | "schedule_change_missing"
  | "schedule_change_own_proposal"
  | "schedule_change_not_proposer"
  | "schedule_change_already_resolved";

function refuse(
  code: "invalid-argument" | "not-found" | "permission-denied" | "failed-precondition",
  reason: ScheduleChangeCode,
): HttpsError {
  // The message IS the stable code; `details.reason` repeats it for clients
  // that read details.
  return new HttpsError(code, reason, { reason });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function idList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length > 0) : [];
}

function toMillis(value: unknown): number | null {
  if (value instanceof Timestamp) return value.toMillis();
  if (isRecord(value) && typeof (value as { toMillis?: unknown }).toMillis === "function") {
    const ms = (value as { toMillis: () => number }).toMillis();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

export type ProposedSchedule = {
  dateTimeMs: number;
  place: string;
  placeCategory: string;
  placeId: string | null;
  placeAddress: string | null;
  placeLat: number | null;
  placeLng: number | null;
};

function optionalText(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length > max) throw refuse("invalid-argument", "schedule_change_args_invalid");
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function optionalCoordinate(value: unknown, bound: number): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > bound) {
    throw refuse("invalid-argument", "schedule_change_args_invalid");
  }
  return value;
}

/** Same bounds as the rules put on a client-written promise card. */
export function parseProposedSchedule(data: Record<string, unknown>): ProposedSchedule {
  const dateTimeMs = data.dateTimeMs;
  if (typeof dateTimeMs !== "number" || !Number.isInteger(dateTimeMs) || dateTimeMs <= 0) {
    throw refuse("invalid-argument", "schedule_change_args_invalid");
  }
  const place = typeof data.place === "string" ? data.place.trim() : "";
  if (place.length === 0 || place.length > 200) throw refuse("invalid-argument", "schedule_change_args_invalid");
  const placeCategory = data.placeCategory === undefined || data.placeCategory === null
    ? ""
    : typeof data.placeCategory === "string" ? data.placeCategory.trim() : null;
  if (placeCategory === null || placeCategory.length > 50) {
    throw refuse("invalid-argument", "schedule_change_args_invalid");
  }
  return {
    dateTimeMs,
    place,
    placeCategory,
    placeId: optionalText(data.placeId, 200),
    placeAddress: optionalText(data.placeAddress, 300),
    placeLat: optionalCoordinate(data.placeLat, 90),
    placeLng: optionalCoordinate(data.placeLng, 180),
  };
}

function storedPlace(promise: Record<string, unknown>): Omit<ProposedSchedule, "dateTimeMs"> {
  const coordinate = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
  return {
    place: text(promise.place),
    placeCategory: text(promise.placeCategory),
    placeId: text(promise.placeId) || null,
    placeAddress: text(promise.placeAddress) || null,
    placeLat: coordinate(promise.placeLat),
    placeLng: coordinate(promise.placeLng),
  };
}

export function placeDiffers(promise: Record<string, unknown>, next: ProposedSchedule): boolean {
  const current = storedPlace(promise);
  return current.place !== next.place || current.placeCategory !== next.placeCategory ||
    current.placeId !== next.placeId || current.placeAddress !== next.placeAddress ||
    current.placeLat !== next.placeLat || current.placeLng !== next.placeLng;
}

export function scheduleChangeProposalId(
  roomId: string,
  promiseId: string,
  uid: string,
  clientRequestId: string,
): string {
  return "pc_" + createHash("sha256")
    .update([roomId, promiseId, uid, clientRequestId].join("\u0000"))
    .digest("hex")
    .slice(0, 40);
}

export type ScheduleLockReason =
  | "promise_not_confirmed"
  | "time_missing"
  | "window_open"
  | "stamped"
  | "season_meeting_closed";

/**
 * Whether the confirmed schedule can still be changed at `nowMs` (pure). The
 * same answer gates a new proposal and an acceptance.
 */
export function evaluateScheduleChangeLock(params: {
  nowMs: number;
  promise: Record<string, unknown>;
  seasonMatch: Record<string, unknown> | null;
}): { locked: false; baseDateTimeMs: number } | { locked: true; reason: ScheduleLockReason } {
  const { promise, nowMs } = params;
  if (text(promise.status).toLowerCase() !== "confirmed") return { locked: true, reason: "promise_not_confirmed" };
  const baseDateTimeMs = toMillis(promise.dateTime);
  if (baseDateTimeMs == null) return { locked: true, reason: "time_missing" };
  if (nowMs >= baseDateTimeMs - SCHEDULE_CHANGE_LOCK_BEFORE_START_MS) return { locked: true, reason: "window_open" };
  const stamp = isRecord(promise.safetyStamp) ? promise.safetyStamp : {};
  const stampedFor = typeof stamp.stampedForDateTimeMs === "number" ? stamp.stampedForDateTimeMs : null;
  const stamped = idList(stamp.meetupStampedUserIds).length > 0 || idList(stamp.stampedUserIds).length > 0;
  // A stamp for another (earlier) time is not a stamp of this schedule; an
  // unmarked legacy stamp counts (fail closed).
  if (stamped && (stampedFor == null || stampedFor === baseDateTimeMs)) return { locked: true, reason: "stamped" };
  if (promise.meetupCompletedAt != null) return { locked: true, reason: "stamped" };
  const match = params.seasonMatch;
  if (match) {
    const phase = text(match.seasonPhase);
    const status = text(match.status).toLowerCase();
    if (
      phase === "cancelled" || phase === "completed" ||
      ["cancelled", "canceled", "expired"].includes(status) ||
      isSeasonAttendanceClosed(match)
    ) {
      return { locked: true, reason: "season_meeting_closed" };
    }
  }
  return { locked: false, baseDateTimeMs };
}

export function scheduleChangeExpiresAtMs(nowMs: number, baseDateTimeMs: number): number {
  return Math.min(nowMs + SCHEDULE_CHANGE_TTL_MS, baseDateTimeMs - SCHEDULE_CHANGE_LOCK_BEFORE_START_MS);
}

type StoredProposal = {
  proposalId: string;
  proposedBy: string;
  proposedTo: string;
  status: ScheduleChangeStatus;
  dateTimeMs: number | null;
  baseDateTimeMs: number | null;
  expiresAtMs: number | null;
  respondedBy: string;
  raw: Record<string, unknown>;
};

function readStoredProposal(promise: Record<string, unknown>): StoredProposal | null {
  const raw = promise[SCHEDULE_CHANGE_FIELD];
  if (!isRecord(raw)) return null;
  const proposalId = text(raw.proposalId);
  const status = text(raw.status) as ScheduleChangeStatus;
  if (!proposalId || !["pending", "accepted", "declined", "withdrawn", "expired"].includes(status)) return null;
  return {
    proposalId,
    proposedBy: text(raw.proposedBy),
    proposedTo: text(raw.proposedTo),
    status,
    dateTimeMs: toMillis(raw.dateTime),
    baseDateTimeMs: typeof raw.baseDateTimeMs === "number" ? raw.baseDateTimeMs : null,
    expiresAtMs: typeof raw.expiresAtMs === "number" ? raw.expiresAtMs : null,
    respondedBy: text(raw.respondedBy),
    raw,
  };
}

/** A pending proposal that can no longer be accepted (pure, server clock). */
export function isPendingProposalExpired(params: {
  nowMs: number;
  proposal: { baseDateTimeMs: number | null; expiresAtMs: number | null; dateTimeMs: number | null };
  lock: ReturnType<typeof evaluateScheduleChangeLock>;
}): boolean {
  const { proposal, lock, nowMs } = params;
  if (lock.locked) return true;
  if (proposal.baseDateTimeMs !== lock.baseDateTimeMs) return true; // made against another schedule
  if (proposal.expiresAtMs == null || nowMs >= proposal.expiresAtMs) return true;
  if (proposal.dateTimeMs == null || proposal.dateTimeMs <= nowMs) return true;
  return false;
}

export type ScheduleChangeView = {
  proposalId: string;
  status: ScheduleChangeStatus;
  proposedBy: string;
  dateTimeMs: number | null;
  expiresAtMs: number | null;
  /** True when this call wrote nothing because the same answer was stored. */
  duplicate?: boolean;
};

function viewOf(proposal: StoredProposal, extra: Partial<ScheduleChangeView> = {}): ScheduleChangeView {
  return {
    proposalId: proposal.proposalId,
    status: proposal.status,
    proposedBy: proposal.proposedBy,
    dateTimeMs: proposal.dateTimeMs,
    expiresAtMs: proposal.expiresAtMs,
    ...extra,
  };
}

function cardRef(roomRef: DocumentReference, proposalId: string): DocumentReference {
  return roomRef.collection("messages").doc(`sc_${proposalId}`);
}

type Context = {
  room: Record<string, unknown>;
  promise: Record<string, unknown>;
  seasonMatchSnap: DocumentSnapshot | null;
  seasonLockSnap: DocumentSnapshot | null;
  counterpartUid: string;
};

function seasonRefs(firestore: Firestore, roomId: string) {
  if (!roomId.startsWith(SEASON_ROOM_PREFIX)) return null;
  const matchId = roomId.slice(SEASON_ROOM_PREFIX.length);
  if (!SAFE_ID.test(matchId)) return null;
  const matchRef = firestore.collection(SEASON_MATCHES).doc(matchId);
  return { matchRef, lockRef: matchRef.collection(SEASON_SERVER_STATE).doc(SEASON_SCHEDULE_LOCK_DOC) };
}

/**
 * Authorisation shared by both callables, on documents read in the caller's
 * transaction: an eligible account in the room's partition, a current room
 * participant, one of the promise's two parties, a room that still accepts
 * writes and — in a two-person room — no block in either direction.
 */
function authorise(params: {
  user: AppUser;
  roomSnap: DocumentSnapshot;
  promiseSnap: DocumentSnapshot;
}): { room: Record<string, unknown>; promise: Record<string, unknown>; counterpartUid: string } {
  const { user, roomSnap, promiseSnap } = params;
  if (!roomSnap.exists || !promiseSnap.exists) throw refuse("not-found", "promise_missing");
  const room = (roomSnap.data() ?? {}) as Record<string, unknown>;
  const promise = (promiseSnap.data() ?? {}) as Record<string, unknown>;
  const participants = idList(room.participantIds);
  if (!participants.includes(user.userId)) throw refuse("permission-denied", "not_room_participant");
  const userPartition = dataPartitionOf(user.data ?? {});
  const roomPartition = dataPartitionOf(room);
  if (userPartition === "invalid" || roomPartition === "invalid" || userPartition !== roomPartition) {
    throw refuse("permission-denied", "not_room_participant");
  }
  // The production resolver already refuses a restricted account; the core
  // does not depend on that (one shared classifier, accountStatePolicy.ts).
  assertActiveAccountState(user.data ?? {});
  if (!isEligibleForDatingFeatures(user.data ?? {})) {
    throw new HttpsError("failed-precondition", ADULT_VERIFICATION_REQUIRED_MESSAGE);
  }
  const requestedBy = text(promise.requestedBy);
  const requestedTo = text(promise.requestedTo);
  if (user.userId !== requestedBy && user.userId !== requestedTo) {
    throw refuse("permission-denied", "not_promise_party");
  }
  const counterpartUid = user.userId === requestedBy ? requestedTo : requestedBy;
  if (!SAFE_ID.test(counterpartUid) || counterpartUid === user.userId || !participants.includes(counterpartUid)) {
    throw refuse("permission-denied", "not_promise_party");
  }
  const status = typeof room.status === "string" ? room.status : "active";
  if (status !== "active" || room.writable === false) throw refuse("failed-precondition", "room_not_active");
  return { room, promise, counterpartUid };
}

function blockRefs(firestore: Firestore, a: string, b: string): DocumentReference[] {
  return [
    firestore.collection("blocks").doc(a).collection("targets").doc(b),
    firestore.collection("blocks").doc(b).collection("targets").doc(a),
  ];
}

function requestData(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function requireIds(data: Record<string, unknown>): { roomId: string; promiseId: string } {
  const roomId = text(data.roomId);
  const promiseId = text(data.promiseId);
  if (!SAFE_ID.test(roomId) || !SAFE_ID.test(promiseId)) {
    throw refuse("invalid-argument", "schedule_change_args_invalid");
  }
  return { roomId, promiseId };
}

const OPTIONAL_PLACE_KEYS = ["placeId", "placeAddress", "placeLat", "placeLng"] as const;

/**
 * Place fields as stored content. An optional field that is not set is left
 * out (the client writes these documents the same way), never stored as null.
 */
function placeFields(schedule: Omit<ProposedSchedule, "dateTimeMs">): Record<string, unknown> {
  const fields: Record<string, unknown> = { place: schedule.place, placeCategory: schedule.placeCategory };
  for (const key of OPTIONAL_PLACE_KEYS) {
    if (schedule[key] != null) fields[key] = schedule[key];
  }
  return fields;
}

/** The same as an UPDATE of an existing document: an unset optional field is removed. */
function placeUpdate(schedule: Omit<ProposedSchedule, "dateTimeMs">): Record<string, unknown> {
  const patch = placeFields(schedule);
  for (const key of OPTIONAL_PLACE_KEYS) {
    if (schedule[key] == null) patch[key] = FieldValue.delete();
  }
  return patch;
}

const PROPOSED_TEXT = "약속 변경을 제안했어요";
const ACCEPTED_TEXT = "약속 일정이 변경되었어요";
const DECLINED_TEXT = "약속 변경 제안이 거절되었어요";
const WITHDRAWN_TEXT = "약속 변경 제안이 취소되었어요";

/** Transactional core of proposePromiseScheduleChange (also used by tests). */
export async function proposePromiseScheduleChangeCore(
  firestore: Firestore,
  user: AppUser,
  input: { roomId: string; promiseId: string; clientRequestId: string; schedule: ProposedSchedule; nowMs?: number },
): Promise<ScheduleChangeView> {
  const { roomId, promiseId, schedule } = input;
  const roomRef = firestore.collection("chat_rooms").doc(roomId);
  const promiseRef = roomRef.collection("promises").doc(promiseId);
  const proposalId = scheduleChangeProposalId(roomId, promiseId, user.userId, input.clientRequestId);
  const season = seasonRefs(firestore, roomId);

  return firestore.runTransaction<ScheduleChangeView>(async (tx) => {
    const nowMs = input.nowMs ?? Date.now();
    const [roomSnap, promiseSnap, seasonMatchSnap] = await tx.getAll(
      roomRef,
      promiseRef,
      ...(season ? [season.matchRef] : []),
    );
    const { promise, counterpartUid, room } = authorise({ user, roomSnap, promiseSnap });
    const stored = readStoredProposal(promise);
    const twoPerson = idList(room.participantIds).length === 2;
    const second = await tx.getAll(
      cardRef(roomRef, stored?.proposalId ?? proposalId),
      ...(twoPerson ? blockRefs(firestore, user.userId, counterpartUid) : []),
    );
    if (second.slice(1).some((snap) => snap.exists)) throw refuse("failed-precondition", "blocked");
    const storedCardSnap = second[0];

    // A retry of the same request returns what is stored, whatever became of it.
    if (stored && stored.proposalId === proposalId) return viewOf(stored, { duplicate: true });

    const lock = evaluateScheduleChangeLock({
      nowMs,
      promise,
      seasonMatch: seasonMatchSnap?.exists ? ((seasonMatchSnap.data() ?? {}) as Record<string, unknown>) : null,
    });
    if (lock.locked) {
      throw refuse(
        "failed-precondition",
        lock.reason === "promise_not_confirmed" ? "promise_not_confirmed" : "schedule_locked",
      );
    }
    if (stored && stored.status === "pending" && !isPendingProposalExpired({ nowMs, proposal: stored, lock })) {
      throw refuse("failed-precondition", "schedule_change_pending");
    }
    if (schedule.dateTimeMs <= nowMs || schedule.dateTimeMs > nowMs + SCHEDULE_CHANGE_MAX_AHEAD_MS) {
      throw refuse("failed-precondition", "schedule_change_time_invalid");
    }
    if (schedule.dateTimeMs === lock.baseDateTimeMs && !placeDiffers(promise, schedule)) {
      throw refuse("failed-precondition", "schedule_change_no_change");
    }

    // ---- writes: the proposal and its card. The schedule is NOT touched. ----
    const expiresAtMs = scheduleChangeExpiresAtMs(nowMs, lock.baseDateTimeMs);
    const dateTime = Timestamp.fromMillis(schedule.dateTimeMs);
    const now = FieldValue.serverTimestamp();
    if (stored && stored.status === "pending" && storedCardSnap.exists) {
      // The proposal this one replaces had expired without anybody touching it.
      tx.update(storedCardSnap.ref, { status: "expired", updatedAt: now });
    }
    tx.update(promiseRef, {
      [SCHEDULE_CHANGE_FIELD]: {
        proposalId,
        proposedBy: user.userId,
        proposedTo: counterpartUid,
        status: "pending",
        dateTime,
        ...placeFields(schedule),
        baseDateTimeMs: lock.baseDateTimeMs,
        messageId: cardRef(roomRef, proposalId).id,
        createdAt: now,
        createdAtMs: nowMs,
        expiresAtMs,
      },
      updatedAt: now,
    });
    tx.set(cardRef(roomRef, proposalId), {
      senderId: user.userId,
      type: SCHEDULE_CHANGE_MESSAGE_TYPE,
      text: PROPOSED_TEXT,
      promiseId,
      proposalId,
      dateTime,
      ...placeFields(schedule),
      status: "pending",
      expiresAtMs,
      createdAt: now,
      updatedAt: now,
    });
    tx.update(roomRef, { lastMessage: PROPOSED_TEXT, lastMessageAt: now, updatedAt: now });
    return {
      proposalId,
      status: "pending",
      proposedBy: user.userId,
      dateTimeMs: schedule.dateTimeMs,
      expiresAtMs,
    };
  });
}

/** Transactional core of respondPromiseScheduleChange (also used by tests). */
export async function respondPromiseScheduleChangeCore(
  firestore: Firestore,
  user: AppUser,
  input: { roomId: string; promiseId: string; proposalId: string; action: ScheduleChangeAction; nowMs?: number },
): Promise<ScheduleChangeView> {
  const { roomId, promiseId, proposalId, action } = input;
  const roomRef = firestore.collection("chat_rooms").doc(roomId);
  const promiseRef = roomRef.collection("promises").doc(promiseId);
  const proposalCardRef = cardRef(roomRef, proposalId);
  const season = seasonRefs(firestore, roomId);

  return firestore.runTransaction<ScheduleChangeView>(async (tx) => {
    const nowMs = input.nowMs ?? Date.now();
    const first = await tx.getAll(
      roomRef,
      promiseRef,
      proposalCardRef,
      ...(season ? [season.matchRef, season.lockRef] : []),
    );
    const [roomSnap, promiseSnap, proposalCardSnap] = first;
    const seasonMatchSnap = season ? first[3] : null;
    const seasonLockSnap = season ? first[4] : null;
    const { room, promise, counterpartUid } = authorise({ user, roomSnap, promiseSnap });
    const context: Context = { room, promise, seasonMatchSnap, seasonLockSnap, counterpartUid };

    const stored = readStoredProposal(context.promise);
    if (!stored || stored.proposalId !== proposalId) throw refuse("failed-precondition", "schedule_change_missing");

    const wanted: ScheduleChangeStatus =
      action === "accept" ? "accepted" : action === "decline" ? "declined" : "withdrawn";
    if (stored.status !== "pending") {
      // The same answer again is a retry; anything else is too late.
      if (stored.status === "expired") return viewOf(stored, { duplicate: true });
      if (stored.status === wanted && stored.respondedBy === user.userId) return viewOf(stored, { duplicate: true });
      throw refuse("failed-precondition", "schedule_change_already_resolved");
    }
    if (action === "withdraw") {
      if (stored.proposedBy !== user.userId) throw refuse("permission-denied", "schedule_change_not_proposer");
    } else if (stored.proposedBy === user.userId || stored.proposedTo !== user.userId) {
      // The proposer cannot answer their own proposal.
      throw refuse("permission-denied", "schedule_change_own_proposal");
    }

    const messageId = text(context.promise.messageId);
    const originalCardRef = SAFE_ID.test(messageId) ? roomRef.collection("messages").doc(messageId) : null;
    const twoPerson = idList(context.room.participantIds).length === 2;
    const secondRefs = [
      ...(originalCardRef ? [originalCardRef] : []),
      ...(twoPerson && action === "accept" ? blockRefs(firestore, user.userId, counterpartUid) : []),
    ];
    const second = secondRefs.length > 0 ? await tx.getAll(...secondRefs) : [];
    const originalCardSnap = originalCardRef ? second[0] : null;
    if (second.slice(originalCardRef ? 1 : 0).some((snap) => snap.exists)) {
      throw refuse("failed-precondition", "blocked");
    }

    const lock = evaluateScheduleChangeLock({
      nowMs,
      promise: context.promise,
      seasonMatch: seasonMatchSnap?.exists ? ((seasonMatchSnap.data() ?? {}) as Record<string, unknown>) : null,
    });
    const now = FieldValue.serverTimestamp();
    const resolve = (status: ScheduleChangeStatus): Record<string, unknown> => ({
      ...stored.raw,
      status,
      respondedBy: user.userId,
      respondedAt: now,
    });

    if (isPendingProposalExpired({ nowMs, proposal: stored, lock })) {
      // Too late for any answer. Recorded, not thrown, so the state is kept.
      tx.update(promiseRef, {
        [SCHEDULE_CHANGE_FIELD]: { ...stored.raw, status: "expired", expiredAt: now },
        updatedAt: now,
      });
      if (proposalCardSnap.exists) tx.update(proposalCardRef, { status: "expired", updatedAt: now });
      return viewOf({ ...stored, status: "expired" });
    }
    // isPendingProposalExpired() returned false, so the schedule is not locked.
    if (lock.locked || stored.dateTimeMs == null) throw refuse("failed-precondition", "schedule_locked");

    if (action !== "accept") {
      const status: ScheduleChangeStatus = action === "decline" ? "declined" : "withdrawn";
      const preview = action === "decline" ? DECLINED_TEXT : WITHDRAWN_TEXT;
      tx.update(promiseRef, { [SCHEDULE_CHANGE_FIELD]: resolve(status), updatedAt: now });
      if (proposalCardSnap.exists) tx.update(proposalCardRef, { status, updatedAt: now });
      tx.update(roomRef, { lastMessage: preview, lastMessageAt: now, updatedAt: now });
      return viewOf({ ...stored, status });
    }

    // ---- accept: promise, card, room mirror, season lock — one commit. ------
    const dateTime = Timestamp.fromMillis(stored.dateTimeMs);
    const place = storedPlace(stored.raw);
    const schedulePatch: Record<string, unknown> = { dateTime, ...placeUpdate(place) };
    // A thumbnail belongs to the place it was taken for: it goes only when
    // the place changes.
    const placeChanged = placeDiffers(context.promise, { ...place, dateTimeMs: stored.dateTimeMs });
    const thumbnailPatch: Record<string, unknown> = placeChanged
      ? { placeThumbnailUrl: FieldValue.delete() }
      : {};
    if (season && seasonMatchSnap && seasonLockSnap) {
      applyAcceptedScheduleChangeToLock(tx, {
        roomId,
        promiseId,
        startMs: stored.dateTimeMs,
        roomActivePromiseId: isRecord(context.room.activePromise)
          ? text(context.room.activePromise.promiseId) || null
          : null,
        matchSnap: seasonMatchSnap,
        lockSnap: seasonLockSnap,
      });
    }
    tx.update(promiseRef, {
      ...schedulePatch,
      ...thumbnailPatch,
      isEdited: true,
      editedAt: now,
      // The reminder of the OLD time may already have gone out; the new time
      // gets its own (schedulePromiseReminderTask starts a new chain because
      // the reminder time changed).
      oneHourReminderSentAt: FieldValue.delete(),
      [SCHEDULE_CHANGE_FIELD]: resolve("accepted"),
      updatedAt: now,
    });
    if (originalCardSnap?.exists) {
      // The author (`senderId`), the type and the status of the card stay.
      tx.update(originalCardSnap.ref, {
        ...schedulePatch,
        ...thumbnailPatch,
        isEdited: true,
        editedAt: now,
        updatedAt: now,
      });
    }
    if (proposalCardSnap.exists) tx.update(proposalCardRef, { status: "accepted", updatedAt: now });
    const mirror = isRecord(context.room.activePromise) ? context.room.activePromise : null;
    const roomPatch: Record<string, unknown> = { lastMessage: ACCEPTED_TEXT, lastMessageAt: now, updatedAt: now };
    if (mirror && text(mirror.promiseId) === promiseId) {
      const nextMirror: Record<string, unknown> = { ...mirror, dateTime, ...placeFields(place) };
      for (const key of OPTIONAL_PLACE_KEYS) {
        if (place[key] == null) delete nextMirror[key];
      }
      delete nextMirror.oneHourReminderSentAt;
      if (placeChanged) delete nextMirror.placeThumbnailUrl;
      roomPatch.activePromise = nextMirror;
    }
    tx.update(roomRef, roomPatch);
    return viewOf({ ...stored, status: "accepted" });
  });
}

const CALLABLE_OPTIONS = { enforceAppCheck: true, timeoutSeconds: 30, memory: "256MiB" as const };

export function createProposePromiseScheduleChangeFunction(firestore: Firestore, resolveUser: ResolveUser) {
  return onCall(CALLABLE_OPTIONS, async (request) => {
    const user = await resolveUser(request);
    const data = requestData(request.data);
    const { roomId, promiseId } = requireIds(data);
    const clientRequestId = typeof data.clientRequestId === "string" ? data.clientRequestId : "";
    if (!CLIENT_KEY.test(clientRequestId)) throw refuse("invalid-argument", "schedule_change_args_invalid");
    const schedule = parseProposedSchedule(data);
    return proposePromiseScheduleChangeCore(firestore, user, { roomId, promiseId, clientRequestId, schedule });
  });
}

export function createRespondPromiseScheduleChangeFunction(firestore: Firestore, resolveUser: ResolveUser) {
  return onCall(CALLABLE_OPTIONS, async (request) => {
    const user = await resolveUser(request);
    const data = requestData(request.data);
    const { roomId, promiseId } = requireIds(data);
    const proposalId = text(data.proposalId);
    const action = text(data.action);
    if (!SAFE_ID.test(proposalId) || (action !== "accept" && action !== "decline" && action !== "withdraw")) {
      throw refuse("invalid-argument", "schedule_change_args_invalid");
    }
    return respondPromiseScheduleChangeCore(firestore, user, { roomId, promiseId, proposalId, action });
  });
}
