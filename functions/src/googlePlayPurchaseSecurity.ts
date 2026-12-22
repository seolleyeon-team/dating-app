import { createHash } from "node:crypto";

export type GooglePlayProductPurchase = {
  purchaseState?: number;
  consumptionState?: number;
  productId?: string;
  quantity?: number;
  obfuscatedExternalAccountId?: string;
  /**
   * Set by the Developer API only when the purchase did NOT go through the
   * standard billing flow: 0 = test (license-tester account), 1 = promo code,
   * 2 = rewarded.
   */
  purchaseType?: number | null;
};

export type GooglePlayPurchaseValidation =
  | { ok: true; needsConsumption: boolean }
  | {
      ok: false;
      reason:
        | "not_purchased"
        | "pending"
        | "product_mismatch"
        | "account_mismatch";
    };

export type GooglePlayPurchaseKind = "standard" | "test" | "promo" | "unknown";

/**
 * AUD-15: what kind of purchase the Developer API says this token is. Only
 * this server-returned field decides; nothing the client sent takes part.
 * A value the API does not document today is `unknown` (held, never granted).
 */
export function googlePlayPurchaseKind(
  purchase: GooglePlayProductPurchase,
): GooglePlayPurchaseKind {
  const type = purchase.purchaseType;
  if (type === undefined || type === null) return "standard";
  if (type === 0) return "test";
  if (type === 1) return "promo";
  return "unknown";
}

/**
 * The ledger environment of a validated Google Play purchase. A promo-code
 * redemption is a store entitlement of the standard flow's products and
 * stays on the real ledger (as before); `google_play_test` and
 * `google_play_unverified` never reach the real ledger.
 */
export function googlePlayLedgerEnvironment(
  purchase: GooglePlayProductPurchase,
): "google_play" | "google_play_test" | "google_play_unverified" {
  const kind = googlePlayPurchaseKind(purchase);
  if (kind === "test") return "google_play_test";
  if (kind === "unknown") return "google_play_unverified";
  return "google_play";
}

export type GooglePlayRefundPurchaseValidation =
  | { ok: true }
  | { ok: false; reason: "product_mismatch" | "account_mismatch" };

/** Validates only server-returned Google Play purchase fields. */
export function validateGooglePlayProductPurchase(input: {
  purchase: GooglePlayProductPurchase;
  expectedProductId: string;
  expectedAccountId: string;
}): GooglePlayPurchaseValidation {
  // purchaseState 2 = the store has not received the payment yet. It is
  // reported as `pending` (held, granted once when it completes) only after
  // the product and the account were bound below; every other non-purchased
  // state stays `not_purchased`.
  const pending = input.purchase.purchaseState === 2;
  if (input.purchase.purchaseState !== 0 && !pending) {
    return { ok: false, reason: "not_purchased" };
  }
  if (
    input.purchase.productId !== input.expectedProductId ||
    (input.purchase.quantity ?? 1) !== 1
  ) {
    return { ok: false, reason: "product_mismatch" };
  }
  if (
    input.purchase.obfuscatedExternalAccountId !== input.expectedAccountId
  ) {
    return { ok: false, reason: "account_mismatch" };
  }
  if (pending) return { ok: false, reason: "pending" };
  return {
    ok: true,
    needsConsumption: input.purchase.consumptionState !== 1,
  };
}

/**
 * RTDN tells us a purchase changed state, not every authoritative purchase
 * field. Re-read the Developer API and bind its immutable product/account
 * identifiers to our original ledger before honoring a voided-purchase event.
 * A refunded purchase may no longer have purchaseState=0, so state is not
 * reused from the initial-grant validator here.
 */
export function validateGooglePlayRefundProductPurchase(input: {
  purchase: GooglePlayProductPurchase;
  expectedProductId: string;
  expectedAccountId: string;
}): GooglePlayRefundPurchaseValidation {
  if (input.purchase.productId !== input.expectedProductId) {
    return { ok: false, reason: "product_mismatch" };
  }
  if (
    input.purchase.obfuscatedExternalAccountId !== input.expectedAccountId
  ) {
    return { ok: false, reason: "account_mismatch" };
  }
  return { ok: true };
}

/** Android clients must echo the purchase token in both legacy request fields. */
export function googlePlayPurchaseIdentifiersMatch(
  transactionId: string,
  purchaseToken: string,
): boolean {
  const normalizedTransactionId = transactionId.trim();
  const normalizedToken = purchaseToken.trim();
  return (
    normalizedTransactionId.length > 0 &&
    normalizedToken.length > 0 &&
    normalizedTransactionId === normalizedToken
  );
}

/**
 * Builds the only Firestore ledger key accepted for a Google Play purchase.
 *
 * The purchase token is verified with Google Play and is stable across
 * redelivery. A client-provided transaction/order id must never participate in
 * the idempotency key: a modified client could vary that value and replay one
 * valid token into multiple entitlement records.
 */
export function googlePlayPurchaseLedgerKey(purchaseToken: string): string {
  const normalizedToken = purchaseToken.trim();
  if (!normalizedToken) {
    throw new Error("google_play_purchase_token_missing");
  }
  return createHash("sha256")
    .update(`google_play:${normalizedToken}`, "utf8")
    .digest("hex");
}

/** Hash persisted for audit/reconciliation without storing the raw token. */
export function googlePlayPurchaseTokenHash(purchaseToken: string): string {
  const normalizedToken = purchaseToken.trim();
  if (!normalizedToken) {
    throw new Error("google_play_purchase_token_missing");
  }
  return createHash("sha256").update(normalizedToken, "utf8").digest("hex");
}
