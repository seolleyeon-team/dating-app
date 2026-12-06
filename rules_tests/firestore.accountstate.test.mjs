/**
 * RES-05 — a sanctioned account cannot perform the main direct Firestore
 * writes for likes and asks while its ID token is still valid (≤ 1 h).
 *
 * The gate reads the caller's own users/{uid} (server-owned fields only) and
 * mirrors functions/src/accountStatePolicy.ts classifyAccountState.
 *
 * NEW-24 (2026-12-04): RES-05 gated like / super_like, ask creation and the
 * ask read-mark only. Every interaction action is gated now (nope / view /
 * message too); the other direct-write paths are pinned in
 * firestore.directwrites.test.mjs.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  appSession,
  assertFails,
  assertSucceeds,
  getTestEnv,
  kakaoSession,
  seedActiveUser,
  withClearedDb,
} from "./helpers.mjs";

import { doc, serverTimestamp, setDoc, updateDoc } from "firebase/firestore";

const ALICE = "kakao_alice";
const BOB = "kakao_bob";
const REVIEWER = "play-reviewer-v1";
const FIXTURE = "play-fixture-b-01";

test.after(async () => {
  const env = await getTestEnv();
  await env.cleanup();
});

/** Restricted states exactly as the server writes them, plus every single
 * flag classifyAccountState honours on its own. */
const RESTRICTED = {
  // decideCommunityReport("suspend")
  suspended: { status: "suspended", loginDisabled: true, isActive: false, moderationActionType: "indefinite_suspension" },
  // decideCommunityReport("ban")
  banned: { status: "banned", loginDisabled: true, isActive: false, moderationActionType: "permanent_ban" },
  // avatarCleanup lockAccountForDeletion (deletion in progress)
  deletion_in_progress: { status: "deleting", isWithdrawn: true, loginDisabled: true, canRejoin: false, profileVisible: false },
  withdrawn: { status: "withdrawn", isWithdrawn: true },
  // one signal at a time
  status_banned_only: { status: "banned" },
  status_suspended_cased: { status: " Suspended " },
  status_blocked: { status: "blocked" },
  status_deleted: { status: "deleted" },
  status_restricted_rejoin: { status: "restricted_rejoin" },
  account_status_alias: { accountStatus: "banned" },
  flag_is_banned: { isBanned: true },
  flag_is_suspended: { isSuspended: true },
  flag_is_withdrawn: { isWithdrawn: true },
  flag_is_deleted: { isDeleted: true },
  login_disabled_only: { loginDisabled: true },
  inactive_only: { isActive: false },
};

const like = (from, to, extra = {}) => ({
  fromUserId: from, toUserId: to, action: "like", source: "profile_specific_detail_screen",
  metadata: null, createdAt: serverTimestamp(), ...extra,
});
const ask = (from, to, extra = {}) => ({
  fromUserId: from, toUserId: to, text: "질문이 있어요", status: "sent",
  createdAt: serverTimestamp(), updatedAt: serverTimestamp(), readAt: null,
  sourceScreen: "profile_specific_detail_screen", ...extra,
});
const readMark = () => ({ status: "read", readAt: serverTimestamp(), updatedAt: serverTimestamp() });

async function seedPair(db, aliceOverrides = {}) {
  await seedActiveUser(db, ALICE, aliceOverrides);
  await seedActiveUser(db, BOB);
  // An ask Bob sent to Alice earlier, still unread.
  await setDoc(doc(db, "asks", "from_bob"), {
    fromUserId: BOB, toUserId: ALICE, text: "안녕", status: "sent", readAt: null,
  });
}

test("active account: like, super_like, ask and the ask read-mark are accepted (every client write shape)", async () => {
  await withClearedDb((db) => seedPair(db));
  for (const session of [await kakaoSession(ALICE), await appSession(ALICE)]) {
    await withClearedDb((db) => seedPair(db));
    // interaction_service.dart: one-shot decisions use a deterministic id + set().
    await assertSucceeds(setDoc(doc(session, "interactions", `${ALICE}_${BOB}_like`), like(ALICE, BOB)));
    await assertSucceeds(setDoc(doc(session, "interactions", `${ALICE}_${BOB}_super_like`), like(ALICE, BOB, { action: "super_like" })));
    // ask_service.dart sendAsk / markAsRead.
    await assertSucceeds(setDoc(doc(session, "asks", "a1"), ask(ALICE, BOB)));
    await assertSucceeds(updateDoc(doc(session, "asks", "from_bob"), readMark()));
  }
});

for (const [name, fields] of Object.entries(RESTRICTED)) {
  test(`${name}: like, super_like, ask and the ask read-mark are refused`, async () => {
    await withClearedDb((db) => seedPair(db, fields));
    const session = await kakaoSession(ALICE);
    await assertFails(setDoc(doc(session, "interactions", `${ALICE}_${BOB}_like`), like(ALICE, BOB)));
    await assertFails(setDoc(doc(session, "interactions", `${ALICE}_${BOB}_super_like`), like(ALICE, BOB, { action: "super_like" })));
    await assertFails(setDoc(doc(session, "asks", "a1"), ask(ALICE, BOB)));
    await assertFails(updateDoc(doc(session, "asks", "from_bob"), readMark()));
    // The canonical e-mail session is gated the same way.
    const canonical = await appSession(ALICE);
    await assertFails(setDoc(doc(canonical, "interactions", "c1"), like(ALICE, BOB)));
    await assertFails(setDoc(doc(canonical, "asks", "c2"), ask(ALICE, BOB)));
  });
}

test("a token issued BEFORE the sanction is refused as soon as the server writes it", async () => {
  const env = await withClearedDb((db) => seedPair(db));
  // One session object = one ID token, minted while the account was active.
  const session = await kakaoSession(ALICE);
  await assertSucceeds(setDoc(doc(session, "interactions", "before_like"), like(ALICE, BOB)));
  await assertSucceeds(setDoc(doc(session, "asks", "before_ask"), ask(ALICE, BOB)));

  await env.withSecurityRulesDisabled((ctx) =>
    setDoc(doc(ctx.firestore(), "users", ALICE), RESTRICTED.suspended, { merge: true })
  );
  await assertFails(setDoc(doc(session, "interactions", "after_like"), like(ALICE, BOB)));
  await assertFails(setDoc(doc(session, "interactions", "after_super"), like(ALICE, BOB, { action: "super_like" })));
  await assertFails(setDoc(doc(session, "asks", "after_ask"), ask(ALICE, BOB)));
  await assertFails(updateDoc(doc(session, "asks", "from_bob"), readMark()));

  // restoreCommunityAccount: the same token works again.
  await env.withSecurityRulesDisabled((ctx) =>
    setDoc(doc(ctx.firestore(), "users", ALICE), { status: "active", loginDisabled: false, isActive: true }, { merge: true })
  );
  await assertSucceeds(setDoc(doc(session, "interactions", "restored_like"), like(ALICE, BOB)));
  await assertSucceeds(updateDoc(doc(session, "asks", "from_bob"), readMark()));
});

test("the account-state fields are not client-writable: a sanctioned owner cannot switch the gate back on", async () => {
  await withClearedDb((db) => seedPair(db, { ...RESTRICTED.banned, isStudentVerified: true }));
  const session = await kakaoSession(ALICE);
  for (const patch of [
    { status: "active" }, { loginDisabled: false }, { isActive: true }, { isBanned: false },
    { isSuspended: false }, { isWithdrawn: false }, { isDeleted: false }, { accountStatus: "active" },
  ]) {
    await assertFails(updateDoc(doc(session, "users", ALICE), patch));
  }
  await assertFails(setDoc(doc(session, "interactions", "x"), like(ALICE, BOB)));
});

test("NEW-24: nope / view / message interactions are gated too (RES-05 had left them open)", async () => {
  const actions = () => [
    [`${ALICE}_${BOB}_nope`, like(ALICE, BOB, { action: "nope" })],
    ["v1", like(ALICE, BOB, { action: "view", source: "home" })],
    ["m1", like(ALICE, BOB, { action: "message", source: "chat", metadata: { messagePreview: "hi" } })],
  ];
  for (const state of ["suspended", "banned", "deletion_in_progress"]) {
    await withClearedDb((db) => seedPair(db, RESTRICTED[state]));
    const session = await kakaoSession(ALICE);
    for (const [id, data] of actions()) await assertFails(setDoc(doc(session, "interactions", id), data));
  }
  // An account in good standing keeps all three, under every other condition
  // (schema, sender, adult gate) as before.
  await withClearedDb((db) => seedPair(db));
  const session = await kakaoSession(ALICE);
  for (const [id, data] of actions()) await assertSucceeds(setDoc(doc(session, "interactions", id), data));
  await assertFails(setDoc(doc(session, "interactions", "v2"), like(BOB, ALICE, { action: "view" })));
  await assertFails(setDoc(doc(session, "interactions", "v3"), like(ALICE, BOB, { action: "poke" })));
});

test("a sanctioned RECIPIENT does not make a like or an ask to them succeed or fail differently (only the caller is gated)", async () => {
  await withClearedDb(async (db) => {
    await seedActiveUser(db, ALICE);
    await seedActiveUser(db, BOB, RESTRICTED.suspended);
  });
  const session = await kakaoSession(ALICE);
  await assertSucceeds(setDoc(doc(session, "interactions", "to_suspended"), like(ALICE, BOB)));
  await assertSucceeds(setDoc(doc(session, "asks", "to_suspended"), ask(ALICE, BOB)));
});

test("an account without a users document is refused (like, ask, read-mark)", async () => {
  await withClearedDb(async (db) => {
    await seedActiveUser(db, BOB);
    await setDoc(doc(db, "asks", "to_ghost"), { fromUserId: BOB, toUserId: "ghost", text: "x", status: "sent", readAt: null });
  });
  const ghost = await appSession("ghost");
  await assertFails(setDoc(doc(ghost, "interactions", "g1"), like("ghost", BOB)));
  await assertFails(setDoc(doc(ghost, "asks", "g2"), ask("ghost", BOB)));
  await assertFails(updateDoc(doc(ghost, "asks", "to_ghost"), readMark()));
});

test("the read-mark stays the recipient's own, one-way transition", async () => {
  await withClearedDb((db) => seedPair(db));
  const alice = await kakaoSession(ALICE);
  const bob = await kakaoSession(BOB);
  await assertFails(updateDoc(doc(bob, "asks", "from_bob"), readMark()), "the sender cannot mark it read");
  await assertFails(updateDoc(doc(alice, "asks", "from_bob"), { ...readMark(), text: "rewritten" }));
  await assertSucceeds(updateDoc(doc(alice, "asks", "from_bob"), readMark()));
  await assertFails(updateDoc(doc(alice, "asks", "from_bob"), readMark()), "already read");
});

// ---- Play Review partition ---------------------------------------------------

async function seedReview(db) {
  await seedActiveUser(db, ALICE);
  await seedActiveUser(db, BOB);
  await setDoc(doc(db, "users", REVIEWER), { kakaoUserId: REVIEWER, isActive: true, status: "active", dataPartition: "play_review" });
  // Fixtures carry loginDisabled so they can never sign in as a normal account.
  await setDoc(doc(db, "users", FIXTURE), { isActive: true, status: "active", dataPartition: "play_review", loginDisabled: true });
  await setDoc(doc(db, "asks", "fixture_to_reviewer"), {
    fromUserId: FIXTURE, toUserId: REVIEWER, text: "리뷰 질문", status: "sent", readAt: null, dataPartition: "play_review",
  });
}

async function reviewSession(uid) {
  const env = await getTestEnv();
  return env.authenticatedContext(uid, { appSession: true, playReviewer: true, dataPartition: "play_review" }).firestore();
}

test("Play Review sessions keep working: reviewer like / super_like / ask / read-mark, and the loginDisabled fixture session", async () => {
  await withClearedDb(seedReview);
  const reviewer = await reviewSession(REVIEWER);
  const review = { dataPartition: "play_review" };
  await assertSucceeds(setDoc(doc(reviewer, "interactions", `${REVIEWER}_${FIXTURE}_like`), like(REVIEWER, FIXTURE, review)));
  await assertSucceeds(setDoc(doc(reviewer, "interactions", `${REVIEWER}_${FIXTURE}_super_like`), like(REVIEWER, FIXTURE, { ...review, action: "super_like" })));
  await assertSucceeds(setDoc(doc(reviewer, "asks", "r_ask"), ask(REVIEWER, FIXTURE)));
  await assertSucceeds(updateDoc(doc(reviewer, "asks", "fixture_to_reviewer"), readMark()));
  // The fixture session is a review session too; its users doc carries loginDisabled.
  const fixture = await reviewSession(FIXTURE);
  await assertSucceeds(setDoc(doc(fixture, "interactions", `${FIXTURE}_${REVIEWER}_like`), like(FIXTURE, REVIEWER, review)));
});

test("partition isolation is unchanged: review and production cannot like or ask each other", async () => {
  await withClearedDb(seedReview);
  const reviewer = await reviewSession(REVIEWER);
  await assertFails(setDoc(doc(reviewer, "interactions", "x1"), like(REVIEWER, ALICE, { dataPartition: "play_review" })));
  await assertFails(setDoc(doc(reviewer, "asks", "x2"), ask(REVIEWER, ALICE)));
  const alice = await kakaoSession(ALICE);
  await assertFails(setDoc(doc(alice, "interactions", "x3"), like(ALICE, REVIEWER)));
  await assertFails(setDoc(doc(alice, "asks", "x4"), ask(ALICE, FIXTURE)));
  // A production account cannot borrow the review exemption with a forged partition field.
  await assertFails(setDoc(doc(alice, "interactions", "x5"), like(ALICE, BOB, { dataPartition: "play_review" })));
});

test("the review exemption is tied to the review session, not to the partition field of a production account", async () => {
  await withClearedDb(async (db) => {
    await seedActiveUser(db, BOB);
    // A sanctioned production account whose document claims the review partition.
    await seedActiveUser(db, ALICE, { ...RESTRICTED.banned, dataPartition: "play_review" });
  });
  const alice = await kakaoSession(ALICE);
  await assertFails(setDoc(doc(alice, "interactions", "y1"), like(ALICE, BOB)));
  await assertFails(setDoc(doc(alice, "asks", "y2"), ask(ALICE, BOB)));
  assert.ok(true);
});

// ---- RES-02: the sanction identity registry is server-only -------------------

test("sanctionIdentityRegistry is unreadable and unwritable for every client session", async () => {
  const id = `k1_${"a".repeat(64)}`;
  await withClearedDb(async (db) => {
    await seedActiveUser(db, ALICE);
    await setDoc(doc(db, "sanctionIdentityRegistry", id), { schemaVersion: 1, sanctionKind: "permanent_ban", status: "active" });
    await setDoc(doc(db, "admin", "ops"), { role: "admin" });
  });
  const { getDoc, getDocs, collection, deleteDoc } = await import("firebase/firestore");
  const env = await getTestEnv();
  const sessions = [
    env.unauthenticatedContext().firestore(),
    await kakaoSession(ALICE),
    await appSession(ALICE),
    await reviewSession(REVIEWER),
    env.authenticatedContext("ops", { admin: true, appSession: true }).firestore(),
  ];
  for (const session of sessions) {
    await assertFails(getDoc(doc(session, "sanctionIdentityRegistry", id)));
    await assertFails(getDocs(collection(session, "sanctionIdentityRegistry")));
    await assertFails(setDoc(doc(session, "sanctionIdentityRegistry", `k1_${"b".repeat(64)}`), { status: "lifted" }));
    await assertFails(updateDoc(doc(session, "sanctionIdentityRegistry", id), { status: "lifted" }));
    await assertFails(deleteDoc(doc(session, "sanctionIdentityRegistry", id)));
  }
});
