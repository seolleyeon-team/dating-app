/**
 * READ-ONLY inventory for AUD-15: how many past heart grants of the real
 * ledger would be classed as TEST purchases under the rule that is now in
 * force, as far as the STORED evidence allows, and what the new test-purchase
 * collections hold. Counts and sums only; it writes nothing and has no flag
 * that could make it write. Nothing is corrected: what to do about past
 * grants is the owner's decision.
 *
 * Classes of `iapTransactions` (the real ledger)
 *   real_app_store_production        platform ios, environment `production`.
 *   real_google_play_with_evidence   platform android, environment
 *                                    `google_play`, `storePurchaseKind`
 *                                    stored (written since AUD-15: standard /
 *                                    promo, reported separately).
 *   test_environment_on_real_balance environment `sandbox` or
 *                                    `storekit_local`: an Apple Sandbox /
 *                                    StoreKit-local purchase that was granted
 *                                    on the REAL balance before AUD-15. This
 *                                    is the class the owner asked about.
 *   google_play_evidence_not_stored  platform android without
 *                                    `storePurchaseKind`: the Developer API's
 *                                    purchaseType was never stored before
 *                                    AUD-15 and the raw token is not kept, so
 *                                    a license-tester purchase cannot be told
 *                                    from a paid one from stored data.
 *   other                            anything else (reported, not guessed).
 *
 * Per class: records, hearts granted, hearts credited to the real balance,
 * hearts applied to a refund debt, distinct accounts, records with a refund
 * state, and how many records belong to the store-review account or to an
 * account that is designated NOW.
 *
 * Also: designations by role, the test ledger by status, holds by status,
 * accounts with a test balance and the sum of those balances.
 *
 * Output is counts and sums only: no uid, no e-mail, no document id, no
 * transaction id.
 *
 * Usage (repo root)
 *   node scripts/iap_test_purchase_inventory.mjs --project seolleyeon-final
 * Emulator
 *   firebase emulators:exec --only firestore --project demo-money-designation \
 *     "node --test scripts/iap_test_purchase_designation.emulator-test.mjs"
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

export const ALLOWED_PROJECTS = new Set(["seolleyeon-final", "demo-money-designation"]);
const PAGE = 500;

// The same names as functions/src/iapTestPurchase.ts
// (functions/src/iapTestPurchase.test.ts fails when they drift apart).
const REAL_LEDGER = "iapTransactions";
const TEST_LEDGER = "iapTestTransactions";
const HOLDS = "iapPurchaseHolds";
const DESIGNATIONS = "iapTestPurchaseDesignations";
const TEST_BALANCE = "testHeartBalance";
const REVIEWER_UID = "play-reviewer-v1";

/** An error whose message is written by this script (never a document path or an id). */
export class UsageError extends Error {}

export function parseArgs(argv) {
  const options = { projectId: "", help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--project") {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new UsageError("--project requires a value");
      options.projectId = v;
      i += 1;
    } else throw new UsageError(`Unknown argument: ${arg.startsWith("--") ? arg : "<value>"}`);
  }
  if (options.help) return options;
  if (!options.projectId) throw new UsageError("--project is required");
  if (!ALLOWED_PROJECTS.has(options.projectId)) throw new UsageError("--project is not in the allowlist");
  return options;
}

const require = createRequire(import.meta.url);

function loadFirestore(projectId) {
  const admin = require("../functions/node_modules/firebase-admin");
  if (admin.apps.length === 0) admin.initializeApp({ projectId });
  if (admin.app().options.projectId !== projectId) {
    throw new UsageError("the default firebase-admin app belongs to another project");
  }
  return admin.firestore();
}

const whole = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const text = (v) => (typeof v === "string" && v.trim() ? v.trim() : "(none)");

export function classifyRealLedgerRecord(data) {
  const environment = data.environment;
  if (environment === "sandbox" || environment === "storekit_local") return "test_environment_on_real_balance";
  if (data.platform === "ios" && environment === "production") return "real_app_store_production";
  if (data.platform === "android" && environment === "google_play") {
    return typeof data.storePurchaseKind === "string"
      ? "real_google_play_with_evidence"
      : "google_play_evidence_not_stored";
  }
  return "other";
}

/** Every document of a collection, in pages, with only the named fields. */
async function* pages(db, collection, fields) {
  let last = null;
  for (;;) {
    let query = db.collection(collection).select(...fields).orderBy("__name__").limit(PAGE);
    if (last) query = query.startAfter(last);
    const snap = await query.get();
    for (const doc of snap.docs) yield doc;
    if (snap.size < PAGE) return;
    last = snap.docs[snap.docs.length - 1];
  }
}

async function countBy(db, collection, field) {
  const counts = {};
  let total = 0;
  for await (const doc of pages(db, collection, [field])) {
    const key = text(doc.get(field));
    counts[key] = (counts[key] ?? 0) + 1;
    total += 1;
  }
  return { total, by: counts };
}

export async function run(options, db = loadFirestore(options.projectId)) {
  const designated = new Set();
  const designations = { total: 0, active: 0, byRole: {} };
  for await (const doc of pages(db, DESIGNATIONS, ["role", "status", "uid"])) {
    designations.total += 1;
    if (doc.get("status") !== "active" || doc.get("uid") !== doc.id) continue;
    designations.active += 1;
    const role = text(doc.get("role"));
    designations.byRole[role] = (designations.byRole[role] ?? 0) + 1;
    designated.add(doc.id);
  }

  const classes = {};
  const accountsByClass = {};
  const environments = {};
  let records = 0;
  for await (const doc of pages(db, REAL_LEDGER, [
    "uid", "platform", "environment", "storePurchaseKind", "heartAmount", "heartCreditedToBalance",
    "heartAppliedToRefundDebt", "refundStatus",
  ])) {
    records += 1;
    const data = doc.data() ?? {};
    const name = classifyRealLedgerRecord(data);
    const entry = (classes[name] ??= {
      records: 0, heartsGranted: 0, heartsCreditedToRealBalance: 0, heartsAppliedToRefundDebt: 0,
      distinctAccounts: 0, withRefundState: 0, ofTheReviewAccount: 0, ofAccountsDesignatedNow: 0,
      byStorePurchaseKind: {},
    });
    entry.records += 1;
    entry.heartsGranted += whole(data.heartAmount);
    // Records written before the debt split carry only heartAmount.
    entry.heartsCreditedToRealBalance += data.heartCreditedToBalance === undefined
      ? whole(data.heartAmount)
      : whole(data.heartCreditedToBalance);
    entry.heartsAppliedToRefundDebt += whole(data.heartAppliedToRefundDebt);
    if (typeof data.refundStatus === "string") entry.withRefundState += 1;
    if (data.uid === REVIEWER_UID) entry.ofTheReviewAccount += 1;
    if (typeof data.uid === "string" && designated.has(data.uid)) entry.ofAccountsDesignatedNow += 1;
    if (typeof data.storePurchaseKind === "string") {
      entry.byStorePurchaseKind[data.storePurchaseKind] = (entry.byStorePurchaseKind[data.storePurchaseKind] ?? 0) + 1;
    }
    if (typeof data.uid === "string") (accountsByClass[name] ??= new Set()).add(data.uid);
    const envKey = `${text(data.platform)}/${text(data.environment)}`;
    environments[envKey] = (environments[envKey] ?? 0) + 1;
  }
  for (const [name, accounts] of Object.entries(accountsByClass)) classes[name].distinctAccounts = accounts.size;

  let accountsWithTestBalance = 0;
  let testBalanceTotal = 0;
  let testBalanceOnUndesignatedAccounts = 0;
  const withBalance = await db.collection("users").where(TEST_BALANCE, ">", 0).select(TEST_BALANCE).get();
  for (const doc of withBalance.docs) {
    accountsWithTestBalance += 1;
    testBalanceTotal += whole(doc.get(TEST_BALANCE));
    if (!designated.has(doc.id)) testBalanceOnUndesignatedAccounts += 1;
  }

  return {
    project: options.projectId,
    mode: "read-only",
    realLedger: { records, byPlatformAndEnvironment: environments, classes },
    wouldNowBeTestPurchases: {
      fromStoredEvidence: classes.test_environment_on_real_balance?.records ?? 0,
      heartsCreditedToRealBalance: classes.test_environment_on_real_balance?.heartsCreditedToRealBalance ?? 0,
      distinctAccounts: classes.test_environment_on_real_balance?.distinctAccounts ?? 0,
      notDecidableFromStoredEvidence: classes.google_play_evidence_not_stored?.records ?? 0,
    },
    designations,
    testLedger: await countBy(db, TEST_LEDGER, "status"),
    holds: await countBy(db, HOLDS, "status"),
    testBalances: { accounts: accountsWithTestBalance, total: testBalanceTotal, accountsWithoutDesignation: testBalanceOnUndesignatedAccounts },
  };
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log("See the header of scripts/iap_test_purchase_inventory.mjs");
    return null;
  }
  const report = await run(options);
  console.log(JSON.stringify(report, null, 2));
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    // Only this script's own messages are printed: a Firestore error text can carry a document path.
    console.error(`iap_test_purchase_inventory failed: ${error instanceof UsageError ? error.message : error?.code ?? "error"}`);
    process.exit(1);
  });
}
