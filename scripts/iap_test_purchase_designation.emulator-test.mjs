/**
 * iap_test_purchase_designation + iap_test_purchase_inventory on the Firestore
 * emulator: the list is empty by default; a dry run writes nothing; add /
 * remove are idempotent and refuse every account the role does not fit;
 * removing a designation voids the test balance only; the real balance, the
 * real ledger and past grants are never written; the inventory tool reports
 * counts only and writes nothing.
 *
 *   firebase emulators:exec --only firestore --project demo-money-designation \
 *     "node --test scripts/iap_test_purchase_designation.emulator-test.mjs"
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { beforeEach } from "node:test";

import { UsageError, addRefusal, assertRunnable, main, parseArgs } from "./iap_test_purchase_designation.mjs";
import {
  UsageError as InventoryUsageError,
  classifyRealLedgerRecord,
  main as inventoryMain,
  parseArgs as parseInventoryArgs,
} from "./iap_test_purchase_inventory.mjs";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
const PROJECT = "demo-money-designation";
const require = createRequire(import.meta.url);
const admin = require("../functions/node_modules/firebase-admin");
if (admin.apps.length === 0) admin.initializeApp({ projectId: PROJECT });
const db = admin.firestore();
const ENV = { FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST };
const REVIEWER = "play-reviewer-v1";

const TOP_LEVEL = [
  "users", "iapTestPurchaseDesignations", "iapTransactions", "iapTestTransactions", "iapPurchaseHolds",
  "testHeartTransactions", "heartTransactions", "iapRefundEvents",
];

async function silent(fn) {
  const original = console.log;
  const printed = [];
  console.log = (...args) => printed.push(args.join(" "));
  try {
    return { report: await fn(), printed: printed.join("\n") };
  } finally {
    console.log = original;
  }
}
const tool = async (...args) => (await silent(() => main(["--project", PROJECT, ...args], ENV))).report;
const inventory = async () => (await silent(() => inventoryMain(["--project", PROJECT]))).report;

let seq = 0;
const tag = (p) => `${p}mdt${Date.now().toString(36)}${++seq}`;

async function dump() {
  const out = {};
  const visit = async (collection) => {
    for (const ref of await collection.listDocuments()) {
      const snap = await ref.get();
      if (snap.exists) out[ref.path] = JSON.stringify(snap.data());
      for (const sub of await ref.listCollections()) await visit(sub);
    }
  };
  for (const name of TOP_LEVEL) await visit(db.collection(name));
  return out;
}

async function wipe() {
  for (const name of TOP_LEVEL) await db.recursiveDelete(db.collection(name));
}

const ordinaryUser = (extra = {}) => ({
  status: "active", isActive: true, isStudentVerified: true, studentEmail: "fixture@yonsei.ac.kr",
  heartBalance: 30, ...extra,
});
const reviewUser = (extra = {}) => ({
  status: "active", isActive: true, accountType: "google_play_review", dataPartition: "play_review",
  reviewAccess: true, reviewProfileReady: true, heartBalance: 100, ...extra,
});
async function seedUser(data, uid = tag("u")) {
  await db.collection("users").doc(uid).set(data);
  return uid;
}

beforeEach(wipe);

test("arguments: the account is always named, apply needs the expected count, count never writes", () => {
  assert.throws(() => parseArgs([]), UsageError);
  assert.throws(() => parseArgs(["--action", "grant"]), /count, add or remove/);
  assert.throws(() => parseArgs(["--action", "add", "--role", "developer"]), /--uid or --uid-file is required/);
  assert.throws(() => parseArgs(["--action", "add", "--uid", "u1"]), /--role must be developer or review/);
  assert.throws(() => parseArgs(["--action", "add", "--uid", "u1", "--role", "tester"]), /--role must be/);
  assert.throws(() => parseArgs(["--action", "add", "--uid", "a/b", "--role", "developer"]), /one document id/);
  assert.throws(() => parseArgs(["--action", "add", "--uid", "x@yonsei.ac.kr", "--role", "developer"]), /one document id/);
  assert.throws(() => parseArgs(["--action", "remove", "--uid", "u1", "--role", "developer"]), /not used with --action remove/);
  assert.throws(() => parseArgs(["--action", "add", "--uid", "u1", "--role", "developer", "--apply"]), /--expect-designations/);
  assert.throws(() => parseArgs(["--action", "count", "--apply"]), /never writes/);
  assert.throws(() => parseArgs(["--action", "add", "--uid", "u1", "--role", "developer", "--all"]), /Unknown argument/);
  // An unknown positional value is never echoed (it could be a uid).
  assert.throws(() => parseArgs(["--action", "count", "some-uid-value"]), (e) => !e.message.includes("some-uid-value"));
  // Dry run is the default.
  assert.equal(parseArgs(["--action", "add", "--uid", "u1", "--role", "developer"]).apply, false);
  // --uid-file: the first non-empty line.
  const fromFile = parseArgs(["--action", "remove", "--uid-file", "f"], () => "\n  uid_from_file \nsecond\n");
  assert.equal(fromFile.uid, "uid_from_file");
  assert.throws(
    () => parseArgs(["--action", "remove", "--uid-file", "f"], () => { throw new Error("ENOENT C:/secret/path"); }),
    (e) => e instanceof UsageError && !e.message.includes("secret")
  );
});

test("project guard: allowlist, production needs --allow-production, nothing else outside the emulator", () => {
  const base = { action: "add", uid: "u1", role: "developer", expectDesignations: 0 };
  assert.throws(() => assertRunnable({ ...base, projectId: "", apply: false }, {}), /--project is required/);
  assert.throws(() => assertRunnable({ ...base, projectId: "some-other-project", apply: false }, {}), /allowlist/);
  assert.throws(() => assertRunnable({ ...base, projectId: "seolleyeon-final", apply: true }, {}), /--allow-production/);
  assert.throws(() => assertRunnable({ ...base, projectId: PROJECT, apply: true }, {}), /only be written through the emulator/);
  assert.doesNotThrow(() => assertRunnable({ ...base, projectId: "seolleyeon-final", apply: false }, {}));
  assert.doesNotThrow(() => assertRunnable({ ...base, projectId: "seolleyeon-final", apply: true, allowProduction: true }, {}));
  assert.doesNotThrow(() => assertRunnable({ ...base, projectId: PROJECT, apply: true }, ENV));
});

test("the list is empty by default and a dry run writes nothing", async () => {
  const uid = await seedUser(ordinaryUser());
  assert.deepEqual((await tool("--action", "count")).designationsBefore, { active: 0, developer: 0, review: 0, notActiveOrUnknown: 0 });
  const before = await dump();
  const report = await tool("--action", "add", "--role", "developer", "--uid", uid);
  assert.equal(report.mode, "dry-run");
  assert.equal(report.result, "would_add");
  assert.deepEqual(await dump(), before);
  const removal = await tool("--action", "remove", "--uid", uid);
  assert.equal(removal.result, "not_designated");
  assert.deepEqual(await dump(), before);
});

test("add: one record, idempotent, the expected count is checked, the output names no account", async () => {
  const uid = await seedUser(ordinaryUser());
  const userBefore = JSON.stringify((await db.collection("users").doc(uid).get()).data());
  await assert.rejects(
    tool("--action", "add", "--role", "developer", "--uid", uid, "--apply", "--expect-designations", "3"),
    /does not match the 0 active designation/
  );
  assert.equal((await db.collection("iapTestPurchaseDesignations").get()).size, 0);

  const { report, printed } = await silent(() =>
    main(["--project", PROJECT, "--action", "add", "--role", "developer", "--uid", uid, "--apply", "--expect-designations", "0"], ENV));
  assert.equal(report.result, "added");
  assert.deepEqual(report.designationsAfter, { active: 1, developer: 1, review: 0, notActiveOrUnknown: 0 });
  assert.equal(printed.includes(uid), false, "the uid is never printed");
  assert.equal(JSON.stringify(report).includes(uid), false);

  const record = (await db.collection("iapTestPurchaseDesignations").doc(uid).get()).data();
  assert.equal(record.uid, uid);
  assert.equal(record.role, "developer");
  assert.equal(record.status, "active");
  assert.equal(record.designatedBy, "operator_tool");
  // The account document itself is untouched: no balance, no flag.
  assert.equal(JSON.stringify((await db.collection("users").doc(uid).get()).data()), userBefore);

  const snapshot = await dump();
  const again = await tool("--action", "add", "--role", "developer", "--uid", uid, "--apply", "--expect-designations", "1");
  assert.equal(again.result, "already_designated");
  assert.deepEqual(await dump(), snapshot, "a repeat writes nothing");
});

test("add refuses every account the role does not fit, and writes nothing", async () => {
  const cases = [
    ["developer", await seedUser(ordinaryUser({ isStudentVerified: false })), "developer_role_needs_a_verified_account"],
    ["developer", await seedUser(ordinaryUser({ studentEmail: "x@gmail.com" })), "developer_role_needs_a_verified_account"],
    ["developer", await seedUser(ordinaryUser({ dataPartition: "play_review" })), "developer_role_needs_an_ordinary_account"],
    ["developer", await seedUser(reviewUser(), REVIEWER), "developer_role_needs_an_ordinary_account"],
    ["developer", await seedUser(ordinaryUser({ status: "suspended" })), "account_not_active"],
    ["developer", await seedUser(ordinaryUser({ isWithdrawn: true })), "account_not_active"],
    ["developer", await seedUser(ordinaryUser({ loginDisabled: true })), "account_not_active"],
    ["developer", await seedUser(ordinaryUser({ isActive: false })), "account_not_active"],
    ["developer", await seedUser(ordinaryUser({ status: "deleting" })), "account_not_active"],
    ["developer", tag("missing"), "user_document_missing"],
    ["review", await seedUser(ordinaryUser()), "review_role_needs_the_review_account"],
    ["review", await seedUser(ordinaryUser(reviewUser())), "review_role_needs_the_review_account"],
  ];
  const before = await dump();
  for (const [role, uid, refusal] of cases) {
    const report = await tool("--action", "add", "--role", role, "--uid", uid, "--apply", "--expect-designations", "0");
    assert.equal(report.result, "refused", `${role} / ${refusal}`);
    assert.equal(report.refusal, refusal);
  }
  assert.deepEqual(await dump(), before);

  // The review account without the complete review predicate is refused too.
  await db.collection("users").doc(REVIEWER).set(reviewUser({ reviewProfileReady: false }));
  const incomplete = await tool("--action", "add", "--role", "review", "--uid", REVIEWER, "--apply", "--expect-designations", "0");
  assert.equal(incomplete.refusal, "review_role_needs_the_review_account");
  assert.equal((await db.collection("iapTestPurchaseDesignations").get()).size, 0);
});

test("the pure refusal rule: nothing on the account document designates it", () => {
  const lookalike = ordinaryUser({ isDeveloper: true, role: "developer", accountType: "developer", betaTester: true });
  // A lookalike field neither helps nor is needed: the rule only checks that the role FITS.
  assert.equal(addRefusal("u1", "developer", lookalike), null);
  assert.equal(addRefusal("u1", "review", lookalike), "review_role_needs_the_review_account");
  assert.equal(addRefusal(REVIEWER, "review", reviewUser()), null);
  assert.equal(addRefusal(REVIEWER, "developer", reviewUser()), "developer_role_needs_an_ordinary_account");
  assert.equal(addRefusal("u1", "developer", null), "user_document_missing");
  assert.equal(addRefusal("u1", "developer", ordinaryUser({ accountStatus: "banned" })), "account_not_active");
});

test("the review account: an explicit entry, and only for the fixed review uid", async () => {
  await seedUser(reviewUser(), REVIEWER);
  const dry = await tool("--action", "add", "--role", "review", "--uid", REVIEWER);
  assert.equal(dry.result, "would_add");
  assert.equal((await db.collection("iapTestPurchaseDesignations").get()).size, 0, "not designated by default");
  const applied = await tool("--action", "add", "--role", "review", "--uid", REVIEWER, "--apply", "--expect-designations", "0");
  assert.equal(applied.result, "added");
  assert.deepEqual(applied.designationsAfter, { active: 1, developer: 0, review: 1, notActiveOrUnknown: 0 });
  const otherRole = await tool("--action", "add", "--role", "developer", "--uid", REVIEWER, "--apply", "--expect-designations", "1");
  assert.equal(otherRole.result, "refused");
});

test("a role change needs an explicit removal first", async () => {
  const uid = await seedUser(ordinaryUser());
  await db.collection("iapTestPurchaseDesignations").doc(uid).set({ uid, role: "review", status: "active" });
  const before = await dump();
  const report = await tool("--action", "add", "--role", "developer", "--uid", uid, "--apply", "--expect-designations", "1");
  assert.equal(report.result, "refused");
  assert.equal(report.refusal, "designated_with_the_other_role");
  assert.deepEqual(await dump(), before);
});

test("a malformed record is counted apart and replaced by an explicit add", async () => {
  const uid = await seedUser(ordinaryUser());
  await db.collection("iapTestPurchaseDesignations").doc(uid).set({ uid: "someone-else", role: "developer", status: "active" });
  const count = await tool("--action", "count");
  assert.deepEqual(count.designationsBefore, { active: 0, developer: 0, review: 0, notActiveOrUnknown: 1 });
  const report = await tool("--action", "add", "--role", "developer", "--uid", uid, "--apply", "--expect-designations", "0");
  assert.equal(report.result, "added");
  const record = (await db.collection("iapTestPurchaseDesignations").doc(uid).get()).data();
  assert.equal(record.uid, uid);
});

test("remove: deletes the record, voids the test balance only, idempotent", async () => {
  const uid = await seedUser(ordinaryUser({ heartBalance: 42, testHeartBalance: 25, heartRefundOutstanding: 7 }));
  const other = await seedUser(ordinaryUser({ heartBalance: 9, testHeartBalance: 11 }));
  await db.collection("iapTestPurchaseDesignations").doc(uid).set({ uid, role: "developer", status: "active" });
  await db.collection("iapTestPurchaseDesignations").doc(other).set({ uid: other, role: "developer", status: "active" });
  await db.collection("iapTransactions").doc("k1").set({ uid, platform: "ios", environment: "production", heartAmount: 30, status: "granted" });
  await db.collection("iapTestTransactions").doc("k2").set({ uid, platform: "ios", status: "granted", heartGranted: 30 });

  const before = await dump();
  const dry = await tool("--action", "remove", "--uid", uid);
  assert.equal(dry.result, "would_remove");
  assert.equal(dry.testBalanceVoided, 25);
  assert.deepEqual(await dump(), before);

  const applied = await tool("--action", "remove", "--uid", uid, "--apply", "--expect-designations", "2");
  assert.equal(applied.result, "removed");
  assert.equal(applied.testBalanceVoided, 25);
  assert.deepEqual(applied.designationsAfter, { active: 1, developer: 1, review: 0, notActiveOrUnknown: 0 });

  assert.equal((await db.collection("iapTestPurchaseDesignations").doc(uid).get()).exists, false);
  const user = (await db.collection("users").doc(uid).get()).data();
  assert.equal(user.testHeartBalance, 0);
  assert.equal(user.heartBalance, 42, "the real balance is untouched");
  assert.equal(user.heartRefundOutstanding, 7, "the real debt is untouched");
  const voids = await db.collection("testHeartTransactions").where("uid", "==", uid).get();
  assert.equal(voids.size, 1);
  assert.equal(voids.docs[0].get("type"), "test_balance_void");
  assert.equal(voids.docs[0].get("amount"), -25);
  assert.equal(voids.docs[0].get("wallet"), "test");

  // Everything else is exactly as before.
  const after = await dump();
  for (const [path, value] of Object.entries(before)) {
    if (path === `users/${uid}` || path === `iapTestPurchaseDesignations/${uid}`) continue;
    assert.equal(after[path], value, path);
  }
  assert.equal((await db.collection("heartTransactions").get()).size, 0);

  const snapshot = await dump();
  const again = await tool("--action", "remove", "--uid", uid, "--apply", "--expect-designations", "1");
  assert.equal(again.result, "not_designated");
  assert.equal(again.testBalanceVoided, 0);
  assert.deepEqual(await dump(), snapshot, "a repeat writes nothing");
});

test("remove without a test balance writes no ledger entry and no user field", async () => {
  const uid = await seedUser(ordinaryUser());
  await db.collection("iapTestPurchaseDesignations").doc(uid).set({ uid, role: "developer", status: "active" });
  const userBefore = JSON.stringify((await db.collection("users").doc(uid).get()).data());
  const report = await tool("--action", "remove", "--uid", uid, "--apply", "--expect-designations", "1");
  assert.equal(report.result, "removed");
  assert.equal(JSON.stringify((await db.collection("users").doc(uid).get()).data()), userBefore);
  assert.equal((await db.collection("testHeartTransactions").get()).size, 0);
});

test("inventory: classes of the real ledger from stored evidence", () => {
  assert.equal(classifyRealLedgerRecord({ platform: "ios", environment: "production" }), "real_app_store_production");
  assert.equal(classifyRealLedgerRecord({ platform: "ios", environment: "sandbox" }), "test_environment_on_real_balance");
  assert.equal(classifyRealLedgerRecord({ platform: "ios", environment: "storekit_local" }), "test_environment_on_real_balance");
  assert.equal(classifyRealLedgerRecord({ platform: "android", environment: "google_play" }), "google_play_evidence_not_stored");
  assert.equal(classifyRealLedgerRecord({ platform: "android", environment: "google_play", storePurchaseKind: "standard" }), "real_google_play_with_evidence");
  assert.equal(classifyRealLedgerRecord({ platform: "android", environment: "production" }), "other");
  assert.equal(classifyRealLedgerRecord({}), "other");
  assert.throws(() => parseInventoryArgs([]), InventoryUsageError);
  assert.throws(() => parseInventoryArgs(["--project", "some-other-project"]), /allowlist/);
  assert.throws(() => parseInventoryArgs(["--project", PROJECT, "--apply"]), /Unknown argument/);
});

test("inventory: counts and sums only, and it writes nothing", async () => {
  const dev = await seedUser(ordinaryUser({ testHeartBalance: 20 }));
  const plain = await seedUser(ordinaryUser({ testHeartBalance: 5 }));
  await seedUser(reviewUser(), REVIEWER);
  await db.collection("iapTestPurchaseDesignations").doc(dev).set({ uid: dev, role: "developer", status: "active" });
  await db.collection("iapTestPurchaseDesignations").doc("stale").set({ uid: "stale", role: "developer", status: "removed" });
  const ledger = db.collection("iapTransactions");
  await ledger.doc("a").set({ uid: plain, platform: "ios", environment: "production", heartAmount: 30, heartCreditedToBalance: 20, heartAppliedToRefundDebt: 10 });
  await ledger.doc("b").set({ uid: plain, platform: "ios", environment: "sandbox", heartAmount: 30 });
  await ledger.doc("c").set({ uid: dev, platform: "ios", environment: "sandbox", heartAmount: 100, refundStatus: "refunded" });
  await ledger.doc("d").set({ uid: REVIEWER, platform: "ios", environment: "sandbox", heartAmount: 10, heartCreditedToBalance: 10 });
  await ledger.doc("e").set({ uid: plain, platform: "android", environment: "google_play", heartAmount: 30 });
  await ledger.doc("f").set({ uid: plain, platform: "android", environment: "google_play", storePurchaseKind: "promo", heartAmount: 10 });
  await ledger.doc("g").set({ uid: plain, platform: "ios", environment: "storekit_local", heartAmount: 10 });
  await db.collection("iapTestTransactions").doc("t1").set({ uid: dev, status: "granted" });
  await db.collection("iapTestTransactions").doc("t2").set({ uid: plain, status: "rejected_test_purchase" });
  await db.collection("iapTestTransactions").doc("t3").set({ uid: plain, status: "rejected_test_purchase" });
  await db.collection("iapPurchaseHolds").doc("h1").set({ uid: plain, status: "held" });

  const before = await dump();
  const { report, printed } = await silent(() => inventoryMain(["--project", PROJECT]));
  assert.deepEqual(await dump(), before, "read-only");

  assert.equal(report.mode, "read-only");
  assert.equal(report.realLedger.records, 7);
  assert.deepEqual(report.realLedger.byPlatformAndEnvironment, {
    "ios/production": 1, "ios/sandbox": 3, "android/google_play": 2, "ios/storekit_local": 1,
  });
  const test = report.realLedger.classes.test_environment_on_real_balance;
  assert.equal(test.records, 4);
  assert.equal(test.heartsGranted, 150);
  assert.equal(test.heartsCreditedToRealBalance, 150);
  assert.equal(test.distinctAccounts, 3);
  assert.equal(test.withRefundState, 1);
  assert.equal(test.ofTheReviewAccount, 1);
  assert.equal(test.ofAccountsDesignatedNow, 1);
  const real = report.realLedger.classes.real_app_store_production;
  assert.equal(real.records, 1);
  assert.equal(real.heartsCreditedToRealBalance, 20);
  assert.equal(real.heartsAppliedToRefundDebt, 10);
  assert.equal(report.realLedger.classes.google_play_evidence_not_stored.records, 1);
  assert.deepEqual(report.realLedger.classes.real_google_play_with_evidence.byStorePurchaseKind, { promo: 1 });
  assert.deepEqual(report.wouldNowBeTestPurchases, {
    fromStoredEvidence: 4, heartsCreditedToRealBalance: 150, distinctAccounts: 3, notDecidableFromStoredEvidence: 1,
  });
  assert.deepEqual(report.designations, { total: 2, active: 1, byRole: { developer: 1 } });
  assert.deepEqual(report.testLedger, { total: 3, by: { granted: 1, rejected_test_purchase: 2 } });
  assert.deepEqual(report.holds, { total: 1, by: { held: 1 } });
  assert.deepEqual(report.testBalances, { accounts: 2, total: 25, accountsWithoutDesignation: 1 });

  // Counts only: no account id, no document id, no e-mail.
  for (const secret of [dev, plain, REVIEWER, "fixture@yonsei.ac.kr", "stale"]) {
    assert.equal(printed.includes(secret), false, "the output names no account");
  }
});

test("inventory on an empty database", async () => {
  const report = await inventory();
  assert.equal(report.realLedger.records, 0);
  assert.deepEqual(report.wouldNowBeTestPurchases, {
    fromStoredEvidence: 0, heartsCreditedToRealBalance: 0, distinctAccounts: 0, notDecidableFromStoredEvidence: 0,
  });
  assert.deepEqual(report.designations, { total: 0, active: 0, byRole: {} });
});
