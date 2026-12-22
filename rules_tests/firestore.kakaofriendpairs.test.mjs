import test from "node:test";

import {
  anon,
  appSession,
  assertFails,
  assertSucceeds,
  emailLinkSession,
  getTestEnv,
  kakaoSession,
  withClearedDb,
} from "./helpers.mjs";

import {
  collection,
  collectionGroup,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  setDoc,
  Timestamp,
  updateDoc,
  where,
} from "firebase/firestore";

// ---------------------------------------------------------------------------
// Kakao friend one-time snapshot (kakao-friend-pairs-contract §2/§3/§10):
// - kakaoFriendPairs is a server-only social-graph materialization. It must
//   be denied for EVERY client session, including a member of the pair
//   reading their own pair doc (learning "we are Kakao friends" about the
//   other member is exactly the leak the deny-all prevents).
// - users/{uid}.kakaoFriendSnapshot and .kakaoFriendAvoidanceEnabled are
//   server-written only (callables); the owner's own session must not be
//   able to forge them (e.g. faking a "completed" snapshot to skip the
//   one-time snapshot gate).
// - OWNER-Q-06: recommendationExclusions is server-only for the owner too.
//   A target id is the uid of a Kakao friend, a successful get is a
//   membership test for a guessed uid, and a list is the size of the friend
//   set. The exclusion is applied on the server, so no client reads it.
// ---------------------------------------------------------------------------

const ME = "app_user_1000";
const OTHER = "app_user_2000";
const THIRD = "app_user_3000";
const MY_EMAIL = "me@yonsei.ac.kr";

// Same construction as buildRecommendationExclusionPairId: sorted join.
const PAIR_ID = [ME, OTHER].sort().join("_");

function seed() {
  return withClearedDb(async (db) => {
    await setDoc(doc(db, "users", ME), {
      kakaoUserId: ME,
      isStudentVerified: true,
      studentEmail: MY_EMAIL,
      nickname: "나",
    });
    await setDoc(doc(db, "users", OTHER), {
      kakaoUserId: OTHER,
      isStudentVerified: true,
      studentEmail: "other@yonsei.ac.kr",
      nickname: "상대",
    });
    // A pair doc whose memberUids CONTAINS the caller (ME) — reads must
    // still be denied.
    await setDoc(doc(db, "kakaoFriendPairs", PAIR_ID), {
      pairId: PAIR_ID,
      memberUids: [ME, OTHER].sort(),
      source: "kakao_friend_snapshot",
      discoveredByUids: [ME],
      avoidanceEnabledBy: [ME],
      avoidanceActive: true,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
      schemaVersion: 1,
    });
    // Materialized exclusion for the regression test below.
    await setDoc(doc(db, "recommendationExclusions", ME, "targets", OTHER), {
      pairId: PAIR_ID,
      userIds: [ME, OTHER].sort(),
      source: "kakao_friend_pair",
      reason: "kakao_friend_avoidance",
      active: true,
      enabledBy: { [ME]: true, [OTHER]: false },
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });
  });
}

test.after(async () => {
  const env = await getTestEnv();
  await env.cleanup();
});

// ---------------------------------------------------------------------------
// kakaoFriendPairs — denied for every session, including own-member docs
// ---------------------------------------------------------------------------

function pairOps(db) {
  const newPairId = [ME, THIRD].sort().join("_");
  return [
    // get: a doc whose memberUids contains the caller's own uid.
    () => getDoc(doc(db, "kakaoFriendPairs", PAIR_ID)),
    // list: whole collection.
    () => getDocs(collection(db, "kakaoFriendPairs")),
    // list: even scoped to "my own pairs".
    () =>
      getDocs(
        query(
          collection(db, "kakaoFriendPairs"),
          where("memberUids", "array-contains", ME)
        )
      ),
    // create.
    () =>
      setDoc(doc(db, "kakaoFriendPairs", newPairId), {
        pairId: newPairId,
        memberUids: [ME, THIRD].sort(),
        source: "kakao_friend_snapshot",
        discoveredByUids: [ME],
        avoidanceEnabledBy: [],
        avoidanceActive: false,
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
        schemaVersion: 1,
      }),
    // update: e.g. flipping avoidance state on an existing own pair.
    () =>
      updateDoc(doc(db, "kakaoFriendPairs", PAIR_ID), {
        avoidanceEnabledBy: [],
        avoidanceActive: false,
        updatedAt: Timestamp.now(),
      }),
    // delete.
    () => deleteDoc(doc(db, "kakaoFriendPairs", PAIR_ID)),
  ];
}

test("kakaoFriendPairs denies anon, email-link, kakao and appSession clients (incl. own-member docs)", async () => {
  await seed();

  for (const db of [
    await anon(),
    await emailLinkSession(ME, MY_EMAIL),
    await kakaoSession(ME),
    await appSession(ME),
  ]) {
    for (const op of pairOps(db)) {
      await assertFails(op());
    }
  }
});

// ---------------------------------------------------------------------------
// users snapshot/preference fields — not writable by the owner's own session
// ---------------------------------------------------------------------------

test("owner sessions cannot forge kakaoFriendSnapshot or kakaoFriendAvoidanceEnabled on their users doc", async () => {
  await seed();

  for (const db of [await kakaoSession(ME), await appSession(ME)]) {
    // Faking a completed snapshot would skip the one-time snapshot gate.
    await assertFails(
      updateDoc(doc(db, "users", ME), {
        kakaoFriendSnapshot: {
          status: "completed",
          pairCount: 0,
          schemaVersion: 1,
        },
        updatedAt: Timestamp.now(),
      })
    );
    // The avoidance preference is server-written via callable only.
    await assertFails(
      updateDoc(doc(db, "users", ME), {
        kakaoFriendAvoidanceEnabled: true,
        updatedAt: Timestamp.now(),
      })
    );
    // Merge-writes must not slip through either.
    await assertFails(
      setDoc(
        doc(db, "users", ME),
        { kakaoFriendSnapshot: { status: "completed" } },
        { merge: true }
      )
    );
    // Control: the same session CAN still update an allowlisted field, so
    // the denials above are about the fields, not the session.
    await assertSucceeds(
      updateDoc(doc(db, "users", ME), {
        nickname: "새 닉네임",
        updatedAt: Timestamp.now(),
      })
    );
  }
});

// ---------------------------------------------------------------------------
// OWNER-Q-06 — recommendationExclusions: no client read of any kind.
//
// Replaces "regression: recommendationExclusions targets are owner-readable,
// never client-writable": the owner's read is what the owner decided against
// (it handed the client the uids of the member's Kakao friends). The write
// denials of that test are kept unchanged below.
// ---------------------------------------------------------------------------

/** Every way a client could try to learn a friend's uid, a pair or a count. */
function exclusionProbes(db, viewer) {
  const targets = collection(db, "recommendationExclusions", viewer, "targets");
  const group = collectionGroup(db, "targets");
  const pairId = [ME, OTHER].sort().join("_");
  return {
    "get of an existing target (membership test for a known uid)": () =>
      getDoc(doc(db, "recommendationExclusions", viewer, "targets", OTHER)),
    "get of a guessed target that does not exist": () =>
      getDoc(doc(db, "recommendationExclusions", viewer, "targets", THIRD)),
    "get of the parent document": () =>
      getDoc(doc(db, "recommendationExclusions", viewer)),
    "list of the targets (the friend set and its size)": () => getDocs(targets),
    "list limited to one document (is the set empty?)": () =>
      getDocs(query(targets, limit(1))),
    "list of the parent collection": () =>
      getDocs(collection(db, "recommendationExclusions")),
    "where active == true": () =>
      getDocs(query(targets, where("active", "==", true))),
    "where source": () =>
      getDocs(query(targets, where("source", "==", "kakao_friend_pair"))),
    "where pairId (a testable id of the pair)": () =>
      getDocs(query(targets, where("pairId", "==", pairId))),
    "where userIds array-contains me": () =>
      getDocs(query(targets, where("userIds", "array-contains", viewer))),
    "where userIds array-contains the other member": () =>
      getDocs(query(targets, where("userIds", "array-contains", OTHER))),
    "where enabledBy.<me>": () =>
      getDocs(query(targets, where(`enabledBy.${viewer}`, "==", true))),
    "order by updatedAt": () =>
      getDocs(query(targets, orderBy("updatedAt", "desc"), limit(5))),
    "collection group over every targets collection": () => getDocs(group),
    "collection group filtered to my own pairs": () =>
      getDocs(query(group, where("userIds", "array-contains", viewer))),
    "collection group filtered by pairId": () =>
      getDocs(query(group, where("pairId", "==", pairId))),
  };
}

test("Q-06: the owner cannot read its own recommendation exclusions in any way (get, list, where, collection group)", async () => {
  await seed();

  for (const [label, db] of [
    ["kakao session", await kakaoSession(ME)],
    ["app session", await appSession(ME)],
    ["email-link session", await emailLinkSession(ME, MY_EMAIL)],
  ]) {
    for (const [probe, run] of Object.entries(exclusionProbes(db, ME))) {
      await assertFails(run()).catch((error) => {
        throw new Error(`${label}: ${probe} was allowed (${error.message})`);
      });
    }
  }
});

test("Q-06: the other member, a third member and an anonymous client cannot read them either", async () => {
  await seed();

  for (const [label, db, viewer] of [
    ["the other member of the pair", await appSession(OTHER), ME],
    ["the other member, own path", await appSession(OTHER), OTHER],
    ["a third member", await appSession(THIRD), ME],
    ["anonymous", await anon(), ME],
  ]) {
    for (const [probe, run] of Object.entries(exclusionProbes(db, viewer))) {
      await assertFails(run()).catch((error) => {
        throw new Error(`${label}: ${probe} was allowed (${error.message})`);
      });
    }
  }
});

test("Q-06: the same member still reads what a client is meant to read (the rule is not a blanket outage)", async () => {
  await seed();
  await withSeededFeed();

  const db = await appSession(ME);
  await assertSucceeds(getDoc(doc(db, "users", ME)));
  await assertSucceeds(
    getDoc(doc(db, "modelRecs", ME, "daily", "20261223", "sources", "rrf"))
  );
  await assertSucceeds(getDoc(doc(db, "dailyRecs", ME, "days", "20261223")));
  // ... and nobody else's feed.
  await assertFails(
    getDoc(doc(db, "modelRecs", OTHER, "daily", "20261223", "sources", "rrf"))
  );
  await assertFails(getDoc(doc(db, "dailyRecs", OTHER, "days", "20261223")));
});

async function withSeededFeed() {
  const env = await getTestEnv();
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    for (const uid of [ME, OTHER]) {
      await setDoc(
        doc(db, "modelRecs", uid, "daily", "20261223", "sources", "rrf"),
        { status: "ready", items: [{ uid: THIRD, rank: 1 }] }
      );
      await setDoc(doc(db, "dailyRecs", uid, "days", "20261223"), {
        status: "ready",
        items: [{ uid: THIRD, rank: 1 }],
      });
    }
  });
}

test("recommendationExclusions targets are never client-writable", async () => {
  await seed();

  for (const db of [await kakaoSession(ME), await appSession(ME)]) {
    // Create is denied even for the owner — writes belong to the callables.
    await assertFails(
      setDoc(doc(db, "recommendationExclusions", ME, "targets", THIRD), {
        pairId: [ME, THIRD].sort().join("_"),
        userIds: [ME, THIRD].sort(),
        source: "kakao_friend_pair",
        reason: "kakao_friend_avoidance",
        active: true,
        enabledBy: { [ME]: true, [THIRD]: false },
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
      })
    );
    // Update/delete of an existing doc are denied for the owner too.
    await assertFails(
      updateDoc(doc(db, "recommendationExclusions", ME, "targets", OTHER), {
        active: false,
      })
    );
    await assertFails(
      deleteDoc(doc(db, "recommendationExclusions", ME, "targets", OTHER))
    );
  }
});
