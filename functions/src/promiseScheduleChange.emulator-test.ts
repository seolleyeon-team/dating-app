/**
 * AUD-07 — schedule-change proposals for a confirmed promise on the real
 * Firestore engine.
 *
 * Until the other party accepts, the confirmed schedule, the stamp basis, the
 * season schedule lock and the reminder are unchanged. On accept the promise,
 * its chat card, the room mirror and (season room) the lock with its match
 * mirror change in one transaction, and the reminder is re-scheduled exactly
 * once by the promise write trigger.
 *
 * The reminder queue is simulated behind the module's enqueue seam (as in
 * promiseReminder.emulator-test.ts); the write trigger is the trigger body
 * `schedulePromiseReminderForWrite`, called for each (before, after) pair.
 *
 * Run (repo root, JDK 21):
 *   firebase emulators:exec --only firestore --project demo-meetb \
 *     "node --test functions/lib/promiseScheduleChange.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp, type DocumentReference } from "firebase-admin/firestore";
import type { HttpsError } from "firebase-functions/v2/https";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
initializeApp({ projectId: "demo-meetb-schedchange" });

import {
  runPromiseReminderTask,
  schedulePromiseReminderForWrite,
  type PromiseReminderEnqueue,
  type PromiseReminderTaskPayload,
  type PromiseReminderTaskResult,
} from "./promiseReminder";
import {
  SCHEDULE_CHANGE_LOCK_BEFORE_START_MS,
  SCHEDULE_CHANGE_TTL_MS,
  createProposePromiseScheduleChangeFunction,
  createRespondPromiseScheduleChangeFunction,
  proposePromiseScheduleChangeCore,
  respondPromiseScheduleChangeCore,
  type ProposedSchedule,
  type ScheduleChangeAction,
  type ScheduleChangeView,
} from "./promiseScheduleChange";
import { evaluateSafetyStampWindow, resolveSafetyStampSchedule } from "./safetyStamp";
import { seasonAttendanceDueAtMs } from "./seasonMeetingAuthority";
import { reconcileSeasonScheduleLock } from "./seasonMeetingScheduleLock";

const db = getFirestore();
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
let seq = 0;
const fresh = (p: string) => `${p}_psc_${Date.now().toString(36)}_${++seq}`;

type Seed = {
  roomId: string;
  promiseId: string;
  cardId: string;
  a: string; // requestedBy (author of the original card)
  b: string; // requestedTo
  others: string[];
  start: number;
  matchId: string | null;
};

const ACTIVE_USER = { status: "active", isActive: true, adultVerified: true, realNameVerified: true, dataPartition: "production" };

async function seedUsers(uids: string[]) {
  for (const uid of uids) await db.collection("users").doc(uid).set(ACTIVE_USER);
}

/** A two-person room with a confirmed promise, its card and the room mirror, as the client writes them. */
async function seedDirect(options: { start?: number; promise?: Record<string, unknown> } = {}): Promise<Seed> {
  const a = fresh("a");
  const b = fresh("b");
  await seedUsers([a, b]);
  const roomId = fresh("room");
  const promiseId = fresh("promise");
  const cardId = fresh("card");
  const start = options.start ?? Date.now() + 3 * DAY;
  const roomRef = db.collection("chat_rooms").doc(roomId);
  const schedule = {
    dateTime: Timestamp.fromMillis(start), place: "old place", placeCategory: "cafe", placeThumbnailUrl: "https://example.invalid/t.png",
    placeId: "old_place_id", placeAddress: "old address", placeLat: 37.56, placeLng: 126.93,
  };
  await roomRef.set({
    participantIds: [a, b].sort(), status: "active",
    activePromise: { promiseId, status: "confirmed", participantIds: [a, b], ...schedule },
  });
  await roomRef.collection("promises").doc(promiseId).set({
    promiseId, requestedBy: a, requestedTo: b, status: "confirmed", messageId: cardId,
    participantIds: [a, b], ...schedule, ...(options.promise ?? {}),
  });
  await roomRef.collection("messages").doc(cardId).set({
    senderId: a, type: "promise_confirmed", promiseId, status: "confirmed", ...schedule,
    createdAt: Timestamp.fromMillis(Date.now() - HOUR),
  });
  return { roomId, promiseId, cardId, a, b, others: [], start, matchId: null };
}

/** A six-person season room whose confirmed promise holds the server schedule lock. */
async function seedSeason(start = Date.now() + 3 * DAY): Promise<Seed> {
  const matchId = fresh("m");
  const roomId = `season_${matchId}`;
  const left = [fresh("l"), fresh("l"), fresh("l")];
  const right = [fresh("r"), fresh("r"), fresh("r")];
  const all = [...left, ...right].sort();
  await seedUsers(all);
  const promiseId = fresh("promise");
  const cardId = fresh("card");
  const schedule = { dateTime: Timestamp.fromMillis(start), place: "old place", placeCategory: "cafe" };
  await db.collection("eventThreeVsThreeMatches").doc(matchId).set({
    leftMemberUids: left, rightMemberUids: right, participantUids: all,
    eventType: "season_meeting", seasonPhase: "matched", chatRoomId: roomId, status: "active",
  });
  const roomRef = db.collection("chat_rooms").doc(roomId);
  await roomRef.set({
    participantIds: all, type: "group", roomType: "season_meeting_group", eventType: "season_meeting",
    status: "active", writable: true,
    activePromise: { promiseId, status: "confirmed", ...schedule },
  });
  await roomRef.collection("promises").doc(promiseId).set({
    promiseId, requestedBy: left[0], requestedTo: right[0], status: "confirmed", messageId: cardId, ...schedule,
  });
  await roomRef.collection("messages").doc(cardId).set({ senderId: left[0], type: "promise_confirmed", promiseId, ...schedule });
  assert.equal(await reconcileSeasonScheduleLock(db, roomId, promiseId), "observed");
  return { roomId, promiseId, cardId, a: left[0], b: right[0], others: [left[1], right[2]], start, matchId };
}

const promiseRefOf = (s: Seed) => db.collection("chat_rooms").doc(s.roomId).collection("promises").doc(s.promiseId);
const messagesOf = (s: Seed) => db.collection("chat_rooms").doc(s.roomId).collection("messages");
const lockOf = async (s: Seed) =>
  (await db.collection("eventThreeVsThreeMatches").doc(s.matchId!).collection("serverState").doc("schedule").get()).data();

async function userOf(uid: string) {
  return { userId: uid, data: (await db.collection("users").doc(uid).get()).data() ?? {} };
}
const newSchedule = (dateTimeMs: number, extra: Partial<ProposedSchedule> = {}): ProposedSchedule => ({
  dateTimeMs, place: "new place", placeCategory: "restaurant", placeId: null, placeAddress: null, placeLat: null, placeLng: null, ...extra,
});
async function propose(s: Seed, uid: string, dateTimeMs: number, options: { key?: string; nowMs?: number; schedule?: ProposedSchedule } = {}): Promise<ScheduleChangeView> {
  return proposePromiseScheduleChangeCore(db, await userOf(uid), {
    roomId: s.roomId, promiseId: s.promiseId, clientRequestId: options.key ?? fresh("key"),
    schedule: options.schedule ?? newSchedule(dateTimeMs), nowMs: options.nowMs,
  });
}
async function respond(s: Seed, uid: string, proposalId: string, action: ScheduleChangeAction, nowMs?: number): Promise<ScheduleChangeView> {
  return respondPromiseScheduleChangeCore(db, await userOf(uid), { roomId: s.roomId, promiseId: s.promiseId, proposalId, action, nowMs });
}
const refused = (code: string, reason: string) => (error: HttpsError) => {
  assert.equal(error.code, code, error.message);
  assert.equal(error.message, reason);
  return true;
};

/**
 * Everything that makes up "the schedule" and its dependants. Must be
 * identical before and after anything that is not an acceptance.
 */
async function scheduleState(s: Seed): Promise<Record<string, unknown>> {
  const promise = (await promiseRefOf(s).get()).data() ?? {};
  const card = (await messagesOf(s).doc(s.cardId).get()).data() ?? {};
  const room = (await db.collection("chat_rooms").doc(s.roomId).get()).data() ?? {};
  const pick = (data: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.map((k) => [k, data[k] instanceof Timestamp ? (data[k] as Timestamp).toMillis() : data[k] ?? null]));
  const place = ["dateTime", "place", "placeCategory", "placeId", "placeAddress", "placeLat", "placeLng", "placeThumbnailUrl"];
  const match = s.matchId ? (await db.collection("eventThreeVsThreeMatches").doc(s.matchId).get()).data() ?? {} : null;
  const lock = s.matchId ? await lockOf(s) : null;
  return {
    promise: pick(promise, [...place, "status", "requestedBy", "requestedTo", "messageId", "isEdited",
      "exactReminderScheduledForMs", "exactReminderTaskToken", "oneHourReminderSentAt"]),
    // the stamp / no-show basis
    safetyStamp: promise.safetyStamp ?? null,
    // which schedule submitSafetyStamp judges an arrival stamp against, and
    // whether the stamp window is open at the ORIGINAL start time
    stampSchedule: resolveSafetyStampSchedule({
      phase: "meetup", promiseId: s.promiseId, promiseStatus: String(promise.status), isSeasonRoom: s.matchId != null,
      lock: lock ? { promiseId: String(lock.promiseId), meetupStartAtMs: Number(lock.meetupStartAtMs), observedAtMs: 0 } : null,
    }),
    stampWindowAtOriginalStart: evaluateSafetyStampWindow({
      phase: "meetup", nowMs: s.start, promiseDateTime: promise.dateTime, meetupCompletedAt: null,
    }),
    card: pick(card, [...place, "senderId", "type", "status", "promiseId"]),
    mirror: pick((room.activePromise ?? {}) as Record<string, unknown>, [...place, "promiseId", "status"]),
    roomStatus: room.status,
    lock: lock ? { promiseId: lock.promiseId, meetupStartAtMs: lock.meetupStartAtMs, version: lock.version, pending: lock.pending ?? null, detached: lock.detached ?? null } : null,
    activeSchedule: match ? match.activeSchedule ?? null : null,
    attendanceDueAtMs: match ? match.attendanceDueAtMs ?? null : null,
    seasonPhase: match ? match.seasonPhase : null,
  };
}

// ---- reminder queue stand-in ------------------------------------------------
class ReminderSim {
  now = Date.now();
  tasks: Array<{ id: string; payload: PromiseReminderTaskPayload; runAtMs: number; done: boolean }> = [];
  chainsStarted = 0;
  results: PromiseReminderTaskResult[] = [];
  enqueue: PromiseReminderEnqueue = async (payload, options) => {
    if (this.tasks.some((t) => t.id === options.taskId)) return;
    this.tasks.push({ id: options.taskId, payload: { ...payload }, runAtMs: this.now + options.delaySeconds * 1000, done: false });
  };
  /** The write trigger for the write (before -> current), re-run for its own write until quiet. */
  async settle(ref: DocumentReference, beforeData: Record<string, unknown> | null): Promise<number> {
    let before = beforeData;
    let started = 0;
    for (let round = 0; round < 4; round += 1) {
      const after = (await ref.get()).data() ?? null;
      const result = await schedulePromiseReminderForWrite({
        promiseRef: ref, roomId: ref.parent.parent!.id, promiseId: ref.id, beforeData: before, afterData: after,
        nowMs: this.now, enqueue: this.enqueue, newTaskToken: () => fresh("tok"), sleep: async () => {},
      });
      if (!result.scheduled) break;
      started += 1;
      before = after;
    }
    this.chainsStarted += started;
    return started;
  }
  /** Runs `write`, then the trigger for it. Returns the write's result and the chains started. */
  async tracked<T>(ref: DocumentReference, write: () => Promise<T>): Promise<{ result: T; started: number }> {
    const before = (await ref.get()).data() ?? null;
    const result = await write();
    return { result, started: await this.settle(ref, before) };
  }
  async drain(ref: DocumentReference) {
    for (let guard = 0; guard < 50; guard += 1) {
      const task = this.tasks.filter((t) => !t.done).sort((x, y) => x.runAtMs - y.runAtMs)[0];
      if (!task) return;
      this.now = Math.max(this.now, task.runAtMs);
      const before = (await ref.get()).data() ?? null;
      const result = await runPromiseReminderTask({ firestore: db, payload: task.payload, nowMs: this.now, enqueue: this.enqueue });
      this.results.push(result);
      task.done = true;
      if (result.action === "send") {
        // what dispatchPromiseReminder records after a successful push
        await ref.set({ oneHourReminderSentAt: Timestamp.fromMillis(this.now) }, { merge: true });
      }
      await this.settle(ref, before);
    }
    throw new Error("queue did not drain");
  }
  sends() { return this.results.filter((r) => r.action === "send").length; }
}

// =============================================================================
test("P1 [propose, requester side] a proposal is stored and shown; the confirmed schedule, stamp basis, mirror and reminder are untouched", async () => {
  const s = await seedDirect();
  const sim = new ReminderSim();
  assert.equal(await sim.settle(promiseRefOf(s), null), 1, "the confirmed promise has its reminder chain");
  const before = await scheduleState(s);
  const next = s.start + 2 * DAY;

  const { result, started } = await sim.tracked(promiseRefOf(s), () => propose(s, s.a, next));
  assert.equal(result.status, "pending");
  assert.equal(result.proposedBy, s.a);
  assert.equal(result.dateTimeMs, next);
  assert.equal(started, 0, "no reminder chain for a proposal");
  assert.deepEqual(await scheduleState(s), before);
  assert.deepEqual(before.stampWindowAtOriginalStart, { ok: true }, "the stamp basis is still the confirmed time");

  const stored = (await promiseRefOf(s).get()).get("scheduleChange") as Record<string, unknown>;
  assert.equal(stored.status, "pending");
  assert.equal(stored.proposedBy, s.a);
  assert.equal(stored.proposedTo, s.b);
  assert.equal((stored.dateTime as Timestamp).toMillis(), next);
  assert.equal(stored.place, "new place");
  assert.equal(stored.baseDateTimeMs, s.start);
  assert.ok(stored.createdAt instanceof Timestamp, "server time");
  const card = await messagesOf(s).doc(`sc_${result.proposalId}`).get();
  assert.equal(card.get("type"), "schedule_change_request");
  assert.equal(card.get("senderId"), s.a);
  assert.equal(card.get("status"), "pending");
  assert.equal(card.get("promiseId"), s.promiseId);
  assert.equal((card.get("dateTime") as Timestamp).toMillis(), next);
});

test("P2 [propose, recipient side] the other party may propose as well — nobody's role, and no card's author, is swapped", async () => {
  const s = await seedDirect();
  const before = await scheduleState(s);
  const view = await propose(s, s.b, s.start + DAY);
  assert.equal(view.status, "pending");
  assert.equal(view.proposedBy, s.b);
  const after = await scheduleState(s);
  assert.deepEqual(after, before);
  assert.equal((after.promise as Record<string, unknown>).requestedBy, s.a);
  assert.equal((after.promise as Record<string, unknown>).requestedTo, s.b);
  assert.equal((after.card as Record<string, unknown>).senderId, s.a);
  assert.equal((await messagesOf(s).doc(`sc_${view.proposalId}`).get()).get("senderId"), s.b);
});

test("P3 [accept] promise, card, mirror change together; the reminder is re-scheduled exactly once and fires once, for the new time", async () => {
  for (const proposerSide of ["a", "b"] as const) {
    const s = await seedDirect();
    const proposer = s[proposerSide];
    const acceptor = proposerSide === "a" ? s.b : s.a;
    const sim = new ReminderSim();
    assert.equal(await sim.settle(promiseRefOf(s), null), 1);
    const oldToken = (await promiseRefOf(s).get()).get("exactReminderTaskToken");
    const next = s.start + 2 * DAY;
    const proposed = (await sim.tracked(promiseRefOf(s), () => propose(s, proposer, next))).result;

    const { result, started } = await sim.tracked(promiseRefOf(s), () => respond(s, acceptor, proposed.proposalId, "accept"));
    assert.equal(result.status, "accepted");
    assert.equal(started, 1, "exactly one new reminder chain");

    const promise = (await promiseRefOf(s).get()).data() ?? {};
    assert.equal((promise.dateTime as Timestamp).toMillis(), next);
    assert.equal(promise.place, "new place");
    assert.equal(promise.placeCategory, "restaurant");
    assert.equal(promise.placeThumbnailUrl, undefined, "the old place's thumbnail is gone");
    assert.equal(promise.status, "confirmed", "the promise never left `confirmed`");
    assert.equal(promise.requestedBy, s.a);
    assert.equal(promise.requestedTo, s.b);
    assert.equal(promise.isEdited, true);
    assert.equal(promise.scheduleChange.status, "accepted");
    assert.equal(promise.scheduleChange.respondedBy, acceptor);
    assert.notEqual(promise.exactReminderTaskToken, oldToken);
    assert.equal(promise.exactReminderScheduledForMs, next - HOUR);

    const card = (await messagesOf(s).doc(s.cardId).get()).data() ?? {};
    assert.equal((card.dateTime as Timestamp).toMillis(), next);
    assert.equal(card.place, "new place");
    assert.equal(card.senderId, s.a, "the card's author is not changed");
    assert.equal(card.type, "promise_confirmed");
    assert.equal(card.isEdited, true);
    const mirror = (await db.collection("chat_rooms").doc(s.roomId).get()).get("activePromise") as Record<string, unknown>;
    assert.equal((mirror.dateTime as Timestamp).toMillis(), next);
    assert.equal(mirror.place, "new place");
    assert.equal(mirror.promiseId, s.promiseId);
    assert.equal(mirror.status, "confirmed");
    assert.equal((await messagesOf(s).doc(`sc_${proposed.proposalId}`).get()).get("status"), "accepted");
    // the old place's optional details are REMOVED (the proposal had none), never left behind or stored as null
    for (const [label, doc] of [["promise", promise], ["card", card], ["mirror", mirror]] as const) {
      for (const key of ["placeId", "placeAddress", "placeLat", "placeLng", "placeThumbnailUrl"]) {
        assert.equal(Object.prototype.hasOwnProperty.call(doc, key), false, `${label}.${key}`);
      }
    }
    // the stamp basis moved with it: the window of the old time is closed, the new one's opens at the new time
    const state = await scheduleState(s);
    assert.deepEqual(state.stampWindowAtOriginalStart, { ok: false, reason: "too_early" });
    assert.deepEqual(
      evaluateSafetyStampWindow({ phase: "meetup", nowMs: next, promiseDateTime: promise.dateTime, meetupCompletedAt: null }),
      { ok: true },
    );

    // a retry of the same acceptance changes nothing and starts no chain
    const retry = await sim.tracked(promiseRefOf(s), () => respond(s, acceptor, proposed.proposalId, "accept"));
    assert.equal(retry.result.status, "accepted");
    assert.equal(retry.result.duplicate, true);
    assert.equal(retry.started, 0);
    assert.equal(sim.chainsStarted, 2, "one for the first confirmation, one for the accepted change");

    // the old chain's task is stale; the new one sends once, an hour before the new time
    await sim.drain(promiseRefOf(s));
    assert.equal(sim.sends(), 1);
    assert.ok(sim.results.some((r) => r.action === "skipped" && r.reason === "stale_generation"));
    // Cloud Tasks delays are whole seconds: the task runs within a second of "one hour before".
    assert.ok(next - HOUR - sim.now >= 0 && next - HOUR - sim.now < 1000, String(next - HOUR - sim.now));
  }
});

test("P3b [accept after the old reminder was sent] the new time still gets its reminder — once", async () => {
  const start = Date.now() + 90 * MIN;
  const s = await seedDirect({ start });
  const sim = new ReminderSim();
  await sim.settle(promiseRefOf(s), null);
  await sim.drain(promiseRefOf(s)); // the reminder of the old time goes out (start - 1h)
  assert.equal(sim.sends(), 1);
  const nowMs = sim.now + MIN;
  const next = start + DAY;
  const proposed = await propose(s, s.b, next, { nowMs });
  const { started } = await sim.tracked(promiseRefOf(s), () => respond(s, s.a, proposed.proposalId, "accept", nowMs + MIN));
  assert.equal(started, 1);
  assert.equal((await promiseRefOf(s).get()).get("oneHourReminderSentAt"), undefined);
  await sim.drain(promiseRefOf(s));
  assert.equal(sim.sends(), 2, "one per confirmed time, never two for one");
});

test("P3c [accept] a proposal with full place details replaces every place field; a time-only change keeps the place and its thumbnail", async () => {
  const s = await seedDirect();
  const next = s.start + DAY;
  const full = await propose(s, s.a, next, {
    schedule: newSchedule(next, { placeId: "new_place_id", placeAddress: "new address", placeLat: 37.5, placeLng: 127.0 }),
  });
  assert.equal((await respond(s, s.b, full.proposalId, "accept")).status, "accepted");
  const expected = { place: "new place", placeCategory: "restaurant", placeId: "new_place_id", placeAddress: "new address", placeLat: 37.5, placeLng: 127.0 };
  const promise = (await promiseRefOf(s).get()).data() ?? {};
  const card = (await messagesOf(s).doc(s.cardId).get()).data() ?? {};
  const mirror = (await db.collection("chat_rooms").doc(s.roomId).get()).get("activePromise") as Record<string, unknown>;
  for (const doc of [promise, card, mirror]) {
    for (const [key, value] of Object.entries(expected)) assert.equal(doc[key], value, key);
    assert.equal((doc.dateTime as Timestamp).toMillis(), next);
  }

  // time only: same place as stored → the thumbnail of that place stays
  const t = await seedDirect();
  const timeOnly = await propose(t, t.b, t.start + DAY, {
    schedule: { dateTimeMs: t.start + DAY, place: "old place", placeCategory: "cafe", placeId: "old_place_id", placeAddress: "old address", placeLat: 37.56, placeLng: 126.93 },
  });
  assert.equal((await respond(t, t.a, timeOnly.proposalId, "accept")).status, "accepted");
  const kept = (await promiseRefOf(t).get()).data() ?? {};
  assert.equal((kept.dateTime as Timestamp).toMillis(), t.start + DAY);
  assert.equal(kept.placeThumbnailUrl, "https://example.invalid/t.png");
  assert.equal(kept.placeId, "old_place_id");
  assert.equal(((await db.collection("chat_rooms").doc(t.roomId).get()).get("activePromise") as Record<string, unknown>).placeThumbnailUrl, "https://example.invalid/t.png");
});

test("P4 the proposer cannot accept or decline their own proposal; the other party cannot withdraw it", async () => {
  const s = await seedDirect();
  const before = await scheduleState(s);
  const proposed = await propose(s, s.a, s.start + DAY);
  await assert.rejects(respond(s, s.a, proposed.proposalId, "accept"), refused("permission-denied", "schedule_change_own_proposal"));
  await assert.rejects(respond(s, s.a, proposed.proposalId, "decline"), refused("permission-denied", "schedule_change_own_proposal"));
  await assert.rejects(respond(s, s.b, proposed.proposalId, "withdraw"), refused("permission-denied", "schedule_change_not_proposer"));
  await assert.rejects(respond(s, s.b, "pc_unknown", "accept"), refused("failed-precondition", "schedule_change_missing"));
  assert.deepEqual(await scheduleState(s), before);
  assert.equal((await promiseRefOf(s).get()).get("scheduleChange.status"), "pending");
});

test("P5 [decline / withdraw] nothing of the schedule changes; a later proposal is possible; a resolved proposal cannot be answered again", async () => {
  const s = await seedDirect();
  const sim = new ReminderSim();
  await sim.settle(promiseRefOf(s), null);
  const before = await scheduleState(s);

  const first = await propose(s, s.a, s.start + DAY);
  const declined = await sim.tracked(promiseRefOf(s), () => respond(s, s.b, first.proposalId, "decline"));
  assert.equal(declined.result.status, "declined");
  assert.equal(declined.started, 0);
  assert.deepEqual(await scheduleState(s), before);
  assert.equal((await messagesOf(s).doc(`sc_${first.proposalId}`).get()).get("status"), "declined");
  assert.equal((await respond(s, s.b, first.proposalId, "decline")).duplicate, true, "retry");
  await assert.rejects(respond(s, s.b, first.proposalId, "accept"), refused("failed-precondition", "schedule_change_already_resolved"));

  const second = await propose(s, s.b, s.start + 2 * DAY);
  assert.equal(second.status, "pending");
  const withdrawn = await sim.tracked(promiseRefOf(s), () => respond(s, s.b, second.proposalId, "withdraw"));
  assert.equal(withdrawn.result.status, "withdrawn");
  assert.equal(withdrawn.started, 0);
  await assert.rejects(respond(s, s.a, second.proposalId, "accept"), refused("failed-precondition", "schedule_change_already_resolved"));
  assert.deepEqual(await scheduleState(s), before);
  assert.equal(sim.chainsStarted, 1, "only the original confirmation's chain");
});

test("P6 [expiry] by the server clock: 24 hours, or the lock of the confirmed schedule — an expired proposal changes nothing", async () => {
  // (i) 24 hours
  const s = await seedDirect({ start: Date.now() + 10 * DAY });
  const before = await scheduleState(s);
  const t0 = Date.now();
  const proposed = await propose(s, s.a, s.start + DAY, { nowMs: t0 });
  assert.equal(proposed.expiresAtMs, t0 + SCHEDULE_CHANGE_TTL_MS);
  const late = await respond(s, s.b, proposed.proposalId, "accept", t0 + SCHEDULE_CHANGE_TTL_MS);
  assert.equal(late.status, "expired");
  assert.deepEqual(await scheduleState(s), before);
  assert.equal((await promiseRefOf(s).get()).get("scheduleChange.status"), "expired");
  assert.equal((await messagesOf(s).doc(`sc_${proposed.proposalId}`).get()).get("status"), "expired");
  // an expired proposal stays expired, whoever asks, whatever they ask
  assert.equal((await respond(s, s.b, proposed.proposalId, "accept", t0)).status, "expired");
  assert.equal((await respond(s, s.a, proposed.proposalId, "withdraw", t0)).status, "expired");
  assert.deepEqual(await scheduleState(s), before);

  // (ii) the confirmed schedule locks first
  const near = await seedDirect({ start: Date.now() + 2 * HOUR });
  const nearBefore = await scheduleState(near);
  const p = await propose(near, near.b, near.start + DAY);
  assert.equal(p.expiresAtMs, near.start - SCHEDULE_CHANGE_LOCK_BEFORE_START_MS);
  const atLock = await respond(near, near.a, p.proposalId, "accept", near.start - SCHEDULE_CHANGE_LOCK_BEFORE_START_MS);
  assert.equal(atLock.status, "expired");
  assert.deepEqual(await scheduleState(near), nearBefore);

  // (iii) one that expired untouched is replaced by the next proposal
  const third = await seedDirect({ start: Date.now() + 10 * DAY });
  const old = await propose(third, third.a, third.start + DAY, { nowMs: t0 });
  const fresh2 = await propose(third, third.b, third.start + 2 * DAY, { nowMs: t0 + SCHEDULE_CHANGE_TTL_MS + 1 });
  assert.equal(fresh2.status, "pending");
  assert.equal((await messagesOf(third).doc(`sc_${old.proposalId}`).get()).get("status"), "expired");
  await assert.rejects(respond(third, third.b, old.proposalId, "accept", t0 + SCHEDULE_CHANGE_TTL_MS + 2), refused("failed-precondition", "schedule_change_missing"));
});

test("P7 [second / concurrent proposals] one pending proposal per promise: the second is refused; a retry returns the first", async () => {
  const s = await seedDirect();
  const before = await scheduleState(s);
  const key = fresh("key");
  const first = await propose(s, s.a, s.start + DAY, { key });
  const retry = await propose(s, s.a, s.start + DAY, { key });
  assert.equal(retry.proposalId, first.proposalId);
  assert.equal(retry.duplicate, true);
  await assert.rejects(propose(s, s.a, s.start + 2 * DAY), refused("failed-precondition", "schedule_change_pending"));
  await assert.rejects(propose(s, s.b, s.start + 3 * DAY), refused("failed-precondition", "schedule_change_pending"));
  assert.equal((await messagesOf(s).where("type", "==", "schedule_change_request").get()).size, 1);
  assert.deepEqual(await scheduleState(s), before);

  // both parties propose at the same moment
  const c = await seedDirect();
  const racing = await Promise.allSettled([
    propose(c, c.a, c.start + DAY),
    propose(c, c.b, c.start + 2 * DAY),
    propose(c, c.a, c.start + 3 * DAY),
  ]);
  const won = racing.filter((r) => r.status === "fulfilled") as Array<PromiseFulfilledResult<ScheduleChangeView>>;
  assert.equal(won.length, 1, JSON.stringify(racing.map((r) => r.status)));
  for (const r of racing) {
    if (r.status === "rejected") assert.equal((r.reason as Error).message, "schedule_change_pending");
  }
  const stored = (await promiseRefOf(c).get()).get("scheduleChange") as Record<string, unknown>;
  assert.equal(stored.proposalId, won[0].value.proposalId);
  assert.equal((await messagesOf(c).where("type", "==", "schedule_change_request").get()).size, 1);
});

test("P8 [concurrent answers] accept racing withdraw / decline / a second accept: one outcome, applied at most once", async () => {
  for (let round = 0; round < 3; round += 1) {
    const s = await seedDirect();
    const sim = new ReminderSim();
    await sim.settle(promiseRefOf(s), null);
    const before = await scheduleState(s);
    const next = s.start + DAY;
    const proposed = await propose(s, s.a, next);
    const beforeAnswers = (await promiseRefOf(s).get()).data() ?? null;
    const answers = await Promise.allSettled([
      respond(s, s.b, proposed.proposalId, "accept"),
      respond(s, s.b, proposed.proposalId, "accept"),
      respond(s, s.a, proposed.proposalId, "withdraw"),
      respond(s, s.b, proposed.proposalId, "decline"),
    ]);
    const started = await sim.settle(promiseRefOf(s), beforeAnswers);
    const final = String((await promiseRefOf(s).get()).get("scheduleChange.status"));
    assert.ok(["accepted", "withdrawn", "declined"].includes(final), final);
    for (const answer of answers) {
      if (answer.status === "fulfilled") assert.equal(answer.value.status, final);
      else assert.equal((answer.reason as Error).message, "schedule_change_already_resolved");
    }
    if (final === "accepted") {
      assert.equal(((await promiseRefOf(s).get()).get("dateTime") as Timestamp).toMillis(), next);
      assert.equal(started, 1);
    } else {
      assert.deepEqual(await scheduleState(s), before);
      assert.equal(started, 0);
    }
  }
});

test("P9 [lock] a locked, started or past meeting refuses a proposal; a lock that arrives after the proposal makes it unacceptable", async () => {
  // not confirmed
  for (const status of ["requested", "in_progress", "completed", "cancelled", "rejected"]) {
    const s = await seedDirect({ promise: { status } });
    await assert.rejects(propose(s, s.a, s.start + DAY), refused("failed-precondition", "promise_not_confirmed"));
    assert.equal((await promiseRefOf(s).get()).get("scheduleChange"), undefined);
  }
  // the stamp window is open / the meeting started / it is past
  for (const offset of [-SCHEDULE_CHANGE_LOCK_BEFORE_START_MS, 0, HOUR, 30 * DAY]) {
    const s = await seedDirect();
    await assert.rejects(propose(s, s.b, s.start + 60 * DAY, { nowMs: s.start + offset }), refused("failed-precondition", "schedule_locked"));
  }
  // an arrival stamp for this schedule exists
  const stamped = await seedDirect();
  await promiseRefOf(stamped).set({ safetyStamp: { meetupStampedUserIds: [stamped.a], stampedForDateTimeMs: stamped.start } }, { merge: true });
  await assert.rejects(propose(stamped, stamped.b, stamped.start + DAY), refused("failed-precondition", "schedule_locked"));

  // the lock arrives between proposal and answer
  const s = await seedDirect();
  const proposed = await propose(s, s.a, s.start + DAY);
  await promiseRefOf(s).set({ safetyStamp: { meetupStampedUserIds: [s.a], stampedForDateTimeMs: s.start } }, { merge: true });
  const before = await scheduleState(s);
  assert.equal((await respond(s, s.b, proposed.proposalId, "accept")).status, "expired");
  assert.deepEqual(await scheduleState(s), before);

  // the promise is cancelled between proposal and answer
  const c = await seedDirect();
  const pc = await propose(c, c.a, c.start + DAY);
  await promiseRefOf(c).set({ status: "cancelled" }, { merge: true });
  assert.equal((await respond(c, c.b, pc.proposalId, "accept")).status, "expired");
  assert.equal(((await promiseRefOf(c).get()).get("dateTime") as Timestamp).toMillis(), c.start);
  assert.equal((await promiseRefOf(c).get()).get("status"), "cancelled");
});

test("P10 [who] only the promise's two parties, with an active eligible account, in a room that still accepts writes, and not blocked", async () => {
  const s = await seedDirect();
  const before = await scheduleState(s);
  const outsider = fresh("out");
  await seedUsers([outsider]);
  await assert.rejects(propose(s, outsider, s.start + DAY), refused("permission-denied", "not_room_participant"));
  await assert.rejects(propose({ ...s, promiseId: "nope" }, s.a, s.start + DAY), refused("not-found", "promise_missing"));
  await assert.rejects(propose({ ...s, roomId: fresh("noroom") }, s.a, s.start + DAY), refused("not-found", "promise_missing"));

  // account states of the caller
  await db.collection("users").doc(s.a).set({ status: "suspended", isActive: false }, { merge: true });
  await assert.rejects(propose(s, s.a, s.start + DAY), (error: HttpsError) => error.code === "permission-denied");
  await db.collection("users").doc(s.a).set(ACTIVE_USER);
  await db.collection("users").doc(s.a).set({ adultVerified: false }, { merge: true });
  await assert.rejects(propose(s, s.a, s.start + DAY), (error: HttpsError) => error.code === "failed-precondition");
  await db.collection("users").doc(s.a).set(ACTIVE_USER);

  // a block in either direction
  for (const [from, to] of [[s.a, s.b], [s.b, s.a]]) {
    const blockRef = db.collection("blocks").doc(from).collection("targets").doc(to);
    await blockRef.set({ blockedAt: Timestamp.now() });
    await assert.rejects(propose(s, s.a, s.start + DAY), refused("failed-precondition", "blocked"));
    await blockRef.delete();
  }
  // a closed / read-only room
  await db.collection("chat_rooms").doc(s.roomId).update({ status: "closed" });
  await assert.rejects(propose(s, s.a, s.start + DAY), refused("failed-precondition", "room_not_active"));
  await db.collection("chat_rooms").doc(s.roomId).update({ status: "active", writable: false });
  await assert.rejects(propose(s, s.a, s.start + DAY), refused("failed-precondition", "room_not_active"));
  await db.collection("chat_rooms").doc(s.roomId).update({ writable: true });
  assert.deepEqual(await scheduleState(s), before);
  assert.equal((await promiseRefOf(s).get()).get("scheduleChange"), undefined);

  // the answer is gated the same way: a block placed after the proposal stops the acceptance
  const proposed = await propose(s, s.a, s.start + DAY);
  await assert.rejects(respond(s, outsider, proposed.proposalId, "accept"), refused("permission-denied", "not_room_participant"));
  const blockRef = db.collection("blocks").doc(s.b).collection("targets").doc(s.a);
  await blockRef.set({ blockedAt: Timestamp.now() });
  await assert.rejects(respond(s, s.b, proposed.proposalId, "accept"), refused("failed-precondition", "blocked"));
  assert.deepEqual(await scheduleState(s), before);
  // declining is still possible for the blocked party (it changes nothing)
  assert.equal((await respond(s, s.b, proposed.proposalId, "decline")).status, "declined");
});

test("P11 a proposal must be a real, future change", async () => {
  const s = await seedDirect();
  const now = Date.now();
  await assert.rejects(propose(s, s.a, now - MIN), refused("failed-precondition", "schedule_change_time_invalid"));
  await assert.rejects(propose(s, s.a, now + 200 * DAY), refused("failed-precondition", "schedule_change_time_invalid"));
  await assert.rejects(
    propose(s, s.a, s.start, {
      schedule: newSchedule(s.start, { place: "old place", placeCategory: "cafe", placeId: "old_place_id", placeAddress: "old address", placeLat: 37.56, placeLng: 126.93 }),
    }),
    refused("failed-precondition", "schedule_change_no_change"),
  );
  // the same time at another place is a change
  const placeOnly = await propose(s, s.a, s.start);
  assert.equal(placeOnly.status, "pending");
  const sim = new ReminderSim();
  const { started } = await sim.tracked(promiseRefOf(s), () => respond(s, s.b, placeOnly.proposalId, "accept"));
  const promise = (await promiseRefOf(s).get()).data() ?? {};
  assert.equal((promise.dateTime as Timestamp).toMillis(), s.start);
  assert.equal(promise.place, "new place");
  assert.equal(started, 1, "first chain of this promise in this simulation (none existed); the time itself did not move");
});

test("P12 [season room] the server schedule lock, its match mirror and the attendance deadline move with the acceptance — and only then", async () => {
  const s = await seedSeason();
  const before = await scheduleState(s);
  assert.equal((before.lock as Record<string, unknown>).meetupStartAtMs, s.start);
  assert.equal(before.attendanceDueAtMs, seasonAttendanceDueAtMs(s.start));
  const next = s.start + 2 * DAY;

  // a room participant who is not one of the promise's two parties cannot propose or answer
  await assert.rejects(propose(s, s.others[0], next), refused("permission-denied", "not_promise_party"));

  const proposed = await propose(s, s.b, next);
  assert.deepEqual(await scheduleState(s), before, "pending: lock, mirror, deadline and stamp basis unchanged");
  // the trigger fired by the proposal's write keeps the lock as it is
  assert.equal(await reconcileSeasonScheduleLock(db, s.roomId, s.promiseId), "unchanged");
  assert.deepEqual(await scheduleState(s), before);
  await assert.rejects(respond(s, s.others[1], proposed.proposalId, "accept"), refused("permission-denied", "not_promise_party"));

  const declined = await respond(s, s.a, proposed.proposalId, "decline");
  assert.equal(declined.status, "declined");
  assert.deepEqual(await scheduleState(s), before);

  const again = await propose(s, s.a, next);
  assert.equal((await respond(s, s.b, again.proposalId, "accept")).status, "accepted");
  const after = await scheduleState(s);
  const lock = after.lock as Record<string, unknown>;
  assert.equal(lock.promiseId, s.promiseId);
  assert.equal(lock.meetupStartAtMs, next);
  assert.equal(lock.version, Number((before.lock as Record<string, unknown>).version) + 1);
  assert.deepEqual(after.activeSchedule, { promiseId: s.promiseId, meetupStartAtMs: next, pendingPromiseId: null });
  assert.equal(after.attendanceDueAtMs, seasonAttendanceDueAtMs(next));
  assert.equal((after.promise as Record<string, unknown>).dateTime, next);
  assert.equal((after.card as Record<string, unknown>).dateTime, next);
  assert.equal((after.mirror as Record<string, unknown>).dateTime, next);
  assert.equal(after.seasonPhase, "matched");
  // the trigger for the acceptance's write finds everything in line
  assert.equal(await reconcileSeasonScheduleLock(db, s.roomId, s.promiseId), "unchanged");
  assert.deepEqual(await scheduleState(s), after);
  // the lock was observed by the server before the new start: a no-show report can rely on it
  const observedAt = ((await lockOf(s))?.observedAt as Timestamp).toMillis();
  assert.ok(observedAt < next);
});

test("P13 [season room] a meeting that is cancelled, completed or past its attendance deadline accepts no proposal", async () => {
  for (const patch of [
    { seasonPhase: "cancelled" },
    { seasonPhase: "completed" },
    { status: "cancelled" },
    { attendance: { closedAt: Timestamp.now(), scheduleStartAtMs: 1 } },
  ]) {
    const s = await seedSeason();
    await db.collection("eventThreeVsThreeMatches").doc(s.matchId!).update(patch);
    await assert.rejects(propose(s, s.a, s.start + DAY), refused("failed-precondition", "schedule_locked"));
  }
});

// ---------------------------------------------------------------------------
// The deployed callables (factories as index.ts wires them, `.run()`).
// ---------------------------------------------------------------------------
test("P14 [callables] request validation and delegation: propose, then respond, through the exported factories", async () => {
  const resolve = async (request: { auth?: { uid?: string } }) => userOf(String(request.auth?.uid ?? ""));
  type Runner = { run: (request: unknown) => Promise<unknown> };
  const proposeFn = createProposePromiseScheduleChangeFunction(db, resolve as never) as unknown as Runner;
  const respondFn = createRespondPromiseScheduleChangeFunction(db, resolve as never) as unknown as Runner;
  const call = (fn: Runner, uid: string, data: unknown) => fn.run({ data, auth: { uid, token: {} }, rawRequest: {} });
  const s = await seedDirect();
  const before = await scheduleState(s);
  const next = s.start + DAY;
  const valid = { roomId: s.roomId, promiseId: s.promiseId, clientRequestId: fresh("key"), dateTimeMs: next, place: "new place", placeCategory: "bar" };

  for (const bad of [
    null,
    "text",
    { ...valid, roomId: "a/b" },
    { ...valid, promiseId: "" },
    { ...valid, clientRequestId: "short" },
    { ...valid, clientRequestId: undefined },
    { ...valid, dateTimeMs: "tomorrow" },
    { ...valid, place: "" },
  ]) {
    await assert.rejects(call(proposeFn, s.a, bad), refused("invalid-argument", "schedule_change_args_invalid"));
  }
  assert.deepEqual(await scheduleState(s), before);
  assert.equal((await promiseRefOf(s).get()).get("scheduleChange"), undefined);

  const proposed = (await call(proposeFn, s.a, { ...valid, proposedBy: s.b, requestedBy: s.b, status: "accepted", expiresAtMs: 1 })) as ScheduleChangeView;
  assert.equal(proposed.status, "pending");
  assert.equal(proposed.proposedBy, s.a, "who proposes is the signed-in caller, never a request field");
  assert.ok((proposed.expiresAtMs ?? 0) > Date.now());
  assert.deepEqual(await scheduleState(s), before);

  for (const bad of [
    { roomId: s.roomId, promiseId: s.promiseId, proposalId: proposed.proposalId, action: "approve" },
    { roomId: s.roomId, promiseId: s.promiseId, proposalId: proposed.proposalId },
    { roomId: s.roomId, promiseId: s.promiseId, proposalId: "a/b", action: "accept" },
    { roomId: "", promiseId: s.promiseId, proposalId: proposed.proposalId, action: "accept" },
  ]) {
    await assert.rejects(call(respondFn, s.b, bad), refused("invalid-argument", "schedule_change_args_invalid"));
  }
  const accepted = (await call(respondFn, s.b, { roomId: s.roomId, promiseId: s.promiseId, proposalId: proposed.proposalId, action: "accept" })) as ScheduleChangeView;
  assert.equal(accepted.status, "accepted");
  assert.equal(((await promiseRefOf(s).get()).get("dateTime") as Timestamp).toMillis(), next);
  assert.equal((await promiseRefOf(s).get()).get("place"), "new place");
});
