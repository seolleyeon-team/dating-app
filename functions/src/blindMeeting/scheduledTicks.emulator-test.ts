/**
 * RES-08 — bounded, isolated blind-meeting ticks (Firestore Emulator,
 * synthetic volume).
 *
 * What is driven: the real tick bodies (the onSchedule handlers through
 * `.run`, and runBlindMeetingLifecycleTick / runBlindMeetingMatchingTick with
 * test caps), the real settlement, the real matcher.
 *
 * The tests that use only `.run` and settleCancellation also run against a
 * build from before the change (they print the measured reads / writes /
 * duration, and the two that assert the defect fail there).
 *
 * The suite wipes blindMeetings / applications / tick state between tests and
 * reads whole collections: it needs an emulator session of its own.
 *
 * Run (repo root, JDK 21):
 *   npx tsc -p functions --outDir functions/.p02-lib
 *   firebase emulators:exec --only firestore --project demo-blind-ticks \
 *     "node --test functions/.p02-lib/blindMeeting/scheduledTicks.emulator-test.js"
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { firestore, tagGenerator, dnaPayload } from "./testing/emulatorFixtures";
import {
  Firestore,
  Query,
  Timestamp,
  Transaction,
  WriteBatch,
  type DocumentData,
} from "firebase-admin/firestore";

import { settleCancellation } from "./orchestrator";
import * as orchestrator from "./orchestrator";
import * as scheduled from "./scheduled";

// Loaded dynamically so the file still loads against a build without them.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const tickRuntime = (() => { try { return require("./tickRuntime"); } catch { return null; } })();

const tagOf = tagGenerator("tk");
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

// ---------------------------------------------------------------------------
// Read / write counters (documents returned by reads, write operations queued)
// ---------------------------------------------------------------------------
const counters = { reads: 0, writes: 0 };
type AnyFn = (...args: unknown[]) => unknown;
function wrap(proto: object, name: string, after: (result: unknown, args: unknown[]) => void, sync = false): void {
  const target = proto as Record<string, AnyFn>;
  const original = target[name];
  target[name] = function (this: unknown, ...args: unknown[]) {
    const result = original.apply(this, args);
    if (sync) {
      after(result, args);
      return result;
    }
    return (result as Promise<unknown>).then((value) => {
      after(value, args);
      return value;
    });
  };
}
const sizeOf = (value: unknown): number => {
  if (Array.isArray(value)) return value.length;
  const size = (value as { size?: number } | null)?.size;
  return typeof size === "number" ? Math.max(1, size) : 1;
};
// DocumentReference.get goes through Firestore.getAll; queries through Query.get.
wrap(Query.prototype, "get", (snap) => { counters.reads += sizeOf(snap); });
wrap(Firestore.prototype, "getAll", (snaps) => { counters.reads += sizeOf(snaps); });
wrap(Transaction.prototype, "get", (snap) => { counters.reads += sizeOf(snap); });
wrap(Transaction.prototype, "getAll", (snaps) => { counters.reads += sizeOf(snaps); });
for (const op of ["set", "update", "create", "delete"]) {
  wrap(WriteBatch.prototype, op, () => { counters.writes += 1; }, true);
}

async function measured<T>(label: string, run: () => Promise<T>): Promise<{ result: T; reads: number; writes: number; ms: number }> {
  const before = { ...counters };
  const startedAt = Date.now();
  const result = await run();
  const metrics = { reads: counters.reads - before.reads, writes: counters.writes - before.writes, ms: Date.now() - startedAt };
  console.log(`[RES-08 metrics] ${label}: reads=${metrics.reads} writes=${metrics.writes} durationMs=${metrics.ms}`);
  return { result, ...metrics };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
async function wipe(): Promise<void> {
  const db = firestore();
  for (const name of [
    "blindMeetings", "blindMeetingApplications", "blindMeetingTickState", "blindMeetingStats",
    "blindMeetingParties", "blindMeetingPartyMatching",
  ]) {
    await db.recursiveDelete(db.collection(name));
  }
}

beforeEach(async () => {
  await wipe();
});

async function commitAll(writes: Array<{ path: string; data: DocumentData }>): Promise<void> {
  const db = firestore();
  for (let i = 0; i < writes.length; i += 400) {
    const batch = db.batch();
    for (const write of writes.slice(i, i + 400)) batch.set(db.doc(write.path), write.data);
    await batch.commit();
  }
}

type SeatSeed = { status: string; checkedIn: boolean };

/** A synthetic meeting with six seats; returns the member ids. */
function meetingWrites(
  meetingId: string,
  options: { status: string; startAtMs?: number; completedAtMs?: number; seats: SeatSeed[]; extra?: DocumentData }
): { writes: Array<{ path: string; data: DocumentData }>; memberIds: string[] } {
  const memberIds = options.seats.map((_, i) => `${meetingId}_u${i}`);
  const writes: Array<{ path: string; data: DocumentData }> = [];
  writes.push({
    path: `blindMeetings/${meetingId}`,
    data: {
      meetingId,
      status: options.status,
      serverStatus: options.status,
      slotId: "",
      participantIds: memberIds,
      teamAUserIds: memberIds.slice(0, 3),
      teamBUserIds: memberIds.slice(3),
      groupChatId: `blind_${meetingId}`,
      isAlcoholFree: false,
      ...(options.startAtMs != null ? { scheduledStartAt: Timestamp.fromMillis(options.startAtMs) } : {}),
      ...(options.completedAtMs != null ? { completedAt: Timestamp.fromMillis(options.completedAtMs) } : {}),
      ...(options.extra ?? {}),
    },
  });
  writes.push({ path: `chat_rooms/blind_${meetingId}`, data: { meetingId, participantIds: memberIds, type: "blind_meeting_group" } });
  options.seats.forEach((seat, i) => {
    const uid = memberIds[i];
    writes.push({
      path: `blindMeetings/${meetingId}/participants/${uid}`,
      data: {
        userId: uid,
        team: i < 3 ? "teamA" : "teamB",
        gender: i < 3 ? "male" : "female",
        status: seat.status,
        serverStatus: seat.status,
        ...(seat.checkedIn ? { checkInStatus: "completed" } : {}),
      },
    });
    if (seat.status === "confirmed") {
      writes.push({
        path: `blindMeetingApplications/${uid}`,
        data: { userId: uid, open: false, status: "confirmed", serverStatus: "confirmed", stage: "matched", meetingId, requestedDateKeys: [] },
      });
    }
  });
  return { writes, memberIds };
}

const ARRIVED: SeatSeed = { status: "confirmed", checkedIn: true };
const ABSENT: SeatSeed = { status: "confirmed", checkedIn: false };
const SETTLED_NO_SHOW: SeatSeed = { status: "no_show", checkedIn: false };

const participantOf = async (meetingId: string, uid: string) =>
  (await firestore().doc(`blindMeetings/${meetingId}/participants/${uid}`).get()).data() ?? {};
const statsOf = async (uid: string) => (await firestore().doc(`blindMeetingStats/${uid}`).get()).data() ?? {};
const noShowRecords = async (uid: string) =>
  (await firestore().collection(`blindMeetingStats/${uid}/noShows`).get()).size;

const runLifecycleHandler = () =>
  (scheduled.blindMeetingLifecycleTick as unknown as { run: (event: unknown) => Promise<void> }).run({});
const runMatchingHandler = () =>
  (scheduled.blindMeetingMatchingTick as unknown as { run: (event: unknown) => Promise<void> }).run({});

type TickOptions = Record<string, unknown>;
const lifecycleTick = (options: TickOptions = {}) =>
  (scheduled as unknown as { runBlindMeetingLifecycleTick: (o: TickOptions) => Promise<{ ran: string[]; deferred: string[] }> })
    .runBlindMeetingLifecycleTick(options);
const matchingTick = (options: TickOptions = {}) =>
  (scheduled as unknown as { runBlindMeetingMatchingTick: (o: TickOptions) => Promise<{ ran: string[]; deferred: string[] }> })
    .runBlindMeetingMatchingTick(options);

// ---------------------------------------------------------------------------
// settleCancellation: exactly once
// ---------------------------------------------------------------------------
test("settleCancellation for the same no-show, twice in a row and twice at once: the no-show is counted once", async () => {
  const tag = tagOf();
  const sequential = meetingWrites(`${tag}_seq`, { status: "checkin_open", startAtMs: Date.now() - 3 * HOUR, seats: [ABSENT, ARRIVED, ARRIVED, ARRIVED, ARRIVED, ARRIVED] });
  const concurrent = meetingWrites(`${tag}_con`, { status: "checkin_open", startAtMs: Date.now() - 3 * HOUR, seats: [ABSENT, ARRIVED, ARRIVED, ARRIVED, ARRIVED, ARRIVED] });
  await commitAll([...sequential.writes, ...concurrent.writes]);
  const settle = (meetingId: string, userId: string) =>
    settleCancellation({ meetingId, userId, replacementFound: false, emergency: false, isNoShowWithoutContact: true });

  await settle(`${tag}_seq`, sequential.memberIds[0]);
  await settle(`${tag}_seq`, sequential.memberIds[0]);
  // Two overlapping lifecycle runs that both read the seat as `confirmed`.
  await Promise.allSettled([settle(`${tag}_con`, concurrent.memberIds[0]), settle(`${tag}_con`, concurrent.memberIds[0])]);

  for (const [meetingId, uid] of [[`${tag}_seq`, sequential.memberIds[0]], [`${tag}_con`, concurrent.memberIds[0]]]) {
    assert.equal((await statsOf(uid)).noShowCount, 1, `${meetingId}: counted exactly once`);
    // D-G (owner decision 2026-12-22): this asserted one
    // blindMeetingStats/{uid}/noShows record — the input of the automatic
    // no-show sanction. Neither exists any more; its absence is asserted.
    assert.equal(await noShowRecords(uid), 0);
    assert.equal((await firestore().doc(`blindMeetingRestrictions/${uid}`).get()).exists, false, "no automatic restriction");
    const seat = await participantOf(meetingId, uid);
    assert.equal(seat.serverStatus, "no_show");
    assert.equal(seat.settlementStatsCounter, "noShowCount");
    assert.equal("settlementPending" in seat, false, "the settlement is recorded as complete");
    const app = (await firestore().doc(`blindMeetingApplications/${uid}`).get()).data() ?? {};
    assert.deepEqual([app.serverStatus, app.meetingId, app.open], ["no_show", null, false]);
  }
});

// ---------------------------------------------------------------------------
// The paging primitive
// ---------------------------------------------------------------------------
test("runPagedStep: a capped or budget-cut run resumes after the last handled document without skipping; a failing document does not stop the others and is retried", async () => {
  assert.ok(tickRuntime, "tickRuntime module");
  const { TickCheckpoints, runPagedStep, UNLIMITED_TICK_BUDGET } = tickRuntime;
  const db = firestore();
  const name = `blind2TickProbe_${tagOf()}`;
  const ids = Array.from({ length: 25 }, (_, i) => `d${String(i).padStart(2, "0")}`);
  await commitAll(ids.map((id) => ({ path: `${name}/${id}`, data: { group: "a" } })));
  const query = db.collection(name).where("group", "==", "a");

  const seen: string[] = [];
  let failOnce = true;
  const handle = async (doc: { id: string }) => {
    if (doc.id === "d03" && failOnce) {
      failOnce = false;
      throw new Error("injected");
    }
    seen.push(doc.id);
  };
  const pass = async (budget: unknown = UNLIMITED_TICK_BUDGET) => {
    // A new TickCheckpoints per run: the cursor has to survive in Firestore.
    const checkpoints = await TickCheckpoints.load(db, name);
    const result = await runPagedStep({ step: "probe", query, pageSize: 4, maxDocs: 10, concurrency: 2, budget, checkpoints, handle });
    await checkpoints.save();
    return result;
  };

  const first = await pass();
  assert.deepEqual([first.handled, first.failed, first.stoppedBy], [10, 1, "cap"]);
  assert.deepEqual(seen, ids.slice(0, 10).filter((id) => id !== "d03"), "the documents behind the failing one were handled");
  assert.equal((await db.collection("blindMeetingTickState").doc(name).get()).data()?.cursors?.probe?.id, "d09");

  // Cut by the budget after one more chunk of two.
  let checks = 0;
  const second = await pass({ exhausted: () => ++checks > 2, remainingMs: () => 0 });
  assert.deepEqual([second.handled, second.stoppedBy], [2, "budget"]);
  const third = await pass();
  assert.deepEqual([third.handled, third.stoppedBy], [10, "cap"]);
  const fourth = await pass();
  assert.deepEqual([fourth.handled, fourth.stoppedBy], [3, "end"]);
  assert.deepEqual([...seen].sort(), ids.filter((id) => id !== "d03"), "every document exactly once, none skipped");
  assert.equal((await db.collection("blindMeetingTickState").doc(name).get()).data()?.cursors?.probe, undefined, "the cursor is cleared at the end");

  // The next pass starts over and meets the failed document again.
  const fifth = await pass();
  assert.deepEqual([fifth.handled, fifth.failed], [10, 0]);
  assert.equal(seen.filter((id) => id === "d03").length, 1, "the failed document was retried");
});

// ---------------------------------------------------------------------------
// Lifecycle tick at volume
// ---------------------------------------------------------------------------
async function seedLifecycleVolume(tag: string): Promise<{ stuck: string[]; due: Array<{ meetingId: string; absent: string }>; completed: string[] }> {
  const now = Date.now();
  const writes: Array<{ path: string; data: DocumentData }> = [];
  const stuck: string[] = [];
  const due: Array<{ meetingId: string; absent: string }> = [];
  const completed: string[] = [];
  // Check-ins that never completed, ten days old: nothing left to do for them.
  for (let i = 0; i < 30; i++) {
    const id = `${tag}_stuck${String(i).padStart(2, "0")}`;
    stuck.push(id);
    writes.push(...meetingWrites(id, { status: i % 2 === 0 ? "checkin_open" : "in_progress", startAtMs: now - 10 * DAY, seats: [SETTLED_NO_SHOW, ARRIVED, ARRIVED, ARRIVED, ARRIVED, ARRIVED] }).writes);
  }
  // Started three hours ago with one member who never stamped in.
  for (let i = 0; i < 12; i++) {
    const id = `${tag}_due${String(i).padStart(2, "0")}`;
    const seeded = meetingWrites(id, { status: "checkin_open", startAtMs: now - 3 * HOUR, seats: [ABSENT, ARRIVED, ARRIVED, ARRIVED, ARRIVED, ARRIVED] });
    due.push({ meetingId: id, absent: seeded.memberIds[0] });
    writes.push(...seeded.writes);
  }
  // Finished an hour ago: the follow-up opens.
  for (let i = 0; i < 8; i++) {
    const id = `${tag}_done${String(i).padStart(2, "0")}`;
    completed.push(id);
    writes.push(...meetingWrites(id, { status: "completed", startAtMs: now - 5 * HOUR, completedAtMs: now - HOUR, seats: [ARRIVED, ARRIVED, ARRIVED, ARRIVED, ARRIVED, ARRIVED] }).writes);
  }
  // Read-only rooms three days after the meeting: nothing to do until day seven.
  for (let i = 0; i < 6; i++) {
    writes.push(...meetingWrites(`${tag}_ro${String(i).padStart(2, "0")}`, { status: "read_only", startAtMs: now - 3 * DAY - 4 * HOUR, completedAtMs: now - 3 * DAY, seats: [ARRIVED, ARRIVED, ARRIVED, ARRIVED, ARRIVED, ARRIVED] }).writes);
  }
  await commitAll(writes);
  return { stuck, due, completed };
}

test("lifecycle tick over 56 meetings (measured): every due no-show is settled once and every follow-up opens; the steady-state run no longer re-reads the stuck meetings", async () => {
  const tag = tagOf();
  const { due, completed } = await seedLifecycleVolume(tag);

  const first = await measured("lifecycle tick, first run, 56 meetings", runLifecycleHandler);
  for (const { meetingId, absent } of due) {
    assert.equal((await participantOf(meetingId, absent)).serverStatus, "no_show", meetingId);
    assert.equal((await statsOf(absent)).noShowCount, 1, `${meetingId}: counted once`);
  }
  for (const meetingId of completed) {
    assert.equal((await firestore().doc(`blindMeetings/${meetingId}`).get()).data()?.serverStatus, "followup_open", meetingId);
  }

  const second = await measured("lifecycle tick, steady-state run, 56 meetings", runLifecycleHandler);
  const third = await measured("lifecycle tick, two runs at once", () => Promise.all([runLifecycleHandler(), runLifecycleHandler()]));
  assert.ok(first.ms >= 0 && third.ms >= 0);
  for (const { absent } of due) assert.equal((await statsOf(absent)).noShowCount, 1, "overlapping runs do not count a no-show again");
  // 30 stuck meetings x (document + six participants), read by two steps,
  // is what the old shape paid on every run (420 reads on top of the rest);
  // the bounded one does not.
  //
  // D-G (owner decision 2026-12-22): the bound was 220 while the twelve due
  // meetings stayed `checkin_open` for ever. They are now started with the
  // members who came (`in_progress`), so the existing check-out reminder
  // step reads them like any started meeting (12 x (document + six
  // participants) more per run; measured 306). The bound follows that; what
  // it guards — no step reads the stuck meetings — is also asserted directly
  // in the next test (`touched`).
  assert.ok(second.reads < 340, `steady-state reads ${second.reads} (the stuck meetings are outside every step's window)`);
  for (const { meetingId } of due) {
    assert.equal((await firestore().doc(`blindMeetings/${meetingId}`).get()).data()?.serverStatus, "in_progress", `${meetingId}: not left in checkin_open`);
  }
  assert.ok(second.writes <= 2, `steady-state writes ${second.writes} (no rewrite of settled or read-only meetings)`);
});

test("lifecycle tick: the stuck meetings are handled by no step; a meeting that fails is isolated and settled on the next run; caps resume without skipping", async () => {
  const tag = tagOf();
  const { stuck, due } = await seedLifecycleVolume(tag);
  const stuckIds = new Set(stuck);

  // Run 1: one meeting's no-show step fails.
  const failing = due[4].meetingId;
  const touched: Array<[string, string]> = [];
  const report = await lifecycleTick({
    beforeMeeting: (step: string, meetingId: string) => {
      touched.push([step, meetingId]);
      if (step === "noShow" && meetingId === failing) throw new Error("injected failure");
    },
  });
  assert.deepEqual(report.deferred, []);
  assert.deepEqual(touched.filter(([, meetingId]) => stuckIds.has(meetingId)), [], "a ten-day-old stuck meeting is not read by any step");
  for (const { meetingId, absent } of due) {
    const seat = await participantOf(meetingId, absent);
    assert.equal(seat.serverStatus, meetingId === failing ? "confirmed" : "no_show", meetingId);
  }
  // Run 2: the failed meeting is retried, the others are not settled again.
  await lifecycleTick();
  for (const { meetingId, absent } of due) {
    assert.equal((await participantOf(meetingId, absent)).serverStatus, "no_show", meetingId);
    assert.equal((await statsOf(absent)).noShowCount, 1);
  }

  // A settlement that died half-way (seat already no_show, marker still open) is finished by the tick.
  const half = due[7];
  await firestore().doc(`blindMeetings/${half.meetingId}/participants/${half.absent}`).set(
    { settlementPending: "no_show", settlementStatsCounter: null },
    { merge: true }
  );
  await firestore().doc(`blindMeetingStats/${half.absent}`).set({ noShowCount: 0 });
  await lifecycleTick();
  assert.equal((await statsOf(half.absent)).noShowCount, 1, "the interrupted settlement is completed, once");
  assert.equal("settlementPending" in (await participantOf(half.meetingId, half.absent)), false);
});

test("lifecycle tick with a cap of five meetings per step: three runs settle all twelve, in order, none skipped; a budget-cut run defers its steps and the next run starts with them", async () => {
  const tag = tagOf();
  const { due } = await seedLifecycleVolume(tag);
  const settledCount = async () => {
    let count = 0;
    for (const { meetingId, absent } of due) {
      if ((await participantOf(meetingId, absent)).serverStatus === "no_show") count += 1;
    }
    return count;
  };

  await lifecycleTick({ maxMeetingsPerStep: 5, pageSize: 3 });
  assert.equal(await settledCount(), 5);
  const state = (await firestore().doc("blindMeetingTickState/lifecycle").get()).data() ?? {};
  assert.equal(state.cursors?.["noShow:checkin_open"]?.id, due[4].meetingId, "the cursor is the last meeting handled");
  await lifecycleTick({ maxMeetingsPerStep: 5, pageSize: 3 });
  assert.equal(await settledCount(), 10);
  await lifecycleTick({ maxMeetingsPerStep: 5, pageSize: 3 });
  assert.equal(await settledCount(), 12);
  for (const { absent } of due) assert.equal((await statsOf(absent)).noShowCount, 1);

  // Budget spent before the fourth step: the rest is deferred, not dropped.
  let checks = 0;
  const cut = await lifecycleTick({ budget: { exhausted: () => ++checks > 3, remainingMs: () => 0 } });
  assert.ok(cut.deferred.length > 0 && cut.ran.length > 0);
  assert.equal(
    (await firestore().doc("blindMeetingTickState/lifecycle").get()).data()?.cursors?.["tick:resumeStep"]?.id,
    cut.deferred[0]
  );
  const resumed = await lifecycleTick();
  assert.equal(resumed.ran[0], cut.deferred[0], "the next run starts with the first deferred step");
  assert.deepEqual(resumed.deferred, []);
});

// ---------------------------------------------------------------------------
// Matching tick at volume
// ---------------------------------------------------------------------------
function kstDateKey(offsetDays: number): string {
  const kst = new Date(Date.now() + 9 * HOUR + offsetDays * DAY);
  return `${kst.getUTCFullYear()}-${String(kst.getUTCMonth() + 1).padStart(2, "0")}-${String(kst.getUTCDate()).padStart(2, "0")}`;
}

/** `perDate` applicants (half male, half female) waiting on each date. */
async function seedApplicants(tag: string, dateKeys: string[], perDate: number): Promise<string[]> {
  const writes: Array<{ path: string; data: DocumentData }> = [];
  const ids: string[] = [];
  dateKeys.forEach((dateKey, d) => {
    for (let i = 0; i < perDate; i++) {
      const uid = `${tag}_d${d}_${i % 2 === 0 ? "m" : "f"}${String(i).padStart(3, "0")}`;
      ids.push(uid);
      writes.push({
        path: `users/${uid}`,
        data: {
          status: "active", isActive: true, isStudentVerified: true, adultVerified: true, realNameVerified: true,
          isWithdrawn: false, loginDisabled: false, nickname: uid, heartBalance: 0,
          onboarding: { gender: i % 2 === 0 ? "male" : "female", campusLifeZones: ["sinchon"], lifestyle: { drinking: "sometimes", smoking: "nonSmoker" } },
        },
      });
      writes.push({ path: `blindMeetingDna/${uid}`, data: dnaPayload(uid, [dateKey]) });
      writes.push({
        path: `blindMeetingApplications/${uid}`,
        data: { userId: uid, open: true, status: "applied", serverStatus: "applied", stage: "searchingCandidates", requestedDateKeys: [dateKey], meetingId: null, appliedAt: new Date(Date.now() - (perDate - i) * 1000) },
      });
    }
  });
  await commitAll(writes);
  return ids;
}

async function assertMeetingsSound(applicantIds: string[]): Promise<{ meetings: number; byDate: Map<string, number> }> {
  const snap = await firestore().collection("blindMeetings").get();
  const seated = new Map<string, string>();
  const byDate = new Map<string, number>();
  for (const doc of snap.docs) {
    const data = doc.data();
    const ids = data.participantIds as string[];
    assert.equal(new Set(ids).size, 6, `${doc.id}: six distinct members`);
    assert.equal(ids.filter((id) => /_d\d+_m\d{3}$/.test(id)).length, 3, `${doc.id}: three men and three women`);
    for (const id of ids) {
      assert.equal(seated.has(id), false, `${id} is in two meetings (${seated.get(id)} and ${doc.id})`);
      seated.set(id, doc.id);
    }
    const dateKey = String(data.matchedDateKey ?? "");
    byDate.set(dateKey, (byDate.get(dateKey) ?? 0) + 1);
  }
  const apps = await firestore().getAll(...applicantIds.map((id) => firestore().doc(`blindMeetingApplications/${id}`)));
  for (const app of apps) {
    const meetingId = seated.get(app.id);
    if (meetingId) assert.deepEqual([app.data()?.open, app.data()?.meetingId], [false, meetingId], `${app.id}: claimed by its meeting`);
    else assert.deepEqual([app.data()?.open, app.data()?.meetingId], [true, null], `${app.id}: still waiting`);
  }
  return { meetings: snap.size, byDate };
}

test("matching tick over 240 waiting applications on eight dates (measured), two ticks at once: dozens of meetings, nobody seated twice", async () => {
  const tag = tagOf();
  const dateKeys = [3, 4, 5, 6, 7, 8, 9, 10].map(kstDateKey);
  const applicants = await seedApplicants(tag, dateKeys, 30);

  await measured("matching tick, two concurrent runs, 240 applications / 8 dates", () =>
    Promise.all([runMatchingHandler(), runMatchingHandler()])
  );
  const afterFirst = await assertMeetingsSound(applicants);
  assert.ok(afterFirst.meetings >= 8, `meetings were created under contention (${afterFirst.meetings})`);
  const second = await measured("matching tick, next run", runMatchingHandler);
  assert.ok(second.ms >= 0);
  await runMatchingHandler();
  const afterSecond = await assertMeetingsSound(applicants);
  console.log(`[RES-08 metrics] meetings after the concurrent run: ${afterFirst.meetings}, after two more runs: ${afterSecond.meetings}`);
  assert.ok(afterSecond.meetings >= 24, `dozens of meetings were created (${afterSecond.meetings})`);
  for (const dateKey of dateKeys) assert.ok((afterSecond.byDate.get(dateKey) ?? 0) >= 3, `${dateKey}: matched`);
});

test("matching run cut by its budget resumes with the next date; a date with more applicants than the pool cap is worked through over runs", async () => {
  assert.ok(tickRuntime, "tickRuntime module");
  const { TickCheckpoints } = tickRuntime;
  const { runMatchingForAllDates, matchingWindowDateKeys } = orchestrator as unknown as {
    runMatchingForAllDates: (o: Record<string, unknown>) => Promise<string[]>;
    matchingWindowDateKeys: (nowMs: number) => string[];
  };
  const tag = tagOf();
  const window = matchingWindowDateKeys(Date.now());
  const dateKeys = [window[4], window[5], window[6], window[7]];
  const applicants = await seedApplicants(tag, dateKeys, 12);
  const db = firestore();

  // The budget is asked once per date: stop after the second seeded date.
  let asked = 0;
  const cutAfter = window.indexOf(dateKeys[1]) + 1;
  const checkpoints1 = await TickCheckpoints.load(db, `matchingProbe_${tag}`);
  await runMatchingForAllDates({ budget: { exhausted: () => ++asked > cutAfter, remainingMs: () => 0 }, checkpoints: checkpoints1 });
  await checkpoints1.save();
  let state = await assertMeetingsSound(applicants);
  assert.deepEqual([...state.byDate.keys()].sort(), dateKeys.slice(0, 2), "only the dates before the cut were matched");
  assert.equal((await db.doc(`blindMeetingTickState/matchingProbe_${tag}`).get()).data()?.cursors?.["matching:date"]?.id, dateKeys[1]);

  // The next run starts after the checkpoint: it is asked only for the later dates.
  const visited: number[] = [];
  let calls = 0;
  const checkpoints2 = await TickCheckpoints.load(db, `matchingProbe_${tag}`);
  await runMatchingForAllDates({ budget: { exhausted: () => { visited.push(++calls); return false; }, remainingMs: () => 1 }, checkpoints: checkpoints2 });
  await checkpoints2.save();
  assert.equal(visited.length, window.length - cutAfter, "resumed right after the last finished date");
  state = await assertMeetingsSound(applicants);
  assert.deepEqual([...state.byDate.keys()].sort(), dateKeys, "the remaining dates were matched, none skipped");
  assert.equal((await db.doc(`blindMeetingTickState/matchingProbe_${tag}`).get()).data()?.cursors?.["matching:date"], undefined);

  // Pool cap: 36 more applicants on one date, pools of 12.
  await wipe();
  const crowded = await seedApplicants(`${tag}c`, [window[9]], 36);
  const checkpoints3 = await TickCheckpoints.load(db, `matchingCap_${tag}`);
  for (let run = 0; run < 8; run++) {
    await runMatchingForAllDates({ checkpoints: checkpoints3, maxApplicationsPerDate: 12 });
  }
  const capped = await assertMeetingsSound(crowded);
  assert.ok(capped.meetings >= 4, `the pool window moved over the whole date (${capped.meetings} meetings)`);
  const seatedIds = new Set((await db.collection("blindMeetings").get()).docs.flatMap((doc) => doc.data().participantIds as string[]));
  const sorted = [...crowded].sort();
  assert.ok(sorted.slice(24).some((id) => seatedIds.has(id)), "applicants beyond the first pool were reached");

  // The whole matching tick over the same data: nothing left deferred.
  const report = await matchingTick();
  // (FND-ZONE-10 added the step that closes applications of applicants whose
  // account is gone; it runs before the matcher.)
  assert.deepEqual([report.ran, report.deferred], [["withdrawnApplicants", "matching"], []]);
  await assertMeetingsSound(crowded);
});
