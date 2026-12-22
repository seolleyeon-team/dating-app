/**
 * D-I (AUD-10) — a blind-meeting refund is the seat's actual deduction minus
 * what was already returned for it. Firestore emulator; the real paid
 * application path and the real replacement-timeout cancel.
 *
 *  - no fixed amount: a seat paid with N gets N back, a free seat nothing;
 *  - a partial refund already made leaves the rest, a full one nothing;
 *  - a deduction that cannot be identified gets nothing;
 *  - every "nothing" is left for reconciliation (an operator review);
 *  - idempotent per request, and capped across request ids and across the
 *    refund paths (application cancel / replacement-timeout cancel), also
 *    when they run at the same time.
 *
 * No lifecycle tick is run: the suite may share an emulator session.
 *
 *   bash .tmp/lead-tools/bin/emu.sh firestore demo-meeta \
 *     "node --test functions/.audit-lib-meeta/blindMeeting/refundByDeduction.emulator-test.js"
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import {
  applicationData,
  dateKeyInWindow,
  firestore,
  heartBalanceOf,
  heartTransactionsOf,
  isolate,
  matchMeeting,
  meetingData,
  payAndApply,
  refundsOf,
  seedUser,
  tagGenerator,
  vacateSeat,
} from "./testing/emulatorFixtures";
import { cancelReplacementFailedMeeting } from "./automaticReplacement";
import { runMatchingForDate } from "./orchestrator";
import {
  type HeartRefundRequest,
  applyHeartRefund,
  blindMeetingHeartRefundId,
  blindMeetingHeartSpendId,
  blindMeetingReplacementCancelRefundId,
  cancelOpenApplication,
  readHeartRefundContexts,
} from "./store";

const tagOf = tagGenerator("rfd");

beforeEach(async () => {
  await isolate();
});

/** Six members who each paid 30 through the real path, matched by the real matcher. */
async function matchPaidMeeting(day: number) {
  const dateKey = dateKeyInWindow(day);
  const tag = tagOf();
  const males = [1, 2, 3].map((i) => `${tag}_m${i}`);
  const females = [1, 2, 3].map((i) => `${tag}_f${i}`);
  for (const uid of males) await seedUser(uid, "male");
  for (const uid of females) await seedUser(uid, "female");
  for (const uid of [...males, ...females]) await payAndApply(uid, [dateKey]);
  const created = await runMatchingForDate(dateKey);
  assert.equal(created.length, 1, "exactly one meeting is created");
  for (const uid of [...males, ...females]) assert.equal(await heartBalanceOf(uid), 70, "paid 30");
  return { meetingId: created[0], everyone: [...males, ...females] };
}

const spendRef = (uid: string, chargeCount = 1) =>
  firestore().collection("heartTransactions").doc(blindMeetingHeartSpendId(uid, chargeCount));

async function reconciliationOf(meetingId: string, uid: string): Promise<Record<string, unknown> | null> {
  const snap = await firestore().collection("blindMeetingOpsReviews").doc(`${meetingId}_${uid}_refund_reconciliation`).get();
  return snap.exists ? snap.data() ?? {} : null;
}

/** One seat vacated by the system with nobody to fill it: the search is open. */
async function openSearch(meetingId: string, vacated: string): Promise<void> {
  await vacateSeat({ meetingId, userId: vacated });
  assert.equal((await meetingData(meetingId)).replacementSearchActive, true);
}

test("replacement-timeout cancel: every remaining member gets back exactly the deduction of the seat, once — repeated and concurrent runs add nothing", async () => {
  const { meetingId, everyone } = await matchPaidMeeting(4);
  const [vacated, ...remaining] = everyone;
  await openSearch(meetingId, vacated);
  const vacatedBalance = await heartBalanceOf(vacated);
  const vacatedLedger = (await heartTransactionsOf(vacated)).length;

  await Promise.all([cancelReplacementFailedMeeting(meetingId), cancelReplacementFailedMeeting(meetingId)]);
  await cancelReplacementFailedMeeting(meetingId);

  assert.equal((await meetingData(meetingId)).serverStatus, "cancelled");
  for (const uid of remaining) {
    assert.equal(await heartBalanceOf(uid), 100, `${uid}: 70 + the 30 that was deducted`);
    const refunds = await refundsOf(uid);
    assert.equal(refunds.length, 1, `${uid}: one refund entry`);
    assert.deepEqual(
      [refunds[0].type, refunds[0].amount, refunds[0].resourceId, refunds[0].refundOfTransactionId, refunds[0].heartChargeCount],
      ["meeting_cancel_refund", 30, meetingId, blindMeetingHeartSpendId(uid, 1), 1],
      `${uid}: the refund names the deduction it returns`
    );
    assert.equal((await spendRef(uid).get()).data()?.refundedAmount, 30, `${uid}: the deduction records what was returned`);
    assert.equal(await reconciliationOf(meetingId, uid), null, `${uid}: nothing to reconcile`);
    const application = await applicationData(uid);
    assert.deepEqual([application.serverStatus, application.open, application.heartRefundedAmount], ["cancelled", false, 30]);
  }
  assert.equal(await heartBalanceOf(vacated), vacatedBalance, "the vacated seat's member is not part of this refund");
  assert.equal((await heartTransactionsOf(vacated)).length, vacatedLedger);
});

test("partial refund already made, full refund already made, free seat, unknown original, smaller deduction: each gets max(0, deduction − refunded), and every zero is left for reconciliation", async () => {
  const { meetingId, everyone } = await matchPaidMeeting(5);
  const [vacated, partial, full, free, unknown, smaller] = everyone;
  const db = firestore();
  // partial: 10 of the 30 were already returned for this deduction.
  await spendRef(partial).set({ refundedAmount: 10 }, { merge: true });
  // full: all 30 were already returned.
  await spendRef(full).set({ refundedAmount: 30 }, { merge: true });
  // free: the seat was not paid for (no charge on the application, no deduction).
  await spendRef(free).delete();
  await db.collection("blindMeetingApplications").doc(free).set({ heartChargeCount: 0, heartCost: 0 }, { merge: true });
  await db.collection("users").doc(free).set({ heartBalance: 100 }, { merge: true });
  // unknown: the application says "charged", the deduction is not in the ledger.
  await spendRef(unknown).delete();
  // smaller: the ledger says 20 were deducted, whatever the application says.
  await spendRef(smaller).set({ amount: 20 }, { merge: true });
  await db.collection("users").doc(smaller).set({ heartBalance: 80 }, { merge: true });

  await openSearch(meetingId, vacated);
  const before = Object.fromEntries(await Promise.all(everyone.map(async (uid) => [uid, Number(await heartBalanceOf(uid))] as const)));

  await Promise.all([cancelReplacementFailedMeeting(meetingId), cancelReplacementFailedMeeting(meetingId)]);
  await cancelReplacementFailedMeeting(meetingId);

  assert.equal((await meetingData(meetingId)).serverStatus, "cancelled");
  const expected: Array<[string, string, number, string | null]> = [
    ["partial", partial, 20, null],
    ["full", full, 0, "fully_refunded"],
    ["free", free, 0, "no_charge"],
    ["unknown", unknown, 0, "spend_missing"],
    ["smaller", smaller, 20, null],
  ];
  for (const [label, uid, amount, reason] of expected) {
    assert.equal(await heartBalanceOf(uid), before[uid] + amount, `${label}: balance`);
    const refunds = await refundsOf(uid);
    assert.deepEqual(refunds.map((entry) => entry.amount), amount > 0 ? [amount] : [], `${label}: refund entries`);
    const review = await reconciliationOf(meetingId, uid);
    if (reason == null) {
      assert.equal(review, null, `${label}: nothing to reconcile`);
    } else {
      assert.ok(review, `${label}: left for reconciliation`);
      assert.deepEqual(
        [review.kind, review.status, review.userId, review.meetingId, (review.detail as Record<string, unknown>).reason, (review.detail as Record<string, unknown>).path],
        ["refund_reconciliation", "open", uid, meetingId, reason, "replacement_cancel"],
        `${label}: reconciliation record`
      );
    }
    assert.equal((await applicationData(uid)).serverStatus, "cancelled", `${label}: the seat is released either way`);
  }
  assert.equal((await spendRef(partial).get()).data()?.refundedAmount, 30, "partial: the deduction is now fully returned");
  assert.equal((await spendRef(smaller).get()).data()?.refundedAmount, 20);
  assert.equal((await spendRef(full).get()).data()?.refundedAmount, 30, "full: unchanged");
  assert.equal((await spendRef(unknown).get()).exists, false, "unknown: no deduction is invented");
  const reviews = await firestore().collection("blindMeetingOpsReviews").where("meetingId", "==", meetingId).where("kind", "==", "refund_reconciliation").get();
  assert.equal(reviews.size, 3, "one reconciliation record per zero, not one per run");
  assert.equal(await heartBalanceOf(vacated), before[vacated]);
});

test("a deduction already returned by the application-cancel path (ledger entry from before the running total existed) is not returned again by the replacement-timeout cancel", async () => {
  const { meetingId, everyone } = await matchPaidMeeting(6);
  const [vacated, refundedEarlier, ...others] = everyone;
  // What the application cancel wrote before this change: the refund entry,
  // no running total on the deduction.
  await firestore().collection("heartTransactions").doc(blindMeetingHeartRefundId(refundedEarlier, 1)).set({
    uid: refundedEarlier,
    feature: "blind_meeting",
    type: "heart_refund",
    resourceId: refundedEarlier,
    amount: 30,
  });
  await firestore().collection("users").doc(refundedEarlier).set({ heartBalance: 100 }, { merge: true });
  await openSearch(meetingId, vacated);

  await Promise.all([cancelReplacementFailedMeeting(meetingId), cancelReplacementFailedMeeting(meetingId), cancelReplacementFailedMeeting(meetingId)]);

  assert.equal(await heartBalanceOf(refundedEarlier), 100, "nothing more is granted");
  assert.deepEqual((await refundsOf(refundedEarlier)).map((entry) => [entry.type, entry.amount]), [["heart_refund", 30]]);
  assert.equal(((await reconciliationOf(meetingId, refundedEarlier))?.detail as Record<string, unknown>)?.reason, "fully_refunded");
  for (const uid of others) {
    assert.equal(await heartBalanceOf(uid), 100);
    assert.equal((await refundsOf(uid)).length, 1);
  }
});

/** One refund request for `uid`'s charge no. 1, as its own transaction. */
async function requestRefund(uid: string, request: HeartRefundRequest): Promise<{ refunded: number; reason: string }> {
  const db = firestore();
  return db.runTransaction(async (tx) => {
    const [ctx] = await readHeartRefundContexts(tx, [{ userId: uid, applicationRaw: { heartChargeCount: 1, heartCost: 30 } }], db, request);
    const { refunded } = applyHeartRefund(tx, ctx, db);
    return { refunded, reason: ctx.decision.reason };
  });
}

test("two request ids and two paths for ONE deduction, at the same time: the total returned is the deduction, exactly once", async () => {
  const requests: HeartRefundRequest[] = [
    { kind: "application_cancel" },
    { kind: "replacement_cancel", meetingId: "meeting_one" },
    { kind: "replacement_cancel", meetingId: "meeting_two" },
  ];
  for (let round = 0; round < 4; round++) {
    const uid = `${tagOf()}_c${round}`;
    await seedUser(uid, "male");
    await payAndApply(uid, [dateKeyInWindow(7)]);
    assert.equal(await heartBalanceOf(uid), 70);

    const settled = await Promise.allSettled([
      ...requests.map((request) => requestRefund(uid, request)),
      // Each request also arrives twice.
      ...requests.map((request) => requestRefund(uid, request)),
    ]);
    const granted = settled.map((entry) => (entry.status === "fulfilled" ? entry.value.refunded : 0));
    assert.equal(granted.reduce((sum, value) => sum + value, 0), 30, `round ${round}: total granted ${JSON.stringify(granted)}`);
    assert.equal(await heartBalanceOf(uid), 100, `round ${round}: balance`);
    const refunds = await refundsOf(uid);
    assert.equal(refunds.length, 1, `round ${round}: exactly one refund entry`);
    assert.equal(refunds[0].amount, 30);
    assert.equal((await spendRef(uid).get()).data()?.refundedAmount, 30);

    // Every request again, one after the other: nothing, with the reason.
    for (const request of requests) {
      const again = await requestRefund(uid, request);
      assert.equal(again.refunded, 0);
      assert.ok(["already_refunded", "fully_refunded"].includes(again.reason), again.reason);
    }
    assert.equal(await heartBalanceOf(uid), 100);
    assert.equal((await refundsOf(uid)).length, 1);
  }
});

test("two request ids one after the other: the second id gets nothing; a partial first refund leaves only the rest for the next request", async () => {
  const uid = `${tagOf()}_seq`;
  await seedUser(uid, "female");
  await payAndApply(uid, [dateKeyInWindow(8)]);
  // 12 of the 30 were returned by an earlier request.
  await spendRef(uid).set({ refundedAmount: 12 }, { merge: true });

  const first = await requestRefund(uid, { kind: "replacement_cancel", meetingId: "meeting_a" });
  assert.deepEqual([first.refunded, first.reason], [18, "refund"]);
  const second = await requestRefund(uid, { kind: "replacement_cancel", meetingId: "meeting_b" });
  assert.deepEqual([second.refunded, second.reason], [0, "fully_refunded"]);
  const third = await requestRefund(uid, { kind: "application_cancel" });
  assert.deepEqual([third.refunded, third.reason], [0, "fully_refunded"]);
  const repeat = await requestRefund(uid, { kind: "replacement_cancel", meetingId: "meeting_a" });
  assert.deepEqual([repeat.refunded, repeat.reason], [0, "already_refunded"]);

  assert.equal(await heartBalanceOf(uid), 88, "70 + 18");
  assert.deepEqual((await refundsOf(uid)).map((entry) => entry.amount), [18]);
  assert.equal((await spendRef(uid).get()).data()?.refundedAmount, 30);
  assert.equal(
    (await firestore().collection("heartTransactions").doc(blindMeetingReplacementCancelRefundId("meeting_b", uid)).get()).exists,
    false,
    "no ledger entry for a request that returned nothing"
  );
});

test("the applicant's own cancel before a match is unchanged: the 30 that were deducted come back once, and the running total is recorded", async () => {
  const uid = `${tagOf()}_pre`;
  await seedUser(uid, "male");
  await payAndApply(uid, [dateKeyInWindow(9)]);

  const first = await cancelOpenApplication(uid);
  assert.deepEqual([first.outcome, first.heartRefunded, first.heartBalance], ["cancelled", 30, 100]);
  const again = await cancelOpenApplication(uid);
  assert.equal(again.heartRefunded, 0);
  assert.equal(await heartBalanceOf(uid), 100);
  const refunds = await refundsOf(uid);
  assert.deepEqual(refunds.map((entry) => [entry.type, entry.amount]), [["heart_refund", 30]]);
  assert.equal((await spendRef(uid).get()).data()?.refundedAmount, 30);
  // Another path asking for the same deduction afterwards gets nothing.
  const other = await requestRefund(uid, { kind: "replacement_cancel", meetingId: "meeting_later" });
  assert.deepEqual([other.refunded, other.reason], [0, "fully_refunded"]);
  assert.equal(await heartBalanceOf(uid), 100);
});

test("a meeting of free seats (no deduction anywhere): the replacement-timeout cancel grants nobody anything", async () => {
  const { meetingId, males, females } = await matchMeeting(tagOf(), dateKeyInWindow(10));
  const [vacated, ...remaining] = [...males, ...females];
  await openSearch(meetingId, vacated);

  await cancelReplacementFailedMeeting(meetingId);
  await cancelReplacementFailedMeeting(meetingId);

  assert.equal((await meetingData(meetingId)).serverStatus, "cancelled");
  for (const uid of remaining) {
    assert.equal(await heartBalanceOf(uid), 0, `${uid}: no fixed 30`);
    assert.deepEqual(await heartTransactionsOf(uid), [], `${uid}: no ledger entry`);
    assert.equal(((await reconciliationOf(meetingId, uid))?.detail as Record<string, unknown>)?.reason, "no_charge");
  }
});
