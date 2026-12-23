import test from "node:test";
import assert from "node:assert/strict";

import {
  assertFails,
  assertSucceeds,
  anon,
  getTestEnv,
  kakaoSession,
  seedActiveUser,
  withClearedDb as clearDb,
} from "./helpers.mjs";

import {
  doc,
  deleteDoc,
  getDoc,
  getDocs,
  collection,
  collectionGroup,
  query,
  setDoc,
  updateDoc,
  where,
} from "firebase/firestore";

const ALICE = "kakao_alice";
const BOB = "kakao_bob";

// Every principal of this file is an account in good standing, so a denial
// below is the rule under test, not a missing users document.
async function withClearedDb(seed) {
  return clearDb(async (db) => {
    for (const uid of [ALICE, BOB]) await seedActiveUser(db, uid);
    if (seed) await seed(db);
  });
}

// node --test runs each file in its own process, so this file needs its own
// teardown or the run hangs holding an emulator connection.
test.after(async () => {
  const env = await getTestEnv();
  await env.cleanup();
});

function blockRef(db, ownerUid, targetUid) {
  return doc(db, "blocks", ownerUid, "targets", targetUid);
}

// ---------------------------------------------------------------------------
// Blocks must be server-written
// ---------------------------------------------------------------------------

test("a client cannot create a one-directional block on itself", async () => {
  await withClearedDb();
  const alice = await kakaoSession(ALICE);

  // Allowing this lets a client block without the mutual reverse edge, which
  // is exactly the asymmetry reportAndBlockUser exists to prevent.
  await assertFails(
    setDoc(blockRef(alice, ALICE, BOB), {
      fromUserId: ALICE,
      toUserId: BOB,
    })
  );
});

test("a client cannot write into another user's block list", async () => {
  await withClearedDb();
  const alice = await kakaoSession(ALICE);

  await assertFails(
    setDoc(blockRef(alice, BOB, ALICE), {
      fromUserId: BOB,
      toUserId: ALICE,
    })
  );
});

test("an unauthenticated client cannot write blocks", async () => {
  await withClearedDb();
  const guest = await anon();

  await assertFails(
    setDoc(blockRef(guest, ALICE, BOB), { fromUserId: ALICE, toUserId: BOB })
  );
});

// ---------------------------------------------------------------------------
// G11 / AUD-05: the owner reads only the edges the owner chose
// ---------------------------------------------------------------------------

const CAROL = "kakao_carol";
const DAVE = "kakao_dave";
const ERIN = "kakao_erin";

/**
 * ALICE's edges, one of every kind the server writes:
 *   BOB    reported by ALICE                         -> ownerVisible
 *   CAROL  a contact match                           -> hidden
 *   DAVE   reported ALICE (reverse edge of a report) -> hidden
 *   ERIN   a block carried over to ERIN's new account: the shape
 *          safety/blockCarryover.ts writes (source copied, no marker) -> hidden
 */
async function seedEveryEdgeKind(db) {
  await setDoc(blockRef(db, ALICE, BOB), {
    fromUserId: ALICE, toUserId: BOB, reason: "user_report", source: "report", ownerVisible: true,
  });
  await setDoc(blockRef(db, BOB, ALICE), {
    fromUserId: BOB, toUserId: ALICE, reason: "user_report", source: "report_mutual",
  });
  await setDoc(blockRef(db, ALICE, CAROL), {
    fromUserId: ALICE, toUserId: CAROL, reason: "contact_block", source: "contacts",
  });
  await setDoc(blockRef(db, ALICE, DAVE), {
    fromUserId: ALICE, toUserId: DAVE, reason: "user_report", source: "report_mutual",
  });
  await setDoc(blockRef(db, ALICE, ERIN), {
    fromUserId: ALICE, toUserId: ERIN, reason: "user_report", source: "report",
    dataPartition: "production", reviewFixture: false,
  });
}

const visibleEdges = (db, uid) =>
  query(collection(db, "blocks", uid, "targets"), where("ownerVisible", "==", true));

test("G11: the current client's list returns only the edges the owner chose", async () => {
  await withClearedDb(seedEveryEdgeKind);
  const alice = await kakaoSession(ALICE);

  const own = await assertSucceeds(getDocs(visibleEdges(alice, ALICE)));
  assert.deepEqual(own.docs.map((entry) => entry.id), [BOB]);
  await assertSucceeds(getDoc(blockRef(alice, ALICE, BOB)));

  // The reported side has no edge it chose: the list is empty, not refused.
  const bob = await kakaoSession(BOB);
  const reported = await assertSucceeds(getDocs(visibleEdges(bob, BOB)));
  assert.equal(reported.size, 0);
});

test("G11: a contact match, the reverse edge of a report and a carried-over block are unreadable", async () => {
  await withClearedDb(seedEveryEdgeKind);
  const alice = await kakaoSession(ALICE);

  // The list every earlier build sent, and every filter that is not the
  // contract: refused as a whole.
  await assertFails(getDocs(collection(alice, "blocks", ALICE, "targets")));
  await assertFails(getDocs(query(
    collection(alice, "blocks", ALICE, "targets"),
    where("source", "in", ["report", "report_mutual", "block"]),
  )));
  await assertFails(getDocs(query(collection(alice, "blocks", ALICE, "targets"), where("source", "==", "contacts"))));
  await assertFails(getDocs(query(collection(alice, "blocks", ALICE, "targets"), where("ownerVisible", "==", false))));
  await assertFails(getDocs(query(collection(alice, "blocks", ALICE, "targets"), where("toUserId", "==", CAROL))));
  await assertFails(getDocs(query(collectionGroup(alice, "targets"), where("fromUserId", "==", ALICE))));

  // A hidden edge and a missing edge answer alike: no existence oracle.
  await assertFails(getDoc(blockRef(alice, ALICE, CAROL)));
  await assertFails(getDoc(blockRef(alice, ALICE, DAVE)));
  await assertFails(getDoc(blockRef(alice, ALICE, ERIN)));
  await assertFails(getDoc(blockRef(alice, ALICE, "kakao_nobody")));

  // The parent document and other people's edges.
  await assertFails(getDoc(doc(alice, "blocks", ALICE)));
  await assertFails(getDoc(blockRef(alice, BOB, ALICE)));
  await assertFails(getDocs(visibleEdges(alice, BOB)));
  const guest = await anon();
  await assertFails(getDocs(visibleEdges(guest, ALICE)));
});

test("G11: no client removes or rewrites a block edge, its own included", async () => {
  await withClearedDb(seedEveryEdgeKind);
  const alice = await kakaoSession(ALICE);
  const bob = await kakaoSession(BOB);

  // Removing one direction left the reverse edge behind, which neither the
  // account-deletion clean-up nor the carry-over looks for.
  await assertFails(deleteDoc(blockRef(alice, ALICE, BOB)));
  await assertFails(deleteDoc(blockRef(bob, BOB, ALICE)));
  await assertFails(deleteDoc(blockRef(alice, ALICE, CAROL)));
  await assertFails(deleteDoc(blockRef(alice, ALICE, "kakao_nobody")));
  await assertFails(deleteDoc(blockRef(alice, BOB, ALICE)));
  await assertFails(deleteDoc(doc(alice, "blocks", ALICE)));

  // A client cannot mark an edge as its own either.
  await assertFails(updateDoc(blockRef(alice, ALICE, CAROL), { ownerVisible: true }));
  await assertFails(setDoc(blockRef(alice, ALICE, "kakao_nobody"), {
    fromUserId: ALICE, toUserId: "kakao_nobody", source: "report", ownerVisible: true,
  }));
});

// ---------------------------------------------------------------------------
// Reports must be server-written
// ---------------------------------------------------------------------------

test("a client cannot create a report directly", async () => {
  await withClearedDb();
  const alice = await kakaoSession(ALICE);

  // Direct creation would skip the mutual block written alongside the report.
  await assertFails(
    setDoc(doc(alice, "reports", "r1"), {
      reporterId: ALICE,
      reportedId: BOB,
      reason: "harassment",
      status: "pending",
    })
  );
});

test("reports stay unreadable and immutable for clients", async () => {
  await withClearedDb(async (db) => {
    await setDoc(doc(db, "reports", "r1"), {
      reporterId: ALICE,
      reportedId: BOB,
      reason: "harassment",
      status: "pending",
    });
  });

  const alice = await kakaoSession(ALICE);
  const bob = await kakaoSession(BOB);

  await assertFails(getDoc(doc(alice, "reports", "r1")));
  await assertFails(getDoc(doc(bob, "reports", "r1")));
  await assertFails(setDoc(doc(bob, "reports", "r1"), { status: "dismissed" }));
  await assertFails(deleteDoc(doc(bob, "reports", "r1")));
});

// ---------------------------------------------------------------------------
// OWNER-Q-05: edges of unknown origin
// ---------------------------------------------------------------------------

test("OWNER-Q-05: an edge of unknown origin is never listed or readable — only the server's boolean marker shows an edge to its owner", async () => {
  const unknown = {
    // Written before the marker existed: nothing says where the edge came from.
    kakao_legacy_bare: { blockedAt: new Date() },
    kakao_legacy_pair: { fromUserId: ALICE, toUserId: "kakao_legacy_pair", reason: "user_report" },
    kakao_legacy_block: { fromUserId: ALICE, toUserId: "kakao_legacy_block", source: "block" },
    kakao_unknown_source: { fromUserId: ALICE, toUserId: "kakao_unknown_source", source: "something_else" },
    // A direct-looking source without the marker is still not the owner's to see (no back-fill).
    kakao_report_unmarked: { fromUserId: ALICE, toUserId: "kakao_report_unmarked", reason: "user_report", source: "report" },
    // Anything but the boolean true is not the marker.
    kakao_marker_string: { fromUserId: ALICE, toUserId: "kakao_marker_string", source: "report", ownerVisible: "true" },
    kakao_marker_number: { fromUserId: ALICE, toUserId: "kakao_marker_number", source: "report", ownerVisible: 1 },
    kakao_marker_null: { fromUserId: ALICE, toUserId: "kakao_marker_null", source: "report", ownerVisible: null },
    kakao_marker_false: { fromUserId: ALICE, toUserId: "kakao_marker_false", source: "report", ownerVisible: false },
    kakao_marker_map: { fromUserId: ALICE, toUserId: "kakao_marker_map", source: "report", ownerVisible: { value: true } },
    // A contact match stays hidden whatever else it carries.
    kakao_contact: { fromUserId: ALICE, toUserId: "kakao_contact", reason: "contact_block", source: "contacts" },
  };
  await withClearedDb(async (db) => {
    for (const [target, data] of Object.entries(unknown)) await setDoc(blockRef(db, ALICE, target), data);
    // The one new direct block, as reportAndBlockUser writes it.
    await setDoc(blockRef(db, ALICE, BOB), {
      fromUserId: ALICE, toUserId: BOB, reason: "user_report", source: "report", ownerVisible: true,
    });
  });
  const alice = await kakaoSession(ALICE);
  const listed = await assertSucceeds(getDocs(visibleEdges(alice, ALICE)));
  assert.deepEqual(listed.docs.map((entry) => entry.id), [BOB], "only the direct block the owner made");
  for (const target of Object.keys(unknown)) {
    await assertFails(getDoc(blockRef(alice, ALICE, target)), target);
    // The owner cannot turn one into a visible edge (no client back-fill).
    await assertFails(updateDoc(blockRef(alice, ALICE, target), { ownerVisible: true }), `${target}: mark`);
    await assertFails(setDoc(blockRef(alice, ALICE, target), { ownerVisible: true }, { merge: true }), `${target}: merge mark`);
  }
  // Queries that would reach them are refused as a whole.
  for (const value of ["true", 1, null, false]) {
    await assertFails(getDocs(query(collection(alice, "blocks", ALICE, "targets"), where("ownerVisible", "==", value))), String(value));
  }
  await assertFails(getDocs(query(collection(alice, "blocks", ALICE, "targets"), where("ownerVisible", "in", [true, "true"]))));
  await assertFails(getDocs(query(collection(alice, "blocks", ALICE, "targets"), where("ownerVisible", "!=", false))));
  // Nobody else sees any of them, the visible one included.
  const bob = await kakaoSession(BOB);
  await assertFails(getDoc(blockRef(bob, ALICE, BOB)));
  await assertFails(getDocs(visibleEdges(bob, ALICE)));
});
