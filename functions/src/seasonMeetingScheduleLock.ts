/**
 * P1-13 / RES-06 — the server-observed schedule of a 3:3 season meeting.
 *
 * A season meeting's time is the confirmed promise in its chat room
 * (`chat_rooms/season_<matchId>/promises/{promiseId}.dateTime`). Participants
 * write that value, so it is not evidence by itself. This trigger records,
 * server-side, WHEN the server first saw each confirmed time:
 *
 *   eventThreeVsThreeMatches/{matchId}/serverState/schedule
 *     { promiseId, meetupStartAtMs, observedAt (server time), version,
 *       promiseUpdateTimeMicros, detached?, pending? }
 *
 * Two states live in that one document (RES-06, owner decision):
 *
 *   ACTIVE   promiseId / meetupStartAtMs / observedAt — the confirmed schedule
 *            that is in force. Cancel windows and no-show reports are judged
 *            against it and nothing else.
 *   PENDING  pending { promiseId, proposedStartAtMs, observedAt } — a
 *            replacement one party asked for and the other has not accepted.
 *            It has no effect on any decision.
 *
 * A re-request does NOT release the active schedule (it used to: on the day of
 * the meeting one party could re-request, which emptied the lock, turned the
 * cancel window into "after_match_before_schedule" and made a no-show report
 * impossible). The active schedule is replaced, in one write, only when a new
 * schedule is actually confirmed. A rejected, withdrawn (cancelled while
 * pending) or never-answered replacement leaves it in force.
 *
 * FND-ZONE-7. Cancelling the confirmed promise outright does NOT release the
 * lock either (it used to). The promise document is writable by its two
 * parties, and one write `confirmed -> cancelled` — or the client's own
 * stamp-timeout cancel an hour after the start — emptied the lock exactly like
 * the re-request did: the leader's whole-meeting cancel then read
 * "after_match_before_schedule" (full refund instead of the day-of-meetup
 * review), and a no-show could no longer be reported. That is the same bypass
 * by a shorter route, so it gets the same answer: the schedule the server
 * observed stays in force until a NEW schedule is confirmed. Whether anybody
 * may un-schedule a season meeting short of cancelling the whole meeting
 * (cancelSeasonMeeting, team leader) is a product question this file does not
 * answer. Only a promise document that no longer exists (an operator /
 * Admin SDK deletion; rules deny deletes to clients) releases the lock.
 *
 * S3 — client-readable mirror. `serverState/**` is unreadable to clients, so
 * the same transaction also writes the active schedule to the match document
 * (participants can read it, nobody but the server can write it):
 *
 *   eventThreeVsThreeMatches/{matchId}.activeSchedule
 *     { promiseId, meetupStartAtMs, pendingPromiseId } | null
 *
 * It is a copy for display. No server decision reads it.
 *
 * Ordering. The promise is one document that is edited in place, so the
 * reconcile reads its CURRENT state in a transaction: a repeated or
 * out-of-order event converges on what the promise says now. No decision
 * depends on history any more (FND-ZONE-7: a cancelled promise keeps the lock
 * whether it was cancelled while confirmed or as a pending replacement), so
 * the event's before/after status is no longer consulted. `detached` still
 * records that the lock's own promise left `confirmed`.
 *
 * The observation time only ever comes from the server clock. Re-confirming
 * the same time (or safety-stamp writes) keeps the original observation.
 * Clients cannot read or write serverState (default-deny rules).
 */
import {
  FieldValue,
  type DocumentSnapshot,
  type Firestore,
  type Transaction,
} from "firebase-admin/firestore";
import { onDocumentWritten } from "firebase-functions/v2/firestore";
import * as logger from "firebase-functions/logger";

import {
  SEASON_ATTENDANCE_DUE_FIELD,
  SEASON_MATCHES,
  SEASON_SCHEDULE_LOCK_DOC,
  SEASON_SERVER_STATE,
  expectedAttendanceDueAtMs,
  timestampMs,
} from "./seasonMeetingAuthority";
import { SEASON_MEETING_EVENT_TYPE } from "./seasonMeetingChat";

const SEASON_ROOM_PREFIX = "season_";
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SCHEDULED = new Set(["confirmed", "in_progress", "completed"]);
const REQUESTED = "requested";

export type ScheduleLockOutcome =
  | "not_season_room"
  | "not_linked"
  | "not_active_promise"
  /** A newly confirmed schedule became the active one. */
  | "observed"
  | "unchanged"
  /** The promise document no longer exists: the active schedule was removed. */
  | "released"
  /** A replacement was recorded; the active schedule stays in force. */
  | "pending"
  /** A replacement was rejected / withdrawn; the active schedule stays. */
  | "kept"
  | "noop";

/** The client-readable copy of the lock on the match document (S3). */
export const SEASON_ACTIVE_SCHEDULE_FIELD = "activeSchedule";

export type SeasonActiveScheduleMirror = {
  promiseId: string;
  meetupStartAtMs: number;
  /** The promise a not-yet-accepted replacement was proposed on, if any. */
  pendingPromiseId: string | null;
};

/** The mirror a lock document stands for; null when nothing is in force. */
export function activeScheduleMirrorOf(
  lockData: Record<string, unknown> | null,
): SeasonActiveScheduleMirror | null {
  if (lockData == null) return null;
  const promiseId = typeof lockData.promiseId === "string" ? lockData.promiseId : "";
  const meetupStartAtMs = typeof lockData.meetupStartAtMs === "number" &&
    Number.isFinite(lockData.meetupStartAtMs) ? lockData.meetupStartAtMs : null;
  if (!promiseId || meetupStartAtMs == null) return null;
  const pending = typeof lockData.pending === "object" && lockData.pending !== null
    ? (lockData.pending as Record<string, unknown>) : null;
  return {
    promiseId,
    meetupStartAtMs,
    pendingPromiseId: pending && typeof pending.promiseId === "string" ? pending.promiseId : null,
  };
}

function sameMirror(a: unknown, b: SeasonActiveScheduleMirror | null): boolean {
  if (b == null) return a === null;
  if (typeof a !== "object" || a === null) return false;
  const current = a as Record<string, unknown>;
  return current.promiseId === b.promiseId && current.meetupStartAtMs === b.meetupStartAtMs &&
    (current.pendingPromiseId ?? null) === b.pendingPromiseId;
}

/** What the triggering event itself says (see "Ordering" above). */
export type PromiseTransitionHint = {
  beforeStatus?: string | null;
  afterStatus?: string | null;
  /** `updateTime` of the promise version the event carries, in microseconds. */
  afterUpdateTimeMicros?: number | null;
};

function updateTimeMicros(snap: DocumentSnapshot | undefined | null): number | null {
  const time = snap?.updateTime;
  if (!time) return null;
  return time.seconds * 1_000_000 + Math.floor(time.nanoseconds / 1_000);
}

function lower(value: unknown): string {
  return typeof value === "string" ? value.toLowerCase() : "";
}

export async function reconcileSeasonScheduleLock(
  db: Firestore,
  roomId: string,
  promiseId: string,
  // Kept for callers; no decision depends on it since FND-ZONE-7.
  _hint: PromiseTransitionHint = {},
): Promise<ScheduleLockOutcome> {
  if (!roomId.startsWith(SEASON_ROOM_PREFIX)) return "not_season_room";
  const matchId = roomId.slice(SEASON_ROOM_PREFIX.length);
  if (!SAFE_ID.test(matchId) || !SAFE_ID.test(promiseId)) return "not_linked";
  const matchRef = db.collection(SEASON_MATCHES).doc(matchId);
  const lockRef = matchRef.collection(SEASON_SERVER_STATE).doc(SEASON_SCHEDULE_LOCK_DOC);
  const roomRef = db.collection("chat_rooms").doc(roomId);
  const promiseRef = roomRef.collection("promises").doc(promiseId);

  return db.runTransaction(async (tx) => {
    // One batched read (no lock-order differences between concurrent runs).
    const [match, room, promise, lock] = await tx.getAll(matchRef, roomRef, promiseRef, lockRef);
    if (!match.exists || !room.exists) return "not_linked";
    if (match.get("eventType") !== SEASON_MEETING_EVENT_TYPE || match.get("chatRoomId") !== roomId) {
      return "not_linked";
    }
    const lockData = lock.exists ? (lock.data() ?? {}) : null;
    // S3: whatever this run decides, the match document's copy is brought in
    // line with the lock as it will be after this transaction.
    const finish = (
      outcome: ScheduleLockOutcome,
      lockAfter: Record<string, unknown> | null,
    ): ScheduleLockOutcome => {
      const mirror = activeScheduleMirrorOf(lockAfter);
      const patch: Record<string, unknown> = {};
      if (!sameMirror(match.get(SEASON_ACTIVE_SCHEDULE_FIELD), mirror)) {
        patch[SEASON_ACTIVE_SCHEDULE_FIELD] = mirror;
      }
      // AUD-04: the attendance-deadline sweep finds a meeting through
      // `attendanceDueAtMs` (seasonMeetingAttendance.ts). It follows the
      // active schedule and is absent once that schedule's attendance has
      // been recorded, so the sweep never reads a closed meeting again.
      const matchData = (match.data() ?? {}) as Record<string, unknown>;
      const due = expectedAttendanceDueAtMs(matchData, mirror?.meetupStartAtMs ?? null);
      const storedDue = typeof matchData[SEASON_ATTENDANCE_DUE_FIELD] === "number"
        ? matchData[SEASON_ATTENDANCE_DUE_FIELD] : null;
      if (storedDue !== due) {
        patch[SEASON_ATTENDANCE_DUE_FIELD] = due == null ? FieldValue.delete() : due;
      }
      if (Object.keys(patch).length > 0) tx.update(matchRef, patch);
      return outcome;
    };
    const status = lower(promise.exists ? promise.get("status") : "");
    const startMs = promise.exists ? timestampMs(promise.get("dateTime")) : null;
    const pending = lockData && typeof lockData.pending === "object" && lockData.pending !== null
      ? (lockData.pending as Record<string, unknown>)
      : null;
    const ownsLock = lockData != null && lockData.promiseId === promiseId;

    // --- a confirmed schedule: (re)activate ---------------------------------
    if (promise.exists && SCHEDULED.has(status) && startMs != null) {
      const active = room.get("activePromise") as { promiseId?: unknown } | undefined;
      if (active && typeof active === "object" && active.promiseId !== promiseId) {
        return finish("not_active_promise", lockData);
      }
      if (ownsLock && lockData.meetupStartAtMs === startMs) {
        if (pending == null && lockData.detached !== true) return finish("unchanged", lockData);
        // The replacement was dropped by re-confirming the SAME time: the
        // original observation stands, only the pending marker goes.
        tx.update(lockRef, {
          pending: FieldValue.delete(),
          detached: FieldValue.delete(),
          promiseUpdateTimeMicros: updateTimeMicros(promise),
        });
        return finish("unchanged", { ...lockData, pending: null });
      }
      // Atomic replacement: the old schedule is in force until this write.
      tx.set(lockRef, {
        promiseId,
        meetupStartAtMs: startMs,
        observedAt: FieldValue.serverTimestamp(),
        version: (typeof lockData?.version === "number" ? lockData.version : 0) + 1,
        promiseUpdateTimeMicros: updateTimeMicros(promise),
      });
      return finish("observed", { promiseId, meetupStartAtMs: startMs });
    }

    if (lockData == null) return finish("noop", null); // nothing is in force, nothing to keep

    // --- a replacement is being asked for -------------------------------------
    if (promise.exists && status === REQUESTED) {
      const samePending = pending != null && pending.promiseId === promiseId &&
        (pending.proposedStartAtMs ?? null) === startMs;
      if (samePending && (!ownsLock || lockData.detached === true)) return finish("pending", lockData);
      tx.update(lockRef, {
        pending: samePending ? pending : {
          promiseId,
          proposedStartAtMs: startMs,
          observedAt: FieldValue.serverTimestamp(),
        },
        ...(ownsLock ? { detached: true } : {}),
      });
      return finish("pending", { ...lockData, pending: { promiseId } });
    }

    // --- the promise ended (rejected / cancelled / deleted) -------------------
    const ended = !promise.exists || status === "rejected" ||
      status === "cancelled" || status === "canceled";
    // A scheduled status with an unusable time, or a status this trigger does
    // not know, is not evidence of anything: whatever is in force stays (the
    // readers fail closed on an invalid promise by themselves).
    if (!ended) return finish("noop", lockData);
    const pendingIsThis = pending != null && pending.promiseId === promiseId;
    if (!ownsLock) {
      // Another promise holds the active schedule; this one was at most a
      // pending replacement.
      if (!pendingIsThis) return finish("noop", lockData);
      tx.update(lockRef, { pending: FieldValue.delete() });
      return finish("kept", { ...lockData, pending: null });
    }
    if (!promise.exists) {
      // The document the schedule was observed on is gone (operator / Admin
      // SDK; clients cannot delete a promise). Nothing is left to keep.
      tx.delete(lockRef);
      return finish("released", null);
    }
    // FND-ZONE-7: the promise that holds the active schedule ended — rejected
    // or withdrawn as a replacement, or cancelled outright while confirmed
    // (by a party, or by the client's stamp-timeout). Either way no NEW
    // schedule was confirmed, so the observed one stays in force. How it got
    // here no longer changes the outcome, which is why the event hint is not
    // consulted any more.
    if (lockData.detached === true && pending == null) return finish("kept", lockData);
    tx.update(lockRef, { detached: true, pending: FieldValue.delete() });
    return finish("kept", { ...lockData, pending: null });
  });
}

/**
 * AUD-07 — a schedule change accepted through respondPromiseScheduleChange
 * (promiseScheduleChange.ts) confirms a new time for a promise that stays
 * `confirmed`. The lock and its mirror move in THAT transaction, so there is no
 * moment in which the promise says the new time and the lock the old one. The
 * trigger above then finds the lock already in line ("unchanged").
 *
 * Returns false (and writes nothing) when this is not a linked season match,
 * or when another promise holds the active schedule — the trigger decides
 * those cases exactly as before. Call it before any other write that depends
 * on its result; both snapshots must have been read in `tx`.
 */
export function applyAcceptedScheduleChangeToLock(
  tx: Transaction,
  params: {
    roomId: string;
    promiseId: string;
    startMs: number;
    /** `chat_rooms/{roomId}.activePromise.promiseId` as read in `tx`, if any. */
    roomActivePromiseId: string | null;
    matchSnap: DocumentSnapshot;
    lockSnap: DocumentSnapshot;
  },
): boolean {
  const { roomId, promiseId, startMs, matchSnap, lockSnap } = params;
  if (!matchSnap.exists) return false;
  // Same condition as the trigger ("not_active_promise").
  if (params.roomActivePromiseId != null && params.roomActivePromiseId !== promiseId) return false;
  if (matchSnap.get("eventType") !== SEASON_MEETING_EVENT_TYPE || matchSnap.get("chatRoomId") !== roomId) {
    return false;
  }
  const lockData = lockSnap.exists ? (lockSnap.data() ?? {}) : null;
  if (lockData != null && lockData.promiseId !== promiseId) return false;
  if (
    lockData != null && lockData.meetupStartAtMs === startMs &&
    lockData.pending == null && lockData.detached !== true
  ) {
    return false;
  }
  tx.set(lockSnap.ref, {
    promiseId,
    meetupStartAtMs: startMs,
    observedAt: FieldValue.serverTimestamp(),
    version: (typeof lockData?.version === "number" ? lockData.version : 0) + 1,
    promiseUpdateTimeMicros: null,
  });
  const matchData = (matchSnap.data() ?? {}) as Record<string, unknown>;
  const due = expectedAttendanceDueAtMs(matchData, startMs);
  const mirror: SeasonActiveScheduleMirror = { promiseId, meetupStartAtMs: startMs, pendingPromiseId: null };
  tx.update(matchSnap.ref, {
    [SEASON_ACTIVE_SCHEDULE_FIELD]: mirror,
    [SEASON_ATTENDANCE_DUE_FIELD]: due == null ? FieldValue.delete() : due,
  });
  return true;
}

export function createSeasonScheduleLockTrigger(db: Firestore) {
  return onDocumentWritten(
    {
      document: "chat_rooms/{roomId}/promises/{promiseId}",
      // A lost event would leave the meeting without a server-observed
      // schedule (no-show / cancel then fail closed); the reconcile is
      // idempotent and reads current state, so a retry is always safe.
      retry: true,
    },
    async (event) => {
      const { roomId, promiseId } = event.params;
      if (!roomId.startsWith(SEASON_ROOM_PREFIX)) return;
      const before = event.data?.before as DocumentSnapshot | undefined;
      const after = event.data?.after as DocumentSnapshot | undefined;
      const outcome = await reconcileSeasonScheduleLock(db, roomId, promiseId, {
        beforeStatus: before?.exists ? lower(before.get("status")) : null,
        afterStatus: after?.exists ? lower(after.get("status")) : null,
        afterUpdateTimeMicros: after?.exists ? updateTimeMicros(after) : null,
      });
      if (outcome !== "unchanged" && outcome !== "noop") {
        logger.info("season schedule lock reconciled", { outcome });
      }
    },
  );
}
