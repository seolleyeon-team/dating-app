/**
 * AUD-26 / RES-21: same campus life zone is a hard eligibility constraint of
 * the 3:3 season roulette and of an accepted team meeting request, and it is
 * re-applied on the documents re-read inside the committing transaction.
 *
 * Firestore emulator E2E on the deployed callables (`.run()`), with NO
 * `recommendationConfig/current` document (the production state) unless a test
 * writes one on purpose.
 *
 * Run (repo root, JDK 21). This suite writes and deletes
 * `recommendationConfig/current` and replaces `runTransaction` on the shared
 * Firestore instance of its own process, so give it an emulator session of its
 * own:
 *   firebase emulators:exec --only firestore --project demo-zone \
 *     "node --test functions/lib/seasonRouletteZone.emulator-test.js"
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { getFirestore } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error(
    "FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`."
  );
}

import {
  createTeamMeetingRequest,
  respondTeamMeetingRequest,
  spinSeasonMeetingRoulette,
} from "./index";
import {
  RECOMMENDATION_CONFIG_COLLECTION,
  RECOMMENDATION_CONFIG_DOC,
  resetCampusLifeZoneActivationCache,
} from "./campusLifeZoneActivation";

const db = getFirestore();
const configRef = db
  .collection(RECOMMENDATION_CONFIG_COLLECTION)
  .doc(RECOMMENDATION_CONFIG_DOC);

const HEARTS = 100;
let seq = 0;
const fresh = (prefix: string) =>
  `${prefix}_rzone_${Date.now().toString(36)}_${++seq}`;

function kstCompactDateKey(): string {
  const kstNow = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const year = kstNow.getUTCFullYear();
  const month = String(kstNow.getUTCMonth() + 1).padStart(2, "0");
  const day = String(kstNow.getUTCDate()).padStart(2, "0");
  return `${year}${month}${day}`;
}

function run(
  fn: { run: (req: never) => Promise<unknown> },
  uid: string,
  data: Record<string, unknown>
) {
  return fn.run({ data, auth: { uid }, rawRequest: {} } as never);
}

type Team = { id: string; uids: string[] };

async function seedUsers(
  uids: string[],
  zones: unknown,
  extra: Record<string, unknown> = {}
): Promise<void> {
  for (const uid of uids) {
    await db
      .collection("users")
      .doc(uid)
      .set({
        name: uid,
        status: "active",
        isActive: true,
        isStudentVerified: true,
        adultVerified: true,
        realNameVerified: true,
        studentEmail: `${uid}@yonsei.ac.kr`,
        heartBalance: HEARTS,
        onboarding: zones === undefined ? {} : { campusLifeZones: zones },
        ...extra,
      });
  }
}

/** The requesting side: a ready 3-person team setup (the spin syncs its group). */
async function seedRequester(
  zones: unknown,
  extra: Record<string, unknown> = {}
): Promise<Team> {
  const id = fresh("teamA");
  const uids = [fresh("a1"), fresh("a2"), fresh("a3")];
  await seedUsers(uids, zones, extra);
  await db.collection("eventTeamSetups").doc(id).set({
    leaderUserId: uids[0],
    acceptedUserIds: uids,
    status: "ready",
  });
  return { id, uids };
}

/** A candidate: users plus the server-written `meetingGroups` document. */
async function seedCandidate(options: {
  userZones: unknown;
  /** per-member snapshot zones; `null` = legacy snapshot without the field */
  memberZones?: unknown[] | null;
  sharedZones?: unknown;
  userExtra?: Record<string, unknown>;
}): Promise<Team> {
  const id = fresh("teamB");
  const uids = [fresh("b1"), fresh("b2"), fresh("b3")];
  await seedUsers(uids, options.userZones, options.userExtra);
  const memberZones =
    options.memberZones === undefined
      ? uids.map(() => options.userZones)
      : options.memberZones;
  await db
    .collection("meetingGroups")
    .doc(id)
    .set({
      groupId: id,
      memberUids: uids,
      memberCount: 3,
      membersSnapshot: uids.map((uid, index) => ({
        uid,
        displayName: uid,
        isVerified: true,
        ...(memberZones == null || memberZones[index] === undefined
          ? {}
          : { campusLifeZones: memberZones[index] }),
      })),
      status: "open",
      active: true,
      isEligibleForMeetingRec: true,
      // The Python backfill writes the derived field next to the member
      // snapshots; `null` seeds a document without it (Functions-only sync).
      ...(options.sharedZones === null ||
      (options.sharedZones === undefined && options.userZones === undefined)
        ? {}
        : {
            sharedCampusLifeZones:
              options.sharedZones === undefined
                ? options.userZones
                : options.sharedZones,
          }),
    });
  return { id, uids };
}

async function seedRecs(requester: Team, candidates: Team[]): Promise<void> {
  await db
    .collection("meetingDailyRecs")
    .doc(requester.id)
    .collection("days")
    .doc(kstCompactDateKey())
    .set({
      status: "ready",
      candidates: candidates.map((candidate, index) => ({
        groupId: candidate.id,
        scoreTotal: 1 - index * 0.01,
      })),
    });
}

const spin = (team: Team, payload: Record<string, unknown> = {}) =>
  run(spinSeasonMeetingRoulette, team.uids[0], {
    teamSetupId: team.id,
    ...payload,
  }) as Promise<Record<string, unknown>>;

function matchedGroupId(outcome: Record<string, unknown>): string {
  const result = outcome.result as Record<string, unknown>;
  return String(
    (result.matchedTeamSnapshot as Record<string, unknown>).groupId
  );
}

async function resultCountFor(team: Team): Promise<number> {
  const lock = await db
    .collection("eventTeamMatchLocks")
    .doc(`${kstCompactDateKey()}_${team.id}`)
    .get();
  return lock.exists ? 1 : 0;
}

async function hearts(uid: string): Promise<number> {
  return Number((await db.collection("users").doc(uid).get()).get("heartBalance"));
}

const isCode = (code: string) => (error: { code?: string }) =>
  error.code === code;

/**
 * Runs `mutate` once, right before the next Firestore transaction starts. In
 * the roulette that is after candidate selection and before the commit, i.e.
 * exactly the window the in-transaction re-check has to cover.
 */
async function withMutationBeforeNextTransaction<T>(
  mutate: () => Promise<void>,
  action: () => Promise<T>
): Promise<T> {
  const original = db.runTransaction.bind(db);
  let fired = false;
  (db as unknown as { runTransaction: unknown }).runTransaction = async (
    ...args: Parameters<typeof original>
  ) => {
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

beforeEach(async () => {
  // Production has no recommendationConfig document at all.
  await configRef.delete();
  resetCampusLifeZoneActivationCache();
});

test("no config document: same-zone teams are matched", async () => {
  const requester = await seedRequester(["sinchon"]);
  const candidate = await seedCandidate({ userZones: ["sinchon"] });
  await seedRecs(requester, [candidate]);
  assert.equal((await configRef.get()).exists, false);

  const outcome = await spin(requester);
  assert.equal(outcome.reusedExisting, false);
  assert.equal(matchedGroupId(outcome), candidate.id);
  assert.equal(await hearts(requester.uids[0]), HEARTS - 20);
});

test("no config document: a cross-zone team is refused, nothing is charged", async () => {
  const requester = await seedRequester(["sinchon"]);
  const candidate = await seedCandidate({ userZones: ["songdo"] });
  await seedRecs(requester, [candidate]);

  await assert.rejects(spin(requester), isCode("failed-precondition"));
  assert.equal(await resultCountFor(requester), 0);
  assert.equal(await hearts(requester.uids[0]), HEARTS);
});

test("a config document cannot switch the constraint off (false / malformed)", async () => {
  for (const value of [false, "false", 0, null]) {
    await configRef.set({ campusLifeZoneEnforced: value });
    resetCampusLifeZoneActivationCache();
    const requester = await seedRequester(["sinchon"]);
    const cross = await seedCandidate({ userZones: ["songdo"] });
    const same = await seedCandidate({ userZones: ["sinchon"] });
    // the cross-zone team is ranked first on purpose
    await seedRecs(requester, [cross, same]);

    const outcome = await spin(requester);
    assert.equal(
      matchedGroupId(outcome),
      same.id,
      `campusLifeZoneEnforced=${JSON.stringify(value)} must not allow cross-zone`
    );
    const candidateIds = (
      (outcome.result as Record<string, unknown>).candidateGroupIds as string[]
    ).map(String);
    assert.ok(!candidateIds.includes(cross.id));
  }
});

test("a requesting team without a zone is refused with the repairable refusal", async () => {
  const requester = await seedRequester(undefined);
  const candidate = await seedCandidate({ userZones: ["sinchon"] });
  await seedRecs(requester, [candidate]);

  await assert.rejects(
    spin(requester),
    (error: { code?: string; message?: string }) =>
      error.code === "failed-precondition" &&
      String(error.message).includes("생활권")
  );
  assert.equal(await hearts(requester.uids[0]), HEARTS);
});

test("one requesting member without a zone blocks the whole team", async () => {
  const requester = await seedRequester(["sinchon"]);
  await db
    .collection("users")
    .doc(requester.uids[2])
    .update({ onboarding: { grade: "1학년" } });
  const candidate = await seedCandidate({ userZones: ["sinchon"] });
  await seedRecs(requester, [candidate]);

  await assert.rejects(
    spin(requester),
    (error: { code?: string; message?: string }) =>
      error.code === "failed-precondition" &&
      String(error.message).includes("생활권")
  );
});

test("a candidate team without a zone is never offered", async () => {
  const requester = await seedRequester(["sinchon"]);
  // legacy group document: no per-member zones, no derived field
  const legacy = await seedCandidate({
    userZones: ["sinchon"],
    memberZones: null,
    sharedZones: null,
  });
  // users lost their zone, group document never had one
  const zoneless = await seedCandidate({ userZones: undefined });
  await seedRecs(requester, [legacy, zoneless]);

  await assert.rejects(spin(requester), isCode("failed-precondition"));
  assert.equal(await resultCountFor(requester), 0);
});

test("a zone forged by the client is never what approves a match", async () => {
  // 1) zones in the callable payload are ignored
  const requester = await seedRequester(["sinchon"]);
  const cross = await seedCandidate({ userZones: ["songdo"] });
  await seedRecs(requester, [cross]);
  await assert.rejects(
    spin(requester, {
      campusLifeZones: ["songdo"],
      sharedCampusLifeZones: ["songdo"],
      onboarding: { campusLifeZones: ["songdo"] },
    }),
    isCode("failed-precondition")
  );

  // 2) a non-canonical value written to the caller's own document is not a
  //    wildcard: it is no zone at all
  const forger = await seedRequester(["sinchon", "songdo", "*"]);
  const candidate = await seedCandidate({ userZones: ["songdo"] });
  await seedRecs(forger, [candidate]);
  await assert.rejects(
    spin(forger),
    (error: { code?: string; message?: string }) =>
      error.code === "failed-precondition" &&
      String(error.message).includes("생활권")
  );
  assert.equal(await resultCountFor(forger), 0);
});

test("team members with inconsistent zones make the team unmatchable", async () => {
  const requester = await seedRequester(["sinchon"]);
  // the derived field claims sinchon, one member is songdo-only
  const inconsistent = await seedCandidate({
    userZones: ["sinchon"],
    memberZones: [["sinchon"], ["sinchon"], ["songdo"]],
    sharedZones: ["sinchon"],
  });
  await seedRecs(requester, [inconsistent]);
  await assert.rejects(spin(requester), isCode("failed-precondition"));

  // and on the requesting side
  const mixed = await seedRequester(["sinchon"]);
  await db
    .collection("users")
    .doc(mixed.uids[1])
    .update({ onboarding: { campusLifeZones: ["songdo"] } });
  const candidate = await seedCandidate({ userZones: ["sinchon"] });
  await seedRecs(mixed, [candidate]);
  await assert.rejects(
    spin(mixed),
    (error: { code?: string; message?: string }) =>
      error.code === "failed-precondition" &&
      String(error.message).includes("생활권")
  );
});

test("a group synced by Functions only (member zones, no derived field) is a candidate", async () => {
  const requester = await seedRequester(["sinchon"]);
  const candidate = await seedCandidate({
    userZones: ["sinchon"],
    sharedZones: null,
  });
  await seedRecs(requester, [candidate]);
  assert.equal(matchedGroupId(await spin(requester)), candidate.id);
});

test("a dual-zone team bridges, a stale derived field does not override members", async () => {
  const requester = await seedRequester(["songdo"]);
  const dual = await seedCandidate({
    userZones: ["sinchon", "songdo"],
    sharedZones: ["sinchon"], // stale: describes an older membership
  });
  await seedRecs(requester, [dual]);
  const outcome = await spin(requester);
  assert.equal(matchedGroupId(outcome), dual.id);
});

test("RES-21: the candidate's group changes zone between selection and commit", async () => {
  const requester = await seedRequester(["sinchon"]);
  const candidate = await seedCandidate({ userZones: ["sinchon"] });
  await seedRecs(requester, [candidate]);

  await assert.rejects(
    withMutationBeforeNextTransaction(
      async () => {
        await db
          .collection("meetingGroups")
          .doc(candidate.id)
          .update({
            sharedCampusLifeZones: ["songdo"],
            membersSnapshot: candidate.uids.map((uid) => ({
              uid,
              displayName: uid,
              isVerified: true,
              campusLifeZones: ["songdo"],
            })),
          });
      },
      () => spin(requester)
    ),
    isCode("resource-exhausted")
  );
  assert.equal(await resultCountFor(requester), 0);
  assert.equal(await resultCountFor(candidate), 0);
  assert.equal(await hearts(requester.uids[0]), HEARTS);
});

test("RES-21: a candidate member's own zone changes between selection and commit", async () => {
  const requester = await seedRequester(["sinchon"]);
  const candidate = await seedCandidate({ userZones: ["sinchon"] });
  await seedRecs(requester, [candidate]);

  await assert.rejects(
    withMutationBeforeNextTransaction(
      async () => {
        // the group document is untouched (stale copy still says sinchon)
        await db
          .collection("users")
          .doc(candidate.uids[1])
          .update({ onboarding: { campusLifeZones: ["songdo"] } });
      },
      () => spin(requester)
    ),
    isCode("resource-exhausted")
  );
  assert.equal(await resultCountFor(requester), 0);
  assert.equal(await hearts(requester.uids[0]), HEARTS);
});

test("RES-21: the candidate gains a member of the requesting team before commit", async () => {
  const requester = await seedRequester(["sinchon"]);
  const candidate = await seedCandidate({ userZones: ["sinchon"] });
  await seedRecs(requester, [candidate]);

  await assert.rejects(
    withMutationBeforeNextTransaction(
      async () => {
        const uids = [candidate.uids[0], candidate.uids[1], requester.uids[2]];
        await db
          .collection("meetingGroups")
          .doc(candidate.id)
          .update({
            memberUids: uids,
            membersSnapshot: uids.map((uid) => ({
              uid,
              displayName: uid,
              isVerified: true,
              campusLifeZones: ["sinchon"],
            })),
          });
      },
      () => spin(requester)
    ),
    isCode("resource-exhausted")
  );
  assert.equal(await resultCountFor(requester), 0);
  assert.equal(await hearts(requester.uids[0]), HEARTS);
});

test("RES-21: the candidate stops being eligible before commit", async () => {
  const requester = await seedRequester(["sinchon"]);
  const candidate = await seedCandidate({ userZones: ["sinchon"] });
  await seedRecs(requester, [candidate]);

  await assert.rejects(
    withMutationBeforeNextTransaction(
      async () => {
        await db
          .collection("meetingGroups")
          .doc(candidate.id)
          .update({ isEligibleForMeetingRec: false });
      },
      () => spin(requester)
    ),
    isCode("resource-exhausted")
  );
  assert.equal(await resultCountFor(requester), 0);
});

test("RES-21: the requesting team loses its zone before commit", async () => {
  const requester = await seedRequester(["sinchon"]);
  const candidate = await seedCandidate({ userZones: ["sinchon"] });
  await seedRecs(requester, [candidate]);

  await assert.rejects(
    withMutationBeforeNextTransaction(
      async () => {
        await db
          .collection("users")
          .doc(requester.uids[1])
          .update({ onboarding: { campusLifeZones: ["songdo"] } });
      },
      () => spin(requester)
    ),
    (error: { code?: string; message?: string }) =>
      error.code === "failed-precondition" &&
      String(error.message).includes("생활권")
  );
  assert.equal(await resultCountFor(requester), 0);
  assert.equal(await hearts(requester.uids[0]), HEARTS);
});

test("when the first candidate fails the re-check, the next eligible one is used", async () => {
  const requester = await seedRequester(["sinchon"]);
  const first = await seedCandidate({ userZones: ["sinchon"] });
  const second = await seedCandidate({ userZones: ["sinchon"] });
  await seedRecs(requester, [first, second]);

  const outcome = await withMutationBeforeNextTransaction(
    async () => {
      await db
        .collection("users")
        .doc(first.uids[0])
        .update({ onboarding: { campusLifeZones: ["songdo"] } });
    },
    () => spin(requester)
  );
  assert.equal(matchedGroupId(outcome), second.id);
});

test("Play review partition isolation: a review team is never bound to a production team", async () => {
  const requester = await seedRequester(["sinchon"]);
  const reviewTeam = await seedCandidate({
    userZones: ["sinchon"],
    userExtra: { dataPartition: "play_review", loginDisabled: true },
  });
  await seedRecs(requester, [reviewTeam]);

  await assert.rejects(spin(requester), isCode("resource-exhausted"));
  assert.equal(await resultCountFor(requester), 0);
  assert.equal(await hearts(requester.uids[0]), HEARTS);

  // inside the review partition the same zone rule applies and matching works
  const reviewRequester = await seedRequester(["sinchon"], {
    dataPartition: "play_review",
  });
  const reviewSame = await seedCandidate({
    userZones: ["sinchon"],
    userExtra: { dataPartition: "play_review", loginDisabled: true },
  });
  const reviewCross = await seedCandidate({
    userZones: ["songdo"],
    userExtra: { dataPartition: "play_review", loginDisabled: true },
  });
  await seedRecs(reviewRequester, [reviewCross, reviewSame]);
  const reviewOutcome = await spin(reviewRequester);
  assert.equal(matchedGroupId(reviewOutcome), reviewSame.id);
});

test("a restricted candidate member makes the team unmatchable at commit", async () => {
  const requester = await seedRequester(["sinchon"]);
  const candidate = await seedCandidate({ userZones: ["sinchon"] });
  await seedRecs(requester, [candidate]);
  await db
    .collection("users")
    .doc(candidate.uids[0])
    .update({ status: "banned" });

  await assert.rejects(spin(requester), isCode("resource-exhausted"));
  assert.equal(await resultCountFor(requester), 0);
});

test("concurrent spins for one same-zone candidate bind it to exactly one team", async () => {
  const first = await seedRequester(["sinchon"]);
  const second = await seedRequester(["sinchon"]);
  const candidate = await seedCandidate({ userZones: ["sinchon"] });
  const cross = await seedCandidate({ userZones: ["songdo"] });
  await seedRecs(first, [candidate, cross]);
  await seedRecs(second, [candidate, cross]);

  const outcomes = await Promise.allSettled([spin(first), spin(second)]);
  const won = outcomes.filter((outcome) => outcome.status === "fulfilled");
  assert.equal(won.length, 1, "exactly one team gets the only eligible candidate");
  for (const outcome of won) {
    assert.equal(
      matchedGroupId(
        (outcome as PromiseFulfilledResult<Record<string, unknown>>).value
      ),
      candidate.id
    );
  }
  const candidateLock = await db
    .collection("eventTeamMatchLocks")
    .doc(`${kstCompactDateKey()}_${candidate.id}`)
    .get();
  assert.equal(candidateLock.exists, true);
  const crossLock = await db
    .collection("eventTeamMatchLocks")
    .doc(`${kstCompactDateKey()}_${cross.id}`)
    .get();
  assert.equal(crossLock.exists, false, "the cross-zone team is never bound");
  const spent =
    2 * HEARTS - (await hearts(first.uids[0])) - (await hearts(second.uids[0]));
  assert.equal(spent, 20, "only the winning spin is charged");
});

test("team meeting request: accept is refused when the zones diverged after the spin", async () => {
  const requester = await seedRequester(["sinchon"]);
  const candidate = await seedCandidate({ userZones: ["sinchon"] });
  await seedRecs(requester, [candidate]);
  const outcome = await spin(requester);
  const created = (await run(createTeamMeetingRequest, requester.uids[0], {
    sourceResultId: String(outcome.resultId),
    viewerGroupId: requester.id,
  })) as Record<string, unknown>;
  assert.equal(created.status, "pending");

  // a member of the target team moved to the other zone before accepting
  await db
    .collection("users")
    .doc(candidate.uids[2])
    .update({ onboarding: { campusLifeZones: ["songdo"] } });

  await assert.rejects(
    run(respondTeamMeetingRequest, candidate.uids[0], {
      requestId: String(created.requestId),
      accept: true,
    }),
    isCode("failed-precondition")
  );
  const matches = await db
    .collection("eventThreeVsThreeMatches")
    .where("leftTeamId", "in", [requester.id, candidate.id])
    .get();
  const matchesRight = await db
    .collection("eventThreeVsThreeMatches")
    .where("rightTeamId", "in", [requester.id, candidate.id])
    .get();
  assert.equal(matches.size + matchesRight.size, 0, "no match is created");
  const requestSnap = await db
    .collection("eventTeamMeetingRequests")
    .doc(String(created.requestId))
    .get();
  assert.equal(requestSnap.data()?.status, "pending");

  // declining is still possible
  const declined = (await run(respondTeamMeetingRequest, candidate.uids[0], {
    requestId: String(created.requestId),
    accept: false,
  })) as Record<string, unknown>;
  assert.notEqual(declined.status, "accepted");
});

test("team meeting request: accept is refused when a group document lost its zone", async () => {
  const requester = await seedRequester(["sinchon"]);
  const candidate = await seedCandidate({ userZones: ["sinchon"] });
  await seedRecs(requester, [candidate]);
  const outcome = await spin(requester);
  const created = (await run(createTeamMeetingRequest, requester.uids[0], {
    sourceResultId: String(outcome.resultId),
    viewerGroupId: requester.id,
  })) as Record<string, unknown>;

  await db
    .collection("meetingGroups")
    .doc(candidate.id)
    .update({
      membersSnapshot: candidate.uids.map((uid) => ({
        uid,
        displayName: uid,
        isVerified: true,
        campusLifeZones: ["songdo"],
      })),
    });

  await assert.rejects(
    run(respondTeamMeetingRequest, candidate.uids[0], {
      requestId: String(created.requestId),
      accept: true,
    }),
    isCode("failed-precondition")
  );
});

test("team meeting request: same-zone teams are matched on accept", async () => {
  const requester = await seedRequester(["sinchon", "songdo"]);
  const candidate = await seedCandidate({ userZones: ["songdo"] });
  await seedRecs(requester, [candidate]);
  const outcome = await spin(requester);
  const created = (await run(createTeamMeetingRequest, requester.uids[0], {
    sourceResultId: String(outcome.resultId),
    viewerGroupId: requester.id,
  })) as Record<string, unknown>;
  const responded = (await run(respondTeamMeetingRequest, candidate.uids[0], {
    requestId: String(created.requestId),
    accept: true,
  })) as Record<string, unknown>;
  assert.equal(responded.status, "accepted");
  assert.ok(String(responded.matchId).length > 0);
});
