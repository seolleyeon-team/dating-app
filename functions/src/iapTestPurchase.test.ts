/**
 * AUD-15 — pure rules and source contracts of the test-purchase separation.
 * The handlers themselves run in iapTestPurchaseSettlement.emulator-test.ts.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

import {
  googlePlayLedgerEnvironment,
  googlePlayPurchaseKind,
  validateGooglePlayProductPurchase,
} from "./googlePlayPurchaseSecurity";
import {
  IAP_PURCHASE_HOLDS_COLLECTION,
  IAP_PURCHASE_VERIFICATION_PENDING_CODE,
  IAP_PURCHASE_VOIDED_CODE,
  IAP_REAL_TRANSACTIONS_COLLECTION,
  IAP_TEST_PURCHASE_DESIGNATIONS_COLLECTION,
  IAP_TEST_PURCHASE_NOT_ALLOWED_CODE,
  IAP_TEST_TRANSACTIONS_COLLECTION,
  TEST_HEART_BALANCE_FIELD,
  TEST_HEART_BALANCE_UPDATED_AT_FIELD,
  TEST_HEART_TRANSACTIONS_COLLECTION,
  TEST_PURCHASE_ROLES,
  classifyPurchaseEnvironment,
  iapStoreGatewayOverrides,
  isIapEmulatorTestRuntime,
  purchaseVerificationPendingError,
  purchaseVoidedError,
  resolveIapVerificationMode,
  resolveTestPurchaseRole,
  setIapStoreGatewayOverridesForEmulatorTests,
  testPurchaseNotAllowedError,
} from "./iapTestPurchase";
import { PLAY_REVIEWER_UID } from "./playReviewAccess";

const SRC = resolve(__dirname, "../src");
const REPO = resolve(__dirname, "../..");
const read = (path: string) => readFileSync(path, "utf8");
const indexSource = read(join(SRC, "index.ts"));
const moduleSource = read(join(SRC, "iapTestPurchase.ts"));
const refreshSource = read(join(SRC, "recommendationRefresh.ts"));
const rulesSource = read(join(REPO, "firestore.rules"));

function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, `start marker not found: ${start}`);
  const to = source.indexOf(end, from + start.length);
  assert.notEqual(to, -1, `end marker not found: ${end}`);
  return source.slice(from, to);
}

/** Source without comment lines: a scan must not be satisfied (or tripped) by prose. */
const code = (source: string) =>
  source.split("\n").filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line)).join("\n");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.ts$/.test(name) && !/\.(test|emulator-test)\.ts$/.test(name) ? [path] : [];
  });
}

test("only a verified money purchase is real; every unlisted environment is held", () => {
  assert.equal(classifyPurchaseEnvironment("production"), "real");
  assert.equal(classifyPurchaseEnvironment("google_play"), "real");
  for (const env of ["sandbox", "storekit_local", "google_play_test"]) {
    assert.equal(classifyPurchaseEnvironment(env), "test", env);
  }
  for (const env of [
    "google_play_unverified", "google_play_pending", "xcode", "Production", "PRODUCTION", "Sandbox",
    "", " production", "test", undefined, null, 0, true, {}, ["production"],
  ]) {
    assert.equal(classifyPurchaseEnvironment(env), "unknown", String(env));
  }
});

test("Google Play: only the Developer API's purchaseType decides the kind", () => {
  const base = { purchaseState: 0, productId: "p", obfuscatedExternalAccountId: "a" };
  assert.equal(googlePlayPurchaseKind(base), "standard");
  assert.equal(googlePlayPurchaseKind({ ...base, purchaseType: null }), "standard");
  assert.equal(googlePlayPurchaseKind({ ...base, purchaseType: 0 }), "test");
  assert.equal(googlePlayPurchaseKind({ ...base, purchaseType: 1 }), "promo");
  for (const type of [2, 3, -1, 0.5, "0" as unknown as number, NaN]) {
    assert.equal(googlePlayPurchaseKind({ ...base, purchaseType: type }), "unknown", String(type));
  }
  assert.equal(googlePlayLedgerEnvironment(base), "google_play");
  assert.equal(googlePlayLedgerEnvironment({ ...base, purchaseType: 1 }), "google_play");
  assert.equal(googlePlayLedgerEnvironment({ ...base, purchaseType: 0 }), "google_play_test");
  assert.equal(googlePlayLedgerEnvironment({ ...base, purchaseType: 2 }), "google_play_unverified");
  assert.equal(classifyPurchaseEnvironment(googlePlayLedgerEnvironment({ ...base, purchaseType: 0 })), "test");
  assert.equal(classifyPurchaseEnvironment(googlePlayLedgerEnvironment({ ...base, purchaseType: 9 })), "unknown");
});

test("Google Play: a pending payment is reported as pending only after product and account are bound", () => {
  const validate = (purchase: Record<string, unknown>) =>
    validateGooglePlayProductPurchase({ purchase, expectedProductId: "p", expectedAccountId: "a" });
  const pending = { purchaseState: 2, productId: "p", quantity: 1, obfuscatedExternalAccountId: "a" };
  assert.deepEqual(validate(pending), { ok: false, reason: "pending" });
  assert.deepEqual(validate({ ...pending, productId: "other" }), { ok: false, reason: "product_mismatch" });
  assert.deepEqual(validate({ ...pending, obfuscatedExternalAccountId: "b" }), { ok: false, reason: "account_mismatch" });
  assert.deepEqual(validate({ ...pending, purchaseState: 1 }), { ok: false, reason: "not_purchased" });
  assert.deepEqual(validate({ ...pending, purchaseState: undefined }), { ok: false, reason: "not_purchased" });
  assert.deepEqual(validate({ ...pending, purchaseState: 0 }), { ok: true, needsConsumption: true });
});

test("designation: an explicit active record of this uid, and the role must fit the account", () => {
  const ordinary = { isStudentVerified: true, studentEmail: "x@yonsei.ac.kr", status: "active" };
  const reviewDoc = {
    accountType: "google_play_review", dataPartition: "play_review", reviewAccess: true, reviewProfileReady: true,
  };
  const role = (uid: string, userData: Record<string, unknown> | null, designation: Record<string, unknown> | null) =>
    resolveTestPurchaseRole({ uid, userData, designation });
  const dev = { uid: "u1", role: "developer", status: "active" };
  const review = { uid: PLAY_REVIEWER_UID, role: "review", status: "active" };

  assert.equal(role("u1", ordinary, dev), "developer");
  assert.equal(role(PLAY_REVIEWER_UID, reviewDoc, review), "review");

  // The default is empty: no record, nothing — for the review account too.
  assert.equal(role("u1", ordinary, null), null);
  assert.equal(role(PLAY_REVIEWER_UID, reviewDoc, null), null);
  assert.equal(role("u1", null, dev), null, "no user document");

  // Nothing but the record decides: fields and e-mail strings of the account do not.
  for (const lookalike of [
    { ...ordinary, isDeveloper: true, isTester: true, betaTester: true, accountType: "developer" },
    { ...ordinary, email: "dev@seolleyeon.dev", role: "developer", testPurchaseAllowed: true },
    { ...ordinary, iapTestPurchaseDesignation: dev },
  ]) {
    assert.equal(role("u1", lookalike, null), null);
  }

  // A record that cannot count.
  for (const broken of [
    { ...dev, uid: "u2" }, { role: "developer", status: "active" }, { ...dev, status: "removed" },
    { ...dev, status: undefined }, { ...dev, status: true }, { ...dev, role: "tester" }, { ...dev, role: undefined },
    { ...dev, role: "DEVELOPER" }, { ...dev, role: ["developer"] },
  ]) {
    assert.equal(role("u1", ordinary, broken as Record<string, unknown>), null, JSON.stringify(broken));
  }

  // The role must fit the account.
  assert.equal(role("u1", ordinary, { ...dev, role: "review" }), null, "review role on an ordinary account");
  assert.equal(role("u1", { ...ordinary, ...reviewDoc }, { ...dev, role: "review" }), null, "review fields on another uid");
  assert.equal(role(PLAY_REVIEWER_UID, reviewDoc, { ...review, role: "developer" }), null, "developer role on the review account");
  assert.equal(role(PLAY_REVIEWER_UID, { ...reviewDoc, reviewAccess: false }, review), null, "review account without the review predicate");
  assert.equal(role("u1", { ...ordinary, dataPartition: "play_review" }, dev), null, "developer role outside the ordinary partition");
  assert.equal(role("u1", { ...ordinary, dataPartition: "something" }, dev), null);
  assert.deepEqual([...TEST_PURCHASE_ROLES], ["developer", "review"]);
});

test("IAP_VERIFICATION_MODE: production by default, storekit_local never on a deployed revision, nothing else", () => {
  assert.equal(resolveIapVerificationMode({}), "production");
  assert.equal(resolveIapVerificationMode({ IAP_VERIFICATION_MODE: " Production " }), "production");
  assert.equal(resolveIapVerificationMode({ IAP_VERIFICATION_MODE: "production", K_SERVICE: "grantpurchasedhearts" }), "production");
  // Local process / Functions emulator.
  assert.equal(resolveIapVerificationMode({ IAP_VERIFICATION_MODE: "storekit_local" }), "storekit_local");
  assert.equal(
    resolveIapVerificationMode({ IAP_VERIFICATION_MODE: "storekit_local", K_SERVICE: "x", FUNCTIONS_EMULATOR: "true" }),
    "storekit_local"
  );
  // A deployed revision refuses it, whatever else is set.
  for (const env of [
    { IAP_VERIFICATION_MODE: "storekit_local", K_SERVICE: "grantpurchasedhearts" },
    { IAP_VERIFICATION_MODE: "STOREKIT_LOCAL", K_SERVICE: "grantpurchasedhearts", FUNCTIONS_EMULATOR: "false" },
    { IAP_VERIFICATION_MODE: "storekit_local", K_SERVICE: "x", FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" },
  ]) {
    assert.throws(() => resolveIapVerificationMode(env), /storekit_local/, JSON.stringify(env));
  }
  for (const value of ["sandbox", "test", "", "local", "off", "none"]) {
    assert.throws(() => resolveIapVerificationMode({ IAP_VERIFICATION_MODE: value }), /IAP_VERIFICATION_MODE/, value);
  }
  // The production example file names the production value.
  assert.match(read(join(REPO, "functions/.env.seolleyeon-final.example")), /^IAP_VERIFICATION_MODE=production$/m);
});

test("the store-gateway override seam only exists in a bare emulator test process", () => {
  const EMULATOR = { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" };
  const deployed = [
    {},
    { K_SERVICE: "grantpurchasedhearts" },
    { ...EMULATOR, K_SERVICE: "grantpurchasedhearts" },
    { ...EMULATOR, K_REVISION: "grantpurchasedhearts-00001-abc" },
    { ...EMULATOR, FUNCTION_TARGET: "grantPurchasedHearts" },
    { FIRESTORE_EMULATOR_HOST: "" },
    { FUNCTIONS_EMULATOR: "true" },
    { NODE_ENV: "test" },
  ];
  assert.equal(isIapEmulatorTestRuntime(EMULATOR), true);
  for (const env of deployed) {
    assert.equal(isIapEmulatorTestRuntime(env), false, JSON.stringify(env));
    assert.throws(
      () => setIapStoreGatewayOverridesForEmulatorTests({ appleVerifier: {} }, env),
      /iap_store_gateway_override_refused/,
      JSON.stringify(env)
    );
    assert.equal(iapStoreGatewayOverrides(env), null);
  }
  // Even when an override was installed by a test process, a deployed runtime does not see it.
  const overrides = { appleVerifier: {} };
  setIapStoreGatewayOverridesForEmulatorTests(overrides, EMULATOR);
  try {
    assert.equal(iapStoreGatewayOverrides(EMULATOR), overrides);
    for (const env of deployed) assert.equal(iapStoreGatewayOverrides(env), null, JSON.stringify(env));
  } finally {
    setIapStoreGatewayOverridesForEmulatorTests(null, EMULATOR);
  }
  assert.equal(iapStoreGatewayOverrides(EMULATOR), null);
});

test("no shipped source installs a store-gateway override", () => {
  const callers = sourceFiles(SRC)
    .filter((path) => path !== join(SRC, "iapTestPurchase.ts"))
    .filter((path) => /setIapStoreGatewayOverridesForEmulatorTests/.test(read(path)));
  assert.deepEqual(callers, []);
  // index.ts only ever READS the seam, through the guarded getter.
  assert.doesNotMatch(indexSource, /setIapStoreGatewayOverridesForEmulatorTests/);
  assert.equal((indexSource.match(/iapStoreGatewayOverrides\(\)\?\./g) ?? []).length, 4);
  // The Apple stand-in can never replace the Google Play verifier.
  const factory = between(indexSource, "function createPurchaseVerifier(", "\nfunction readIapRequest(");
  assert.ok(
    factory.indexOf('if (input.platform === "android") return new GooglePlayPurchaseVerifier();') <
      factory.indexOf("iapStoreGatewayOverrides()")
  );
});

test("stable error codes of the purchase callable", () => {
  const rejected = testPurchaseNotAllowedError();
  assert.equal(rejected.code, "failed-precondition");
  assert.deepEqual(rejected.details, { code: IAP_TEST_PURCHASE_NOT_ALLOWED_CODE });
  assert.equal(IAP_TEST_PURCHASE_NOT_ALLOWED_CODE, "IAP_TEST_PURCHASE_NOT_ALLOWED");
  const pending = purchaseVerificationPendingError("store_payment_pending");
  assert.equal(pending.code, "failed-precondition");
  assert.deepEqual(pending.details, { code: "IAP_PURCHASE_VERIFICATION_PENDING", reason: "store_payment_pending" });
  assert.equal(IAP_PURCHASE_VERIFICATION_PENDING_CODE, "IAP_PURCHASE_VERIFICATION_PENDING");
  assert.deepEqual(purchaseVoidedError().details, { code: IAP_PURCHASE_VOIDED_CODE });
  assert.equal(IAP_PURCHASE_VOIDED_CODE, "IAP_PURCHASE_VOIDED");
});

test("grantPurchasedHearts: the verified environment is classified before anything of the real ledger is touched", () => {
  const grant = between(indexSource, "export const grantPurchasedHearts =", "\n/**\n * Store refund accounting");
  const gate = grant.indexOf('if (classifyPurchaseEnvironment(verified.environment) !== "real") {');
  assert.notEqual(gate, -1, "the non-real gate must exist");
  assert.ok(grant.indexOf("await verifier.verify(purchase, expectedAccountId)") < gate, "after server verification");
  for (const later of ['db.collection("iapTransactions")', "db.runTransaction(", "iapPurchaseCount", "firstPurchaseOfferUsed", "applyPurchasedHeartsToRefundDebts("]) {
    const at = grant.indexOf(later);
    assert.notEqual(at, -1, later);
    assert.ok(gate < at, `${later} must come after the non-real gate`);
  }
  // The gate returns: a non-real purchase cannot fall through to the real transaction.
  assert.match(grant.slice(gate, gate + 400), /return settleNonRealPurchaseForCaller\(\{/);
  // The class comes from the verifier's answer, never from the request.
  assert.doesNotMatch(code(grant), /data\.(environment|isTestPurchase|sandbox|wallet|designated|testPurchase)/);
  const reader = between(indexSource, "function readIapRequest(", "\n/**\n * AUD-15: a verified purchase that is NOT");
  assert.doesNotMatch(code(reader), /environment|sandbox|wallet|designat/i);
  // The real transaction reads the hold of its key and settles it before its first write:
  // a voided hold stops the grant, a held one is released atomically with it.
  const realTx = grant.slice(grant.indexOf("db.runTransaction("));
  const holdRead = realTx.search(/await transaction\.getAll\(\s*transactionRef,\s*userRef,\s*holdRef\s*\)/);
  const holdCheck = realTx.indexOf("releasePurchaseHoldInRealGrant(transaction, holdSnap);");
  assert.ok(holdRead !== -1 && holdCheck > holdRead, "the hold is read and checked inside the transaction");
  for (const write of ["transaction.update(", "transaction.set(", "transaction.create("]) {
    assert.ok(holdCheck < realTx.indexOf(write), `the hold check precedes ${write}`);
  }
});

test("the Google Play verifier takes the environment from the Developer API answer", () => {
  const verifier = between(indexSource, "class GooglePlayPurchaseVerifier", "\nfunction getIapVerificationMode(");
  assert.match(verifier, /environment: googlePlayLedgerEnvironment\(purchaseData\),/);
  assert.doesNotMatch(code(verifier), /environment: "google_play",/);
  assert.match(verifier, /environment: "google_play_pending",/);
});

test("refund notifications: a sandbox / license-tester refund never reaches the real reconciliation", () => {
  const apple = between(indexSource, "export const appStoreServerNotifications =", "\nasync function fetchGooglePlayProductPurchase(");
  const sandboxGate = apple.indexOf('if (notification.environment !== "production") {');
  assert.notEqual(sandboxGate, -1);
  assert.ok(sandboxGate < apple.indexOf("await reconcileStoreRefund("));
  assert.ok(sandboxGate < apple.indexOf("await reverseStoreRefund("));
  assert.match(apple.slice(sandboxGate, apple.indexOf("const result =", sandboxGate)), /settleTestPurchaseRefund\(db,[\s\S]*return;\s*\}\s*$/);

  const play = between(indexSource, "export const googlePlayRefundRtdn =", "\n/**\n * Retained briefly for old app versions");
  const testGate = play.indexOf('if (refundRoute.ledger === "test_ledger") {');
  assert.notEqual(testGate, -1);
  assert.ok(testGate < play.indexOf("await reconcileStoreRefund("));
  assert.match(play.slice(testGate, play.indexOf("const result = await reconcileStoreRefund(")), /settleTestPurchaseRefund\(db,[\s\S]*return;\s*\}\s*$/);
  const route = between(indexSource, "async function verifyGooglePlayRefundWithDeveloperApi(", "\n/** Google Play Real-time Developer Notification");
  assert.match(route, /const storeVerifiedTestPurchase =\s*googlePlayPurchaseKind\(purchaseData\) === "test";/);
  assert.match(route, /located\.ledger === "real" && !storeVerifiedTestPurchase\s*\? "real_ledger"\s*: "test_ledger"/);
});

test("the test-purchase module never writes the real balance, the debts or the paid-purchase counters", () => {
  const source = code(moduleSource);
  for (const forbidden of ["heartRefundOutstanding", "iapRefundDebts", "iapPurchaseCount", "firstPurchaseOfferUsed", "iapRefundEvents"]) {
    assert.equal(source.includes(forbidden), false, forbidden);
  }
  // Every write to a user document sets the two test fields and nothing else.
  const userWrites = [...source.matchAll(/transaction\.set\(\s*(?:params\.)?userRef,\s*\{([^}]*)\}/g)].map((m) => m[1]);
  assert.ok(userWrites.length >= 4, `expected the user-document writes, saw ${userWrites.length}`);
  for (const body of userWrites) {
    const keys = [...body.matchAll(/\[([A-Z_]+)\]\s*:/g)].map((m) => m[1]).sort();
    assert.deepEqual(keys, ["TEST_HEART_BALANCE_FIELD", "TEST_HEART_BALANCE_UPDATED_AT_FIELD"], body);
    assert.doesNotMatch(body, /(^|[\s,{])[a-zA-Z]+\s*:/, "no literal field name in a user write");
  }
  assert.doesNotMatch(source, /userRef\)?\.update\(|transaction\.update\(\s*userRef/);
  // The real ledger collection is read (replay / routing), never written.
  assert.doesNotMatch(source, /transaction\.(set|update|create|delete)\(\s*realRef/);
  assert.equal(TEST_HEART_BALANCE_FIELD, "testHeartBalance");
  assert.equal(TEST_HEART_BALANCE_UPDATED_AT_FIELD, "testHeartBalanceUpdatedAt");
});

test("spending paths choose the wallet through the one shared rule", () => {
  const chat = between(indexSource, "export const unlockDirectChat =", "\nasync function resolveCallableUserFirebaseOnly(");
  assert.match(chat, /const wallet = selectHeartWallet\(\{/);
  assert.match(chat, /wallet === "test"\s*\? debitTestHeartsInTransaction\(/);
  assert.match(chat, /const walletSpendRef = wallet === "test" \? testSpendRef : spendRef;/);
  assert.match(refreshSource, /const wallet = selectHeartWallet\(\{/);
  assert.match(refreshSource, /wallet === "test" \? testHeartBalanceOf\(userSnap\) : currentBalance/);
  // No other module reads the test balance: it cannot leak into another charge or refund.
  const readers = sourceFiles(SRC)
    .filter((path) => /testHeartBalance|TEST_HEART_BALANCE_FIELD|selectHeartWallet/.test(read(path)))
    .map((path) => path.slice(SRC.length + 1).replace(/\\/g, "/"))
    .sort();
  assert.deepEqual(readers, ["iapTestPurchase.ts", "index.ts", "recommendationRefresh.ts"]);
});

test("Rules: the new collections are default-denied and the test balance is in no client allowlist", () => {
  for (const collection of [
    IAP_TEST_PURCHASE_DESIGNATIONS_COLLECTION, IAP_TEST_TRANSACTIONS_COLLECTION,
    IAP_PURCHASE_HOLDS_COLLECTION, TEST_HEART_TRANSACTIONS_COLLECTION, IAP_REAL_TRANSACTIONS_COLLECTION,
  ]) {
    assert.equal(rulesSource.includes(collection), false, `${collection} must not be named in firestore.rules`);
  }
  assert.match(rulesSource, /match \/\{document=\*\*\} \{\s*allow read, write: if false;\s*\}/);
  assert.equal(rulesSource.includes(TEST_HEART_BALANCE_FIELD), false, "testHeartBalance must not be client-writable");
});

test("operator tools use the same collections, fields and roles as the server", () => {
  const designationTool = read(join(REPO, "scripts/iap_test_purchase_designation.mjs"));
  const inventoryTool = read(join(REPO, "scripts/iap_test_purchase_inventory.mjs"));
  for (const literal of [
    IAP_TEST_PURCHASE_DESIGNATIONS_COLLECTION, TEST_HEART_TRANSACTIONS_COLLECTION, TEST_HEART_BALANCE_FIELD,
    TEST_HEART_BALANCE_UPDATED_AT_FIELD, PLAY_REVIEWER_UID, ...TEST_PURCHASE_ROLES,
  ]) {
    assert.ok(designationTool.includes(`"${literal}"`), `designation tool: ${literal}`);
  }
  for (const literal of [
    IAP_REAL_TRANSACTIONS_COLLECTION, IAP_TEST_TRANSACTIONS_COLLECTION, IAP_PURCHASE_HOLDS_COLLECTION,
    IAP_TEST_PURCHASE_DESIGNATIONS_COLLECTION, TEST_HEART_BALANCE_FIELD,
  ]) {
    assert.ok(inventoryTool.includes(`"${literal}"`), `inventory tool: ${literal}`);
  }
  // The inventory tool is read-only by construction.
  assert.doesNotMatch(
    code(inventoryTool),
    /\.(set|update|create|delete|commit)\(|\.(collection|doc)\([^)]*\)\.add\(|batch\(|runTransaction\(|bulkWriter\(|recursiveDelete\(/
  );
  // It only ever calls Firestore through get().
  assert.doesNotMatch(code(inventoryTool), /FieldValue|firestore\.Timestamp/);
});
