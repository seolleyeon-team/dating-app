/**
 * AUD-15 — test purchases are separated from real purchases and reserved for
 * server-designated developer / store-review accounts.
 *
 * Authority (never a client flag, a build flavour or an e-mail string):
 *   (a) the transaction environment the SERVER verified — Apple: which signed
 *       transaction verifier accepted the JWS (production / sandbox); Google
 *       Play: `purchaseType` of the Developer API answer (absent = standard
 *       purchase, 0 = license-tester purchase);
 *   (b) a server-managed designation, `iapTestPurchaseDesignations/{uid}`,
 *       written only by the operator tool
 *       (scripts/iap_test_purchase_designation.mjs). The collection is not
 *       named in firestore.rules, so the catch-all denies every client read
 *       and write. The default is EMPTY: with no entry nobody gets test
 *       credits — the store-review account included. A `review` entry is
 *       honoured only for the one fixed review uid whose document satisfies
 *       the existing review predicate; a `developer` entry only for an
 *       account of the ordinary data partition.
 *
 * Outcomes
 *   real purchase                      -> index.ts, real ledger, unchanged
 *   test purchase, designated account  -> `iapTestTransactions/{key}` status
 *                                         `granted` + `users/{uid}.testHeartBalance`
 *   test purchase, any other account   -> `iapTestTransactions/{key}` status
 *                                         `rejected_test_purchase`, nothing granted,
 *                                         final (a retry never grants)
 *   environment unknown / store pending-> `iapPurchaseHolds/{key}`, nothing granted;
 *                                         the purchase is granted once when a later
 *                                         verification classifies it
 *
 * The test balance is a separate field. Nothing here reads or writes
 * `heartBalance`, `heartRefundOutstanding`, `iapRefundDebts`,
 * `iapPurchaseCount` or `firstPurchaseOfferUsed`; a refund of a test purchase
 * can only lower the test balance and never creates a debt.
 */
import { createHash } from "node:crypto";

import {
  FieldValue,
  type DocumentReference,
  type DocumentSnapshot,
  type Firestore,
  type Transaction,
} from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";

import {
  PLAY_REVIEWER_UID,
  dataPartitionOf,
  isPlayReviewUserData,
} from "./playReviewAccess";

/** Functions-only collections (denied to clients by the Rules catch-all). */
export const IAP_REAL_TRANSACTIONS_COLLECTION = "iapTransactions";
export const IAP_TEST_PURCHASE_DESIGNATIONS_COLLECTION = "iapTestPurchaseDesignations";
export const IAP_TEST_TRANSACTIONS_COLLECTION = "iapTestTransactions";
export const IAP_PURCHASE_HOLDS_COLLECTION = "iapPurchaseHolds";
export const TEST_HEART_TRANSACTIONS_COLLECTION = "testHeartTransactions";

/** Server-written fields of `users/{uid}` (in no client allowlist of the Rules). */
export const TEST_HEART_BALANCE_FIELD = "testHeartBalance";
export const TEST_HEART_BALANCE_UPDATED_AT_FIELD = "testHeartBalanceUpdatedAt";

/** Stable `details.code` values of the purchase callable. */
export const IAP_TEST_PURCHASE_NOT_ALLOWED_CODE = "IAP_TEST_PURCHASE_NOT_ALLOWED";
export const IAP_PURCHASE_VERIFICATION_PENDING_CODE = "IAP_PURCHASE_VERIFICATION_PENDING";
export const IAP_PURCHASE_VOIDED_CODE = "IAP_PURCHASE_VOIDED";

export const IAP_TEST_PURCHASE_NOT_ALLOWED_MESSAGE =
  "이 계정에서는 테스트 결제를 이용할 수 없어요. 하트는 지급되지 않았어요.";
export const IAP_PURCHASE_VERIFICATION_PENDING_MESSAGE =
  "결제 확인이 아직 끝나지 않았어요. 확인이 끝나면 하트가 한 번만 지급돼요.";
export const IAP_PURCHASE_VOIDED_MESSAGE =
  "환불 또는 취소된 결제는 지급할 수 없어요.";

export type TestPurchaseRole = "developer" | "review";
export const TEST_PURCHASE_ROLES: readonly TestPurchaseRole[] = ["developer", "review"];
export type HeartWallet = "real" | "test";
export type PurchaseSettlementClass = "real" | "test" | "unknown";

/**
 * Every environment value a verifier of index.ts can return. Only the two
 * values of a verified money purchase are `real`; an unlisted value is
 * `unknown` (held), never granted.
 */
export function classifyPurchaseEnvironment(environment: unknown): PurchaseSettlementClass {
  switch (environment) {
    case "production":
    case "google_play":
      return "real";
    case "sandbox":
    case "storekit_local":
    case "google_play_test":
      return "test";
    default:
      return "unknown";
  }
}

function wholeNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * The role a designation gives THIS account right now, or null. Fail closed:
 * a missing record, a record of another uid, an unknown role or status, a
 * `review` record on anything but the review account, and a `developer`
 * record on an account outside the ordinary partition all give nothing.
 */
export function resolveTestPurchaseRole(input: {
  uid: string;
  userData: Record<string, unknown> | null | undefined;
  designation: Record<string, unknown> | null | undefined;
}): TestPurchaseRole | null {
  const designation = input.designation;
  if (!designation || !input.userData) return null;
  if (designation.uid !== input.uid || designation.status !== "active") return null;
  if (designation.role === "review") {
    return input.uid === PLAY_REVIEWER_UID && isPlayReviewUserData(input.userData)
      ? "review"
      : null;
  }
  if (designation.role === "developer") {
    return input.uid !== PLAY_REVIEWER_UID &&
      dataPartitionOf(input.userData) === "production"
      ? "developer"
      : null;
  }
  return null;
}

export function testPurchaseDesignationRef(db: Firestore, uid: string): DocumentReference {
  return db.collection(IAP_TEST_PURCHASE_DESIGNATIONS_COLLECTION).doc(uid);
}

export function testHeartBalanceOf(snapshot: DocumentSnapshot): number {
  return wholeNonNegative(snapshot.get(TEST_HEART_BALANCE_FIELD));
}

function roleFromSnapshots(
  uid: string,
  userSnap: DocumentSnapshot,
  designationSnap: DocumentSnapshot
): TestPurchaseRole | null {
  return resolveTestPurchaseRole({
    uid,
    userData: userSnap.exists ? (userSnap.data() as Record<string, unknown>) : null,
    designation: designationSnap.exists
      ? (designationSnap.data() as Record<string, unknown>)
      : null,
  });
}

/**
 * Which balance pays a feature charge. One charge comes wholly from one
 * wallet: the test wallet only for a designated account whose test balance
 * covers the whole amount, the real wallet in every other case. A
 * `testHeartBalance` value on an account without an active designation is
 * never spendable.
 */
export function selectHeartWallet(input: {
  uid: string;
  amount: number;
  userSnap: DocumentSnapshot;
  designationSnap: DocumentSnapshot;
}): HeartWallet {
  if (!(input.amount > 0)) return "real";
  const role = roleFromSnapshots(input.uid, input.userSnap, input.designationSnap);
  return role !== null && testHeartBalanceOf(input.userSnap) >= input.amount
    ? "test"
    : "real";
}

/** Debits the test wallet chosen by `selectHeartWallet`; returns the new test balance. */
export function debitTestHeartsInTransaction(params: {
  transaction: Transaction;
  userRef: DocumentReference;
  userSnap: DocumentSnapshot;
  amount: number;
}): number {
  const current = testHeartBalanceOf(params.userSnap);
  if (current < params.amount) {
    // selectHeartWallet guarantees coverage; reaching this is a caller bug.
    throw new HttpsError("internal", "테스트 하트 잔액을 확인하지 못했어요.");
  }
  const testHeartBalance = current - params.amount;
  params.transaction.set(
    params.userRef,
    {
      [TEST_HEART_BALANCE_FIELD]: testHeartBalance,
      [TEST_HEART_BALANCE_UPDATED_AT_FIELD]: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
  return testHeartBalance;
}

export function testHeartTransactionRef(db: Firestore, idempotencySeed: string): DocumentReference {
  return db.collection(TEST_HEART_TRANSACTIONS_COLLECTION).doc(sha256(idempotencySeed));
}

export function testPurchaseNotAllowedError(): HttpsError {
  return new HttpsError("failed-precondition", IAP_TEST_PURCHASE_NOT_ALLOWED_MESSAGE, {
    code: IAP_TEST_PURCHASE_NOT_ALLOWED_CODE,
  });
}

export function purchaseVerificationPendingError(reason: string): HttpsError {
  return new HttpsError("failed-precondition", IAP_PURCHASE_VERIFICATION_PENDING_MESSAGE, {
    code: IAP_PURCHASE_VERIFICATION_PENDING_CODE,
    reason,
  });
}

export function purchaseVoidedError(): HttpsError {
  return new HttpsError("failed-precondition", IAP_PURCHASE_VOIDED_MESSAGE, {
    code: IAP_PURCHASE_VOIDED_CODE,
  });
}

function otherTransactionError(): HttpsError {
  return new HttpsError("already-exists", "이미 처리된 다른 구매 transaction이에요.");
}

export type NonRealPurchaseInput = {
  uid: string;
  platform: "ios" | "android";
  provider: "app_store" | "google_play";
  productId: string;
  heartAmount: number;
  transactionKey: string;
  environment: string;
  receiptFingerprint: string;
  verificationSource: string;
  /** iOS only. The Google Play token is never stored, only its hash. */
  storeTransactionId?: string;
};

export type NonRealPurchaseOutcome =
  | {
      kind: "test_granted";
      alreadyGranted: boolean;
      heartBalance: number;
      testHeartBalance: number;
    }
  /** The real ledger already holds this very transaction (a grant made before AUD-15). */
  | { kind: "legacy_replay"; heartBalance: number }
  | { kind: "rejected" }
  | { kind: "held"; reason: string }
  | { kind: "voided" };

function holdReasonFor(environment: string): string {
  return environment === "google_play_pending"
    ? "store_payment_pending"
    : "environment_unverified";
}

/**
 * A document of the real ledger under the same key is the SAME store
 * transaction when the key was built from a Google Play token (one token, one
 * purchase) or when the stored environment is itself a test environment
 * (a sandbox grant made before AUD-15). An App Store production record under
 * the key of a sandbox transaction id is another transaction.
 */
function isSameTransactionInRealLedger(
  real: Record<string, unknown>,
  platform: "ios" | "android"
): boolean {
  return platform === "android" || classifyPurchaseEnvironment(real.environment) !== "real";
}

function ownsRecord(record: Record<string, unknown>, input: NonRealPurchaseInput): boolean {
  return (
    record.uid === input.uid &&
    record.productId === input.productId &&
    record.platform === input.platform
  );
}

/**
 * Settles a verified purchase that is NOT a real purchase (class `test` or
 * `unknown`). One transaction; the ledger key is the idempotency key, so a
 * retry, a concurrent call and a late verification all end in one record and
 * at most one credit.
 */
export async function settleNonRealHeartPurchase(
  db: Firestore,
  input: NonRealPurchaseInput
): Promise<NonRealPurchaseOutcome> {
  const purchaseClass = classifyPurchaseEnvironment(input.environment);
  if (purchaseClass === "real") {
    throw new Error("iap_non_real_settlement_called_for_real_purchase");
  }
  const amount = wholeNonNegative(input.heartAmount);
  if (amount === 0) throw new Error("iap_test_purchase_amount_invalid");

  const realRef = db.collection(IAP_REAL_TRANSACTIONS_COLLECTION).doc(input.transactionKey);
  const testRef = db.collection(IAP_TEST_TRANSACTIONS_COLLECTION).doc(input.transactionKey);
  const holdRef = db.collection(IAP_PURCHASE_HOLDS_COLLECTION).doc(input.transactionKey);
  const userRef = db.collection("users").doc(input.uid);
  const designationRef = testPurchaseDesignationRef(db, input.uid);

  return db.runTransaction(async (transaction) => {
    const [realSnap, testSnap, holdSnap, userSnap, designationSnap] =
      await transaction.getAll(realRef, testRef, holdRef, userRef, designationRef);
    const realBalance = userSnap.exists ? wholeNonNegative(userSnap.get("heartBalance")) : 0;
    const role = roleFromSnapshots(input.uid, userSnap, designationSnap);

    if (realSnap.exists) {
      const real = (realSnap.data() ?? {}) as Record<string, unknown>;
      if (isSameTransactionInRealLedger(real, input.platform)) {
        if (!ownsRecord(real, input)) throw otherTransactionError();
        return { kind: "legacy_replay" as const, heartBalance: realBalance };
      }
    }

    if (testSnap.exists) {
      const recorded = (testSnap.data() ?? {}) as Record<string, unknown>;
      if (!ownsRecord(recorded, input)) throw otherTransactionError();
      if (recorded.status === "granted") {
        return {
          kind: "test_granted" as const,
          alreadyGranted: true,
          heartBalance: realBalance,
          testHeartBalance: role ? testHeartBalanceOf(userSnap) : 0,
        };
      }
      // `rejected_test_purchase` is final: a designation made afterwards
      // does not turn an old rejected purchase into credits.
      return { kind: "rejected" as const };
    }

    const hold = holdSnap.exists
      ? ((holdSnap.data() ?? {}) as Record<string, unknown>)
      : null;
    if (hold && !ownsRecord(hold, input)) throw otherTransactionError();
    if (hold && hold.status === "voided") return { kind: "voided" as const };

    if (purchaseClass === "unknown") {
      const reason = holdReasonFor(input.environment);
      if (hold) {
        transaction.update(holdRef, {
          environment: input.environment,
          reason,
          lastSeenAt: FieldValue.serverTimestamp(),
        });
      } else {
        transaction.create(holdRef, {
          uid: input.uid,
          productId: input.productId,
          platform: input.platform,
          provider: input.provider,
          heartAmount: amount,
          transactionKey: input.transactionKey,
          environment: input.environment,
          reason,
          status: "held",
          createdAt: FieldValue.serverTimestamp(),
          lastSeenAt: FieldValue.serverTimestamp(),
        });
      }
      return { kind: "held" as const, reason };
    }

    if (!userSnap.exists) {
      throw new HttpsError("not-found", "사용자 정보를 찾을 수 없어요.");
    }
    const record = {
      uid: input.uid,
      productId: input.productId,
      heartAmount: amount,
      ...(input.platform === "ios"
        ? { transactionId: input.storeTransactionId ?? null }
        : { purchaseTokenHash: input.receiptFingerprint }),
      transactionKey: input.transactionKey,
      receiptFingerprint: input.receiptFingerprint,
      verificationSource: input.verificationSource,
      platform: input.platform,
      provider: input.provider,
      environment: input.environment,
      createdAt: FieldValue.serverTimestamp(),
    };
    if (hold) {
      transaction.update(holdRef, {
        status: "released",
        releasedTo: role ? "test_ledger" : "rejected_test_purchase",
        releasedAt: FieldValue.serverTimestamp(),
      });
    }
    if (!role) {
      transaction.create(testRef, {
        ...record,
        status: "rejected_test_purchase",
        wallet: "none",
        heartGranted: 0,
      });
      return { kind: "rejected" as const };
    }

    const testHeartBalance = testHeartBalanceOf(userSnap) + amount;
    transaction.set(
      userRef,
      {
        [TEST_HEART_BALANCE_FIELD]: testHeartBalance,
        [TEST_HEART_BALANCE_UPDATED_AT_FIELD]: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    transaction.create(testRef, {
      ...record,
      status: "granted",
      wallet: "test",
      heartGranted: amount,
      designationRole: role,
      testHeartBalanceAfter: testHeartBalance,
    });
    return {
      kind: "test_granted" as const,
      alreadyGranted: false,
      heartBalance: realBalance,
      testHeartBalance,
    };
  });
}

export function purchaseHoldRef(db: Firestore, transactionKey: string): DocumentReference {
  return db.collection(IAP_PURCHASE_HOLDS_COLLECTION).doc(transactionKey);
}

/**
 * The REAL grant transaction reads the hold of its ledger key and calls this
 * before it writes anything:
 *   - a purchase that was held and then refunded / voided by the store is
 *     never granted by a late verification (throws the stable voided error);
 *   - a held purchase that is now verified as real is released in the same
 *     transaction as the grant.
 * Reading the hold inside the transaction is what orders this grant against a
 * concurrent refund notification (`settleTestPurchaseRefund` reads the real
 * ledger key and writes the hold): one of the two always sees the other.
 */
export function releasePurchaseHoldInRealGrant(
  transaction: Transaction,
  holdSnap: DocumentSnapshot
): void {
  if (!holdSnap.exists) return;
  const status = holdSnap.get("status");
  if (status === "voided") throw purchaseVoidedError();
  if (status !== "held") return;
  transaction.update(holdSnap.ref, {
    status: "released",
    releasedTo: "real_ledger",
    releasedAt: FieldValue.serverTimestamp(),
  });
}

export type LocatedIapLedgerRecord = {
  ledger: "real" | "test" | "hold";
  uid: string | null;
  productId: string | null;
  platform: string | null;
};

/** Where a ledger key is recorded: real ledger first, then test ledger, then holds. */
export async function locateIapLedgerRecord(
  db: Firestore,
  transactionKey: string
): Promise<LocatedIapLedgerRecord | null> {
  const [realSnap, testSnap, holdSnap] = await db.getAll(
    db.collection(IAP_REAL_TRANSACTIONS_COLLECTION).doc(transactionKey),
    db.collection(IAP_TEST_TRANSACTIONS_COLLECTION).doc(transactionKey),
    db.collection(IAP_PURCHASE_HOLDS_COLLECTION).doc(transactionKey)
  );
  const pick = (
    ledger: LocatedIapLedgerRecord["ledger"],
    snap: DocumentSnapshot
  ): LocatedIapLedgerRecord => {
    const text = (field: string) => {
      const value = snap.get(field);
      return typeof value === "string" && value.trim() ? value.trim() : null;
    };
    return { ledger, uid: text("uid"), productId: text("productId"), platform: text("platform") };
  };
  if (realSnap.exists) return pick("real", realSnap);
  if (testSnap.exists) return pick("test", testSnap);
  if (holdSnap.exists) return pick("hold", holdSnap);
  return null;
}

export type TestPurchaseRefundInput = {
  platform: "ios" | "android";
  transactionKey: string;
  source: "apple_server_notification" | "google_play_rtdn";
  eventId: string;
  kind: "refund" | "refund_reversed";
  /** Hearts the store revoked; capped at the recorded amount. */
  requestedHeartAmount: number;
  expectedProductId?: string;
  /**
   * Google Play only: the Developer API reports THIS token as a license-tester
   * purchase. Without it a record of the real ledger under a Google Play key
   * is a real purchase and is never settled here.
   */
  storeVerifiedTestPurchase?: boolean;
};

export type TestPurchaseRefundOutcome = {
  outcome:
    | "reconciled"
    | "already_reconciled"
    | "reversed"
    | "already_reversed"
    | "ignored"
    | "noted";
  /** Change of the TEST balance made by this call (never the real balance). */
  testBalanceDelta: number;
};

/**
 * Refund / refund-reversal of a purchase that is not in the real ledger as a
 * real purchase. It writes the test ledger, the test balance and holds only:
 *   - a granted test purchase loses up to the refunded amount from the TEST
 *     balance; what the balance cannot cover is recorded, never owed (no
 *     debt), and a reversal gives back exactly what was taken, to an account
 *     that is still designated;
 *   - a rejected test purchase and a grant of the real ledger made from a
 *     test environment before AUD-15 are noted for reconciliation, with no
 *     balance change of any kind;
 *   - a held purchase is marked voided, so no later verification grants it.
 * An unknown transaction throws, as the real path does: the store retries.
 */
export async function settleTestPurchaseRefund(
  db: Firestore,
  input: TestPurchaseRefundInput
): Promise<TestPurchaseRefundOutcome> {
  const realRef = db.collection(IAP_REAL_TRANSACTIONS_COLLECTION).doc(input.transactionKey);
  const testRef = db.collection(IAP_TEST_TRANSACTIONS_COLLECTION).doc(input.transactionKey);
  const holdRef = db.collection(IAP_PURCHASE_HOLDS_COLLECTION).doc(input.transactionKey);
  const eventIdHash = sha256(`${input.source}:${input.eventId}`);
  const mismatched = (record: Record<string, unknown>) =>
    record.platform !== input.platform ||
    (input.expectedProductId !== undefined && record.productId !== input.expectedProductId);

  return db.runTransaction(async (transaction) => {
    const [testSnap, realSnap, holdSnap] = await transaction.getAll(testRef, realRef, holdRef);

    if (testSnap.exists) {
      const recorded = (testSnap.data() ?? {}) as Record<string, unknown>;
      if (mismatched(recorded)) return { outcome: "ignored" as const, testBalanceDelta: 0 };
      if (recorded.status !== "granted") {
        if (recorded.refundStatus === undefined) {
          transaction.update(testRef, {
            refundStatus: "noted_not_granted",
            refundSource: input.source,
            refundEventIdHash: eventIdHash,
            refundNotedAt: FieldValue.serverTimestamp(),
          });
        }
        return { outcome: "noted" as const, testBalanceDelta: 0 };
      }

      const uid = typeof recorded.uid === "string" ? recorded.uid : "";
      const granted = wholeNonNegative(recorded.heartGranted);
      if (!uid || granted === 0) throw new Error("iap_test_refund_ledger_invalid");
      const userRef = db.collection("users").doc(uid);
      const [userSnap, designationSnap] = await transaction.getAll(
        userRef,
        testPurchaseDesignationRef(db, uid)
      );
      const balance = userSnap.exists ? testHeartBalanceOf(userSnap) : 0;

      if (input.kind === "refund") {
        if (recorded.refundStatus === "reconciled") {
          return { outcome: "already_reconciled" as const, testBalanceDelta: 0 };
        }
        if (recorded.refundStatus === "reversed") {
          return { outcome: "ignored" as const, testBalanceDelta: 0 };
        }
        const refunded = Math.min(granted, wholeNonNegative(input.requestedHeartAmount));
        if (refunded === 0) throw new Error("iap_test_refund_amount_invalid");
        const recovered = Math.min(balance, refunded);
        if (recovered > 0) {
          transaction.set(
            userRef,
            {
              [TEST_HEART_BALANCE_FIELD]: balance - recovered,
              [TEST_HEART_BALANCE_UPDATED_AT_FIELD]: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          transaction.set(
            testHeartTransactionRef(db, `iap_test_refund_recovery:${input.transactionKey}`),
            {
              uid,
              feature: "iap_test_refund_recovery",
              type: "store_refund",
              wallet: "test",
              amount: -recovered,
              transactionKey: input.transactionKey,
              testHeartBalanceAfter: balance - recovered,
              createdAt: FieldValue.serverTimestamp(),
            }
          );
        }
        transaction.update(testRef, {
          refundStatus: "reconciled",
          refundSource: input.source,
          refundEventIdHash: eventIdHash,
          refundedHeartAmount: refunded,
          recoveredFromTestBalance: recovered,
          // Not a debt: a test purchase can never owe hearts.
          refundUnrecoveredAmount: refunded - recovered,
          refundReconciledAt: FieldValue.serverTimestamp(),
        });
        return { outcome: "reconciled" as const, testBalanceDelta: -recovered };
      }

      if (recorded.refundStatus === "reversed") {
        return { outcome: "already_reversed" as const, testBalanceDelta: 0 };
      }
      if (recorded.refundStatus !== "reconciled") {
        // Out of order: the store's retry gives the refund time to arrive.
        throw new Error("iap_test_refund_reversal_before_refund");
      }
      const role = userSnap.exists ? roleFromSnapshots(uid, userSnap, designationSnap) : null;
      const restored = role ? wholeNonNegative(recorded.recoveredFromTestBalance) : 0;
      if (restored > 0) {
        transaction.set(
          userRef,
          {
            [TEST_HEART_BALANCE_FIELD]: balance + restored,
            [TEST_HEART_BALANCE_UPDATED_AT_FIELD]: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        transaction.set(
          testHeartTransactionRef(db, `iap_test_refund_reversal:${input.transactionKey}`),
          {
            uid,
            feature: "iap_test_refund_reversal",
            type: "store_refund_reversed",
            wallet: "test",
            amount: restored,
            transactionKey: input.transactionKey,
            testHeartBalanceAfter: balance + restored,
            createdAt: FieldValue.serverTimestamp(),
          }
        );
      }
      transaction.update(testRef, {
        refundStatus: "reversed",
        refundReversalEventIdHash: eventIdHash,
        restoredToTestBalance: restored,
        refundReversedAt: FieldValue.serverTimestamp(),
      });
      return { outcome: "reversed" as const, testBalanceDelta: restored };
    }

    if (realSnap.exists) {
      const real = (realSnap.data() ?? {}) as Record<string, unknown>;
      if (isSameTransactionInRealLedger(real, input.platform)) {
        if (mismatched(real)) return { outcome: "ignored" as const, testBalanceDelta: 0 };
        if (
          classifyPurchaseEnvironment(real.environment) === "real" &&
          input.storeVerifiedTestPurchase !== true
        ) {
          // A REAL purchase of the real ledger (for example one that was held
          // and granted while this notification was being routed). Its refund
          // belongs to the real reconciliation; failing here makes the store
          // deliver the notification again, and the retry is routed there.
          throw new Error("iap_test_refund_real_ledger_record");
        }
        // A test-environment purchase that was granted on the real balance
        // before AUD-15. Its refund must not take real hearts or open a real
        // debt; the note lets the owner reconcile it.
        transaction.create(testRef, {
          uid: real.uid ?? null,
          productId: real.productId ?? null,
          platform: real.platform ?? null,
          transactionKey: input.transactionKey,
          status: "legacy_real_grant_refund_noted",
          wallet: "none",
          heartGranted: 0,
          legacyRealLedgerRecord: true,
          refundKind: input.kind,
          refundSource: input.source,
          refundEventIdHash: eventIdHash,
          refundStatus: "noted_not_granted",
          createdAt: FieldValue.serverTimestamp(),
        });
        return { outcome: "noted" as const, testBalanceDelta: 0 };
      }
    }

    if (holdSnap.exists) {
      const hold = (holdSnap.data() ?? {}) as Record<string, unknown>;
      if (mismatched(hold)) return { outcome: "ignored" as const, testBalanceDelta: 0 };
      if (input.kind === "refund" && hold.status === "held") {
        transaction.update(holdRef, {
          status: "voided",
          voidSource: input.source,
          voidEventIdHash: eventIdHash,
          voidedAt: FieldValue.serverTimestamp(),
        });
      }
      return { outcome: "noted" as const, testBalanceDelta: 0 };
    }

    throw new Error("iap_test_refund_transaction_not_found");
  });
}

export type IapVerificationMode = "storekit_local" | "production";

/**
 * `IAP_VERIFICATION_MODE`
 *   production      (default, and the only value a deployed revision accepts)
 *                   Apple JWS verified against Apple's certificate chain,
 *                   Google Play through the Developer API.
 *   storekit_local  Xcode StoreKit Configuration receipts, which no server
 *                   can verify. Accepted only where no deployed revision
 *                   runs: the Functions emulator or a local process. On a
 *                   deployed revision (K_SERVICE set, not the emulator) the
 *                   purchase callable refuses instead of trusting an
 *                   unverifiable receipt. Its purchases are test purchases.
 *   anything else   refused.
 */
export function resolveIapVerificationMode(
  env: Record<string, string | undefined> = process.env
): IapVerificationMode {
  const configured = (env.IAP_VERIFICATION_MODE ?? "production").trim().toLowerCase();
  if (configured === "production") return "production";
  if (configured === "storekit_local") {
    if (env.K_SERVICE && env.FUNCTIONS_EMULATOR !== "true") {
      throw new HttpsError(
        "failed-precondition",
        "IAP_VERIFICATION_MODE=storekit_local은 배포된 환경에서 사용할 수 없어요."
      );
    }
    return "storekit_local";
  }
  throw new HttpsError(
    "failed-precondition",
    "IAP_VERIFICATION_MODE는 production 또는 storekit_local이어야 해요."
  );
}

/**
 * Store gateways (Apple signature verification, Google Play Developer API)
 * cannot be reached from a test without a real store transaction. Handler
 * level tests on the Firestore emulator replace them through this seam.
 *
 * It is not reachable from any request: no handler calls the setter, and the
 * setter and the getter both refuse outside a bare emulator test process
 * (FIRESTORE_EMULATOR_HOST set, and none of the variables every deployed
 * revision carries).
 */
export type IapStoreGatewayOverrides = {
  /** Stands in for the Apple signed-transaction verifier of the purchase callable. */
  appleVerifier?: unknown;
  verifyAppleRefundNotification?: (signedPayload: string) => Promise<unknown>;
  /** Stands in for the Developer API `purchases.products.get` answer. */
  fetchGooglePlayPurchase?: (params: {
    productId: string;
    purchaseToken: string;
  }) => Promise<unknown>;
  /** Stands in for the Developer API `purchases.products.consume` call. */
  consumeGooglePlayPurchase?: (params: {
    productId: string;
    purchaseToken: string;
  }) => Promise<void>;
};

let storeGatewayOverrides: IapStoreGatewayOverrides | null = null;

export function isIapEmulatorTestRuntime(
  env: Record<string, string | undefined> = process.env
): boolean {
  return (
    Boolean(env.FIRESTORE_EMULATOR_HOST) &&
    !env.K_SERVICE &&
    !env.K_REVISION &&
    !env.FUNCTION_TARGET
  );
}

export function setIapStoreGatewayOverridesForEmulatorTests(
  overrides: IapStoreGatewayOverrides | null,
  env: Record<string, string | undefined> = process.env
): void {
  if (!isIapEmulatorTestRuntime(env)) {
    throw new Error("iap_store_gateway_override_refused");
  }
  storeGatewayOverrides = overrides;
}

export function iapStoreGatewayOverrides(
  env: Record<string, string | undefined> = process.env
): IapStoreGatewayOverrides | null {
  return storeGatewayOverrides && isIapEmulatorTestRuntime(env)
    ? storeGatewayOverrides
    : null;
}
