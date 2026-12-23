/**
 * FND-BLINDX-2 regression (T11) — the replacement fill transaction and the
 * replacement-timeout cancel transaction read documents BY ID only. A query
 * inside either one takes a range lock on the seat collection; concurrent
 * fills / seat releases then exhaust their retries (the defect fixed in
 * 852affd0, where both transactions ran
 * `tx.get(seats.where("replacementSearchActive", "==", true))`).
 *
 * The test instruments `Transaction.get` and fails on any read that is not a
 * document reference while the fill / the cancel runs — alone, concurrently
 * and repeated — and checks that the outcome is still exactly one fill / one
 * cancel with one refund.
 *
 * No lifecycle tick is run: the suite may share an emulator session.
 *
 *   bash .tmp/lead-tools/bin/emu.sh firestore demo-meeta \
 *     "node --test functions/.audit-lib-meeta/blindMeeting/fillCancelTransactionReads.emulator-test.js"
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { DocumentReference, Timestamp, Transaction } from "firebase-admin/firestore";

import {
  dateKeyInWindow,
  firestore,
  heartBalanceOf,
  isolate,
  matchMeeting,
  meetingData,
  participantData,
  recordPaidSeat,
  refundsOf,
  seedApplicant,
  tagGenerator,
  vacateSeat,
} from "./testing/emulatorFixtures";
import {
  cancelReplacementFailedMeeting,
  fillBlindMeetingVacancies,
  processBlindMeetingReplacementSearches,
} from "./automaticReplacement";

const tagOf = tagGenerator("txr");

/** Every non-document read made through a transaction while `recording`. */
const queryReads: string[] = [];
let documentReads = 0;
let recording = false;
const originalGet = Transaction.prototype.get as (this: Transaction, ...args: unknown[]) => Promise<unknown>;
const originalGetAll = Transaction.prototype.getAll as (this: Transaction, ...args: unknown[]) => Promise<unknown>;
(Transaction.prototype as unknown as { get: unknown }).get = function (this: Transaction, target: unknown, ...rest: unknown[]) {
  if (recording) {
    if (target instanceof DocumentReference) documentReads += 1;
    else queryReads.push((target as { constructor?: { name?: string } })?.constructor?.name ?? typeof target);
  }
  return originalGet.call(this, target, ...rest);
};
(Transaction.prototype as unknown as { getAll: unknown }).getAll = function (this: Transaction, ...refs: unknown[]) {
  if (recording) documentReads += refs.filter((ref) => ref instanceof DocumentReference).length;
  return originalGetAll.call(this, ...refs);
};

async function recorded<T>(run: () => Promise<T>): Promise<T> {
  queryReads.length = 0;
  documentReads = 0;
  recording = true;
  try {
    return await run();
  } finally {
    recording = false;
  }
}

beforeEach(async () => {
  await isolate();
});

afterEach(() => {
  recording = false;
});

test("the instrument sees a query read inside a transaction (control)", async () => {
  const db = firestore();
  await recorded(() =>
    db.runTransaction(async (tx) => {
      await tx.get(db.collection("blindMeetings").where("replacementSearchActive", "==", true).limit(1));
      await tx.get(db.collection("blindMeetings").doc("txr_control"));
    })
  );
  assert.equal(queryReads.length, 1, "a query read is counted");
  assert.equal(documentReads, 1, "a document read is not");
});

test("fill: no query inside the transaction — alone, three at once and repeated; exactly one newcomer is seated", async () => {
  const dateKey = dateKeyInWindow(4);
  const { meetingId, males, females } = await matchMeeting(tagOf(), dateKey);
  const leaver = males[1];
  await vacateSeat({ meetingId, userId: leaver });
  assert.equal((await meetingData(meetingId)).replacementSearchActive, true, "nobody to fill the seat yet");
  const candidates = [1, 2].map((i) => `${tagOf()}_cand${i}`);
  for (const uid of candidates) await seedApplicant(uid, "male", [dateKey]);

  const filled = await recorded(async () => {
    const results = await Promise.allSettled([
      fillBlindMeetingVacancies(meetingId),
      fillBlindMeetingVacancies(meetingId),
      fillBlindMeetingVacancies(meetingId),
    ]);
    const later = await fillBlindMeetingVacancies(meetingId);
    return results.reduce((sum, entry) => sum + (entry.status === "fulfilled" ? entry.value : 0), 0) + later;
  });

  assert.deepEqual(queryReads, [], "no query was read through a transaction");
  assert.ok(documentReads > 0, "the fill transaction ran and read its documents by id");
  assert.equal(filled, 1, "exactly one seat was filled, by exactly one of the runs");
  const meeting = await meetingData(meetingId);
  assert.equal(meeting.replacementSearchActive, false);
  const roster = meeting.participantIds as string[];
  assert.equal(roster.length, 6);
  assert.equal(roster.includes(leaver), false);
  assert.equal(roster.filter((uid) => candidates.includes(uid)).length, 1, "one of the two candidates, not both");
  for (const uid of [...males, ...females].filter((id) => id !== leaver)) assert.ok(roster.includes(uid));
});

test("timeout cancel: no query inside the transaction — two processors at once, the cancel called directly and repeated; one cancel, one refund each", async () => {
  const dateKey = dateKeyInWindow(5);
  const { meetingId, males, females } = await matchMeeting(tagOf(), dateKey);
  for (const uid of [...males, ...females]) await recordPaidSeat(uid);
  const leaver = females[2];
  await vacateSeat({ meetingId, userId: leaver });
  await firestore().collection("blindMeetings").doc(meetingId).set(
    { replacementSearchDeadlineAt: Timestamp.fromMillis(Date.now() - 1_000) },
    { merge: true }
  );
  const remaining = [...males, ...females].filter((uid) => uid !== leaver);

  await recorded(async () => {
    await Promise.allSettled([
      processBlindMeetingReplacementSearches(),
      processBlindMeetingReplacementSearches(),
      cancelReplacementFailedMeeting(meetingId),
    ]);
    await cancelReplacementFailedMeeting(meetingId);
    await processBlindMeetingReplacementSearches();
  });

  assert.deepEqual(queryReads, [], "no query was read through a transaction");
  assert.ok(documentReads > 0, "the cancel transaction ran and read its documents by id");
  const meeting = await meetingData(meetingId);
  assert.deepEqual([meeting.serverStatus, meeting.replacementSearchActive], ["cancelled", false]);
  for (const uid of remaining) {
    assert.equal((await participantData(meetingId, uid)).serverStatus, "cancelled");
    assert.equal(await heartBalanceOf(uid), 30, `${uid}: refunded once`);
    assert.equal((await refundsOf(uid)).length, 1, `${uid}: one refund entry`);
  }
  assert.deepEqual(await refundsOf(leaver), []);
});

test("fill racing the timeout cancel: no query inside either transaction, and the seat is either filled or the meeting cancelled — never both", async () => {
  const dateKey = dateKeyInWindow(6);
  for (let round = 0; round < 3; round++) {
    await isolate();
    const { meetingId, males, females } = await matchMeeting(tagOf(), dateKey);
    for (const uid of [...males, ...females]) await recordPaidSeat(uid);
    const leaver = males[0];
    await vacateSeat({ meetingId, userId: leaver });
    const candidate = `${tagOf()}_cand`;
    await seedApplicant(candidate, "male", [dateKey]);
    await firestore().collection("blindMeetings").doc(meetingId).set(
      { replacementSearchDeadlineAt: Timestamp.fromMillis(Date.now() - 1_000) },
      { merge: true }
    );
    const remaining = [...males, ...females].filter((uid) => uid !== leaver);

    await recorded(async () => {
      await Promise.allSettled([fillBlindMeetingVacancies(meetingId), cancelReplacementFailedMeeting(meetingId)]);
      // Retry of both.
      await Promise.allSettled([fillBlindMeetingVacancies(meetingId), cancelReplacementFailedMeeting(meetingId)]);
    });

    assert.deepEqual(queryReads, [], `round ${round}: no query was read through a transaction`);
    const meeting = await meetingData(meetingId);
    const roster = meeting.participantIds as string[];
    if (meeting.serverStatus === "cancelled") {
      assert.equal(roster.includes(candidate), false, `round ${round}: nobody is seated in a cancelled meeting`);
      for (const uid of remaining) assert.equal((await refundsOf(uid)).length, 1, `round ${round}: ${uid} refunded once`);
    } else {
      assert.equal(roster.includes(candidate), true, `round ${round}: the seat was filled`);
      assert.equal(meeting.replacementSearchActive, false);
      for (const uid of remaining) assert.deepEqual(await refundsOf(uid), [], `round ${round}: ${uid} not refunded for a meeting that goes on`);
    }
  }
});
