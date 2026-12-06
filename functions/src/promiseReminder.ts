/**
 * Promise ("약속") one-hour reminder: scheduling model.
 *
 * A confirmed promise gets exactly one push, one hour before its `dateTime`,
 * delivered by a Cloud Task on the `dispatchPromiseReminder` queue.
 *
 * RES-01: Cloud Tasks refuses a schedule time more than 30 days ahead, while
 * the client lets a promise be set up to 180 days ahead. The reminder used to
 * be enqueued with `dateTime - 1 h - now` as its delay, so for such a promise
 * the enqueue threw, no token was stored and nothing retried: the reminder
 * existed only if the document happened to be written again inside the last
 * 30 days. A far promise is now reached in hops of at most 29 days: each hop
 * re-reads the CURRENT promise, recomputes what is left and enqueues either
 * the next hop or the final reminder.
 *
 * State on the promise document (server-owned; the rules allowlists keep
 * every one of these fields out of client writes):
 *   exactReminderTaskToken       generation token. A new one is minted when
 *                                the reminder time changes, which invalidates
 *                                every task of the previous chain.
 *   exactReminderScheduledForMs  the reminder time of that generation.
 *   exactReminderHop             index of the task that is pending now
 *                                (0 = the one the write trigger enqueued).
 *   exactReminderNextRunAtMs     when that task is due (diagnostics only).
 *   oneHourReminderSentAt        set in the same transaction that decides to
 *                                send: the push goes out at most once.
 *
 * Idempotency of a hop: the task for hop N+1 has a deterministic Cloud Tasks
 * id derived from (room, promise, token, N+1), so a re-delivered or duplicated
 * hop N cannot create a second chain — the second enqueue is answered with
 * "already exists" — and a hop older than the stored index is dropped.
 */
import { createHash } from "node:crypto";

import {
  FieldValue,
  Timestamp,
  type DocumentReference,
  type Firestore,
} from "firebase-admin/firestore";

export const PROMISE_REMINDER_QUEUE = "dispatchPromiseReminder";
export const PROMISE_REMINDER_QUEUE_PATH =
  "locations/asia-northeast3/functions/dispatchPromiseReminder";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Cloud Tasks rejects a schedule time further ahead than this. */
export const CLOUD_TASKS_MAX_SCHEDULE_AHEAD_MS = 30 * DAY_MS;
/** Longest delay this module ever asks for: one day of margin. */
export const PROMISE_REMINDER_MAX_HOP_MS = 29 * DAY_MS;
/**
 * A task that runs this close to the reminder time is the final one. Cloud
 * Tasks does not deliver early; the tolerance only absorbs clock skew between
 * the enqueueing and the executing instance and the whole-second rounding of
 * the delay.
 */
export const PROMISE_REMINDER_EARLY_TOLERANCE_MS = 60 * 1000;

export type PromiseReminderTaskPayload = {
  roomId: string;
  promiseId: string;
  taskToken: string;
  scheduledForMs: number;
  /** Index of this task in its chain. Absent on tasks enqueued before RES-01. */
  hop?: number;
};

export type PromiseReminderEnqueueOptions = {
  delaySeconds: number;
  /** Deterministic Cloud Tasks id; enqueueing it twice must be a no-op. */
  taskId: string;
};

/**
 * Seam over the Cloud Tasks queue. The implementation must resolve when the
 * task exists afterwards (including "it already existed") and reject
 * otherwise.
 */
export type PromiseReminderEnqueue = (
  payload: PromiseReminderTaskPayload,
  options: PromiseReminderEnqueueOptions
) => Promise<void>;

export function shouldSchedulePromiseReminderTransition(params: {
  beforeData: Record<string, unknown> | null | undefined;
  afterData: Record<string, unknown> | null | undefined;
  scheduledForMs: number;
}): boolean {
  const after = params.afterData;
  if (!after || String(after.status ?? "").trim().toLowerCase() !== "confirmed") {
    return false;
  }

  const existingScheduledForMs =
    typeof after.exactReminderScheduledForMs === "number"
      ? after.exactReminderScheduledForMs
      : null;
  const existingTaskToken =
    typeof after.exactReminderTaskToken === "string"
      ? after.exactReminderTaskToken.trim()
      : "";
  if (
    existingScheduledForMs === params.scheduledForMs &&
    existingTaskToken.length > 0
  ) {
    return false;
  }

  const before = params.beforeData;
  if (!before) return true;
  if (String(before.status ?? "").trim().toLowerCase() !== "confirmed") {
    return true;
  }
  return existingScheduledForMs !== params.scheduledForMs;
}

export function buildUpcomingPromiseReminderTitle(place: string | null): string {
  const trimmedPlace = place?.trim() ?? "";
  return trimmedPlace.length > 0
    ? `1시간 뒤 ${trimmedPlace}에서 약속이 있어요!`
    : "1시간 뒤 약속이 있어요!";
}

export function buildReminderScheduledForMs(dateTimeMs: number): number {
  return dateTimeMs - 60 * 60 * 1000;
}

export type PromiseReminderTaskPlan = {
  /** "final": the task that sends. "hop": an intermediate task. */
  kind: "final" | "hop";
  runAtMs: number;
  delaySeconds: number;
};

/**
 * The next task of a chain, seen from `nowMs`. Never asks for a delay above
 * PROMISE_REMINDER_MAX_HOP_MS.
 */
export function planPromiseReminderTask(params: {
  nowMs: number;
  scheduledForMs: number;
}): PromiseReminderTaskPlan {
  const remainingMs = params.scheduledForMs - params.nowMs;
  if (remainingMs <= PROMISE_REMINDER_MAX_HOP_MS) {
    return {
      kind: "final",
      runAtMs: params.scheduledForMs,
      delaySeconds: Math.max(0, Math.floor(remainingMs / 1000)),
    };
  }
  return {
    kind: "hop",
    runAtMs: params.nowMs + PROMISE_REMINDER_MAX_HOP_MS,
    delaySeconds: Math.floor(PROMISE_REMINDER_MAX_HOP_MS / 1000),
  };
}

/** Cloud Tasks ids allow letters, digits, hyphens and underscores. */
export function buildPromiseReminderTaskId(params: {
  roomId: string;
  promiseId: string;
  taskToken: string;
  hop: number;
}): string {
  // Hashed so ids are uniformly distributed (Cloud Tasks recommends against
  // sequential prefixes) and independent of what the path segments contain.
  const digest = createHash("sha256")
    .update(
      `promise_reminder:${params.roomId}:${params.promiseId}:${params.taskToken}:${params.hop}`,
      "utf8"
    )
    .digest("hex");
  return `pr-${digest}`;
}

function toDateOrNull(value: unknown): Date | null {
  if (value instanceof Timestamp) return value.toDate();
  if (value instanceof Date) return value;
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
}

function statusOf(data: Record<string, unknown>): string {
  return typeof data.status === "string" ? data.status.toLowerCase() : "";
}

function hopOf(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;
}

function stringIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter(Boolean);
}

export type PromiseReminderScheduleResult =
  | {
      scheduled: true;
      kind: "final" | "hop";
      scheduledForMs: number;
      runAtMs: number;
    }
  | {
      scheduled: false;
      reason: "not_confirmed" | "invalid_date_time" | "too_late" | "unchanged";
    };

/**
 * Body of the promise write trigger: starts a new reminder chain when a
 * promise becomes confirmed or its reminder time changes.
 *
 * Order matters: the task is enqueued first and the token stored second. If
 * the enqueue fails nothing is stored, so the promise does not claim a
 * reminder it does not have and the next write of the document schedules
 * again. The enqueue is retried a few times in-process because the trigger
 * itself is not retried; that is safe because the task id is deterministic.
 */
export async function schedulePromiseReminderForWrite(params: {
  promiseRef: DocumentReference;
  roomId: string;
  promiseId: string;
  beforeData: Record<string, unknown> | null;
  afterData: Record<string, unknown> | null;
  nowMs: number;
  enqueue: PromiseReminderEnqueue;
  newTaskToken: () => string;
  enqueueAttempts?: number;
  /** Pause between enqueue attempts; injectable so tests do not wait. */
  sleep?: (ms: number) => Promise<void>;
}): Promise<PromiseReminderScheduleResult> {
  const { afterData, beforeData, roomId, promiseId, nowMs } = params;
  if (!afterData || statusOf(afterData) !== "confirmed") {
    return { scheduled: false, reason: "not_confirmed" };
  }
  const promiseDateTime = toDateOrNull(afterData.dateTime);
  if (!promiseDateTime) {
    return { scheduled: false, reason: "invalid_date_time" };
  }
  const scheduledForMs = buildReminderScheduledForMs(promiseDateTime.getTime());
  if (scheduledForMs <= nowMs) {
    return { scheduled: false, reason: "too_late" };
  }
  if (
    !shouldSchedulePromiseReminderTransition({ beforeData, afterData, scheduledForMs })
  ) {
    return { scheduled: false, reason: "unchanged" };
  }

  const taskToken = params.newTaskToken();
  const plan = planPromiseReminderTask({ nowMs, scheduledForMs });
  const payload: PromiseReminderTaskPayload = {
    roomId,
    promiseId,
    taskToken,
    scheduledForMs,
    hop: 0,
  };
  const options: PromiseReminderEnqueueOptions = {
    delaySeconds: plan.delaySeconds,
    taskId: buildPromiseReminderTaskId({ roomId, promiseId, taskToken, hop: 0 }),
  };

  const attempts = Math.max(1, params.enqueueAttempts ?? 3);
  const sleep =
    params.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt += 1) {
    try {
      await params.enqueue(payload, options);
      break;
    } catch (error) {
      if (attempt >= attempts) throw error;
      await sleep(250 * attempt);
    }
  }

  await params.promiseRef.set(
    {
      exactReminderScheduledForMs: scheduledForMs,
      exactReminderTaskToken: taskToken,
      exactReminderHop: 0,
      exactReminderNextRunAtMs: plan.runAtMs,
      exactReminderTaskCreatedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
  return { scheduled: true, kind: plan.kind, scheduledForMs, runAtMs: plan.runAtMs };
}

export type PromiseReminderSkipReason =
  | "invalid_payload"
  | "promise_missing"
  | "stale_generation"
  | "stale_hop"
  | "already_sent"
  | "not_confirmed"
  | "schedule_changed"
  | "after_meeting_time"
  | "no_participants";

export type PromiseReminderTaskResult =
  | { action: "send"; participantIds: string[]; place: string | null }
  | {
      action: "hop_scheduled";
      kind: "final" | "hop";
      nextHop: number;
      nextRunAtMs: number;
    }
  | { action: "skipped"; reason: PromiseReminderSkipReason };

type Decision =
  | { kind: "skip"; reason: PromiseReminderSkipReason }
  | { kind: "hop" }
  | { kind: "send"; participantIds: string[]; place: string | null };

/**
 * Body of the queue handler, without the push itself.
 *
 * Resolves with what happened; REJECTS when the next task could not be
 * enqueued or the state could not be written, so the caller must let the
 * rejection propagate: Cloud Tasks then redelivers this task, and a redelivery
 * is harmless (see the idempotency note at the top of the file).
 */
export async function runPromiseReminderTask(params: {
  firestore: Firestore;
  payload: Partial<PromiseReminderTaskPayload> | null | undefined;
  nowMs: number;
  enqueue: PromiseReminderEnqueue;
}): Promise<PromiseReminderTaskResult> {
  const { firestore, nowMs } = params;
  const data = params.payload ?? {};
  const roomId = typeof data.roomId === "string" ? data.roomId : "";
  const promiseId = typeof data.promiseId === "string" ? data.promiseId : "";
  const taskToken = typeof data.taskToken === "string" ? data.taskToken : "";
  const scheduledForMs =
    typeof data.scheduledForMs === "number" ? data.scheduledForMs : 0;
  if (!roomId || !promiseId || !taskToken || scheduledForMs <= 0) {
    return { action: "skipped", reason: "invalid_payload" };
  }
  const hop = hopOf(data.hop);

  const roomRef = firestore.collection("chat_rooms").doc(roomId);
  const promiseRef = roomRef.collection("promises").doc(promiseId);

  const decision = await firestore.runTransaction<Decision>(async (tx) => {
    const [promiseSnap, roomSnap] = await tx.getAll(promiseRef, roomRef);
    if (!promiseSnap.exists) return { kind: "skip", reason: "promise_missing" };
    const promiseData = (promiseSnap.data() ?? {}) as Record<string, unknown>;
    const roomData = (roomSnap.data() ?? {}) as Record<string, unknown>;

    // Generation check first: a task of an older chain must not touch the
    // state of the current one.
    const currentTaskToken =
      typeof promiseData.exactReminderTaskToken === "string"
        ? promiseData.exactReminderTaskToken.trim()
        : "";
    const currentScheduledForMs =
      typeof promiseData.exactReminderScheduledForMs === "number"
        ? promiseData.exactReminderScheduledForMs
        : null;
    if (
      !currentTaskToken ||
      currentTaskToken !== taskToken ||
      currentScheduledForMs !== scheduledForMs
    ) {
      return { kind: "skip", reason: "stale_generation" };
    }
    if (hop < hopOf(promiseData.exactReminderHop)) {
      return { kind: "skip", reason: "stale_hop" };
    }
    if (toDateOrNull(promiseData.oneHourReminderSentAt)) {
      return { kind: "skip", reason: "already_sent" };
    }

    // From here on this task IS the live chain. When the chain cannot go on,
    // its token is released: the stored state must not claim a pending
    // reminder that no task will deliver, and with the token gone the write
    // trigger schedules a fresh chain if the promise is confirmed again (or,
    // for a changed time, right away — this very write fires it).
    const releaseChain = () =>
      tx.update(promiseRef, {
        exactReminderTaskToken: FieldValue.delete(),
        exactReminderScheduledForMs: FieldValue.delete(),
        exactReminderHop: FieldValue.delete(),
        exactReminderNextRunAtMs: FieldValue.delete(),
      });

    if (statusOf(promiseData) !== "confirmed") {
      releaseChain();
      return { kind: "skip", reason: "not_confirmed" };
    }
    const promiseDateTime = toDateOrNull(promiseData.dateTime);
    if (
      !promiseDateTime ||
      buildReminderScheduledForMs(promiseDateTime.getTime()) !== scheduledForMs
    ) {
      releaseChain();
      return { kind: "skip", reason: "schedule_changed" };
    }
    if (nowMs >= promiseDateTime.getTime()) {
      // Delivered so late that the meeting time has passed: "in one hour"
      // would be false. Nothing is sent and nothing is scheduled.
      return { kind: "skip", reason: "after_meeting_time" };
    }
    if (nowMs < scheduledForMs - PROMISE_REMINDER_EARLY_TOLERANCE_MS) {
      return { kind: "hop" };
    }

    // The promise's participantIds are written by clients. Trusting them
    // would let one participant push to arbitrary uids (with a place text of
    // their choosing), so recipients are always narrowed to the server-owned
    // chat room participants.
    const roomParticipantIds = stringIds(roomData.participantIds);
    const roomParticipantSet = new Set(roomParticipantIds);
    const promiseParticipantIds = stringIds(promiseData.participantIds).filter((uid) =>
      roomParticipantSet.has(uid)
    );
    const participantIds =
      promiseParticipantIds.length > 0 ? promiseParticipantIds : roomParticipantIds;
    if (participantIds.length === 0) {
      return { kind: "skip", reason: "no_participants" };
    }

    tx.update(promiseRef, {
      oneHourReminderSentAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    const activePromise =
      roomData.activePromise != null &&
      typeof roomData.activePromise === "object" &&
      !Array.isArray(roomData.activePromise)
        ? (roomData.activePromise as Record<string, unknown>)
        : null;
    if (activePromise && activePromise.promiseId === promiseId) {
      tx.set(
        roomRef,
        {
          activePromise: { oneHourReminderSentAt: FieldValue.serverTimestamp() },
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }
    const place = typeof promiseData.place === "string" ? promiseData.place.trim() : "";
    return { kind: "send", participantIds, place: place.length > 0 ? place : null };
  });

  if (decision.kind === "skip") {
    return { action: "skipped", reason: decision.reason };
  }
  if (decision.kind === "send") {
    return {
      action: "send",
      participantIds: decision.participantIds,
      place: decision.place,
    };
  }

  // Intermediate hop: enqueue what comes next, then record it. A failure of
  // either step rejects (-> Cloud Tasks redelivers this hop). The enqueue is
  // idempotent by task id, and the record below only ever moves forward.
  const nextHop = hop + 1;
  const plan = planPromiseReminderTask({ nowMs, scheduledForMs });
  await params.enqueue(
    { roomId, promiseId, taskToken, scheduledForMs, hop: nextHop },
    {
      delaySeconds: plan.delaySeconds,
      taskId: buildPromiseReminderTaskId({ roomId, promiseId, taskToken, hop: nextHop }),
    }
  );
  await firestore.runTransaction(async (tx) => {
    const snap = await tx.get(promiseRef);
    if (!snap.exists) return;
    // The generation may have changed while the task was being enqueued; the
    // task just created then finds a foreign token and drops itself.
    if (snap.get("exactReminderTaskToken") !== taskToken) return;
    if (hopOf(snap.get("exactReminderHop")) >= nextHop) return;
    tx.update(promiseRef, {
      exactReminderHop: nextHop,
      exactReminderNextRunAtMs: plan.runAtMs,
    });
  });
  return {
    action: "hop_scheduled",
    kind: plan.kind,
    nextHop,
    nextRunAtMs: plan.runAtMs,
  };
}
