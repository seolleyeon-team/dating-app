/**
 * OWNER-Q-03 — the 3:3 season roulette re-reads the block state of the two
 * teams inside its final transaction (next to zone and account state).
 *
 * A candidate team with a block between any of its members and any member of
 * the requesting team (either direction) is skipped silently: no result, no
 * heart charge for it, and the refusal says nothing about a block.
 *
 * Firestore emulator E2E on the deployed callable (`.run()`).
 *
 * Run (repo root, JDK 21):
 *   firebase emulators:exec --only firestore --project demo-meetb \
 *     "node --test functions/lib/seasonRouletteBlock.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { getFirestore, Timestamp } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}

import { spinSeasonMeetingRoulette } from "./index";

const db = getFirestore();
const HEARTS = 100;
let seq = 0;
const fresh = (prefix: string) => `${prefix}_rblk_${Date.now().toString(36)}_${++seq}`;

function kstCompactDateKey(): string {
  const kstNow = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const month = String(kstNow.getUTCMonth() + 1).padStart(2, "0");
  const day = String(kstNow.getUTCDate()).padStart(2, "0");
  return `${kstNow.getUTCFullYear()}${month}${day}`;
}

type Team = { id: string; uids: string[] };

async function seedUsers(uids: string[]): Promise<void> {
  for (const uid of uids) {
    await db.collection("users").doc(uid).set({
      name: uid, status: "active", isActive: true, isStudentVerified: true,
      adultVerified: true, realNameVerified: true, studentEmail: `${uid}@yonsei.ac.kr`,
      heartBalance: HEARTS, onboarding: { campusLifeZones: ["sinchon"] },
    });
  }
}
async function seedRequester(): Promise<Team> {
  const id = fresh("teamA");
  const uids = [fresh("a1"), fresh("a2"), fresh("a3")];
  await seedUsers(uids);
  await db.collection("eventTeamSetups").doc(id).set({ leaderUserId: uids[0], acceptedUserIds: uids, status: "ready" });
  return { id, uids };
}
async function seedCandidate(): Promise<Team> {
  const id = fresh("teamB");
  const uids = [fresh("b1"), fresh("b2"), fresh("b3")];
  await seedUsers(uids);
  await db.collection("meetingGroups").doc(id).set({
    groupId: id, memberUids: uids, memberCount: 3,
    membersSnapshot: uids.map((uid) => ({ uid, displayName: uid, isVerified: true, campusLifeZones: ["sinchon"] })),
    status: "open", active: true, isEligibleForMeetingRec: true, sharedCampusLifeZones: ["sinchon"],
  });
  return { id, uids };
}
async function seedRecs(requester: Team, candidates: Team[]): Promise<void> {
  await db.collection("meetingDailyRecs").doc(requester.id).collection("days").doc(kstCompactDateKey()).set({
    status: "ready",
    candidates: candidates.map((candidate, index) => ({ groupId: candidate.id, scoreTotal: 1 - index * 0.01 })),
  });
}
const spin = (team: Team) =>
  (spinSeasonMeetingRoulette as unknown as { run: (req: never) => Promise<unknown> })
    .run({ data: { teamSetupId: team.id }, auth: { uid: team.uids[0] }, rawRequest: {} } as never) as Promise<Record<string, unknown>>;
const matchedGroupId = (outcome: Record<string, unknown>) =>
  String(((outcome.result as Record<string, unknown>).matchedTeamSnapshot as Record<string, unknown>).groupId);
const block = (from: string, to: string) =>
  db.collection("blocks").doc(from).collection("targets").doc(to).set({ blockedAt: Timestamp.now() });
const hearts = async (uid: string) => Number((await db.collection("users").doc(uid).get()).get("heartBalance"));
const resultLock = async (team: Team) =>
  (await db.collection("eventTeamMatchLocks").doc(`${kstCompactDateKey()}_${team.id}`).get()).exists;

async function refusalOf(promise: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await promise;
  } catch (error) {
    return { code: (error as { code?: string }).code, message: String((error as Error).message) };
  }
  assert.fail("expected the spin to be refused");
}

/** Runs `mutate` once, right before the next Firestore transaction (the roulette's commit) starts. */
async function withMutationBeforeNextTransaction<T>(mutate: () => Promise<void>, action: () => Promise<T>): Promise<T> {
  const original = db.runTransaction.bind(db);
  let fired = false;
  (db as unknown as { runTransaction: unknown }).runTransaction = async (...args: Parameters<typeof original>) => {
    if (!fired) {
      fired = true;
      await mutate();
    }
    return original(...args);
  };
  try {
    return await action();
  } finally {
    (db as unknown as { runTransaction: unknown }).runTransaction = original;
    assert.equal(fired, true, "the action must have opened a transaction");
  }
}

test("RB1 a block in either direction between any two members of the teams: the candidate is never matched, nothing is charged", async () => {
  for (const direction of ["requester_blocks_candidate", "candidate_blocks_requester"] as const) {
    const requester = await seedRequester();
    const candidate = await seedCandidate();
    await seedRecs(requester, [candidate]);
    // not the leaders: any member pair counts
    if (direction === "requester_blocks_candidate") await block(requester.uids[2], candidate.uids[1]);
    else await block(candidate.uids[0], requester.uids[1]);

    const refusal = await refusalOf(spin(requester));
    assert.equal(refusal.code, "resource-exhausted", `${direction}: ${refusal.message}`);
    assert.equal(await resultLock(requester), false, direction);
    assert.equal(await resultLock(candidate), false, direction);
    for (const uid of [...requester.uids, ...candidate.uids]) assert.equal(await hearts(uid), HEARTS, direction);
  }
});

test("RB2 the refusal reveals nothing about the block: it is the refusal of 'no team available'", async () => {
  // reference: the only candidate becomes unavailable for an unrelated reason
  // between selection and commit (its team closes), which the final
  // transaction also answers by skipping it
  const plainRequester = await seedRequester();
  const closedCandidate = await seedCandidate();
  await seedRecs(plainRequester, [closedCandidate]);
  const reference = await withMutationBeforeNextTransaction(
    () => db.collection("meetingGroups").doc(closedCandidate.id).update({ status: "closed", active: false }).then(() => undefined),
    () => refusalOf(spin(plainRequester)),
  );
  assert.equal(reference.code, "resource-exhausted");

  const requester = await seedRequester();
  const candidate = await seedCandidate();
  await seedRecs(requester, [candidate]);
  await block(candidate.uids[2], requester.uids[0]);
  const refusal = await refusalOf(spin(requester));
  assert.deepEqual(refusal, reference);
  for (const uid of [...requester.uids, ...candidate.uids]) assert.equal(refusal.message.includes(uid), false);
  assert.equal(/차단|block/i.test(refusal.message), false);
});

test("RB3 a blocked team ranked first is skipped; the next team is matched and charged once", async () => {
  const requester = await seedRequester();
  const blocked = await seedCandidate();
  const clean = await seedCandidate();
  await seedRecs(requester, [blocked, clean]);
  await block(requester.uids[0], blocked.uids[0]);
  const outcome = await spin(requester);
  assert.equal(matchedGroupId(outcome), clean.id);
  assert.equal(await resultLock(blocked), false);
  assert.equal(await hearts(requester.uids[0]), HEARTS - 20);
});

test("RB4 a block placed after the candidates were chosen, before the commit, is seen by the final transaction", async () => {
  const requester = await seedRequester();
  const candidate = await seedCandidate();
  await seedRecs(requester, [candidate]);
  const refusal = await withMutationBeforeNextTransaction(
    () => block(candidate.uids[1], requester.uids[2]).then(() => undefined),
    () => refusalOf(spin(requester)),
  );
  assert.equal(refusal.code, "resource-exhausted");
  assert.equal(await resultLock(requester), false);
  assert.equal(await hearts(requester.uids[0]), HEARTS);
});

test("RB5 teams without a block are matched as before (control)", async () => {
  const requester = await seedRequester();
  const candidate = await seedCandidate();
  await seedRecs(requester, [candidate]);
  // a block that involves somebody outside the two teams is irrelevant
  await block(requester.uids[0], fresh("stranger"));
  const outcome = await spin(requester);
  assert.equal(matchedGroupId(outcome), candidate.id);
  assert.equal(await hearts(requester.uids[0]), HEARTS - 20);
});
