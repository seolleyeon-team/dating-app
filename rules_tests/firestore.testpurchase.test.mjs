/**
 * AUD-15 regression pins (requested by the purchases work): the purchase
 * ledgers, the test-purchase designation / ledger / holds and the test heart
 * balance are written by the server only.
 *
 * No rule names these collections: the final `match /{document=**}` deny
 * covers them, and the two `users/{uid}` update branches are key allow-lists
 * that do not contain the balance fields. These tests fail if a later rule
 * edit opens any of them.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  anon,
  assertFails,
  assertSucceeds,
  getTestEnv,
  kakaoSession,
  seedActiveUser,
  withClearedDb,
} from "./helpers.mjs";

import {
  collection,
  collectionGroup,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where,
} from "firebase/firestore";

const OWNER = "kakao_tp_owner";
const OTHER = "kakao_tp_other";
const SUSPENDED = "kakao_tp_suspended";
const REVIEWER = "play-reviewer-v1";

/** Top-level, server-only: [collection, document id, fields]. Every document names OWNER. */
const SERVER_ONLY = [
  ["iapTestPurchaseDesignations", OWNER, { uid: OWNER, role: "developer", status: "active" }],
  ["iapTestTransactions", "key_test_1", { uid: OWNER, userId: OWNER, productId: "hearts_10", status: "granted" }],
  ["iapPurchaseHolds", "key_hold_1", { uid: OWNER, userId: OWNER, status: "held" }],
  ["testHeartTransactions", "tx_test_1", { uid: OWNER, userId: OWNER, amount: 10 }],
  ["iapTransactions", "key_live_1", { uid: OWNER, userId: OWNER, productId: "hearts_10", status: "granted" }],
  ["iapRefundEvents", "key_refund_1", { uid: OWNER, userId: OWNER, status: "processed" }],
  ["heartTransactions", "tx_live_1", { uid: OWNER, userId: OWNER, amount: 10 }],
];

async function seed(db) {
  await seedActiveUser(db, OWNER, { nickname: "소유자", testHeartBalance: 30, testHeartBalanceUpdatedAt: new Date() });
  await seedActiveUser(db, OTHER);
  await seedActiveUser(db, SUSPENDED, {
    status: "suspended", loginDisabled: true, isActive: false, testHeartBalance: 30, testHeartBalanceUpdatedAt: new Date(),
  });
  await setDoc(doc(db, "users", REVIEWER), {
    accountType: "google_play_review", dataPartition: "play_review", reviewAccess: true, reviewProfileReady: true,
  });
  for (const [name, id, data] of SERVER_ONLY) await setDoc(doc(db, name, id), data);
  await setDoc(doc(db, "users", OWNER, "iapRefundDebts", "debt_1"), { uid: OWNER, amount: 10, status: "open" });
}

async function sessions() {
  const env = await getTestEnv();
  return [
    ["the owner (verified, active)", await kakaoSession(OWNER), OWNER],
    ["another verified user", await kakaoSession(OTHER), OTHER],
    ["the Play Review session", env.authenticatedContext(REVIEWER, {
      appSession: true, playReviewer: true, dataPartition: "play_review",
    }).firestore(), REVIEWER],
    ["an unauthenticated client", await anon(), "guest"],
  ];
}

test.after(async () => {
  const env = await getTestEnv();
  await env.cleanup();
});

for (const [name, id, data] of SERVER_ONLY) {
  test(`AUD-15 ${name}: no client reads or writes it — owner named in the document, another user, the review session, a guest`, async () => {
    await withClearedDb(seed);
    for (const [who, db, uid] of await sessions()) {
      await assertFails(getDoc(doc(db, name, id)), `${who} get`);
      await assertFails(getDoc(doc(db, name, uid)), `${who} get by own id`);
      await assertFails(getDocs(collection(db, name)), `${who} list`);
      await assertFails(getDocs(query(collection(db, name), where("uid", "==", uid))), `${who} list own`);
      await assertFails(getDocs(query(collection(db, name), where("userId", "==", uid))), `${who} list own (userId)`);
      await assertFails(setDoc(doc(db, name, `forged_${uid}`), { ...data, uid, userId: uid }), `${who} create`);
      await assertFails(setDoc(doc(db, name, uid), { ...data, uid, userId: uid }), `${who} create at own id`);
      await assertFails(updateDoc(doc(db, name, id), { status: "active" }), `${who} update`);
      await assertFails(setDoc(doc(db, name, id), { status: "revoked" }, { merge: true }), `${who} merge`);
      await assertFails(deleteDoc(doc(db, name, id)), `${who} delete`);
    }
  });
}

test("AUD-15 users/{uid}/iapRefundDebts: no client reads or writes it, the owner included", async () => {
  await withClearedDb(seed);
  for (const [who, db, uid] of await sessions()) {
    const debts = collection(db, "users", OWNER, "iapRefundDebts");
    await assertFails(getDoc(doc(debts, "debt_1")), `${who} get`);
    await assertFails(getDocs(debts), `${who} list`);
    await assertFails(getDocs(query(collectionGroup(db, "iapRefundDebts"), where("uid", "==", uid))), `${who} group`);
    await assertFails(setDoc(doc(debts, `forged_${uid}`), { uid, amount: 0, status: "paid" }), `${who} create`);
    await assertFails(updateDoc(doc(debts, "debt_1"), { status: "paid" }), `${who} update`);
    await assertFails(updateDoc(doc(debts, "debt_1"), { amount: 0 }), `${who} amount`);
    await assertFails(deleteDoc(doc(debts, "debt_1")), `${who} delete`);
  }
});

test("AUD-15 users/{uid}: the test heart balance is server-written — the owner reads it and never writes it, alone or next to an allowed key", async () => {
  await withClearedDb(seed);
  const owner = await kakaoSession(OWNER);
  const me = doc(owner, "users", OWNER);
  for (const patch of [
    { testHeartBalance: 999 },
    { testHeartBalance: 0 },
    { testHeartBalance: deleteField() },
    { testHeartBalanceUpdatedAt: new Date() },
    { testHeartBalanceUpdatedAt: deleteField() },
    { testHeartBalance: 999, testHeartBalanceUpdatedAt: new Date() },
    { nickname: "x", testHeartBalance: 1 },
    { nickname: "x", testHeartBalanceUpdatedAt: new Date() },
    { notificationSettings: { chat: false }, testHeartBalance: 1 },
    { legalConsents: { version: "x" }, testHeartBalance: deleteField() },
    { "onboarding.mbti": "ENFP", onboardingUpdatedAt: new Date(), testHeartBalance: 31 },
  ]) {
    await assertFails(updateDoc(me, patch), JSON.stringify(Object.keys(patch)));
    await assertFails(setDoc(me, patch, { merge: true }), `merge ${JSON.stringify(Object.keys(patch))}`);
  }
  // The control: the same allowed keys without the balance are accepted.
  await assertSucceeds(updateDoc(me, { nickname: "x" }));
  await assertSucceeds(updateDoc(me, { notificationSettings: { chat: false } }));
  // The owner reads the balance with the rest of the own document; nobody else reads the document.
  const stored = (await assertSucceeds(getDoc(me))).data();
  assert.equal(stored.testHeartBalance, 30);
  for (const [who, db] of (await sessions()).slice(1)) {
    await assertFails(getDoc(doc(db, "users", OWNER)), `${who} reads the owner's document`);
    await assertFails(updateDoc(doc(db, "users", OWNER), { testHeartBalance: 999 }), `${who} writes the owner's balance`);
  }
});

test("AUD-15 users/{uid}: the personal-data branch of a restricted account does not carry the test heart balance either", async () => {
  await withClearedDb(seed);
  const suspended = await kakaoSession(SUSPENDED);
  const me = doc(suspended, "users", SUSPENDED);
  for (const patch of [
    { testHeartBalance: 999 },
    { testHeartBalance: deleteField() },
    { testHeartBalanceUpdatedAt: new Date() },
    { notificationSettings: { chat: false }, testHeartBalance: 999 },
    { privacySettings: { showOnline: false }, privacySettingsUpdatedAt: new Date(), testHeartBalanceUpdatedAt: deleteField() },
    { legalConsents: { version: "x" }, updatedAt: new Date(), testHeartBalance: 0 },
  ]) {
    await assertFails(updateDoc(me, patch), JSON.stringify(Object.keys(patch)));
  }
  // The control: what that branch does allow is still accepted, and the balance is untouched.
  await assertSucceeds(updateDoc(me, { notificationSettings: { chat: false }, notificationSettingsUpdatedAt: new Date() }));
  assert.equal((await assertSucceeds(getDoc(me))).data().testHeartBalance, 30);
});
