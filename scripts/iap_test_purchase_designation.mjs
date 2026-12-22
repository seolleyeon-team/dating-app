/**
 * Operator tool for the AUD-15 designation list: which accounts may receive
 * TEST credits for an Apple Sandbox / Google Play license-tester purchase
 * (functions/src/iapTestPurchase.ts). The list is EMPTY by default and only
 * this tool writes it; no client can read or write the collection (it is not
 * named in firestore.rules, so the catch-all denies it).
 *
 * Actions
 *   --action count    counts of the list by role (never writes).
 *   --action add      designates ONE account, named explicitly by --uid /
 *                     --uid-file, with --role developer | review.
 *   --action remove   removes ONE designation. A test balance the account
 *                     still holds is set to 0 in the same transaction (an
 *                     account without a designation must not hold one) and a
 *                     `test_balance_void` entry is written to the test spend
 *                     ledger. The real balance is never read or written.
 *
 * `add` refuses (nothing is written) when
 *   - the account document is missing or the account is not active;
 *   - role `developer`: the account is the store-review account, is outside
 *     the ordinary data partition, or has no verified school mailbox;
 *   - role `review`: the account is not the one fixed review uid whose
 *     document satisfies the review predicate of playReviewAccess.ts;
 *   - the account is already designated with the other role (remove first).
 *
 * What it never does: choose an account by a rule of its own (an e-mail
 * string, a field, a "looks like a developer" guess), grant hearts, touch a
 * real balance, a real ledger or a past grant.
 *
 * Safety
 * - Dry run by default: without `--apply` nothing is written.
 * - `--project` is required and must be in the allowlist; writing to
 *   production needs `--allow-production`; other projects only through the
 *   emulator.
 * - `--apply` needs `--expect-designations <n>`: the number of active
 *   designations BEFORE the write (0 for the first one). A mismatch refuses.
 * - Idempotent: adding a designated account and removing an undesignated one
 *   report `already_designated` / `not_designated` and write nothing.
 * - Output is counts and reason names only. The uid given on the command line
 *   is never printed (use --uid-file to keep it out of the shell history).
 *
 * Usage (repo root)
 *   node scripts/iap_test_purchase_designation.mjs --project seolleyeon-final --action count
 *   node scripts/iap_test_purchase_designation.mjs --project seolleyeon-final \
 *     --action add --role developer --uid-file <file with one uid>
 *   node scripts/iap_test_purchase_designation.mjs --project seolleyeon-final \
 *     --action add --role developer --uid-file <file> \
 *     --expect-designations 0 --apply --allow-production
 * Emulator
 *   firebase emulators:exec --only firestore --project demo-money-designation \
 *     "node --test scripts/iap_test_purchase_designation.emulator-test.mjs"
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

export const PRODUCTION_PROJECTS = new Set(["seolleyeon-final"]);
export const ALLOWED_PROJECTS = new Set([...PRODUCTION_PROJECTS, "demo-money-designation"]);
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

// The same names as functions/src/iapTestPurchase.ts and playReviewAccess.ts
// (functions/src/iapTestPurchase.test.ts fails when they drift apart).
const DESIGNATIONS = "iapTestPurchaseDesignations";
const TEST_SPEND_LEDGER = "testHeartTransactions";
const TEST_BALANCE = "testHeartBalance";
const TEST_BALANCE_UPDATED_AT = "testHeartBalanceUpdatedAt";
const REVIEWER_UID = "play-reviewer-v1";
const ROLES = new Set(["developer", "review"]);
const ACTIONS = new Set(["count", "add", "remove"]);

/** An error whose message is written by this script (never a document path or an id). */
export class UsageError extends Error {}

export function parseArgs(argv, readFile = (path) => readFileSync(path, "utf8")) {
  const options = {
    projectId: "", action: "", role: "", uid: "", apply: false, allowProduction: false,
    expectDesignations: null, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new UsageError(`${arg} requires a value`);
      i += 1;
      return v;
    };
    switch (arg) {
      case "--help": case "-h": options.help = true; break;
      case "--dry-run": options.apply = false; break;
      case "--apply": options.apply = true; break;
      case "--allow-production": options.allowProduction = true; break;
      case "--project": options.projectId = value(); break;
      case "--action": options.action = value(); break;
      case "--role": options.role = value(); break;
      case "--uid": options.uid = value().trim(); break;
      case "--uid-file": {
        let text;
        try {
          text = readFile(value());
        } catch {
          throw new UsageError("--uid-file could not be read");
        }
        options.uid = (text.split(/\r?\n/).find((line) => line.trim().length > 0) ?? "").trim();
        break;
      }
      case "--expect-designations": {
        const parsed = Number(value());
        if (!Number.isInteger(parsed) || parsed < 0) throw new UsageError("--expect-designations must be an integer >= 0");
        options.expectDesignations = parsed;
        break;
      }
      default: throw new UsageError(`Unknown argument: ${arg.startsWith("--") ? arg : "<value>"}`);
    }
  }
  if (options.help) return options;
  if (!ACTIONS.has(options.action)) throw new UsageError("--action must be count, add or remove");
  if (options.action === "count") {
    if (options.apply) throw new UsageError("--action count never writes; drop --apply");
    return options;
  }
  if (!options.uid) throw new UsageError("--uid or --uid-file is required (the account is never chosen by the script)");
  if (!SAFE_ID.test(options.uid)) throw new UsageError("the uid must be one document id");
  if (options.action === "add" && !ROLES.has(options.role)) throw new UsageError("--role must be developer or review");
  if (options.action === "remove" && options.role) throw new UsageError("--role is not used with --action remove");
  if (options.apply && options.expectDesignations === null) {
    throw new UsageError("--apply requires --expect-designations <active designations before the write>");
  }
  return options;
}

export function assertRunnable(options, env = process.env) {
  if (!options.projectId) throw new UsageError("--project is required");
  if (!ALLOWED_PROJECTS.has(options.projectId)) throw new UsageError("--project is not in the allowlist");
  if (!options.apply) return;
  if (env.FIRESTORE_EMULATOR_HOST) return;
  if (PRODUCTION_PROJECTS.has(options.projectId) && !options.allowProduction) {
    throw new UsageError("refusing to write to production without --allow-production");
  }
  if (!PRODUCTION_PROJECTS.has(options.projectId)) {
    throw new UsageError("non-production projects may only be written through the emulator");
  }
}

const require = createRequire(import.meta.url);

function loadAdmin(projectId) {
  const admin = require("../functions/node_modules/firebase-admin");
  if (admin.apps.length === 0) admin.initializeApp({ projectId });
  if (admin.app().options.projectId !== projectId) {
    throw new UsageError("the default firebase-admin app belongs to another project");
  }
  return admin;
}

const wholeNonNegative = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

/** The review predicate of functions/src/playReviewAccess.ts (isPlayReviewUserData). */
const isReviewAccountData = (data) =>
  data.accountType === "google_play_review" && data.dataPartition === "play_review" &&
  data.reviewAccess === true && data.reviewProfileReady === true;
const isOrdinaryPartition = (data) =>
  data.dataPartition === undefined || data.dataPartition === null || data.dataPartition === "production";
const hasVerifiedSchoolMailbox = (data) =>
  data.isStudentVerified === true && typeof data.studentEmail === "string" &&
  data.studentEmail.trim().toLowerCase().endsWith("@yonsei.ac.kr");
/**
 * Stricter than accountStatePolicy.classifyAccountState on purpose (a timed
 * suspension that has ended but is not rewritten yet is refused here): every
 * restricted state that classifier knows is refused, and so is any status
 * word other than "active".
 */
const statusIsActive = (value) =>
  value === undefined || value === null || (typeof value === "string" && value.trim().toLowerCase() === "active");
const isActiveAccount = (data) =>
  statusIsActive(data.status) && statusIsActive(data.accountStatus) &&
  data.isBanned !== true && data.isSuspended !== true && data.isWithdrawn !== true &&
  data.isDeleted !== true && data.loginDisabled !== true && data.isActive !== false;

/** Why this account cannot get this role, or null. Reason names only. */
export function addRefusal(uid, role, userData) {
  if (!userData) return "user_document_missing";
  if (!isActiveAccount(userData)) return "account_not_active";
  if (role === "review") {
    return uid === REVIEWER_UID && isReviewAccountData(userData) ? null : "review_role_needs_the_review_account";
  }
  if (uid === REVIEWER_UID || !isOrdinaryPartition(userData)) return "developer_role_needs_an_ordinary_account";
  if (!hasVerifiedSchoolMailbox(userData)) return "developer_role_needs_a_verified_account";
  return null;
}

async function countDesignations(db) {
  const counts = { active: 0, developer: 0, review: 0, notActiveOrUnknown: 0 };
  const snap = await db.collection(DESIGNATIONS).select("role", "status", "uid").get();
  for (const doc of snap.docs) {
    const usable = doc.get("status") === "active" && doc.get("uid") === doc.id && ROLES.has(doc.get("role"));
    if (!usable) { counts.notActiveOrUnknown += 1; continue; }
    counts.active += 1;
    counts[doc.get("role")] += 1;
  }
  return counts;
}

export async function run(options, admin = loadAdmin(options.projectId)) {
  const db = admin.firestore();
  const { FieldValue } = admin.firestore;
  const before = await countDesignations(db);
  const report = {
    project: options.projectId,
    mode: options.apply ? "apply" : "dry-run",
    action: options.action,
    ...(options.action === "add" ? { role: options.role } : {}),
    designationsBefore: before,
    result: "",
    refusal: null,
    testBalanceVoided: 0,
    designationsAfter: before,
  };
  if (options.action === "count") {
    report.result = "counted";
    return report;
  }
  if (options.expectDesignations !== null && options.expectDesignations !== before.active) {
    throw new UsageError(`--expect-designations ${options.expectDesignations} does not match the ${before.active} active designation(s) found`);
  }

  const designationRef = db.collection(DESIGNATIONS).doc(options.uid);
  const userRef = db.collection("users").doc(options.uid);

  const outcome = await db.runTransaction(async (tx) => {
    const [designationSnap, userSnap] = await tx.getAll(designationRef, userRef);
    const userData = userSnap.exists ? userSnap.data() ?? {} : null;
    const current = designationSnap.exists ? designationSnap.data() ?? {} : null;
    const currentActive = current && current.status === "active" && current.uid === options.uid && ROLES.has(current.role);

    if (options.action === "add") {
      const refusal = addRefusal(options.uid, options.role, userData);
      if (refusal) return { result: "refused", refusal };
      if (currentActive && current.role === options.role) return { result: "already_designated" };
      if (currentActive) return { result: "refused", refusal: "designated_with_the_other_role" };
      if (!options.apply) return { result: "would_add" };
      // set() replaces: a stale or malformed record of this uid cannot survive.
      tx.set(designationRef, {
        uid: options.uid,
        role: options.role,
        status: "active",
        designatedBy: "operator_tool",
        designatedAt: FieldValue.serverTimestamp(),
      });
      return { result: "added" };
    }

    if (!designationSnap.exists) return { result: "not_designated" };
    const balance = userData ? wholeNonNegative(userData[TEST_BALANCE]) : 0;
    if (!options.apply) return { result: "would_remove", testBalanceVoided: balance };
    tx.delete(designationRef);
    if (balance > 0) {
      tx.set(userRef, { [TEST_BALANCE]: 0, [TEST_BALANCE_UPDATED_AT]: FieldValue.serverTimestamp() }, { merge: true });
      tx.create(db.collection(TEST_SPEND_LEDGER).doc(), {
        uid: options.uid,
        feature: "designation_removed",
        type: "test_balance_void",
        wallet: "test",
        amount: -balance,
        testHeartBalanceAfter: 0,
        createdAt: FieldValue.serverTimestamp(),
      });
    }
    return { result: "removed", testBalanceVoided: balance };
  });

  report.result = outcome.result;
  report.refusal = outcome.refusal ?? null;
  report.testBalanceVoided = outcome.testBalanceVoided ?? 0;
  report.designationsAfter = options.apply ? await countDesignations(db) : before;
  return report;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log("See the header of scripts/iap_test_purchase_designation.mjs");
    return null;
  }
  assertRunnable(options, env);
  const report = await run(options);
  console.log(JSON.stringify(report, null, 2));
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    // Only this script's own messages are printed: a Firestore error text can
    // carry a document path, and with it the uid.
    console.error(`iap_test_purchase_designation failed: ${error instanceof UsageError ? error.message : error?.code ?? "error"}`);
    process.exit(1);
  });
}
