/**
 * AUD-15 + settlement matrix — the real exported handlers
 * (`grantPurchasedHearts`, `appStoreServerNotifications`,
 * `googlePlayRefundRtdn`, `unlockDirectChat`) on the Firestore emulator.
 *
 * No store is contacted and no purchase exists: the two store gateways are
 * replaced through the emulator-only seam of iapTestPurchase.ts.
 *   - Apple: a stand-in for the signed-transaction verifier (a real JWS cannot
 *     be produced by a test). It binds the "receipt" to the app-account token
 *     the way the real verifier does and reports the environment.
 *   - Google Play: the REAL verifier class and validators run against a fake
 *     Developer API answer (`purchaseState`, `purchaseType`,
 *     `obfuscatedExternalAccountId`, consumption).
 *
 * Matrix M: {real, test, unknown} x {designated developer, designated review,
 * ordinary, ordinary beta} x {first delivery, retry, concurrent, late
 * verification, refund notification}, for both stores.
 * S1..S10: another account's receipt, debt isolation, first-purchase and
 * paid-purchase counters, grants made before AUD-15, spending, refund
 * reversal, store completion, pending payment, designation edge cases.
 * S11: the paid recommendation refresh under the same wallet rule.
 *
 * The review account has ONE fixed uid: run this file in an emulator session
 * of its own.
 *
 *   firebase emulators:exec --only firestore --project demo-money-iap \
 *     "node --test functions/<outDir>/iapTestPurchaseSettlement.emulator-test.js"
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { getFirestore } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
process.env.PHONE_HASH_HMAC_KEY = "emulator-test-money-iap-phone-hash-key-0123456789abcdef";

// index.ts performs initializeApp(); only import here.
import * as indexModule from "./index";
import { appleAppAccountTokenForUserId } from "./applePurchaseVerification";
import { googlePlayPurchaseLedgerKey } from "./googlePlayPurchaseSecurity";
import {
  IAP_PURCHASE_HOLDS_COLLECTION,
  IAP_PURCHASE_VERIFICATION_PENDING_CODE,
  IAP_PURCHASE_VOIDED_CODE,
  IAP_TEST_PURCHASE_DESIGNATIONS_COLLECTION,
  IAP_TEST_PURCHASE_NOT_ALLOWED_CODE,
  IAP_TEST_TRANSACTIONS_COLLECTION,
  TEST_HEART_TRANSACTIONS_COLLECTION,
  setIapStoreGatewayOverridesForEmulatorTests,
} from "./iapTestPurchase";
import { PLAY_REVIEWER_UID } from "./playReviewAccess";
import { MYSTERY_FEED_ALGO_PRIORITY } from "./recommendationRefresh";
import { kstDateKeyCompact } from "./shared/kstDate";

type Runnable = { run: (request: unknown) => Promise<unknown> };
type Auth = { uid: string; token: Record<string, unknown> };
type Store = "apple" | "play";
type PurchaseClass = "real" | "test" | "unknown";
type AccountKind = "designated_developer" | "designated_review" | "ordinary" | "ordinary_beta";

const db = getFirestore();
const index = indexModule as unknown as Record<string, unknown>;
const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
let seq = 0;
const fresh = (p: string) => `${p}_iaptp_${Date.now().toString(36)}_${++seq}`;

// ---------------------------------------------------------------------------
// Store stand-ins
// ---------------------------------------------------------------------------
type AppleEnvelope = { env: string; account: string; productId: string; transactionId: string };
type PlayPurchase = {
  purchaseState: number;
  consumptionState: number;
  productId: string;
  quantity: number;
  obfuscatedExternalAccountId: string;
  purchaseType?: number;
};
const playStore = new Map<string, PlayPurchase>();
const playConsumed: string[] = [];

class TestHttpsError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

setIapStoreGatewayOverridesForEmulatorTests({
  appleVerifier: {
    async verify(
      input: { productId: string; transactionId: string; verificationData: string },
      expectedAccountToken: string
    ) {
      const envelope = JSON.parse(input.verificationData) as AppleEnvelope;
      if (envelope.transactionId !== input.transactionId || envelope.productId !== input.productId) {
        throw new TestHttpsError("failed-precondition", "apple stand-in: request does not match the transaction");
      }
      if (envelope.account !== expectedAccountToken) {
        throw new TestHttpsError("permission-denied", "apple stand-in: another account's transaction");
      }
      return {
        receiptFingerprint: sha256(input.verificationData),
        environment: envelope.env,
        provider: "app_store",
        needsGooglePlayConsumption: false,
      };
    },
    async complete() {},
  },
  verifyAppleRefundNotification: async (signedPayload) => JSON.parse(signedPayload),
  fetchGooglePlayPurchase: async ({ purchaseToken }) => {
    const purchase = playStore.get(purchaseToken);
    if (!purchase) throw new Error("play stand-in: unknown token");
    return { ...purchase };
  },
  consumeGooglePlayPurchase: async ({ purchaseToken }) => {
    playConsumed.push(purchaseToken);
    const purchase = playStore.get(purchaseToken);
    if (purchase) purchase.consumptionState = 1;
  },
});

const APPLE_ENV: Record<PurchaseClass, string> = { real: "production", test: "sandbox", unknown: "xcode" };
const PLAY_TYPE: Record<PurchaseClass, number | undefined> = { real: undefined, test: 0, unknown: 7 };
const AMOUNTS: Record<string, number> = {
  "seolleyeon.heart.20": 20,
  "seolleyeon.heart.40": 40,
  "seolleyeon.heart.100": 100,
  "seolleyeon.heart.first.50": 50,
};

type Purchase = {
  store: Store;
  uid: string;
  productId: string;
  amount: number;
  key: string;
  storeId: string;
  /** What the store answers from now on (a later verification). */
  reclassify(next: PurchaseClass): void;
  payload(extra?: Record<string, unknown>): Record<string, unknown>;
};

function newPurchase(store: Store, cls: PurchaseClass, uid: string, productId = "seolleyeon.heart.20"): Purchase {
  const amount = AMOUNTS[productId];
  if (store === "apple") {
    const transactionId = fresh("tx");
    let env = APPLE_ENV[cls];
    return {
      store, uid, productId, amount, storeId: transactionId,
      key: sha256(transactionId),
      reclassify: (next) => { env = APPLE_ENV[next]; },
      payload: (extra = {}) => ({
        productId,
        platform: "ios",
        transactionId,
        verificationData: JSON.stringify({
          env, account: appleAppAccountTokenForUserId(uid), productId, transactionId,
        } satisfies AppleEnvelope),
        verificationSource: "app_store",
        ...extra,
      }),
    };
  }
  const token = `${fresh("token")}.padding-to-look-like-a-purchase-token`;
  const purchase: PlayPurchase = {
    purchaseState: 0, consumptionState: 0, productId, quantity: 1,
    obfuscatedExternalAccountId: sha256(uid),
  };
  if (PLAY_TYPE[cls] !== undefined) purchase.purchaseType = PLAY_TYPE[cls];
  playStore.set(token, purchase);
  return {
    store, uid, productId, amount, storeId: token,
    key: googlePlayPurchaseLedgerKey(token),
    reclassify: (next) => {
      if (PLAY_TYPE[next] === undefined) delete purchase.purchaseType;
      else purchase.purchaseType = PLAY_TYPE[next];
    },
    payload: (extra = {}) => ({
      productId, platform: "android", transactionId: token, verificationData: token,
      verificationSource: "google_play", ...extra,
    }),
  };
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------
const REVIEW_CLAIMS = { playReviewer: true, dataPartition: "play_review", appSession: true };
const CLIENT_CLAIMS_TO_BE_TESTER = {
  isTestPurchase: true, testPurchaseAllowed: true, environment: "sandbox", designated: true,
  role: "developer", wallet: "test", buildFlavor: "beta", heartAmount: 9999,
};

async function seedUser(uid: string, extra: Record<string, unknown> = {}) {
  await db.collection("users").doc(uid).set({
    kakaoUserId: uid,
    isStudentVerified: true,
    studentEmail: `${uid}@yonsei.ac.kr`,
    nickname: uid,
    status: "active",
    isActive: true,
    loginDisabled: false,
    adultVerified: true,
    realNameVerified: true,
    heartBalance: 0,
    ...extra,
  });
}

async function designate(uid: string, role: "developer" | "review", extra: Record<string, unknown> = {}) {
  await db.collection(IAP_TEST_PURCHASE_DESIGNATIONS_COLLECTION).doc(uid)
    .set({ uid, role, status: "active", ...extra });
}

type Account = { uid: string; auth: Auth; kind: AccountKind; clientExtras: Record<string, unknown> };

async function makeAccount(kind: AccountKind): Promise<Account> {
  if (kind === "designated_review") {
    const ref = db.collection("users").doc(PLAY_REVIEWER_UID);
    for (const debt of (await ref.collection("iapRefundDebts").get()).docs) await debt.ref.delete();
    await ref.set({
      accountType: "google_play_review", dataPartition: "play_review", reviewAccess: true,
      reviewProfileReady: true, nickname: "reviewer", status: "active", isActive: true, heartBalance: 0,
    });
    await designate(PLAY_REVIEWER_UID, "review");
    return { uid: PLAY_REVIEWER_UID, auth: { uid: PLAY_REVIEWER_UID, token: REVIEW_CLAIMS }, kind, clientExtras: {} };
  }
  const uid = fresh(kind === "designated_developer" ? "dev" : kind === "ordinary" ? "user" : "beta");
  if (kind === "ordinary_beta") {
    // Everything a client or a careless field could say, and no designation.
    await seedUser(uid, {
      betaTester: true, isTester: true, isDeveloper: true, accountType: "developer",
      email: `${uid}@seolleyeon.dev`, testHeartBalance: 0,
    });
    return { uid, auth: { uid, token: { beta: true, developer: true } }, kind, clientExtras: CLIENT_CLAIMS_TO_BE_TESTER };
  }
  await seedUser(uid);
  if (kind === "designated_developer") await designate(uid, "developer");
  return { uid, auth: { uid, token: {} }, kind, clientExtras: {} };
}

// ---------------------------------------------------------------------------
// Calls and observations
// ---------------------------------------------------------------------------
type Answer = { code: string; detailCode: string | null; message: string; value: Record<string, unknown> };

async function answer(promise: Promise<unknown>): Promise<Answer> {
  try {
    const value = (await promise) as Record<string, unknown>;
    return { code: "ok", detailCode: null, message: "", value: value ?? {} };
  } catch (error) {
    const e = error as { code?: string; details?: { code?: unknown }; message?: string };
    return {
      code: String(e.code),
      detailCode: typeof e.details?.code === "string" ? e.details.code : null,
      message: String(e.message),
      value: {},
    };
  }
}

function callable(name: string, auth: Auth, data: Record<string, unknown>) {
  const fn = index[name];
  assert.ok(fn && typeof (fn as Runnable).run === "function", `${name} is not an exported callable`);
  return answer((fn as Runnable).run({ data, auth, rawRequest: {} }));
}

const deliver = (account: Account, purchase: Purchase) =>
  callable("grantPurchasedHearts", account.auth, purchase.payload(account.clientExtras));

async function appleNotification(
  purchase: Purchase,
  type: "REFUND" | "REFUND_REVERSED",
  environment: "production" | "sandbox",
  notificationId = fresh("note")
): Promise<number> {
  const handler = index.appStoreServerNotifications as (req: unknown, res: unknown) => Promise<void>;
  let status = 0;
  const res = {
    status(code: number) { status = code; return res; },
    send() { return res; },
  };
  await handler({
    method: "POST", headers: {},
    body: {
      signedPayload: JSON.stringify({
        notificationId, notificationType: type, transactionId: purchase.storeId,
        productId: purchase.productId, revocationPercentage: null, environment,
      }),
    },
  }, res);
  return status;
}

/** Resolves "ok" or the error message of the Pub/Sub handler (an error = the store retries). */
async function playVoided(purchase: Purchase, messageId = fresh("msg")): Promise<string> {
  try {
    await (index.googlePlayRefundRtdn as Runnable).run({
      data: {
        message: {
          messageId,
          json: { voidedPurchaseNotification: { purchaseToken: purchase.storeId, productType: 2 } },
        },
      },
    });
    return "ok";
  } catch (error) {
    return String((error as Error).message);
  }
}

/** A refund of this purchase as its store reports it. Returns true when the handler acknowledged. */
async function refund(purchase: Purchase, cls: PurchaseClass, id?: string): Promise<boolean> {
  if (purchase.store === "apple") {
    return (await appleNotification(purchase, "REFUND", cls === "real" ? "production" : "sandbox", id)) === 200;
  }
  return (await playVoided(purchase, id)) === "ok";
}

type Observed = {
  heart: number; test: number; paidCount: number; firstOfferUsed: boolean; outstanding: number;
  debts: number; real: string | null; testLedger: string | null; hold: string | null;
};

async function observe(uid: string, key: string): Promise<Observed> {
  const userRef = db.collection("users").doc(uid);
  const [user, real, testLedger, hold] = await db.getAll(
    userRef,
    db.collection("iapTransactions").doc(key),
    db.collection(IAP_TEST_TRANSACTIONS_COLLECTION).doc(key),
    db.collection(IAP_PURCHASE_HOLDS_COLLECTION).doc(key)
  );
  const debts = await userRef.collection("iapRefundDebts").get();
  const number = (field: string) => Number(user.get(field) ?? 0);
  return {
    heart: number("heartBalance"), test: number("testHeartBalance"), paidCount: number("iapPurchaseCount"),
    firstOfferUsed: user.get("firstPurchaseOfferUsed") === true, outstanding: number("heartRefundOutstanding"),
    debts: debts.size,
    real: real.exists ? String(real.get("status")) : null,
    testLedger: testLedger.exists ? String(testLedger.get("status")) : null,
    hold: hold.exists ? String(hold.get("status")) : null,
  };
}

type Expected = "real_grant" | "test_grant" | "rejected" | "held";
function expectedFor(cls: PurchaseClass, kind: AccountKind): Expected {
  if (cls === "real") return "real_grant";
  if (cls === "unknown") return "held";
  return kind === "designated_developer" || kind === "designated_review" ? "test_grant" : "rejected";
}

function assertAnswer(a: Answer, expected: Expected, first: boolean, label: string) {
  if (expected === "real_grant" || expected === "test_grant") {
    assert.equal(a.code, "ok", `${label}: ${a.code} ${a.message}`);
    assert.equal(a.value.granted, first, `${label}: granted`);
    assert.equal(a.value.alreadyGranted, !first, `${label}: alreadyGranted`);
    assert.equal(typeof a.value.heartBalance, "number", `${label}: the client requires heartBalance`);
    if (expected === "test_grant") {
      assert.equal(a.value.heartWallet, "test", `${label}: wallet`);
      assert.equal(typeof a.value.testHeartBalance, "number", `${label}: testHeartBalance`);
    } else {
      assert.notEqual(a.value.heartWallet, "test", `${label}: a real purchase is not a test grant`);
    }
    return;
  }
  assert.equal(a.code, "failed-precondition", `${label}: ${a.code} ${a.message}`);
  assert.equal(
    a.detailCode,
    expected === "rejected" ? IAP_TEST_PURCHASE_NOT_ALLOWED_CODE : IAP_PURCHASE_VERIFICATION_PENDING_CODE,
    `${label}: stable code`
  );
}

/** The balances and counters after `n` settled purchases of `amount` with this expectation. */
function assertEffect(now: Observed, before: Observed, expected: Expected, amount: number, label: string) {
  const realDelta = expected === "real_grant" ? amount : 0;
  const testDelta = expected === "test_grant" ? amount : 0;
  assert.equal(now.heart - before.heart, realDelta, `${label}: real balance`);
  assert.equal(now.test - before.test, testDelta, `${label}: test balance`);
  assert.equal(now.paidCount - before.paidCount, expected === "real_grant" ? 1 : 0, `${label}: paid-purchase count`);
  assert.equal(now.outstanding, before.outstanding, `${label}: refund debt total`);
  assert.equal(now.debts, before.debts, `${label}: refund debt documents`);
  assert.equal(now.real !== null, expected === "real_grant", `${label}: real ledger record`);
  assert.equal(
    now.testLedger,
    expected === "test_grant" ? "granted" : expected === "rejected" ? "rejected_test_purchase" : null,
    `${label}: test ledger record`
  );
  assert.equal(now.hold, expected === "held" ? "held" : null, `${label}: hold record`);
}

// ---------------------------------------------------------------------------
// M — the matrix
// ---------------------------------------------------------------------------
const STORES: Store[] = ["apple", "play"];
const CLASSES: PurchaseClass[] = ["real", "test", "unknown"];
const KINDS: AccountKind[] = ["designated_developer", "designated_review", "ordinary", "ordinary_beta"];

for (const store of STORES) {
  for (const cls of CLASSES) {
    for (const kind of KINDS) {
      test(`M ${store} / ${cls} purchase / ${kind}: first delivery, retry, concurrent, late verification, refund`, async () => {
        const account = await makeAccount(kind);
        const expected = expectedFor(cls, kind);

        // First delivery.
        const p1 = newPurchase(store, cls, account.uid);
        const start = await observe(account.uid, p1.key);
        assertAnswer(await deliver(account, p1), expected, true, "first");
        const afterFirst = await observe(account.uid, p1.key);
        assertEffect(afterFirst, start, expected, p1.amount, "first");

        // Retry (the app was killed before it saw the answer): nothing moves.
        assertAnswer(await deliver(account, p1), expected, false, "retry");
        assert.deepEqual(await observe(account.uid, p1.key), afterFirst, "retry changes nothing");

        // Concurrent deliveries of ONE new purchase: one effect.
        const p2 = newPurchase(store, cls, account.uid);
        const beforeBurst = await observe(account.uid, p2.key);
        const burst = await Promise.all(Array.from({ length: 5 }, () => deliver(account, p2)));
        const afterBurst = await observe(account.uid, p2.key);
        assertEffect(afterBurst, beforeBurst, expected, p2.amount, "concurrent");
        if (expected === "real_grant" || expected === "test_grant") {
          assert.deepEqual(burst.map((a) => a.code), Array(5).fill("ok"), JSON.stringify(burst.map((a) => a.message)));
          assert.equal(burst.filter((a) => a.value.granted === true).length, 1, "exactly one answer grants");
          assert.equal(burst.filter((a) => a.value.alreadyGranted === true).length, 4);
        } else {
          for (const a of burst) assertAnswer(a, expected, false, "concurrent");
        }

        // Late verification: what was unknown is classified later.
        if (cls === "unknown") {
          for (const later of ["real", "test"] as const) {
            const held = newPurchase(store, "unknown", account.uid);
            assertAnswer(await deliver(account, held), "held", true, `late ${later}: held first`);
            const beforeLate = await observe(account.uid, held.key);
            assert.equal(beforeLate.hold, "held");
            held.reclassify(later);
            const lateExpected = expectedFor(later, kind);
            assertAnswer(await deliver(account, held), lateExpected, true, `late ${later}`);
            const afterLate = await observe(account.uid, held.key);
            assert.equal(afterLate.heart - beforeLate.heart, lateExpected === "real_grant" ? held.amount : 0, `late ${later}: real balance`);
            assert.equal(afterLate.test - beforeLate.test, lateExpected === "test_grant" ? held.amount : 0, `late ${later}: test balance`);
            assert.equal(afterLate.hold, "released", `late ${later}: the hold is closed`);
            // The late answer arrives twice and once more as "unknown": no second effect.
            assertAnswer(await deliver(account, held), lateExpected, false, `late ${later} again`);
            held.reclassify("unknown");
            const stale = await deliver(account, held);
            assert.notEqual(stale.value.granted, true, `late ${later}: a stale unknown answer grants nothing`);
            const settled = await observe(account.uid, held.key);
            assert.equal(settled.heart, afterLate.heart);
            assert.equal(settled.test, afterLate.test);
            assert.equal(settled.paidCount, afterLate.paidCount);
          }
        }

        // Refund notification of the first purchase.
        const beforeRefund = await observe(account.uid, p1.key);
        const refundId = fresh("refund");
        assert.equal(await refund(p1, cls, refundId), true, "the refund notification is acknowledged");
        const afterRefund = await observe(account.uid, p1.key);
        const realTaken = expected === "real_grant" ? p1.amount : 0;
        const testTaken = expected === "test_grant" ? p1.amount : 0;
        assert.equal(beforeRefund.heart - afterRefund.heart, realTaken, "refund: real balance");
        assert.equal(beforeRefund.test - afterRefund.test, testTaken, "refund: test balance");
        assert.equal(afterRefund.outstanding, beforeRefund.outstanding, "refund: no new debt total (the balance covered it)");
        assert.equal(afterRefund.debts - beforeRefund.debts, expected === "real_grant" ? 1 : 0, "refund: only a real purchase gets a debt record");
        assert.equal(afterRefund.paidCount, beforeRefund.paidCount);
        if (expected === "held") assert.equal(afterRefund.hold, "voided", "a refunded held purchase is voided");

        // The same notification again, and the same refund under another event id.
        assert.equal(await refund(p1, cls, refundId), true);
        assert.equal(await refund(p1, cls), true);
        assert.deepEqual(await observe(account.uid, p1.key), afterRefund, "a repeated refund changes nothing");

        if (expected === "held") {
          // A late verification of a voided purchase never grants, whatever it says now.
          for (const later of ["real", "test"] as const) {
            p1.reclassify(later);
            const late = await deliver(account, p1);
            assert.equal(late.code, "failed-precondition", `voided then ${later}: ${late.code} ${late.message}`);
            assert.equal(late.detailCode, IAP_PURCHASE_VOIDED_CODE);
          }
          const end = await observe(account.uid, p1.key);
          assert.equal(end.heart, afterRefund.heart);
          assert.equal(end.test, afterRefund.test);
          assert.equal(end.real, null);
          assert.equal(end.testLedger, null);
        }
      });
    }
  }
}

// ---------------------------------------------------------------------------
// S — single scenarios
// ---------------------------------------------------------------------------
test("S1 another account's receipt: refused by the store binding and by both ledgers, nothing written for the second account", async () => {
  const owner = await makeAccount("designated_developer");
  const other = await makeAccount("designated_developer");

  // Google Play: the token is bound to the owner by the store.
  const token = newPurchase("play", "real", owner.uid);
  const stolen = await callable("grantPurchasedHearts", other.auth, token.payload());
  assert.equal(stolen.code, "permission-denied", stolen.message);
  assert.deepEqual(await observe(other.uid, token.key), { ...(await observe(other.uid, token.key)), heart: 0, test: 0, real: null, testLedger: null, hold: null });

  for (const cls of ["real", "test"] as const) {
    // App Store: same transaction id, presented with a "receipt" that binds to the other account.
    const original = newPurchase("apple", cls, owner.uid);
    assert.equal((await deliver(owner, original)).code, "ok");
    const payload = original.payload();
    const forged = {
      ...payload,
      verificationData: JSON.stringify({
        ...(JSON.parse(String(payload.verificationData)) as AppleEnvelope),
        account: appleAppAccountTokenForUserId(other.uid),
      }),
    };
    const before = await observe(other.uid, original.key);
    const replay = await callable("grantPurchasedHearts", other.auth, forged);
    assert.equal(replay.code, "already-exists", `${cls}: ${replay.code} ${replay.message}`);
    const after = await observe(other.uid, original.key);
    assert.equal(after.heart, before.heart);
    assert.equal(after.test, before.test);
    assert.equal(after.paidCount, before.paidCount);
  }

  // A rejected test purchase of an ordinary account cannot be picked up by a designated one.
  const ordinary = await makeAccount("ordinary");
  const rejected = newPurchase("apple", "test", ordinary.uid);
  assert.equal((await deliver(ordinary, rejected)).detailCode, IAP_TEST_PURCHASE_NOT_ALLOWED_CODE);
  const payload = rejected.payload();
  const pickedUp = await callable("grantPurchasedHearts", owner.auth, {
    ...payload,
    verificationData: JSON.stringify({
      ...(JSON.parse(String(payload.verificationData)) as AppleEnvelope),
      account: appleAppAccountTokenForUserId(owner.uid),
    }),
  });
  assert.equal(pickedUp.code, "already-exists", pickedUp.message);
});

test("S2 the test balance never becomes real balance and never offsets a real refund debt", async () => {
  const dev = await makeAccount("designated_developer");
  const userRef = db.collection("users").doc(dev.uid);

  // A real purchase, spent, then refunded by the store: a real debt of 20.
  const paid = newPurchase("apple", "real", dev.uid);
  assert.equal((await deliver(dev, paid)).code, "ok");
  await userRef.update({ heartBalance: 0 }); // the 20 hearts were spent
  assert.equal(await refund(paid, "real"), true);
  const indebted = await observe(dev.uid, paid.key);
  assert.equal(indebted.heart, 0);
  assert.equal(indebted.outstanding, 20);
  const debt = await userRef.collection("iapRefundDebts").doc(paid.key).get();
  assert.equal(debt.get("status"), "open");
  assert.equal(debt.get("outstandingAmount"), 20);

  // Test purchases on both stores: 100 + 100 on the test balance, the debt is untouched.
  for (const store of STORES) {
    const sandbox = newPurchase(store, "test", dev.uid, "seolleyeon.heart.100");
    const granted = await deliver(dev, sandbox);
    assert.equal(granted.code, "ok", granted.message);
    assert.equal(granted.value.heartBalance, 0, "the answer's real balance is the unchanged real balance");
  }
  const afterTest = await observe(dev.uid, paid.key);
  assert.equal(afterTest.test, 200);
  assert.equal(afterTest.heart, 0);
  assert.equal(afterTest.outstanding, 20, "a test purchase repays nothing");
  assert.equal((await debt.ref.get()).get("outstandingAmount"), 20);
  assert.equal((await debt.ref.get()).get("repaidAmount"), 0);
  assert.equal(afterTest.paidCount, 1, "only the real purchase counts as a paid purchase");

  // The next REAL purchase settles the debt, from real hearts only.
  const second = newPurchase("play", "real", dev.uid, "seolleyeon.heart.40");
  const settled = await deliver(dev, second);
  assert.equal(settled.code, "ok", settled.message);
  const end = await observe(dev.uid, second.key);
  assert.equal(end.heart, 20, "40 bought, 20 repaid");
  assert.equal(end.outstanding, 0);
  assert.equal(end.test, 200, "the test balance did not move");
  assert.equal((await debt.ref.get()).get("status"), "settled");
  const record = await db.collection("iapTransactions").doc(second.key).get();
  assert.equal(record.get("heartAppliedToRefundDebt"), 20);
  assert.equal(record.get("heartCreditedToBalance"), 20);
  assert.equal(record.get("environment"), "google_play");
});

test("S3 first-purchase benefit and paid-purchase count are untouched by test purchases", async () => {
  const dev = await makeAccount("designated_developer");
  const FIRST = "seolleyeon.heart.first.50";
  for (const store of STORES) {
    assert.equal((await deliver(dev, newPurchase(store, "test", dev.uid, FIRST))).code, "ok");
  }
  let now = await observe(dev.uid, "none");
  assert.equal(now.test, 100, "the one-time product can be exercised repeatedly as a test purchase");
  assert.equal(now.firstOfferUsed, false);
  assert.equal(now.paidCount, 0);
  const real = await deliver(dev, newPurchase("apple", "real", dev.uid, FIRST));
  assert.equal(real.code, "ok", "the real first purchase is still available");
  now = await observe(dev.uid, "none");
  assert.equal(now.heart, 50);
  assert.equal(now.firstOfferUsed, true);
  assert.equal(now.paidCount, 1);
  const again = await deliver(dev, newPurchase("apple", "real", dev.uid, FIRST));
  assert.equal(again.code, "failed-precondition", "the real one-time rule is unchanged");
  assert.equal(again.detailCode, null);

  const ordinary = await makeAccount("ordinary");
  assert.equal((await deliver(ordinary, newPurchase("play", "test", ordinary.uid, FIRST))).detailCode, IAP_TEST_PURCHASE_NOT_ALLOWED_CODE);
  const untouched = await observe(ordinary.uid, "none");
  assert.equal(untouched.firstOfferUsed, false);
  assert.equal(untouched.paidCount, 0);
  assert.equal((await deliver(ordinary, newPurchase("play", "real", ordinary.uid, FIRST))).code, "ok");
});

test("S4 a test purchase granted on the real balance before AUD-15: a replay adds nothing, its refund takes no real hearts and opens no debt", async () => {
  for (const store of STORES) {
    for (const kind of ["designated_developer", "ordinary"] as const) {
      const account = await makeAccount(kind);
      const legacy = newPurchase(store, "test", account.uid);
      await db.collection("iapTransactions").doc(legacy.key).set({
        uid: account.uid, productId: legacy.productId, heartAmount: 20, heartCreditedToBalance: 20,
        heartAppliedToRefundDebt: 0, transactionKey: legacy.key, platform: store === "apple" ? "ios" : "android",
        provider: store === "apple" ? "app_store" : "google_play",
        environment: store === "apple" ? "sandbox" : "google_play", status: "granted", heartBalanceAfter: 20,
      });
      await db.collection("users").doc(account.uid).update({ heartBalance: 5, iapPurchaseCount: 1 });
      const before = await observe(account.uid, legacy.key);

      const replay = await deliver(account, legacy);
      assert.equal(replay.code, "ok", `${store}/${kind}: ${replay.message}`);
      assert.equal(replay.value.granted, false);
      assert.equal(replay.value.alreadyGranted, true);
      assert.equal(replay.value.heartBalance, 5);
      assert.deepEqual(await observe(account.uid, legacy.key), before, `${store}/${kind}: replay`);

      assert.equal(await refund(legacy, "test"), true);
      const after = await observe(account.uid, legacy.key);
      assert.equal(after.heart, 5, `${store}/${kind}: the real balance is not taken`);
      assert.equal(after.outstanding, 0);
      assert.equal(after.debts, 0, `${store}/${kind}: no real debt`);
      assert.equal(after.testLedger, "legacy_real_grant_refund_noted");
      assert.equal((await db.collection("iapTransactions").doc(legacy.key).get()).get("refundStatus"), undefined);
      assert.equal(await refund(legacy, "test"), true, "the notification is acknowledged again");
      assert.deepEqual(await observe(account.uid, legacy.key), after);
    }
  }
});

test("S5 spending: only a designated account spends the test balance, one charge comes from one wallet", async () => {
  const partner = async () => { const uid = fresh("partner"); await seedUser(uid); return uid; };
  const roomOf = (a: string, b: string) => `dm_${[a, b].sort().join("_")}`;
  const ledgerId = (a: string, b: string) => sha256(`direct_chat:${roomOf(a, b)}`);
  const unlock = (account: Account, partnerId: string) => callable("unlockDirectChat", account.auth, { partnerId });
  const ledgers = async (id: string) => {
    const [real, testSpend] = await db.getAll(
      db.collection("heartTransactions").doc(id),
      db.collection(TEST_HEART_TRANSACTIONS_COLLECTION).doc(id)
    );
    return { real: real.exists, test: testSpend.exists, testAmount: testSpend.get("amount"), testWallet: testSpend.get("wallet") };
  };

  // Designated, test balance covers the charge: the test wallet pays.
  const dev = await makeAccount("designated_developer");
  await db.collection("users").doc(dev.uid).update({ heartBalance: 30, testHeartBalance: 25 });
  const p1 = await partner();
  const first = await unlock(dev, p1);
  assert.equal(first.code, "ok", first.message);
  assert.equal(first.value.charged, true);
  assert.equal(first.value.heartWallet, "test");
  assert.equal(first.value.heartBalance, 30, "the real balance in the answer is unchanged");
  assert.equal(first.value.testHeartBalance, 15);
  let now = await observe(dev.uid, "none");
  assert.deepEqual([now.heart, now.test], [30, 15]);
  assert.deepEqual(await ledgers(ledgerId(dev.uid, p1)), { real: false, test: true, testAmount: 10, testWallet: "test" });
  // Re-entry is free, as before.
  const reentry = await unlock(dev, p1);
  assert.equal(reentry.value.charged, false);
  now = await observe(dev.uid, "none");
  assert.deepEqual([now.heart, now.test], [30, 15]);

  // Test balance below the price: the real wallet pays the whole charge, nothing is split.
  await db.collection("users").doc(dev.uid).update({ testHeartBalance: 9 });
  const p2 = await partner();
  const second = await unlock(dev, p2);
  assert.equal(second.code, "ok", second.message);
  assert.notEqual(second.value.heartWallet, "test");
  now = await observe(dev.uid, "none");
  assert.deepEqual([now.heart, now.test], [20, 9]);
  assert.deepEqual(await ledgers(ledgerId(dev.uid, p2)), { real: true, test: false, testAmount: undefined, testWallet: undefined });

  // The designation is gone: a remaining test balance is not spendable.
  await db.collection("users").doc(dev.uid).update({ heartBalance: 0, testHeartBalance: 50 });
  await db.collection(IAP_TEST_PURCHASE_DESIGNATIONS_COLLECTION).doc(dev.uid).delete();
  const undesignated = await unlock(dev, await partner());
  assert.equal(undesignated.code, "resource-exhausted", undesignated.message);
  now = await observe(dev.uid, "none");
  assert.deepEqual([now.heart, now.test], [0, 50]);

  // Never designated, with a test balance value on the document (however it got there).
  for (const kind of ["ordinary", "ordinary_beta"] as const) {
    const account = await makeAccount(kind);
    await db.collection("users").doc(account.uid).update({ heartBalance: 0, testHeartBalance: 500 });
    const refused = await unlock(account, await partner());
    assert.equal(refused.code, "resource-exhausted", `${kind}: ${refused.message}`);
    await db.collection("users").doc(account.uid).update({ heartBalance: 10 });
    const pid = await partner();
    const paid = await unlock(account, pid);
    assert.equal(paid.code, "ok", `${kind}: ${paid.message}`);
    assert.notEqual(paid.value.heartWallet, "test");
    now = await observe(account.uid, "none");
    assert.deepEqual([now.heart, now.test], [0, 500], `${kind}: the real wallet paid`);
    assert.deepEqual((await ledgers(ledgerId(account.uid, pid))).real, true);
  }

  // A designation record that cannot count: wrong uid inside, unknown role, inactive, review role on an ordinary account.
  const BROKEN: Record<string, Record<string, unknown>> = {
    "uid of another account": { uid: "someone_else", role: "developer", status: "active" },
    "unknown role": { role: "tester", status: "active" },
    "status removed": { role: "developer", status: "removed" },
    "no status": { role: "developer", status: null },
    "review role on an ordinary account": { role: "review", status: "active" },
  };
  for (const [label, fields] of Object.entries(BROKEN)) {
    const account = await makeAccount("ordinary");
    await db.collection(IAP_TEST_PURCHASE_DESIGNATIONS_COLLECTION).doc(account.uid).set({ uid: account.uid, ...fields });
    await db.collection("users").doc(account.uid).update({ heartBalance: 0, testHeartBalance: 500 });
    assert.equal((await unlock(account, await partner())).code, "resource-exhausted", label);
    const sandbox = await deliver(account, newPurchase("apple", "test", account.uid));
    assert.equal(sandbox.detailCode, IAP_TEST_PURCHASE_NOT_ALLOWED_CODE, label);
    now = await observe(account.uid, "none");
    assert.deepEqual([now.heart, now.test], [0, 500], label);
  }
});

test("S6 refund of a test purchase: the test balance only, never below zero, never a debt; a reversal returns what was taken to a still-designated account", async () => {
  for (const store of STORES) {
    const dev = await makeAccount("designated_developer");
    const userRef = db.collection("users").doc(dev.uid);
    await userRef.update({ heartBalance: 70 });
    const bought = newPurchase(store, "test", dev.uid, "seolleyeon.heart.40");
    assert.equal((await deliver(dev, bought)).code, "ok");
    await userRef.update({ testHeartBalance: 15 }); // 25 of the 40 test hearts were spent
    assert.equal(await refund(bought, "test"), true);
    let now = await observe(dev.uid, bought.key);
    assert.equal(now.test, 0, `${store}: the test balance covers what it can`);
    assert.equal(now.heart, 70, `${store}: real hearts are not taken for the rest`);
    assert.equal(now.outstanding, 0);
    assert.equal(now.debts, 0);
    const record = await db.collection(IAP_TEST_TRANSACTIONS_COLLECTION).doc(bought.key).get();
    assert.equal(record.get("refundStatus"), "reconciled");
    assert.equal(record.get("recoveredFromTestBalance"), 15);
    assert.equal(record.get("refundUnrecoveredAmount"), 25);

    if (store === "apple") {
      // REFUND_REVERSED: exactly the recovered 15 come back, once.
      assert.equal(await appleNotification(bought, "REFUND_REVERSED", "sandbox"), 200);
      assert.equal(await appleNotification(bought, "REFUND_REVERSED", "sandbox"), 200);
      now = await observe(dev.uid, bought.key);
      assert.equal(now.test, 15);
      assert.equal(now.heart, 70);

      // A reversal for an account that lost its designation restores nothing.
      const second = newPurchase("apple", "test", dev.uid);
      assert.equal((await deliver(dev, second)).code, "ok");
      assert.equal(await refund(second, "test"), true);
      await db.collection(IAP_TEST_PURCHASE_DESIGNATIONS_COLLECTION).doc(dev.uid).delete();
      const before = await observe(dev.uid, second.key);
      assert.equal(await appleNotification(second, "REFUND_REVERSED", "sandbox"), 200);
      const after = await observe(dev.uid, second.key);
      assert.equal(after.test, before.test);
      assert.equal(after.heart, 70);

      // A reversal that arrives before its refund is not acknowledged (the store retries).
      const third = newPurchase("apple", "test", dev.uid);
      await designate(dev.uid, "developer");
      assert.equal((await deliver(dev, third)).code, "ok");
      assert.equal(await appleNotification(third, "REFUND_REVERSED", "sandbox"), 500);
    }
  }
  // A refund for a transaction the server never saw is not acknowledged, on either path.
  const ghost = newPurchase("apple", "test", "nobody");
  assert.equal(await appleNotification(ghost, "REFUND", "sandbox"), 500);
  assert.equal(await appleNotification(ghost, "REFUND", "production"), 500);
});

test("S7 store completion: a granted or rejected Play test purchase is consumed, a held one is not; the real path still consumes and marks completion", async () => {
  const dev = await makeAccount("designated_developer");
  const ordinary = await makeAccount("ordinary");
  const consumedCount = (p: Purchase) => playConsumed.filter((token) => token === p.storeId).length;

  const granted = newPurchase("play", "test", dev.uid);
  assert.equal((await deliver(dev, granted)).code, "ok");
  assert.equal(consumedCount(granted), 1);
  assert.equal((await db.collection(IAP_TEST_TRANSACTIONS_COLLECTION).doc(granted.key).get()).get("purchaseTokenHash"), sha256(granted.storeId));
  await deliver(dev, granted);
  assert.equal(consumedCount(granted), 1, "an already consumed token is not consumed again");

  const rejected = newPurchase("play", "test", ordinary.uid);
  assert.equal((await deliver(ordinary, rejected)).detailCode, IAP_TEST_PURCHASE_NOT_ALLOWED_CODE);
  assert.equal(consumedCount(rejected), 1, "the tester's item does not stay owned");

  const held = newPurchase("play", "unknown", ordinary.uid);
  assert.equal((await deliver(ordinary, held)).detailCode, IAP_PURCHASE_VERIFICATION_PENDING_CODE);
  assert.equal(consumedCount(held), 0, "a held purchase stays grantable");

  const real = newPurchase("play", "real", ordinary.uid);
  assert.equal((await deliver(ordinary, real)).code, "ok");
  assert.equal(consumedCount(real), 1);
  const record = await db.collection("iapTransactions").doc(real.key).get();
  assert.equal(record.get("status"), "completed");
  assert.equal(record.get("environment"), "google_play");
  assert.equal(record.get("purchaseTokenHash"), sha256(real.storeId));
  // No ledger of either kind stores the raw token.
  for (const snap of [record, await db.collection(IAP_TEST_TRANSACTIONS_COLLECTION).doc(granted.key).get(), await db.collection(IAP_PURCHASE_HOLDS_COLLECTION).doc(held.key).get()]) {
    assert.equal(JSON.stringify(snap.data()).includes("padding-to-look-like-a-purchase-token"), false);
  }
});

test("S8 a Play payment that is still pending is held and granted once when the store reports it paid", async () => {
  const user = await makeAccount("ordinary");
  const pending = newPurchase("play", "real", user.uid, "seolleyeon.heart.40");
  playStore.get(pending.storeId)!.purchaseState = 2;
  for (let i = 0; i < 2; i += 1) {
    const waiting = await deliver(user, pending);
    assert.equal(waiting.code, "failed-precondition", waiting.message);
    assert.equal(waiting.detailCode, IAP_PURCHASE_VERIFICATION_PENDING_CODE);
  }
  let now = await observe(user.uid, pending.key);
  assert.deepEqual([now.heart, now.test, now.paidCount, now.real, now.hold], [0, 0, 0, null, "held"]);
  assert.equal((await db.collection(IAP_PURCHASE_HOLDS_COLLECTION).doc(pending.key).get()).get("reason"), "store_payment_pending");

  playStore.get(pending.storeId)!.purchaseState = 0;
  const burst = await Promise.all(Array.from({ length: 4 }, () => deliver(user, pending)));
  assert.equal(burst.filter((a) => a.value.granted === true).length, 1, JSON.stringify(burst.map((a) => a.message)));
  now = await observe(user.uid, pending.key);
  assert.deepEqual([now.heart, now.test, now.paidCount, now.hold], [40, 0, 1, "released"]);

  // Pending but bound to another account: no hold is written for the caller.
  const other = await makeAccount("ordinary");
  const foreign = newPurchase("play", "real", user.uid);
  playStore.get(foreign.storeId)!.purchaseState = 2;
  assert.equal((await callable("grantPurchasedHearts", other.auth, foreign.payload())).code, "permission-denied");
  assert.equal((await observe(other.uid, foreign.key)).hold, null);
  // Cancelled: refused as before, no record.
  const cancelled = newPurchase("play", "real", user.uid);
  playStore.get(cancelled.storeId)!.purchaseState = 1;
  const refused = await deliver(user, cancelled);
  assert.equal(refused.code, "failed-precondition");
  assert.equal(refused.detailCode, null);
  assert.equal((await observe(user.uid, cancelled.key)).hold, null);
});

test("S9 the review account: its entry counts only with the review identity; without an entry its sandbox purchase is refused like anybody's", async () => {
  // No entry.
  let review = await makeAccount("designated_review");
  await db.collection(IAP_TEST_PURCHASE_DESIGNATIONS_COLLECTION).doc(PLAY_REVIEWER_UID).delete();
  assert.equal((await deliver(review, newPurchase("apple", "test", review.uid))).detailCode, IAP_TEST_PURCHASE_NOT_ALLOWED_CODE);
  let now = await observe(review.uid, "none");
  assert.deepEqual([now.heart, now.test], [0, 0]);

  // A developer entry on the review account does not count.
  await designate(PLAY_REVIEWER_UID, "developer");
  assert.equal((await deliver(review, newPurchase("apple", "test", review.uid))).detailCode, IAP_TEST_PURCHASE_NOT_ALLOWED_CODE);

  // The review entry counts; the seeded review balance is a separate number.
  review = await makeAccount("designated_review");
  await db.collection("users").doc(PLAY_REVIEWER_UID).update({ heartBalance: 100 });
  const granted = await deliver(review, newPurchase("apple", "test", review.uid, "seolleyeon.heart.40"));
  assert.equal(granted.code, "ok", granted.message);
  assert.equal(granted.value.heartBalance, 100);
  assert.equal(granted.value.testHeartBalance, 40);
  now = await observe(review.uid, "none");
  assert.deepEqual([now.heart, now.test, now.paidCount], [100, 40, 0]);
  const record = await db.collection(IAP_TEST_TRANSACTIONS_COLLECTION)
    .where("uid", "==", PLAY_REVIEWER_UID).where("status", "==", "granted").get();
  assert.ok(record.docs.some((doc) => doc.get("designationRole") === "review"));

  // An ordinary account carrying review-looking fields and a review entry gets nothing.
  const lookalike = fresh("lookalike");
  await seedUser(lookalike, { accountType: "google_play_review", reviewAccess: true, reviewProfileReady: true });
  await designate(lookalike, "review");
  const refused = await callable("grantPurchasedHearts", { uid: lookalike, token: {} }, newPurchase("apple", "test", lookalike).payload());
  assert.equal(refused.detailCode, IAP_TEST_PURCHASE_NOT_ALLOWED_CODE, refused.message);
});

test("S10 a rejected test purchase stays rejected after a later designation; a new test purchase of the now designated account is granted", async () => {
  const account = await makeAccount("ordinary");
  const early = newPurchase("play", "test", account.uid);
  assert.equal((await deliver(account, early)).detailCode, IAP_TEST_PURCHASE_NOT_ALLOWED_CODE);
  await designate(account.uid, "developer");
  assert.equal((await deliver(account, early)).detailCode, IAP_TEST_PURCHASE_NOT_ALLOWED_CODE, "no grant on retry");
  assert.equal((await observe(account.uid, early.key)).test, 0);
  assert.equal((await deliver(account, newPurchase("play", "test", account.uid))).code, "ok");
  assert.equal((await observe(account.uid, early.key)).test, 20);
});

test("S11 paid recommendation refresh: the same wallet rule, one charge from one wallet, one charge per set", async () => {
  const dateKey = kstDateKeyCompact(new Date());
  const algo = MYSTERY_FEED_ALGO_PRIORITY[0];
  const seedFeed = async (uid: string) => {
    const items: Array<{ uid: string; rank: number }> = [];
    for (let rank = 1; rank <= 6; rank += 1) {
      const candidate = fresh("cand");
      await db.collection("publicProfiles").doc(candidate).set({
        isStudentVerified: true, isActive: true, status: "active", campusLifeZones: ["sinchon"],
      });
      items.push({ uid: candidate, rank });
    }
    await db.collection("modelRecs").doc(uid).collection("daily").doc(dateKey)
      .collection("sources").doc(algo).set({ status: "ready", items });
    await db.collection("users").doc(uid).update({ campusLifeZones: ["sinchon"] });
  };
  const refresh = (account: Account) =>
    callable("purchaseRecommendationRefresh", account.auth, { expectedDateKey: dateKey, expectedAlgo: algo });
  const balances = async (uid: string) => {
    const now = await observe(uid, "none");
    return [now.heart, now.test];
  };
  const entitlementOf = (uid: string) =>
    db.collection("users").doc(uid).collection("recommendationRefreshes").doc(dateKey).get();
  const testSpendOf = (uid: string) =>
    db.collection(TEST_HEART_TRANSACTIONS_COLLECTION).doc(sha256(`recommendation_refresh:${uid}:${dateKey}`)).get();

  // Designated, the test balance covers the price: the test wallet pays.
  const dev = await makeAccount("designated_developer");
  await db.collection("users").doc(dev.uid).update({ heartBalance: 30, testHeartBalance: 8 });
  await seedFeed(dev.uid);
  const first = await refresh(dev);
  assert.equal(first.code, "ok", first.message);
  assert.equal(first.value.status, "purchased");
  assert.equal(first.value.heartWallet, "test");
  assert.equal(first.value.testHeartBalance, 3);
  assert.equal(first.value.remainingHearts, 30, "the real balance in the answer is unchanged");
  assert.deepEqual(await balances(dev.uid), [30, 3]);
  const entitlement = await entitlementOf(dev.uid);
  assert.equal(entitlement.get("status"), "completed");
  assert.equal(entitlement.get("heartWallet"), "test");
  assert.equal(entitlement.get("heartBalanceAfter"), 30);
  const spend = await testSpendOf(dev.uid);
  assert.equal(spend.get("amount"), 5);
  assert.equal(spend.get("wallet"), "test");
  assert.equal(spend.get("testHeartBalanceAfter"), 3);
  // A retry answers with the stored purchase and charges neither wallet.
  const replay = await refresh(dev);
  assert.equal(replay.value.status, "already_purchased");
  assert.deepEqual(await balances(dev.uid), [30, 3]);

  // Designated, the test balance does not cover the price: the real wallet pays all of it.
  const short = await makeAccount("designated_developer");
  await db.collection("users").doc(short.uid).update({ heartBalance: 30, testHeartBalance: 4 });
  await seedFeed(short.uid);
  const second = await refresh(short);
  assert.equal(second.code, "ok", second.message);
  assert.equal(second.value.status, "purchased");
  assert.equal(second.value.heartWallet, undefined);
  assert.equal(second.value.remainingHearts, 25);
  assert.deepEqual(await balances(short.uid), [25, 4]);
  assert.equal((await entitlementOf(short.uid)).get("heartWallet"), undefined);
  assert.equal((await testSpendOf(short.uid)).exists, false);

  // Not designated: a test balance value on the document is never spendable.
  for (const kind of ["ordinary", "ordinary_beta"] as const) {
    const account = await makeAccount(kind);
    await db.collection("users").doc(account.uid).update({ heartBalance: 0, testHeartBalance: 500 });
    await seedFeed(account.uid);
    const refused = await refresh(account);
    assert.equal(refused.code, "failed-precondition", `${kind}: ${refused.message}`);
    assert.match(refused.message, /insufficient_hearts/, kind);
    assert.deepEqual(await balances(account.uid), [0, 500], kind);
    assert.equal((await entitlementOf(account.uid)).exists, false, kind);
    await db.collection("users").doc(account.uid).update({ heartBalance: 5 });
    const paid = await refresh(account);
    assert.equal(paid.code, "ok", `${kind}: ${paid.message}`);
    assert.equal(paid.value.heartWallet, undefined, kind);
    assert.deepEqual(await balances(account.uid), [0, 500], `${kind}: the real wallet paid`);
    assert.equal((await testSpendOf(account.uid)).exists, false, kind);
  }

  // Concurrent requests for one set: exactly one charge, from one wallet.
  const racer = await makeAccount("designated_developer");
  await db.collection("users").doc(racer.uid).update({ heartBalance: 5, testHeartBalance: 5 });
  await seedFeed(racer.uid);
  const answers = await Promise.all([1, 2, 3, 4].map(() => refresh(racer)));
  for (const a of answers) assert.equal(a.code, "ok", a.message);
  assert.equal(answers.filter((a) => a.value.status === "purchased").length, 1);
  assert.equal(answers.filter((a) => a.value.status === "already_purchased").length, 3);
  assert.deepEqual(await balances(racer.uid), [5, 0]);
});

test("S12 the real settlement chain: purchase, spend, refund with partial recovery, debt, the next purchase repays first, refund reversal", async () => {
  const account = await makeAccount("ordinary");
  const userRef = db.collection("users").doc(account.uid);
  const heartLedger = (seed: string) => db.collection("heartTransactions").doc(sha256(seed)).get();

  // Purchase -> grant.
  const bought = newPurchase("apple", "real", account.uid);
  assert.equal((await deliver(account, bought)).value.heartBalance, 20);

  // A reversal that arrives before any refund is not acknowledged (the store retries) and changes nothing.
  assert.equal(await appleNotification(bought, "REFUND_REVERSED", "production"), 500);
  assert.equal((await observe(account.uid, bought.key)).heart, 20);

  // Spend 10 on a paid feature: one ledger entry, re-entry is free.
  const partnerId = fresh("partner");
  await seedUser(partnerId);
  const roomId = `dm_${[account.uid, partnerId].sort().join("_")}`;
  const unlocked = await callable("unlockDirectChat", account.auth, { partnerId });
  assert.equal(unlocked.code, "ok", unlocked.message);
  assert.equal(unlocked.value.charged, true);
  assert.equal(unlocked.value.heartBalance, 10);
  const spend = await heartLedger(`direct_chat:${roomId}`);
  assert.equal(spend.get("amount"), 10);
  assert.equal(spend.get("heartBalanceAfter"), 10);
  const again = await Promise.all([1, 2, 3].map(() => callable("unlockDirectChat", account.auth, { partnerId })));
  for (const a of again) assert.equal(a.value.charged, false);
  assert.equal((await observe(account.uid, bought.key)).heart, 10);

  // The store refunds the purchase; five deliveries at once under five event ids: ONE reconciliation.
  const acknowledged = await Promise.all(
    Array.from({ length: 5 }, () => appleNotification(bought, "REFUND", "production"))
  );
  assert.ok(acknowledged.includes(200), "at least one delivery is acknowledged");
  // Whatever lost the race is retried by the store, as it would be.
  assert.equal(await appleNotification(bought, "REFUND", "production"), 200);
  const refunded = await observe(account.uid, bought.key);
  assert.equal(refunded.heart, 0, "the 10 hearts left were recovered");
  assert.equal(refunded.outstanding, 10, "the 10 spent hearts are owed");
  assert.equal(refunded.debts, 1);
  const debtRef = userRef.collection("iapRefundDebts").doc(bought.key);
  let debt = await debtRef.get();
  assert.equal(debt.get("status"), "open");
  assert.equal(debt.get("refundedHeartAmount"), 20);
  assert.equal(debt.get("recoveredFromBalance"), 10);
  assert.equal(debt.get("outstandingAmount"), 10);
  const recovery = await heartLedger(`iap_refund_recovery:${bought.key}`);
  assert.equal(recovery.get("amount"), -10);
  assert.equal((await db.collection("iapTransactions").doc(bought.key).get()).get("refundStatus"), "reconciled");
  const reconciledEvents = await db.collection("iapRefundEvents")
    .where("transactionKey", "==", bought.key).where("outcome", "==", "reconciled").get();
  assert.equal(reconciledEvents.size, 1, "exactly one event reconciled the refund");

  // A debt does not go negative and does not block the app: a spend is refused for lack of hearts only.
  const other = fresh("partner");
  await seedUser(other);
  assert.equal((await callable("unlockDirectChat", account.auth, { partnerId: other })).code, "resource-exhausted");

  // The next purchase repays the debt first, then credits the rest.
  const next = newPurchase("play", "real", account.uid);
  const settled = await deliver(account, next);
  assert.equal(settled.code, "ok", settled.message);
  assert.equal(settled.value.heartBalance, 10, "20 bought, 10 repaid");
  const afterNext = await observe(account.uid, next.key);
  assert.equal(afterNext.outstanding, 0);
  assert.equal(afterNext.paidCount, 2);
  debt = await debtRef.get();
  assert.equal(debt.get("status"), "settled");
  assert.equal(debt.get("repaidAmount"), 10);
  const nextRecord = await db.collection("iapTransactions").doc(next.key).get();
  assert.equal(nextRecord.get("heartAppliedToRefundDebt"), 10);
  assert.equal(nextRecord.get("heartCreditedToBalance"), 10);
  assert.equal(nextRecord.get("storePurchaseKind"), "standard");

  // The store reverses the refund: what was recovered and what was repaid come back, once.
  assert.equal(await appleNotification(bought, "REFUND_REVERSED", "production"), 200);
  const reversed = await observe(account.uid, bought.key);
  assert.equal(reversed.heart, 30, "10 + recovered 10 + repaid 10");
  assert.equal(reversed.outstanding, 0);
  assert.equal((await debtRef.get()).get("status"), "reversed");
  assert.equal((await heartLedger(`iap_refund_reversal:${bought.key}`)).get("amount"), 20);
  assert.equal(await appleNotification(bought, "REFUND_REVERSED", "production"), 200);
  assert.equal(await appleNotification(bought, "REFUND", "production"), 200);
  assert.deepEqual(await observe(account.uid, bought.key), reversed, "repeats after the reversal change nothing");
  assert.equal(reversed.test, 0);
});
