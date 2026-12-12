/**
 * FND-SAFE-8 / MOD M7 — one-off closure of the legacy account reports that
 * nobody can act on.
 *
 * Production holds a handful of OPEN account reports (3 at the last read-only
 * count, ledger 09 M7: all pending, none with a `reportKind`) where NEITHER
 * side exists any more: the reported uid and the reporting uid have neither a
 * `users` document nor a safety identity. Nothing a sanction could be bound
 * to, no mailbox the case could follow, nobody whose reporting could be
 * reviewed, nobody to tell.
 * An operator could close each one in the console with
 * `decision: "close", closureCode: "target_unbindable"`. This script does
 * exactly that, through the SAME function the console uses
 * (`closeReportWithoutSanction` of functions/src/safety/reportClosure.ts), so
 * the report-closure policy of 2026-12-12 applies unchanged: a closed report
 * is destroyed with its alerts and audit pointers; one that a legal hold or an
 * open follow-up still needs is kept exactly as the console would keep it.
 *
 * A report is a candidate only when ALL of these hold
 *   - status is open (`pending` / `reviewing`),
 *   - it is an account report (same predicate as the console queue: not a
 *     Bamboo source / content type, not `reportKind: "community"`, no content),
 *   - no investigation restriction was ever set for the case
 *     (`investigationRestrictionId`): clearing one is an operator's step,
 *   - the reported uid is a safe id that has NO `users` document and NO
 *     safety identity (neither current nor prior uid of one),
 *   - the reporting uid is a safe id that has NO `users` document and NO
 *     safety identity either (a reporter who still exists, or whose identity
 *     is kept, is an operator's judgement: the finding about the report can
 *     matter for them).
 * The document's shape (with or without `reportKind`, `dataPartition`,
 * `deadlineAt`) decides nothing; `candidatesWithoutReportKind` is printed so
 * the count can be compared with the ledger. Everything else is left for an
 * operator (counted, never touched).
 *
 * Safety
 * - Dry run by default: without `--apply` nothing is written.
 * - `--project` is required and must be in the allowlist. Writing to
 *   production needs `--allow-production` AND `--expect <n>`: the number of
 *   candidates the dry run printed. A different number found at apply time
 *   refuses the whole run (nothing is written). Other projects are written
 *   only through the emulator.
 * - Idempotent: a second run finds nothing. The closing write re-checks the
 *   report in a transaction (a report closed in the meantime is skipped).
 * - Output is counts only. No uid, no report id, no reason text, no e-mail.
 * - No sanction is created, nobody is restored, no account is touched.
 *
 * Needs the compiled functions (`closeReportWithoutSanction` lives there):
 *   cd functions && npm run build        (or: npx tsc -p . --outDir <dir>)
 * `--lib <dir>` names the build directory (default `functions/lib`).
 *
 * Usage
 *   node scripts/moderation_legacy_report_cleanup.mjs --project seolleyeon-final
 *   node scripts/moderation_legacy_report_cleanup.mjs --project seolleyeon-final \
 *     --apply --expect 3 --allow-production
 * Emulator
 *   firebase emulators:exec --only firestore --project demo-moderation-migration \
 *     "node --test scripts/moderation_legacy_report_cleanup.emulator-test.mjs"
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { PRODUCTION_PROJECTS } from "./moderation_operator_id_migration.mjs";

export const ALLOWED_PROJECTS = new Set([...PRODUCTION_PROJECTS, "demo-moderation-migration"]);
/** Mirrors REPORT_CLOSURE_CODES[0] of functions/src/communityModeration.ts. */
export const CLOSURE_CODE = "target_unbindable";
export const ACTOR_ID = "migration:moderation_legacy_report_cleanup";
/** Fixed text: written only to the audit record of a report that is KEPT (legal hold / follow-up). */
export const CLOSURE_REASON = "legacy report: neither the reported nor the reporting account exists any more, and neither has a safety record";
const OPEN_STATUSES = ["pending", "reviewing"];
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function parseArgs(argv) {
  const options = { projectId: "", apply: false, allowProduction: false, expect: null, libDir: "functions/lib", help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new Error(`${arg} requires a value`);
      i += 1;
      return v;
    };
    switch (arg) {
      case "--help": case "-h": options.help = true; break;
      case "--dry-run": options.apply = false; break;
      case "--apply": options.apply = true; break;
      case "--allow-production": options.allowProduction = true; break;
      case "--project": options.projectId = value(); break;
      case "--lib": options.libDir = value(); break;
      case "--expect": {
        const raw = value();
        if (!/^\d{1,4}$/.test(raw)) throw new Error("--expect must be a non-negative integer");
        options.expect = Number(raw);
        break;
      }
      default: throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

export function assertRunnable(options, env = process.env) {
  if (!options.projectId) throw new Error("--project is required");
  if (!ALLOWED_PROJECTS.has(options.projectId)) {
    throw new Error(`--project ${options.projectId} is not in the allowlist`);
  }
  if (!options.apply) return;
  if (env.FIRESTORE_EMULATOR_HOST) return;
  if (PRODUCTION_PROJECTS.has(options.projectId)) {
    if (!options.allowProduction) throw new Error("refusing to write to production without --allow-production");
    if (options.expect === null) throw new Error("refusing to write to production without --expect <count of the dry run>");
    return;
  }
  throw new Error("non-production projects may only be written through the emulator");
}

/** Mirrors functions/src/reportAndBlock.ts isAccountReportData (the console's account queue). */
export function isAccountReportData(data) {
  if (!data) return false;
  const values = [data.contentType, data.source].map((v) => (typeof v === "string" ? v.trim() : ""));
  if (values.some((v) => v.startsWith("bamboo"))) return false;
  if (data.reportKind === "community") return false;
  return data.contentId == null && data.contentSnapshot == null;
}

export const NO_ONE = Object.freeze({
  targetAccount: false, targetIdentity: false, reporterAccount: false, reporterIdentity: false,
});

/**
 * Why an open report is (not) a candidate. Pure: the four lookups are passed in.
 * Returns one of: "candidate", "not_account_report", "case_restricted",
 * "target_id_unusable", "reporter_id_unusable", "target_has_account",
 * "target_has_identity", "reporter_has_account", "reporter_has_identity".
 */
export function classifyOpenReport(data, lookups) {
  if (!isAccountReportData(data)) return "not_account_report";
  if (data.investigationRestrictionId != null) return "case_restricted";
  if (typeof data.reportedId !== "string" || !SAFE_ID.test(data.reportedId)) return "target_id_unusable";
  if (typeof data.reporterId !== "string" || !SAFE_ID.test(data.reporterId)) return "reporter_id_unusable";
  if (lookups.targetAccount) return "target_has_account";
  if (lookups.targetIdentity) return "target_has_identity";
  if (lookups.reporterAccount) return "reporter_has_account";
  if (lookups.reporterIdentity) return "reporter_has_identity";
  return "candidate";
}

function requireAdmin() {
  const require = createRequire(import.meta.url);
  return require("../functions/node_modules/firebase-admin");
}

/** The compiled functions modules this script closes through. Fails closed when the build is missing. */
export function loadFunctionsLib(libDir) {
  const base = isAbsolute(libDir) ? libDir : join(REPO_ROOT, libDir);
  const closurePath = join(base, "safety", "reportClosure.js");
  const storePath = join(base, "safety", "store.js");
  if (!existsSync(closurePath) || !existsSync(storePath)) {
    throw new Error(`compiled functions not found under ${libDir} (safety/reportClosure.js): build functions first or pass --lib <dir>`);
  }
  const require = createRequire(import.meta.url);
  const closure = require(closurePath);
  const store = require(storePath);
  for (const [name, fn] of [
    ["closeReportWithoutSanction", closure.closeReportWithoutSanction],
    ["purgeReportReferences", closure.purgeReportReferences],
    ["settleClosedReport", closure.settleClosedReport],
    ["findIdentityRefsByUid", store.findIdentityRefsByUid],
  ]) {
    if (typeof fn !== "function") throw new Error(`the functions build under ${libDir} has no ${name}: it predates the report-closure contract`);
  }
  return {
    closeReportWithoutSanction: closure.closeReportWithoutSanction,
    purgeReportReferences: closure.purgeReportReferences,
    settleClosedReport: closure.settleClosedReport,
    findIdentityRefsByUid: store.findIdentityRefsByUid,
  };
}

/** Reads every open report and sorts it into the classes above. Writes nothing. */
export async function findCandidates(firestore, lib) {
  const counts = {
    openReports: 0, candidates: 0, candidatesWithoutReportKind: 0,
    notAccountReport: 0, caseRestricted: 0, targetIdUnusable: 0, reporterIdUnusable: 0,
    targetHasAccount: 0, targetHasIdentity: 0, reporterHasAccount: 0, reporterHasIdentity: 0,
  };
  const key = {
    candidate: "candidates", not_account_report: "notAccountReport", case_restricted: "caseRestricted",
    target_id_unusable: "targetIdUnusable", reporter_id_unusable: "reporterIdUnusable",
    target_has_account: "targetHasAccount", target_has_identity: "targetHasIdentity",
    reporter_has_account: "reporterHasAccount", reporter_has_identity: "reporterHasIdentity",
  };
  /** One side: is there an account document, or (only when there is none) a safety identity? */
  const sideOf = async (uid) => {
    const account = await firestore.collection("users").doc(uid).get();
    if (account.exists) return { account: true, identity: false };
    return { account: false, identity: (await lib.findIdentityRefsByUid(firestore, uid)).length > 0 };
  };
  const candidates = [];
  const open = await firestore.collection("reports").where("status", "in", OPEN_STATUSES).get();
  for (const doc of open.docs) {
    counts.openReports += 1;
    const data = doc.data() ?? {};
    let lookups = NO_ONE;
    // The lookups are made only for a report that passed the checks on the document itself;
    // the reporter is looked up only when the target is gone.
    if (classifyOpenReport(data, lookups) === "candidate") {
      const target = await sideOf(data.reportedId);
      const reporter = target.account || target.identity ? { account: false, identity: false } : await sideOf(data.reporterId);
      lookups = {
        targetAccount: target.account, targetIdentity: target.identity,
        reporterAccount: reporter.account, reporterIdentity: reporter.identity,
      };
    }
    const verdict = classifyOpenReport(data, lookups);
    counts[key[verdict]] += 1;
    if (verdict === "candidate") {
      candidates.push(doc.ref);
      if (data.reportKind === undefined) counts.candidatesWithoutReportKind += 1;
    }
  }
  return { counts, candidates };
}

export async function run(firestore, lib, options) {
  const { counts, candidates } = await findCandidates(firestore, lib);
  const result = { ...counts };
  if (!options.apply) return result;
  if (options.expect !== null && options.expect !== candidates.length) {
    throw new Error(`--expect ${options.expect} does not match the ${candidates.length} candidate(s) found: nothing was written`);
  }
  Object.assign(result, { closedAndDestroyed: 0, closedAndKept: 0, skippedChangedMeanwhile: 0 });
  for (const ref of candidates) {
    const closed = await lib.closeReportWithoutSanction(firestore, {
      reportId: ref.id, decision: "close", code: CLOSURE_CODE,
      reason: CLOSURE_REASON, actorId: ACTOR_ID, reportKind: "account",
    });
    if (closed.outcome !== "closed") {
      // Closed or destroyed by someone else since the scan, or a sanction of it stands: not ours.
      result.skippedChangedMeanwhile += 1;
      continue;
    }
    // `closed.restrictedCase` cannot be true here: a report with a restriction id is never a candidate,
    // and the closing transaction re-read the same document.
    if (closed.plan === "delete") {
      await lib.purgeReportReferences(firestore, ref.id);
      result.closedAndDestroyed += 1;
    } else {
      // Held (legal hold / an open follow-up): reduced or kept exactly as the console keeps it.
      await lib.settleClosedReport(firestore, ref.id);
      if ((await ref.get()).exists) result.closedAndKept += 1;
      else result.closedAndDestroyed += 1;
    }
  }
  return result;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log("Usage: node scripts/moderation_legacy_report_cleanup.mjs --project <id> [--lib <functions build dir>] [--dry-run | --apply [--expect <n>] [--allow-production]]");
    return null;
  }
  assertRunnable(options, env);
  const lib = loadFunctionsLib(options.libDir);
  const admin = requireAdmin();
  if (admin.apps.length === 0) admin.initializeApp({ projectId: options.projectId });
  const firestore = admin.firestore();
  const output = {
    project: options.projectId, mode: options.apply ? "apply" : "dry-run",
    legacyReports: await run(firestore, lib, options),
  };
  console.log(JSON.stringify(output, null, 2));
  return output;
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((error) => {
    console.error(String(error?.message ?? error));
    process.exit(1);
  });
}
