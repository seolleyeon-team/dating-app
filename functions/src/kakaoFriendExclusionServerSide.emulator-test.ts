/**
 * OWNER-Q-06 — the Kakao-friend exclusion is applied by the server on every
 * path, and no friend's uid, no pair and no size of the friend set reaches a
 * client.
 *
 * The client cannot read `recommendationExclusions` (Rules: see
 * rules_tests/firestore.kakaofriendpairs.test.mjs), so it cannot filter its
 * own feed. These tests run the real callables and triggers against the real
 * Firestore engine and read back every document a client CAN read:
 *
 *   modelRecs/{uid}/daily/{today|yesterday}/sources/{rrf|clip|svd|knn}
 *   dailyRecs/{uid}/days/{today|yesterday}
 *   users/{uid}/recommendationRefreshes/{today|yesterday}
 *   users/{uid}                       (kakaoFriendSnapshot)
 *
 * Run (repo root):
 *   bash .tmp/lead-tools/bin/emu.sh firestore demo-match-kakaofeed \
 *     "node --test functions/<outDir>/kakaoFriendExclusionServerSide.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { getFirestore, Timestamp } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}

// index.ts performs initializeApp(); only import here.
import "./index";
import { kakaoIdentityHash } from "./kakaoIdentityLink";
import {
  createCreateKakaoFriendPairsOnceFunction,
  createSetKakaoFriendAvoidanceEnabledFunction,
} from "./kakaoFriendPairs";
import { scrubKakaoFriendSnapshotCounts } from "./kakaoFriendSnapshotCountScrub";
import { SCRUB_CONFIRMATION, parseScrubCliArgs } from "./kakaoFriendSnapshotCountScrubCli";
import {
  applyExclusionsToFeedDocument,
  createDailyRecExclusionTrigger,
  createModelRecSourceExclusionTrigger,
  createRecommendationExclusionEdgeTrigger,
  filterUidsVisibleToViewer,
  removeTargetsFromViewerFeed,
} from "./recommendationFeedExclusion";
import {
  ONE_TO_ONE_REFRESH_COST_HEARTS,
  ONE_TO_ONE_REFRESH_PRODUCT,
  createPurchaseRecommendationRefreshFunction,
} from "./recommendationRefresh";
import { kstDateKeyCompact } from "./shared/kstDate";

type Runnable = { run: (request: unknown) => Promise<unknown> };
const db = getFirestore();
const T0 = Date.now();
let seq = 0;
const fresh = (p: string) => `${p}_matchkfx_${T0.toString(36)}_${++seq}`;
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date();
const TODAY = kstDateKeyCompact(NOW);
const YESTERDAY = kstDateKeyCompact(new Date(NOW.getTime() - DAY));
const SOURCES = ["rrf", "clip", "svd", "knn"] as const;

async function seedUser(uid: string, extra: Record<string, unknown> = {}) {
  await db.collection("users").doc(uid).set({
    status: "active",
    isActive: true,
    isStudentVerified: true,
    initialSetupComplete: true,
    heartBalance: 20,
    onboarding: { campusLifeZones: ["sinchon"] },
    ...extra,
  });
  await db.collection("publicProfiles").doc(uid).set({
    status: "active",
    isActive: true,
    isStudentVerified: true,
    onboarding: { campusLifeZones: ["sinchon"] },
  });
}

/** Links a Kakao account to a member the way linkKakaoFriendIdentity does. */
async function linkKakao(uid: string): Promise<string> {
  const kakaoUserId = `9${(T0 % 1_000_000_000).toString()}${++seq}`;
  await db.collection("kakaoIdentities").doc(kakaoIdentityHash(kakaoUserId)).set({ appUserId: uid });
  return kakaoUserId;
}

const sourceRef = (viewer: string, dateKey: string, algo: string) =>
  db.collection("modelRecs").doc(viewer).collection("daily").doc(dateKey).collection("sources").doc(algo);
const dailyRef = (viewer: string, dateKey: string) =>
  db.collection("dailyRecs").doc(viewer).collection("days").doc(dateKey);
const refreshRef = (viewer: string, dateKey: string) =>
  db.collection("users").doc(viewer).collection("recommendationRefreshes").doc(dateKey);
const exclusionRef = (viewer: string, target: string) =>
  db.collection("recommendationExclusions").doc(viewer).collection("targets").doc(target);
const items = (...uids: string[]) => uids.map((uid, index) => ({ uid, rank: index + 1, score: 1 - index / 100 }));

/** Every client-readable feed document of `viewer`, filled with `uids`. */
async function seedFeed(viewer: string, uids: string[]) {
  const writes: Promise<unknown>[] = [];
  for (const dateKey of [TODAY, YESTERDAY]) {
    for (const algo of SOURCES) {
      writes.push(
        sourceRef(viewer, dateKey, algo).set({
          status: "ready",
          items: items(...uids),
          policy: { campusLifeZone: "enforced" },
        }),
      );
    }
    writes.push(dailyRef(viewer, dateKey).set({ status: "ready", items: items(...uids.slice(0, 3)) }));
    writes.push(
      refreshRef(viewer, dateKey).set({
        product: ONE_TO_ONE_REFRESH_PRODUCT,
        dateKey,
        algo: "rrf",
        costHearts: ONE_TO_ONE_REFRESH_COST_HEARTS,
        displayCandidateUids: uids.slice(0, 3),
        displayCandidateRanks: [4, 5, 6],
        status: "completed",
        createdAt: Timestamp.now(),
      }),
    );
  }
  await Promise.all(writes);
}

/** Every uid a client of `viewer` can read out of its feed documents. */
async function clientVisibleUids(viewer: string): Promise<Set<string>> {
  const seen = new Set<string>();
  for (const dateKey of [TODAY, YESTERDAY]) {
    const refs = [...SOURCES.map((algo) => sourceRef(viewer, dateKey, algo)), dailyRef(viewer, dateKey)];
    for (const snap of await db.getAll(...refs)) {
      for (const item of (snap.get("items") as { uid: string }[] | undefined) ?? []) seen.add(item.uid);
    }
    const refresh = await refreshRef(viewer, dateKey).get();
    for (const uid of (refresh.get("displayCandidateUids") as string[] | undefined) ?? []) seen.add(uid);
  }
  return seen;
}

function assertNoLeak(value: unknown, forbidden: string[], label: string) {
  const text = JSON.stringify(value);
  for (const secret of forbidden) {
    assert.equal(text.includes(secret), false, `${label} must not contain a friend's id`);
  }
}

function snapshotFunction(friendsOf: Record<string, string[]>) {
  return createCreateKakaoFriendPairsOnceFunction({
    db,
    verifyKakaoAccessToken: async (token) => ({ userId: token }),
    fetchFriends: async (token) => friendsOf[token] ?? [],
  }) as unknown as Runnable;
}
const toggleFunction = createSetKakaoFriendAvoidanceEnabledFunction({ db }) as unknown as Runnable;
const call = (fn: Runnable, uid: string, data: Record<string, unknown>) =>
  fn.run({ data, auth: { uid, token: {} }, rawRequest: {} }) as Promise<Record<string, unknown>>;

/** caller + two member friends + one stranger, all with a full feed. */
async function seedCircle(callerExtra: Record<string, unknown> = {}) {
  const [caller, friendA, friendB, stranger] = [fresh("caller"), fresh("frienda"), fresh("friendb"), fresh("stranger")];
  await seedUser(caller, callerExtra);
  await Promise.all([seedUser(friendA), seedUser(friendB), seedUser(stranger)]);
  const callerKakao = await linkKakao(caller);
  const friendKakao = [await linkKakao(friendA), await linkKakao(friendB)];
  await Promise.all([
    seedFeed(caller, [friendA, stranger, friendB]),
    seedFeed(friendA, [caller, stranger, friendB]),
    seedFeed(friendB, [stranger, caller, friendA]),
    seedFeed(stranger, [caller, friendA, friendB]),
  ]);
  // A Kakao friend who is no member: no mapping, never a pair.
  const outsiderKakao = `8${(T0 % 1_000_000_000).toString()}${++seq}`;
  return { caller, friendA, friendB, stranger, callerKakao, friends: [...friendKakao, outsiderKakao] };
}

test("Q-06: the one-time snapshot takes every member friend out of every readable feed document, and answers with no id and no count", async () => {
  const c = await seedCircle({ kakaoFriendAvoidanceEnabled: true });
  const snapshot = snapshotFunction({ [c.callerKakao]: c.friends });

  const answer = await call(snapshot, c.caller, { kakaoAccessToken: c.callerKakao });

  // The answer: a flag and nothing else. No uid, no pair, no number.
  assert.deepEqual(answer, { completed: true });
  assertNoLeak(answer, [c.friendA, c.friendB, ...c.friends], "the callable answer");

  // Candidate documents, yesterday's fallback, the daily top 3 and the paid
  // refresh record: only the stranger is left, in both directions.
  assert.deepEqual([...(await clientVisibleUids(c.caller))], [c.stranger]);
  assert.deepEqual([...(await clientVisibleUids(c.friendA))].sort(), [c.friendB, c.stranger].sort());
  assert.deepEqual([...(await clientVisibleUids(c.friendB))].sort(), [c.friendA, c.stranger].sort());
  // Nobody else's feed is touched.
  assert.deepEqual([...(await clientVisibleUids(c.stranger))].sort(), [c.caller, c.friendA, c.friendB].sort());

  // The paid record keeps uid and rank aligned.
  const refresh = (await refreshRef(c.caller, TODAY).get()).data() as Record<string, unknown>;
  assert.deepEqual(refresh.displayCandidateUids, [c.stranger]);
  assert.deepEqual(refresh.displayCandidateRanks, [5]);

  // The member's own document (client-readable): a state, no size.
  const own = (await db.collection("users").doc(c.caller).get()).data() as Record<string, unknown>;
  const state = own.kakaoFriendSnapshot as Record<string, unknown>;
  assert.equal(state.status, "completed");
  assert.deepEqual(Object.keys(state).sort(), ["completedAt", "schemaVersion", "startedAt", "status"]);
  assertNoLeak(own, [c.friendA, c.friendB, ...c.friends], "the member's own document");

  // The pairs exist on the server (positive control: the run did its work).
  assert.equal((await exclusionRef(c.caller, c.friendA).get()).get("active"), true);
  assert.equal((await exclusionRef(c.friendB, c.caller).get()).get("active"), true);
  assert.equal((await exclusionRef(c.caller, c.stranger).get()).exists, false);

  // A second call answers from the stored state: still no count.
  assert.deepEqual(await call(snapshot, c.caller, { kakaoAccessToken: c.callerKakao }), {
    completed: true,
    alreadyCompleted: true,
  });
});

test("Q-06: a pair count left on a member's document by an older build is not handed back", async () => {
  const caller = fresh("caller");
  await seedUser(caller, { kakaoFriendSnapshot: { status: "completed", pairCount: 7, schemaVersion: 1 } });
  const answer = await call(snapshotFunction({}), caller, { kakaoAccessToken: "unused" });
  assert.deepEqual(answer, { completed: true, alreadyCompleted: true });
});

test("Q-06: the avoidance stays the member's choice — off keeps friends recommendable, on removes them before the call answers, and the answer is the preference only", async () => {
  const c = await seedCircle({ kakaoFriendAvoidanceEnabled: false });
  await call(snapshotFunction({ [c.callerKakao]: c.friends }), c.caller, { kakaoAccessToken: c.callerKakao });

  // Nobody switched the avoidance on: pairs are known to the server, nothing
  // is excluded, the feeds are as the batch wrote them.
  assert.equal((await exclusionRef(c.caller, c.friendA).get()).exists, false);
  assert.deepEqual([...(await clientVisibleUids(c.caller))].sort(), [c.friendA, c.friendB, c.stranger].sort());

  const on = await call(toggleFunction, c.caller, { enabled: true });
  assert.deepEqual(on, { enabled: true });
  assert.deepEqual([...(await clientVisibleUids(c.caller))], [c.stranger]);
  assert.deepEqual([...(await clientVisibleUids(c.friendA))].sort(), [c.friendB, c.stranger].sort());
  assert.equal((await db.collection("users").doc(c.caller).get()).get("kakaoFriendAvoidanceEnabled"), true);

  const off = await call(toggleFunction, c.caller, { enabled: false });
  assert.deepEqual(off, { enabled: false });
  assert.equal((await exclusionRef(c.caller, c.friendA).get()).exists, false);
  assert.equal((await exclusionRef(c.friendA, c.caller).get()).exists, false);
});

test("Q-06: the friend's own switch is enough — the caller's feed loses the friend without the caller doing anything", async () => {
  const c = await seedCircle({ kakaoFriendAvoidanceEnabled: false });
  await call(snapshotFunction({ [c.callerKakao]: c.friends }), c.caller, { kakaoAccessToken: c.callerKakao });

  assert.deepEqual(await call(toggleFunction, c.friendA, { enabled: true }), { enabled: true });

  assert.deepEqual([...(await clientVisibleUids(c.caller))].sort(), [c.friendB, c.stranger].sort());
  assert.deepEqual([...(await clientVisibleUids(c.friendA))].sort(), [c.friendB, c.stranger].sort());
});

test("Q-06: every exclusion edge is applied whoever wrote it (trigger), an inactive edge changes nothing", async () => {
  const [viewer, friend, other] = [fresh("viewer"), fresh("friend"), fresh("other")];
  await Promise.all([seedFeed(viewer, [friend, other]), seedFeed(friend, [other, viewer])]);
  const trigger = createRecommendationExclusionEdgeTrigger(db) as unknown as Runnable;
  const event = async (owner: string, target: string) => ({
    params: { viewerUid: owner, targetUid: target },
    data: { after: await exclusionRef(owner, target).get() },
  });

  // Legacy shape, nobody enabled: not an exclusion.
  await exclusionRef(viewer, friend).set({ source: "kakao_talk_friend", enabledBy: { [viewer]: false, [friend]: false } });
  await trigger.run(await event(viewer, friend));
  assert.deepEqual([...(await clientVisibleUids(viewer))].sort(), [friend, other].sort());

  // Legacy shape, one member enabled (a writer that does not call the new
  // callables): both members' documents are cleaned from this one event.
  await exclusionRef(viewer, friend).set({ source: "kakao_talk_friend", enabledBy: { [viewer]: false, [friend]: true } });
  await trigger.run(await event(viewer, friend));
  assert.deepEqual([...(await clientVisibleUids(viewer))], [other]);
  assert.deepEqual([...(await clientVisibleUids(friend))], [other]);

  // Redelivery and a deleted edge are no-ops.
  await trigger.run(await event(viewer, friend));
  await exclusionRef(viewer, friend).delete();
  await trigger.run(await event(viewer, friend));
  assert.deepEqual([...(await clientVisibleUids(viewer))], [other]);

  // A malformed path parameter is ignored.
  await trigger.run({ params: { viewerUid: "a/b", targetUid: friend }, data: { after: await exclusionRef(viewer, friend).get() } });
});

test("Q-06: a feed document written by the batch from an older policy snapshot is filtered on write (modelRecs and dailyRecs)", async () => {
  const [viewer, friend, other] = [fresh("viewer"), fresh("friend"), fresh("other")];
  await exclusionRef(viewer, friend).set({ source: "kakao_friend_pair", active: true });
  const sourceTrigger = createModelRecSourceExclusionTrigger(db) as unknown as Runnable;
  const dailyTrigger = createDailyRecExclusionTrigger(db) as unknown as Runnable;

  // The batch loaded its policy before the exclusion existed and writes now.
  const tomorrow = kstDateKeyCompact(new Date(NOW.getTime() + DAY)); // any day, not only the two pruned ones
  await sourceRef(viewer, tomorrow, "rrf").set({ status: "ready", items: items(friend, other) });
  await dailyRef(viewer, tomorrow).set({ status: "ready", items: items(other, friend) });
  const written = async (ref: FirebaseFirestore.DocumentReference) => ({ after: await ref.get() });

  await sourceTrigger.run({
    params: { userId: viewer, dateKey: tomorrow, algo: "rrf" },
    data: await written(sourceRef(viewer, tomorrow, "rrf")),
  });
  await dailyTrigger.run({ params: { userId: viewer, dateKey: tomorrow }, data: await written(dailyRef(viewer, tomorrow)) });

  const uids = async (ref: FirebaseFirestore.DocumentReference) =>
    ((await ref.get()).get("items") as { uid: string }[]).map((item) => item.uid);
  assert.deepEqual(await uids(sourceRef(viewer, tomorrow, "rrf")), [other]);
  assert.deepEqual(await uids(dailyRef(viewer, tomorrow)), [other]);
  // Everything else of the document is untouched.
  assert.equal((await sourceRef(viewer, tomorrow, "rrf").get()).get("status"), "ready");

  // The trigger's own write fires it again: that run writes nothing (no loop).
  const before = (await sourceRef(viewer, tomorrow, "rrf").get()).updateTime?.toMillis();
  await sourceTrigger.run({
    params: { userId: viewer, dateKey: tomorrow, algo: "rrf" },
    data: await written(sourceRef(viewer, tomorrow, "rrf")),
  });
  assert.equal((await sourceRef(viewer, tomorrow, "rrf").get()).updateTime?.toMillis(), before);
  assert.equal(await applyExclusionsToFeedDocument(db, viewer, sourceRef(viewer, tomorrow, "rrf")), false);

  // A viewer without exclusions: no write at all.
  await sourceRef(other, tomorrow, "rrf").set({ status: "ready", items: items(friend, viewer) });
  assert.equal(await applyExclusionsToFeedDocument(db, other, sourceRef(other, tomorrow, "rrf")), false);
});

test("Q-06: a document rewritten by the batch between read and write is read again, not skipped", async () => {
  const [viewer, friend, other, late] = [fresh("viewer"), fresh("friend"), fresh("other"), fresh("late")];
  await seedFeed(viewer, [friend, other]);
  let interfered = 0;

  const changed = await removeTargetsFromViewerFeed(db, viewer, [friend], NOW, {
    beforeWrite: async (ref, attempt) => {
      // The batch replaces today's rrf document after it was read: once.
      if (attempt === 0 && ref.path === sourceRef(viewer, TODAY, "rrf").path) {
        interfered++;
        await ref.set({ status: "ready", items: items(late, friend, other) });
      }
    },
  });

  assert.equal(interfered, 1);
  assert.equal(changed > 0, true);
  const kept = ((await sourceRef(viewer, TODAY, "rrf").get()).get("items") as { uid: string }[]).map((i) => i.uid);
  // The friend is gone from the batch's NEW content, which is otherwise kept.
  assert.deepEqual(kept, [late, other]);
  assert.equal((await clientVisibleUids(viewer)).has(friend), false);
});

test("Q-06: the paid refresh never answers with an excluded friend — not when buying, not when replaying a purchase made before the exclusion", async () => {
  const purchase = createPurchaseRecommendationRefreshFunction(db, async (auth) => {
    if (!auth?.uid) throw new Error("unauthenticated");
    return { userId: auth.uid };
  }) as unknown as Runnable;
  type Refresh = { status: string; displayCandidateUids: string[] };
  const buy = (uid: string) =>
    purchase.run({ data: {}, auth: { uid, token: {} }, rawRequest: {} }) as Promise<Refresh>;

  // --- buying: the friend sits at rank 4, inside the paid window -----------
  const viewer = fresh("viewer");
  const candidates = Array.from({ length: 8 }, () => fresh("cand"));
  await seedUser(viewer);
  await Promise.all(candidates.map((uid) => seedUser(uid)));
  const friend = candidates[3];
  await sourceRef(viewer, TODAY, "rrf").set({
    status: "ready",
    items: items(...candidates),
    policy: { campusLifeZone: "enforced" },
  });
  await exclusionRef(viewer, friend).set({ source: "kakao_friend_pair", active: true });

  const bought = await buy(viewer);
  assert.equal(bought.status, "purchased");
  assert.equal(bought.displayCandidateUids.length, 3);
  assert.equal(bought.displayCandidateUids.includes(friend), false);
  // Nothing outside the result set: every id is one of the listed, not
  // excluded candidates, and the first three (the free window) are not it.
  const allowed = new Set(candidates.filter((uid) => uid !== friend).slice(3));
  for (const uid of bought.displayCandidateUids) assert.equal(allowed.has(uid), true);
  const stored = (await refreshRef(viewer, TODAY).get()).get("displayCandidateUids") as string[];
  assert.deepEqual(stored, bought.displayCandidateUids);

  // --- replay: one of the three becomes a friend AFTER the purchase --------
  const [lateFriend, ...rest] = bought.displayCandidateUids;
  // Only the edge exists; the feed documents have not been cleaned yet (the
  // callable must not depend on the trigger having run).
  await exclusionRef(viewer, lateFriend).set({ source: "kakao_talk_friend", enabledBy: { [lateFriend]: true } });
  const replay = await buy(viewer);
  assert.equal(replay.status, "already_purchased");
  assert.deepEqual(replay.displayCandidateUids, rest);

  // A block is filtered the same way, an inactive edge is not.
  await db.collection("blocks").doc(viewer).collection("targets").doc(rest[0]).set({ createdAt: Timestamp.now() });
  await exclusionRef(viewer, rest[1]).set({ source: "kakao_talk_friend", enabledBy: { [viewer]: false } });
  assert.deepEqual((await buy(viewer)).displayCandidateUids, [rest[1]]);
  assert.deepEqual(await filterUidsVisibleToViewer(db, viewer, [lateFriend, rest[0], rest[1], "bad/id"]), [rest[1]]);

  // No refund and no second charge on the replays.
  assert.equal(
    (await db.collection("users").doc(viewer).get()).get("heartBalance"),
    20 - ONE_TO_ONE_REFRESH_COST_HEARTS,
  );
});

test("Q-06 migration: the stored pair count is counted in a dry run and removed only with apply; nothing else of the document changes", async () => {
  const [withCount, completedClean, noSnapshot] = [fresh("old"), fresh("clean"), fresh("none")];
  await seedUser(withCount, {
    kakaoFriendSnapshot: { status: "completed", pairCount: 3, schemaVersion: 1, completedAt: Timestamp.now() },
  });
  await seedUser(completedClean, { kakaoFriendSnapshot: { status: "completed", schemaVersion: 1 } });
  await seedUser(noSnapshot);
  const stateOf = async (uid: string) =>
    (await db.collection("users").doc(uid).get()).get("kakaoFriendSnapshot") as Record<string, unknown> | undefined;

  const dry = await scrubKakaoFriendSnapshotCounts(db, { pageSize: 2 });
  assert.equal(dry.usersWithCount >= 1, true);
  assert.equal(dry.usersScrubbed, 0);
  assert.equal(dry.usersScanned >= 3, true);
  assert.equal((await stateOf(withCount))?.pairCount, 3); // a dry run writes nothing

  const applied = await scrubKakaoFriendSnapshotCounts(db, { apply: true, pageSize: 2 });
  assert.equal(applied.usersWithCount, dry.usersWithCount);
  assert.equal(applied.usersScrubbed, dry.usersWithCount);
  const scrubbed = (await stateOf(withCount)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(scrubbed).sort(), ["completedAt", "schemaVersion", "status"]);
  assert.equal(scrubbed.status, "completed"); // the one-time snapshot is NOT reopened
  assert.deepEqual(await stateOf(completedClean), { status: "completed", schemaVersion: 1 });
  assert.equal(await stateOf(noSnapshot), undefined);
  assert.equal((await db.collection("users").doc(withCount).get()).get("heartBalance"), 20);

  // Idempotent.
  const again = await scrubKakaoFriendSnapshotCounts(db, { apply: true });
  assert.equal(again.usersWithCount, 0);
  assert.equal(again.usersScrubbed, 0);

  // The CLI writes only with the explicit confirmation, and never reaches
  // production without the explicit flag.
  assert.deepEqual(parseScrubCliArgs(["--project", "demo-x"], {}), { project: "demo-x", apply: false });
  assert.equal("error" in parseScrubCliArgs(["--project", "seolleyeon-final"], {}), true);
  assert.equal("error" in parseScrubCliArgs(["--project", "demo-x", "--apply"], {}), true);
  assert.equal("error" in parseScrubCliArgs(["--project", "demo-x", "--apply", "--confirm", "yes"], {}), true);
  assert.deepEqual(
    parseScrubCliArgs(["--project", "seolleyeon-final", "--allow-production", "--apply", "--confirm", SCRUB_CONFIRMATION], {}),
    { project: "seolleyeon-final", apply: true },
  );
});
