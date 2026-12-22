/**
 * D-I (AUD-10) — a safety report about a whole meeting. Firestore emulator;
 * the real action and operator dispatchers.
 *
 *  - the report is accepted and an operator review is opened;
 *  - the reporter is protected at once: no follow-up choice between the
 *    reporter and any other participant, and the reporter is not matched
 *    with any of them again (the existing recently-met exclusion);
 *  - the report alone is no finding: no other participant is restricted,
 *    sanctioned or left out of the follow-up among themselves;
 *  - a finding is the operator's decision about ONE person.
 *
 * No lifecycle tick is run: the suite may share an emulator session.
 *
 *   bash .tmp/lead-tools/bin/emu.sh firestore demo-meeta \
 *     "node --test functions/.audit-lib-meeta/blindMeeting/reporterProtection.emulator-test.js"
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import {
  dateKeyInWindow,
  firestore,
  heartBalanceOf,
  heartTransactionsOf,
  isolate,
  matchMeeting,
  seedUser,
  tagGenerator,
} from "./testing/emulatorFixtures";
import { resolveBlindMeetingHandler } from "./callables";
import { resolveBlindMeetingOpsHandler } from "./ops";
import { loadSelectableTargets } from "./orchestrator";
import { loadRecentlyMetUserIds } from "./store";
import { PARTICIPANT_STATUS_TO_APP } from "./types";

const tagOf = tagGenerator("rpp");
const YEAR_MS = 365 * 24 * 3600 * 1000;

beforeEach(async () => {
  await isolate();
});

function call(uid: string, action: string, data: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const handler = resolveBlindMeetingHandler(action);
  assert.ok(handler, `action ${action} exists`);
  return handler({ auth: { uid }, data: { action, ...data } } as never);
}

function ops(action: string, data: Record<string, unknown>): Promise<Record<string, unknown>> {
  const handler = resolveBlindMeetingOpsHandler(action);
  assert.ok(handler, `ops action ${action} exists`);
  return handler({ auth: { uid: "ops_admin", token: { admin: true } }, data: { action, ...data } } as never) as Promise<Record<string, unknown>>;
}

/** A meeting everybody attended (what the follow-up needs of a seat). */
async function attendedMeeting(day: number) {
  const { meetingId, males, females } = await matchMeeting(tagOf(), dateKeyInWindow(day));
  for (const uid of [...males, ...females]) {
    await firestore().collection("blindMeetings").doc(meetingId).collection("participants").doc(uid).set(
      { status: PARTICIPANT_STATUS_TO_APP.attended, serverStatus: "attended", checkInStatus: "completed" },
      { merge: true }
    );
  }
  return { meetingId, males, females, everyone: [...males, ...females] };
}

const feedback = (meetingId: string, safetyConcernReported: boolean) => ({
  meetingId,
  ratings: { ownTeamComfort: 2, opponentConversation: 1, venueAndAlcohol: 3, wouldJoinAgain: 1 },
  reasons: ["uncomfortable"],
  safetyConcernReported,
});

const flagsOf = async (meetingId: string) =>
  (await firestore().collection("blindMeetingSafetyFlags").doc(meetingId).get()).data() ?? {};

async function sanctionsOf(uids: string[]) {
  const out: Record<string, unknown> = {};
  for (const uid of uids) {
    const user = (await firestore().collection("users").doc(uid).get()).data() ?? {};
    out[uid] = {
      restricted: (await firestore().doc(`blindMeetingRestrictions/${uid}`).get()).exists,
      status: user.status,
      isActive: user.isActive,
      loginDisabled: user.loginDisabled,
      hearts: await heartBalanceOf(uid),
      ledger: (await heartTransactionsOf(uid)).length,
    };
  }
  return out;
}

test("a safety report about the meeting: accepted, the reporter is protected at once, and nobody else is restricted, sanctioned or left out", async () => {
  const { meetingId, males, females, everyone } = await attendedMeeting(4);
  const reporter = males[0];
  const others = everyone.filter((uid) => uid !== reporter);
  const before = await sanctionsOf(everyone);
  // Control: without a report everybody can choose the whole other team.
  assert.deepEqual((await loadSelectableTargets(meetingId, reporter)).sort(), [...females].sort());

  assert.deepEqual(await call(reporter, "submitBlindMeetingFeedback", feedback(meetingId, true)), { ok: true });

  // Accepted.
  const stored = (await firestore().doc(`blindMeetings/${meetingId}/feedback/${reporter}`).get()).data() ?? {};
  assert.equal(stored.safetyConcernReported, true);
  const reviews = await firestore().collection("blindMeetingOpsReviews").where("meetingId", "==", meetingId).where("kind", "==", "safety_concern").get();
  assert.equal(reviews.size, 1, "one operator review");
  assert.equal(reviews.docs[0].data().userId, reporter, "the review names the reporter, nobody is accused in it");

  // No finding about the other five.
  const flags = await flagsOf(meetingId);
  assert.deepEqual(flags.restrictedUserIds ?? [], [], "nobody is put on the restricted list by the report");
  assert.deepEqual(await sanctionsOf(everyone), before, "no restriction, no account state change, no heart movement");
  for (const male of males.slice(1)) {
    assert.deepEqual((await loadSelectableTargets(meetingId, male)).sort(), [...females].sort(), "the others keep their follow-up");
  }
  for (const female of females) {
    assert.deepEqual((await loadSelectableTargets(meetingId, female)).sort(), males.slice(1).sort(), "the others can choose each other, not the reporter");
  }

  // The reporter's protection.
  assert.deepEqual(await loadSelectableTargets(meetingId, reporter), [], "no follow-up choice with anybody");
  assert.equal((flags.blockedPairs as string[]).length, 5, "the reporter is separated from each of the five");
  assert.deepEqual((await loadRecentlyMetUserIds(reporter, YEAR_MS)).sort(), [...others].sort(), "not matched with any of them again");
  for (const uid of others) {
    assert.deepEqual(await loadRecentlyMetUserIds(uid, YEAR_MS), [], `${uid}: nothing is written on the others' own history`);
  }
  for (const uid of others) {
    assert.equal((await firestore().doc(`blocks/${reporter}/targets/${uid}`).get()).exists, false, "no app-wide block is created on the reporter's behalf");
  }

  // Sent again: nothing piles up.
  await call(reporter, "submitBlindMeetingFeedback", feedback(meetingId, true));
  assert.equal(((await flagsOf(meetingId)).blockedPairs as string[]).length, 5);
  assert.deepEqual((await flagsOf(meetingId)).restrictedUserIds ?? [], []);
  assert.deepEqual(await sanctionsOf(everyone), before);
});

test("feedback without a safety concern protects and restricts nobody", async () => {
  const { meetingId, males, females } = await attendedMeeting(5);
  await call(males[0], "submitBlindMeetingFeedback", feedback(meetingId, false));
  assert.deepEqual(await flagsOf(meetingId), {});
  assert.deepEqual((await loadSelectableTargets(meetingId, males[0])).sort(), [...females].sort());
  assert.deepEqual(await loadRecentlyMetUserIds(males[0], YEAR_MS), []);
});

test("a finding is the operator's decision about one person: only that participant is restricted and left out of the follow-up", async () => {
  const { meetingId, males, females, everyone } = await attendedMeeting(6);
  const reporter = females[0];
  const found = males[1];
  await call(reporter, "submitBlindMeetingFeedback", feedback(meetingId, true));

  // Refused: a person who is not in that meeting, a malformed meeting id.
  const outsider = `${tagOf()}_out`;
  await seedUser(outsider, "male");
  await assert.rejects(
    ops("setBlindMeetingRestriction", { userId: outsider, days: 14, reason: "report", meetingId }),
    (error: unknown) => (error as { code?: string }).code === "failed-precondition"
  );
  await assert.rejects(
    ops("setBlindMeetingRestriction", { userId: found, days: 14, reason: "report", meetingId: "a/b" }),
    (error: unknown) => (error as { code?: string }).code === "invalid-argument"
  );
  assert.equal((await firestore().doc(`blindMeetingRestrictions/${outsider}`).get()).exists, false, "a refused decision writes nothing");
  assert.equal((await firestore().doc(`blindMeetingRestrictions/${found}`).get()).exists, false);

  assert.deepEqual(await ops("setBlindMeetingRestriction", { userId: found, days: 14, reason: "report", meetingId }), { ok: true });

  assert.deepEqual((await flagsOf(meetingId)).restrictedUserIds, [found]);
  for (const uid of everyone) {
    assert.equal((await firestore().doc(`blindMeetingRestrictions/${uid}`).get()).exists, uid === found, `${uid}: restricted only if decided`);
  }
  for (const female of females.slice(1)) {
    assert.deepEqual(
      (await loadSelectableTargets(meetingId, female)).sort(),
      males.filter((uid) => uid !== found).sort(),
      "the person the operator decided about is left out; the other men are not"
    );
  }
  assert.deepEqual(await loadSelectableTargets(meetingId, reporter), []);
});
