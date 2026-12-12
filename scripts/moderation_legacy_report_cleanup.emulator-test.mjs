/**
 * Legacy account-report clean-up (FND-SAFE-8 / MOD M7) on the Firestore
 * emulator: the dry run writes nothing, apply closes exactly the open account
 * reports whose two sides are both gone (no account, no safety identity)
 * through the console's own closing function (destroyed with their alerts and
 * audit pointers; a held one is kept), `--expect` guards the count, a second
 * apply finds nothing, the output carries counts only.
 *
 * Needs a functions build that contains safety/reportClosure.js:
 *   MODERATION_LIB_DIR=<build dir, default functions/lib> \
 *   firebase emulators:exec --only firestore --project demo-moderation-migration \
 *     "node --test scripts/moderation_legacy_report_cleanup.emulator-test.mjs"
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ACTOR_ID, CLOSURE_CODE, CLOSURE_REASON, NO_ONE,
  assertRunnable, classifyOpenReport, isAccountReportData, loadFunctionsLib, main, parseArgs,
} from "./moderation_legacy_report_cleanup.mjs";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
// Emulator-only key: the safety store keys a mailbox with it (used to seed one withdrawn, identity-bound account).
process.env.SANCTION_IDENTITY_HMAC_KEY = "emulator-only-legacy-report-cleanup-key-0123456789";
const PROJECT = "demo-moderation-migration";
const LIB = process.env.MODERATION_LIB_DIR || "functions/lib";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const admin = require("../functions/node_modules/firebase-admin");
if (admin.apps.length === 0) admin.initializeApp({ projectId: PROJECT });
const db = admin.firestore();
const { Timestamp } = admin.firestore;
const ENV = { FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST };
// File-specific ids: the emulator project is shared with the other moderation migration tests.
const tag = `lrc${Date.now().toString(36)}`;
const id = (name) => `${name}_${tag}`;
const DAY = 24 * 3600_000;

async function run(...args) {
  const original = console.log;
  const printed = [];
  console.log = (line) => printed.push(String(line));
  try {
    const output = await main(["--project", PROJECT, "--lib", LIB, ...args], ENV);
    return { output, printed: printed.join("\n") };
  } finally {
    console.log = original;
  }
}
const snap = (path) => db.doc(path).get();
const dump = async (paths) => JSON.stringify(await Promise.all(paths.map(async (path) => (await snap(path)).data() ?? null)));

test("arguments: dry run by default; production needs --allow-production AND --expect; other projects only on the emulator", () => {
  assert.equal(parseArgs(["--project", "p"]).apply, false);
  assert.equal(parseArgs(["--project", "p"]).libDir, "functions/lib");
  assert.equal(parseArgs(["--project", "p", "--apply", "--expect", "3"]).expect, 3);
  assert.throws(() => parseArgs(["--project", "p", "--expect", "three"]), /non-negative integer/);
  assert.throws(() => parseArgs(["--project", "p", "--expect"]), /requires a value/);
  assert.throws(() => parseArgs(["--project", "p", "--force"]), /Unknown argument/);
  assert.throws(() => assertRunnable(parseArgs([]), {}), /--project is required/);
  assert.throws(() => assertRunnable(parseArgs(["--project", "other-project"]), {}), /allowlist/);
  assert.throws(() => assertRunnable(parseArgs(["--project", "seolleyeon-final", "--apply"]), {}), /--allow-production/);
  assert.throws(() => assertRunnable(parseArgs(["--project", "seolleyeon-final", "--apply", "--allow-production"]), {}), /--expect/);
  assert.throws(() => assertRunnable(parseArgs(["--project", PROJECT, "--apply"]), {}), /emulator/);
  assert.doesNotThrow(() => assertRunnable(parseArgs(["--project", "seolleyeon-final"]), {}), "a production dry run is allowed");
  assert.doesNotThrow(() => assertRunnable(parseArgs(["--project", "seolleyeon-final", "--apply", "--allow-production", "--expect", "3"]), {}));
  assert.throws(() => loadFunctionsLib("functions/no-such-build"), /compiled functions not found/);
});

test("classification: only an open account report without a case restriction whose two sides are both gone — whatever its shape", () => {
  const legacy = { reporterId: "a", reportedId: "b", reason: "spam", status: "pending" };
  assert.equal(classifyOpenReport(legacy, NO_ONE), "candidate");
  assert.equal(classifyOpenReport({ ...legacy, reportKind: "profile" }, NO_ONE), "candidate", "after the report-kind backfill");
  assert.equal(classifyOpenReport({ ...legacy, reportKind: "profile", source: "profile", contentSnapshot: null, dataPartition: "production", deadlineAt: Timestamp.now() }, NO_ONE),
    "candidate", "the shape of the document decides nothing");
  assert.equal(classifyOpenReport({ ...legacy, source: "bamboo_post" }, NO_ONE), "not_account_report");
  assert.equal(classifyOpenReport({ ...legacy, contentType: "bamboo_comment" }, NO_ONE), "not_account_report");
  assert.equal(classifyOpenReport({ ...legacy, reportKind: "community" }, NO_ONE), "not_account_report");
  assert.equal(classifyOpenReport({ ...legacy, contentId: "p1" }, NO_ONE), "not_account_report");
  assert.equal(classifyOpenReport({ ...legacy, contentSnapshot: { content: "c" } }, NO_ONE), "not_account_report");
  assert.equal(classifyOpenReport({ ...legacy, investigationRestrictionId: "ri_x" }, NO_ONE), "case_restricted");
  assert.equal(classifyOpenReport({ ...legacy, reportedId: "a/b" }, NO_ONE), "target_id_unusable");
  assert.equal(classifyOpenReport({ ...legacy, reportedId: null }, NO_ONE), "target_id_unusable");
  assert.equal(classifyOpenReport({ ...legacy, reporterId: "a/b" }, NO_ONE), "reporter_id_unusable");
  assert.equal(classifyOpenReport({ reportedId: "b", status: "pending" }, NO_ONE), "reporter_id_unusable");
  // each side alone keeps the report with the operator; the target is named first
  assert.equal(classifyOpenReport(legacy, { ...NO_ONE, targetAccount: true }), "target_has_account");
  assert.equal(classifyOpenReport(legacy, { ...NO_ONE, targetIdentity: true }), "target_has_identity");
  assert.equal(classifyOpenReport(legacy, { ...NO_ONE, reporterAccount: true }), "reporter_has_account");
  assert.equal(classifyOpenReport(legacy, { ...NO_ONE, reporterIdentity: true }), "reporter_has_identity");
  assert.equal(classifyOpenReport(legacy, { targetAccount: true, targetIdentity: true, reporterAccount: true, reporterIdentity: true }), "target_has_account");
  assert.equal(classifyOpenReport(undefined, NO_ONE), "not_account_report");
  // the local account-queue predicate is the console's (same answers on every shape above)
  const consoles = require(join(ROOT, LIB, "reportAndBlock.js")).isAccountReportData;
  for (const shape of [
    legacy, { ...legacy, reportKind: "profile" }, { ...legacy, source: "bamboo_post" }, { ...legacy, contentType: "bamboo_comment" },
    { ...legacy, reportKind: "community" }, { ...legacy, contentId: "p1" }, { ...legacy, contentSnapshot: { content: "c" } },
    { ...legacy, source: "profile", contentSnapshot: null }, { ...legacy, source: " bamboo_post " }, {},
  ]) {
    assert.equal(isAccountReportData(shape), consoles(shape), JSON.stringify(shape));
  }
});

test("dry run writes nothing; --expect guards the count; apply closes exactly the reports whose two sides are gone; a second apply finds nothing", async () => {
  const created = Timestamp.fromMillis(Date.now() - 40 * DAY);
  const legacy = (extra = {}) => ({
    reporterId: id("gone_reporter"), reportedId: id("gone_target"), reason: "spam", details: "words of the reporter", status: "pending",
    createdAt: created, ...extra,
  });
  // an account that still exists; an account that withdrew WITH a safety identity (mailbox-verified)
  await db.doc(`users/${id("alive")}`).set({ nickname: "n", status: "active", isActive: true });
  const store = require(join(ROOT, LIB, "safety", "store.js"));
  const withdrawn = id("withdrawn");
  await db.doc(`users/${withdrawn}`).set({
    kakaoUserId: withdrawn, nickname: "n", status: "active", isActive: true, isStudentVerified: true,
    studentEmail: `${tag}@yonsei.ac.kr`,
  });
  await store.captureSafetyIdentityOnUserMutation(db, withdrawn, (transaction, userRef, sanction) => {
    transaction.set(userRef, { [store.DELETION_LOCK_SANCTION_FIELD]: sanction ?? "none", status: "deleting", isWithdrawn: true, loginDisabled: true }, { merge: true });
  }, { stage: "lock" });
  await store.captureSafetyIdentityOnUserMutation(db, withdrawn, (transaction, userRef) => { transaction.delete(userRef); }, { stage: "final" });
  assert.equal((await snap(`users/${withdrawn}`)).exists, false);
  assert.equal((await store.findIdentityRefsByUid(db, withdrawn)).length, 1);

  const reports = {
    // --- candidates: neither side has an account or an identity
    [`reports/${id("c_plain")}`]: legacy(),
    [`reports/${id("c_backfilled")}`]: legacy({ reportKind: "profile", reportedId: id("gone_target2") }),
    [`reports/${id("c_reviewing")}`]: legacy({ status: "reviewing", reporterId: id("gone_reporter2"), reportedId: id("gone_target3") }),
    [`reports/${id("c_modern")}`]: legacy({
      reportedId: id("gone_target5"), reportKind: "profile", source: "profile", contentSnapshot: null,
      dataPartition: "production", deadlineAt: Timestamp.fromMillis(created.toMillis() + DAY),
    }),
    [`reports/${id("c_held")}`]: legacy({
      reportedId: id("gone_target4"), legalHold: true,
      caseLegalHold: { basisCode: "serious_incident_evidence", ownerRole: "safety_lead", reviewAt: Timestamp.fromMillis(Date.now() + 90 * DAY), setAt: created, setBy: "op_seed" },
    }),
    // --- left for an operator
    [`reports/${id("n_account")}`]: legacy({ reportedId: id("alive") }),
    [`reports/${id("n_identity")}`]: legacy({ reportedId: withdrawn }),
    [`reports/${id("n_reporter_alive")}`]: legacy({ reporterId: id("alive"), reportedId: id("gone_target9") }),
    [`reports/${id("n_reporter_identity")}`]: legacy({ reporterId: withdrawn, reportedId: id("gone_target10") }),
    [`reports/${id("n_bamboo")}`]: legacy({ source: "bamboo_post", contentType: "bamboo_post", contentId: "p1", contentSnapshot: { content: "c" } }),
    [`reports/${id("n_badid")}`]: legacy({ reportedId: null }),
    [`reports/${id("n_badreporter")}`]: legacy({ reporterId: null, reportedId: id("gone_target11") }),
    [`reports/${id("n_restricted")}`]: legacy({ reportedId: id("gone_target8"), investigationRestrictionId: `ri_${tag}` }),
    // --- not open: never read
    [`reports/${id("x_dismissed")}`]: legacy({ status: "dismissed", reportedId: id("gone_target6") }),
    [`reports/${id("x_actioned")}`]: legacy({ status: "actioned", reportedId: id("gone_target7") }),
  };
  for (const [path, data] of Object.entries(reports)) await db.doc(path).set(data);
  // what points at a candidate: its alert and a reviewing record
  const alertPath = `moderation_alerts/${id("alert_plain")}`;
  const auditPath = `moderation_audit_logs/${id("audit_reviewing")}`;
  await db.doc(alertPath).set({ reportId: id("c_plain"), level: "overdue", queue: "account", unread: true, createdAt: created });
  await db.doc(auditPath).set({ type: "report_reviewing", reportId: id("c_reviewing"), reportKind: "account", actorId: "op_old", createdAt: created });
  // …and what points at a report that is left alone
  const otherAlert = `moderation_alerts/${id("alert_kept")}`;
  await db.doc(otherAlert).set({ reportId: id("n_reporter_alive"), level: "new", queue: "account", unread: true, createdAt: created });
  const everything = [...Object.keys(reports), alertPath, auditPath, otherAlert];
  const before = await dump(everything);

  // ---- dry run (the default): counts, no write
  const dry = await run();
  assert.equal(dry.output.mode, "dry-run");
  assert.deepEqual(dry.output.legacyReports, {
    openReports: 13, candidates: 5, candidatesWithoutReportKind: 3,
    notAccountReport: 1, caseRestricted: 1, targetIdUnusable: 1, reporterIdUnusable: 1,
    targetHasAccount: 1, targetHasIdentity: 1, reporterHasAccount: 1, reporterHasIdentity: 1,
  });
  assert.equal(await dump(everything), before, "a dry run writes nothing");
  assert.equal((await run("--dry-run")).output.legacyReports.candidates, 5);

  // ---- a count that is not the one that was reviewed: the whole run is refused
  await assert.rejects(run("--apply", "--expect", "3"), /does not match the 5 candidate/);
  assert.equal(await dump(everything), before, "a refused run writes nothing");

  // ---- apply
  const applied = await run("--apply", "--expect", "5");
  assert.equal(applied.output.mode, "apply");
  assert.deepEqual(applied.output.legacyReports, {
    openReports: 13, candidates: 5, candidatesWithoutReportKind: 3,
    notAccountReport: 1, caseRestricted: 1, targetIdUnusable: 1, reporterIdUnusable: 1,
    targetHasAccount: 1, targetHasIdentity: 1, reporterHasAccount: 1, reporterHasIdentity: 1,
    closedAndDestroyed: 4, closedAndKept: 1, skippedChangedMeanwhile: 0,
  });
  // the four reports nothing holds are destroyed — document, alert, audit pointer; no closure record is left
  for (const name of ["c_plain", "c_backfilled", "c_reviewing", "c_modern"]) {
    assert.equal((await snap(`reports/${id(name)}`)).exists, false, name);
    assert.equal((await db.collection("moderation_audit_logs").where("reportId", "==", id(name)).get()).size, 0, name);
    assert.equal((await db.collection("moderation_alerts").where("reportId", "==", id(name)).get()).size, 0, name);
  }
  assert.equal((await snap(alertPath)).exists, false);
  assert.equal((await snap(auditPath)).exists, false);
  // the held one is closed and kept whole, exactly as the console keeps it, with its closure on record
  const held = (await snap(`reports/${id("c_held")}`)).data();
  assert.equal(held.status, "closed");
  assert.equal(held.closureCode, CLOSURE_CODE);
  assert.equal(held.closedBy, ACTOR_ID);
  assert.equal(held.details, "words of the reporter");
  assert.deepEqual(held.closureHold.purposes, ["legal_hold"]);
  const heldAudit = (await db.collection("moderation_audit_logs").where("reportId", "==", id("c_held")).get()).docs.map((doc) => doc.data());
  assert.equal(heldAudit.length, 1);
  assert.equal(heldAudit[0].type, "report_closed");
  assert.equal(heldAudit[0].actorId, ACTOR_ID);
  assert.equal(heldAudit[0].reason, CLOSURE_REASON);
  assert.equal(heldAudit[0].closureCode, CLOSURE_CODE);
  // everything else is exactly as it was
  const untouched = [...Object.keys(reports).filter((path) => !path.includes("/c_")), otherAlert];
  const beforeUntouched = JSON.parse(before).filter((_, index) => untouched.includes(everything[index]));
  assert.equal(await dump(untouched), JSON.stringify(beforeUntouched));
  // nobody was sanctioned, restored or re-created
  assert.equal((await db.collection("safetySanctions").get()).size, 0);
  for (const gone of ["gone_target", "gone_target2", "gone_target3", "gone_target4", "gone_target5", "gone_reporter", "gone_reporter2"]) {
    assert.equal((await snap(`users/${id(gone)}`)).exists, false, gone);
  }
  assert.deepEqual((await snap(`users/${id("alive")}`)).data(), { nickname: "n", status: "active", isActive: true });

  // ---- idempotent
  const again = await run("--apply");
  assert.deepEqual(again.output.legacyReports, {
    openReports: 8, candidates: 0, candidatesWithoutReportKind: 0,
    notAccountReport: 1, caseRestricted: 1, targetIdUnusable: 1, reporterIdUnusable: 1,
    targetHasAccount: 1, targetHasIdentity: 1, reporterHasAccount: 1, reporterHasIdentity: 1,
    closedAndDestroyed: 0, closedAndKept: 0, skippedChangedMeanwhile: 0,
  });
  assert.equal((await run("--apply", "--expect", "0")).output.legacyReports.candidates, 0);
  assert.equal((await snap(`reports/${id("c_held")}`)).data().status, "closed");

  // ---- output: counts only
  for (const printed of [dry.printed, applied.printed, again.printed]) {
    assert.ok(!printed.includes(tag), "no document id, uid or mailbox in the output");
    assert.ok(!printed.includes("words of the reporter") && !printed.includes("yonsei"));
    const parsed = JSON.parse(printed);
    assert.deepEqual(Object.keys(parsed).sort(), ["legacyReports", "mode", "project"]);
    for (const value of Object.values(parsed.legacyReports)) assert.equal(typeof value, "number");
  }
});
