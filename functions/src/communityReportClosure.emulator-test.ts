/**
 * Report closure lifecycle (owner decision 2026-12-12, FND-MOD-15) against
 * the Firestore emulator: a closed report is destroyed with its material; a
 * confirmed sanction survives as an independent record; a hold keeps only
 * the reduced document its purpose needs.
 *
 * The retention run scans whole collections: run this suite in a session of
 * its own (repo root, JDK 21):
 *   bash .tmp/lead-tools/bin/emu.sh firestore demo-mod3-closure \
 *     "node --test functions/.audit-lib-mod3/communityReportClosure.emulator-test.js"
 */
import assert from "node:assert/strict";
import test from "node:test";

import type { Auth } from "firebase-admin/auth";
import { getFirestore, Timestamp } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
process.env.SANCTION_IDENTITY_HMAC_KEY = "emulator-only-mod3-closure-key-0123456789abcdef";

// index.ts performs initializeApp(); only import here.
import { reportAndBlockUser, reportBambooContent } from "./index";
import {
  createCommunityModerationCallables,
  reportRestrictionId,
  reportSanctionId,
  reporterSanctionId,
} from "./communityModeration";
import { createCommunitySafetyConsoleCallables } from "./communityModerationSafety";
import { CONTENT_HIDE_JOB_COLLECTION, contentHideJobId } from "./communityContentHideJob";
import { accountReportId } from "./reportAndBlock";
import { submitSafetyAppeal } from "./safety/appeals";
import { SAFETY_APPEAL_COLLECTION, SAFETY_IDENTITY_COLLECTION, SAFETY_SANCTION_COLLECTION } from "./safety/identity";
import { runSafetyRetention } from "./safety/retentionEngine";
import {
  planClosedReport,
  purgeReportReferences,
  reportDecisionId,
  settleClosedReport,
} from "./safety/reportClosure";
import {
  DELETION_LOCK_SANCTION_FIELD,
  applyReRegistrationInTransaction,
  captureSafetyIdentityOnUserMutation,
  resolveSafetyIdentityForUid,
} from "./safety/store";

type Runnable = { run: (request: unknown) => Promise<unknown> };
type Result = Record<string, unknown>;

const db = getFirestore();
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const T0 = Date.now();
let seq = 0;
const fresh = (p: string) => `${p}_mod3cl_${T0.toString(36)}_${++seq}`;
const mailbox = () => `m3c${T0.toString(36)}x${++seq}@yonsei.ac.kr`;

const authCalls: Array<{ op: string; uid: string }> = [];
let failAuthFor: string | null = null;
const auth = {
  async updateUser(uid: string) {
    if (failAuthFor === uid) throw new Error("auth backend unavailable");
    authCalls.push({ op: "updateUser", uid });
    return {};
  },
  async revokeRefreshTokens(uid: string) {
    if (failAuthFor === uid) throw new Error("auth backend unavailable");
    authCalls.push({ op: "revoke", uid });
  },
} as unknown as Auth;

const callables = {
  ...createCommunityModerationCallables({ firestore: db, auth }),
  ...createCommunitySafetyConsoleCallables({ firestore: db, auth }),
};
type Name = keyof typeof callables;
function call(name: Name, authContext: unknown, data: Record<string, unknown> = {}) {
  return (callables[name] as unknown as Runnable).run({ data, auth: authContext, rawRequest: {} }) as Promise<Result>;
}
const asOperator = (uid: string) => ({ uid, token: { operations: true } });

async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    const e = error as { code?: string; details?: { detail?: string } };
    return { code: String(e.code), detail: e.details?.detail ?? null };
  }
  return { code: "ok", detail: null };
}

async function seedUser(uid: string, email: string | null = mailbox()) {
  await db.collection("users").doc(uid).set({
    kakaoUserId: uid, nickname: uid, status: "active", isActive: true, isStudentVerified: true,
    ...(email ? { studentEmail: email } : {}),
  });
  return email;
}
async function seedOperator() {
  const uid = fresh("op");
  await db.collection("users").doc(uid).set({ nickname: uid, status: "active", isActive: true, accountType: "operations" });
  await db.collection("admin").doc(uid).set({ accountType: "operations", active: true });
  return uid;
}
async function pair() {
  const a = fresh("a"), b = fresh("b");
  await seedUser(a);
  const email = (await seedUser(b)) as string;
  return { a, b, email };
}
const DETAILS = "free text of the reporter naming a third person";
async function file(a: string, b: string, extra: Record<string, unknown> = {}) {
  const result = await (reportAndBlockUser as unknown as Runnable).run({
    data: { reportedUserId: b, reason: "harassment", details: DETAILS, source: "profile", ...extra },
    auth: { uid: a, token: {} }, rawRequest: {},
  }) as Result;
  return String(result.reportId);
}
async function withdraw(uid: string) {
  await captureSafetyIdentityOnUserMutation(db, uid, (transaction, userRef, sanction) => {
    transaction.set(userRef, {
      [DELETION_LOCK_SANCTION_FIELD]: sanction ?? "none", status: "deleting", isWithdrawn: true, loginDisabled: true,
    }, { merge: true });
  }, { stage: "lock" });
  await captureSafetyIdentityOnUserMutation(db, uid, (transaction, userRef) => {
    transaction.delete(userRef);
  }, { stage: "final" });
}
async function register(email: string, uid: string) {
  return db.runTransaction(async (transaction) => {
    const userRef = db.collection("users").doc(uid);
    const snapshot = await transaction.get(userRef);
    const hook = await applyReRegistrationInTransaction(db, transaction, {
      mailbox: email, uid, mode: "bind", partition: "production",
      userData: snapshot.exists ? ((snapshot.data() ?? {}) as Record<string, unknown>) : null,
    });
    if (hook.refused) return hook;
    transaction.set(userRef, {
      kakaoUserId: uid, nickname: uid, studentEmail: email, isStudentVerified: true, status: "active", isActive: true,
    }, { merge: true });
    return hook;
  });
}

const reportSnap = (id: string) => db.collection("reports").doc(id).get();
const reportDoc = async (id: string) => (await reportSnap(id)).data() ?? {};
const createdMs = async (id: string) => ((await reportDoc(id)).createdAt as Timestamp).toMillis();
const userDoc = async (id: string) => (await db.collection("users").doc(id).get()).data() ?? {};
const sanctionDoc = async (id: string) => (await db.collection(SAFETY_SANCTION_COLLECTION).doc(id).get()).data() ?? null;
const auditDoc = async (id: string) => (await db.collection("moderation_audit_logs").doc(id).get()).data() ?? null;
const identityOf = async (uid: string) => {
  const found = await resolveSafetyIdentityForUid(db, uid);
  return found ? (await db.collection(SAFETY_IDENTITY_COLLECTION).doc(found.identityId).get()).data() ?? {} : null;
};
const decide = (op: string, reportId: string, decision: string, extra: Record<string, unknown> = {}) =>
  call("decideCommunityReport", asOperator(op), { reportId, decision, reason: `${decision} — operator words`, ...extra });

/** Everything that still names a report: the report, alerts, audits, sanctions, hide jobs, identities. */
async function tracesOf(reportId: string) {
  const [report, alerts, audits, sanctions, jobs, identities] = await Promise.all([
    reportSnap(reportId),
    db.collection("moderation_alerts").where("reportId", "==", reportId).get(),
    db.collection("moderation_audit_logs").where("reportId", "==", reportId).get(),
    db.collection(SAFETY_SANCTION_COLLECTION).where("sourceReportId", "==", reportId).get(),
    db.collection(CONTENT_HIDE_JOB_COLLECTION).where("reportId", "==", reportId).get(),
    db.collection(SAFETY_IDENTITY_COLLECTION).where("openCaseIds", "array-contains", reportId).get(),
  ]);
  return {
    report: report.exists, alerts: alerts.size, audits: audits.size,
    sanctions: sanctions.size, jobs: jobs.size, identities: identities.size,
  };
}
const NOTHING = { report: false, alerts: 0, audits: 0, sanctions: 0, jobs: 0, identities: 0 };

/** Whether any audit record anywhere carries one of the given strings. */
async function auditLogMentions(needles: string[]) {
  const all = await db.collection("moderation_audit_logs").get();
  return all.docs.filter((doc) => needles.some((needle) => JSON.stringify(doc.data()).includes(needle))).map((doc) => doc.id);
}

/** A full retention pass (the scans are checkpointed: repeat until every scan reached its end). */
async function retain(nowMs = Date.now()) {
  let summary = await runSafetyRetention(db, { nowMs });
  for (let i = 0; i < 4 && !(summary.reports.passComplete && summary.moderationAlerts.passComplete &&
    summary.moderationAudits.passComplete && summary.sanctions.passComplete && summary.identities.passComplete); i += 1) {
    summary = await runSafetyRetention(db, { nowMs });
  }
  return summary;
}

async function seedBambooPost(author: string) {
  const postId = fresh("post");
  await db.collection("bamboo_posts").doc(postId).set({ content: "a post that breaks the rules", category: "free", isDeleted: false });
  await db.collection("bamboo_post_authors").doc(postId).set({ ownerUid: author, postId });
  return postId;
}
async function reportPost(reporter: string, postId: string) {
  await (reportBambooContent as unknown as Runnable).run({
    data: { contentType: "bamboo_post", postId, reason: "괴롭힘·혐오", details: DETAILS },
    auth: { uid: reporter, token: {} }, rawRequest: {},
  });
  const found = await db.collection("reports").where("reporterId", "==", reporter).where("contentId", "==", postId).get();
  return found.docs.map((doc) => doc.id);
}

// ---------------------------------------------------------------------------

test("C0 planClosedReport: nothing held → delete; each purpose keeps only its own fields; a legal hold keeps the document whole", () => {
  const nowMs = Date.now();
  const base = {
    status: "dismissed", dismissalFinding: "insufficient_evidence", reporterId: "r", reportedId: "t", reason: "spam",
    details: "words", dismissalReason: "operator words", dismissedBy: "op", deadlineAt: Timestamp.now(),
    source: "profile", reportKind: "profile", contentSnapshot: null, createdAt: Timestamp.now(),
  };
  const none = { hideJobFinished: null, appealSides: new Set<"reported" | "reporter">(), nowMs };
  assert.deepEqual(planClosedReport(base, none), { action: "delete" });
  const review = planClosedReport({ ...base, dismissalFinding: "deliberately_false", reporterReview: { status: "open" } }, none);
  assert.equal(review.action, "stub");
  if (review.action === "stub") {
    assert.deepEqual(review.purposes, ["reporter_review"]);
    assert.equal(review.document.reporterId, "r");
    assert.equal(review.document.details, "words");
    for (const gone of ["reportedId", "dismissalReason", "dismissedBy", "deadlineAt"]) {
      assert.equal(gone in review.document, false, gone);
    }
  }
  const appeal = planClosedReport(base, { ...none, appealSides: new Set(["reported" as const]) });
  assert.equal(appeal.action, "stub");
  if (appeal.action === "stub") {
    assert.equal(appeal.document.reportedId, "t");
    assert.equal("reporterId" in appeal.document, false, "the reporter is not part of the appealed party's evidence");
  }
  const followUp = planClosedReport(
    { ...base, status: "actioned", authEnforcementRequired: true, sanctionId: "rs_x" }, none);
  assert.equal(followUp.action, "stub");
  if (followUp.action === "stub") {
    assert.deepEqual(followUp.purposes, ["follow_up_pending"]);
    assert.equal(followUp.document.reportedId, "t");
    for (const gone of ["reporterId", "details", "reason"]) assert.equal(gone in followUp.document, false, gone);
  }
  const held = planClosedReport({ ...base, caseLegalHold: { basisCode: "litigation_hold" } }, none);
  assert.equal(held.action, "keep_whole");
  // ids are per report INSTANCE
  assert.notEqual(reportDecisionId("rs", "account_x", 1), reportDecisionId("rs", "account_x", 2));
  assert.equal(reportDecisionId("rs", "account_x", 1), reportDecisionId("rs", "account_x", 1));
  assert.match(reportDecisionId("rp", "account_x", null), /^rp_[0-9a-f]{40}$/);
});

test("C1 dismissal destroys the report material and leaves no marker; the same counterpart can be reported again and decided independently", async () => {
  const op = await seedOperator();
  const { a, b } = await pair();
  const id = await file(a, b);
  assert.equal(id, accountReportId(a, b));
  await call("setCommunityReportReviewing", asOperator(op), { reportId: id });
  const before = await tracesOf(id);
  assert.equal(before.report, true);
  assert.ok(before.alerts >= 1, "the intake alert");
  assert.ok(before.audits >= 1, "the reviewing record");

  const dismissed = await decide(op, id, "dismiss", { finding: "insufficient_evidence" });
  assert.equal(dismissed.materialDestroyed, true);
  assert.deepEqual(await tracesOf(id), NOTHING, "report, alerts, audit records and references are gone");
  assert.deepEqual(await auditLogMentions([id, DETAILS, "dismiss — operator words"]), [], "nothing was moved into the audit log");
  assert.equal(await sanctionDoc(reportSanctionId(id)), null);
  assert.equal((await userDoc(b)).status, "active", "a dismissed report is never a violation");

  // a repeated decision (retry, second operator): not found, nothing written
  for (const again of ["dismiss", "ban"]) {
    const refused = await failure(decide(op, id, again, again === "dismiss" ? { finding: "insufficient_evidence" } : {}));
    assert.deepEqual(refused, { code: "not-found", detail: "report_not_found_or_destroyed" }, again);
  }
  assert.equal((await reportSnap(id)).exists, false, "no decision re-created it");
  assert.equal((await userDoc(b)).status, "active");

  // re-report of the same counterpart: the same deterministic id, a new instance
  const second = await file(a, b);
  assert.equal(second, id);
  const reopened = await reportDoc(second);
  assert.equal(reopened.status, "pending");
  assert.equal(reopened.details, DETAILS);
  const firstInstance = await createdMs(second);
  const warned = await decide(op, second, "warn");
  assert.equal(warned.sanctionRecorded, true);
  assert.equal(warned.materialDestroyed, true);
  const warnId = reportSanctionId(second, firstInstance);
  assert.equal(warned.sanctionId, warnId);
  assert.equal((await sanctionDoc(warnId))?.kind, "warning");

  // third instance of the same id: its decision must NOT address the warning above
  const third = await file(a, b);
  assert.equal(third, id);
  const thirdInstance = await createdMs(third);
  assert.notEqual(thirdInstance, firstInstance);
  const suspended = await decide(op, third, "suspend_temporary", { durationHours: 24 });
  const suspensionId = reportSanctionId(third, thirdInstance);
  assert.notEqual(suspensionId, warnId);
  assert.equal(suspended.sanctionId, suspensionId);
  assert.equal((await sanctionDoc(suspensionId))?.kind, "suspension");
  assert.equal((await sanctionDoc(warnId))?.kind, "warning", "the earlier sanction is untouched");
  assert.equal((await userDoc(b)).status, "suspended");
});

test("C2 a confirmed sanction outlives its report: record, audit, lift and appeal all work after the report is gone", async () => {
  const op = await seedOperator();
  const { a, b, email } = await pair();
  const id = await file(a, b);
  const created = await createdMs(id);
  const decided = await decide(op, id, "suspend", { categoryCode: "harassment" });
  const sanctionId = reportSanctionId(id, created);
  assert.equal(decided.sanctionId, sanctionId);
  assert.equal(decided.materialDestroyed, true);
  assert.equal(decided.contentAction, "none", "a sanction alone hides nothing (FND-MOD-3)");
  assert.deepEqual(await tracesOf(id), NOTHING);

  const stored = await sanctionDoc(sanctionId);
  assert.ok(stored);
  assert.equal(stored.kind, "suspension");
  assert.equal(stored.sourceReportId, null, "no pointer to the destroyed report");
  assert.equal(stored.liftedAt ?? null, null);
  const audit = await auditDoc(sanctionId);
  assert.ok(audit, "the sanction's own audit record stays");
  assert.equal(audit.actorId, op);
  assert.equal(audit.reason, "suspend — operator words");
  assert.equal("reportId" in audit, false);
  assert.ok(!JSON.stringify(audit).includes(a), "no reporter identity in the audit record");
  assert.ok(!JSON.stringify(audit).includes(DETAILS), "no report free text in the audit record");
  assert.equal((await userDoc(b)).status, "suspended");
  assert.equal((await userDoc(b)).moderationSanctionId, sanctionId);
  const identity = await identityOf(b);
  assert.ok(identity && Object.prototype.hasOwnProperty.call(identity.sanctions as object, sanctionId));
  assert.deepEqual(identity.openCaseIds ?? [], []);

  // the appeal right after closure
  assert.equal(await submitSafetyAppeal(db, {
    proof: "account_session", uid: b, userData: await userDoc(b), mailbox: email, partition: "production",
    text: "This decision is wrong: I never contacted that person.",
  }), "stored");
  const open = (await call("listCommunityAppeals", asOperator(op), { status: "open" })).appeals as Result[];
  const mine = open.find((appeal) => appeal.uid === b);
  assert.ok(mine);
  assert.deepEqual(mine.sanctionIds, [sanctionId]);
  const accepted = await call("decideCommunityAppeal", asOperator(op), {
    appealId: mine.appealId, decision: "accepted", liftDisposition: "overturned", reason: "the evidence did not hold",
  });
  assert.deepEqual(accepted.liftedSanctionIds, [sanctionId]);
  assert.equal((await userDoc(b)).status, "active");
  assert.equal((await sanctionDoc(sanctionId))?.liftDisposition, "overturned");
  assert.equal((await reportSnap(id)).exists, false, "nothing brought the report back");
});

test("C3 false-report review: the report is kept only for the explicit follow-up about the reporter, reduced to the reporter's side", async () => {
  const op = await seedOperator();
  // (a) follow-up closed without a sanction
  const one = await pair();
  const first = await file(one.a, one.b);
  const dismissed = await decide(op, first, "dismiss", { finding: "deliberately_false" });
  assert.equal(dismissed.materialDestroyed, false);
  assert.deepEqual(dismissed.heldFor, ["reporter_review"]);
  const stub = await reportDoc(first);
  assert.equal(stub.status, "dismissed");
  assert.equal(stub.reporterId, one.a);
  assert.equal(stub.details, DETAILS, "the reporter's own statement is the evidence of the follow-up");
  assert.deepEqual((stub.reporterReview as Result).status, "open");
  for (const gone of ["reportedId", "dismissalReason", "dismissedBy", "deadlineAt", "reviewingBy", "interactionEvidence"]) {
    assert.equal(gone in stub, false, `${gone} is not needed for the follow-up`);
  }
  assert.ok(!JSON.stringify(stub).includes(one.b), "the reported account is not kept");
  assert.equal((await tracesOf(first)).alerts, 0, "the deadline alerts are gone");
  assert.deepEqual((await identityOf(one.b))?.openCaseIds ?? [], [], "the reported account's identity is not retained for it");
  // the daily run keeps it while the follow-up is open, and reminds an operator once after the SLA
  const kept = await retain(Date.now() + 2 * DAY);
  assert.ok(kept.closedReportsHeld >= 1);
  assert.equal((await reportSnap(first)).exists, true);
  assert.equal((await db.collection("moderation_alerts").doc(`${first}_reporter_review_once`).get()).get("level"), "reporter_review");
  const alert = (await db.collection("moderation_alerts").doc(`${first}_reporter_review_once`).get()).data() ?? {};
  assert.ok(!JSON.stringify(alert).includes(one.a), "the reminder names no reporter");
  assert.equal(alert.queue, "account", "an account report's reminder is in the account queue (its source is a screen token)");
  // an ordinary sanction decision is not possible on it, a foreign finding neither
  assert.equal((await failure(decide(op, first, "ban"))).code, "failed-precondition");
  const closed = await call("decideCommunityReporterSanction", asOperator(op), {
    reportId: first, decision: "no_sanction", reason: "one-off, no pattern",
  });
  assert.equal(closed.materialDestroyed, true);
  assert.deepEqual(await tracesOf(first), NOTHING);
  assert.equal(await sanctionDoc(reporterSanctionId(first)), null);
  assert.deepEqual(await auditLogMentions([first, "one-off, no pattern"]), []);
  assert.equal((await userDoc(one.a)).status, "active");

  // (b) follow-up ends with a sanction: the SANCTION survives, the report does not
  const two = await pair();
  const second = await file(two.a, two.b);
  const created = await createdMs(second);
  await decide(op, second, "dismiss", { finding: "repeated_malicious" });
  const sanctioned = await call("decideCommunityReporterSanction", asOperator(op), {
    reportId: second, decision: "suspend_temporary", durationHours: 72, reason: "third false report this month",
  });
  const reporterSanction = reporterSanctionId(second, created);
  assert.equal(sanctioned.sanctionId, reporterSanction);
  assert.equal(sanctioned.materialDestroyed, true);
  assert.deepEqual(await tracesOf(second), NOTHING);
  assert.equal((await userDoc(two.a)).status, "suspended", "the reporter is sanctioned");
  assert.equal((await userDoc(two.b)).status, "active", "the reported account never was");
  const record = await sanctionDoc(reporterSanction);
  assert.equal(record?.kind, "suspension");
  assert.equal(record?.categoryCode, "false_reporting");
  assert.equal(record?.sourceReportId, null);
  // owner decision 5e: no finding history after closure, but a valid reporter sanction stays
  const findings = await call("listCommunityReporterFindings", asOperator(op), { reporterId: two.a });
  assert.deepEqual(findings.findings, []);
  await retain();
  assert.equal((await sanctionDoc(reporterSanction))?.kind, "suspension");
  const identity = await identityOf(two.a);
  assert.ok(identity && Object.prototype.hasOwnProperty.call(identity.sanctions as object, reporterSanction));
  assert.ok(await auditDoc(reporterSanction), "with its audit record");
  // a non-sanctionable finding opens no follow-up
  const three = await pair();
  const third = await file(three.a, three.b);
  assert.equal((await decide(op, third, "dismiss", { finding: "good_faith_mistake" })).materialDestroyed, true);
  assert.deepEqual(
    await failure(call("decideCommunityReporterSanction", asOperator(op), { reportId: third, decision: "warn", reason: "x" })),
    { code: "not-found", detail: "report_not_found_or_destroyed" });
});

test("C4 closure and sanction confirmation in parallel: exactly one decision commits, and the report is destroyed either way", async () => {
  const op = await seedOperator();
  for (let round = 0; round < 4; round += 1) {
    const { a, b } = await pair();
    const id = await file(a, b);
    const created = await createdMs(id);
    const results = await Promise.allSettled([
      decide(op, id, "dismiss", { finding: "insufficient_evidence" }),
      decide(op, id, "ban"),
    ]);
    const ok = results.filter((result) => result.status === "fulfilled");
    assert.equal(ok.length, 1, `round ${round}: exactly one decision`);
    const banned = results[1].status === "fulfilled";
    const sanction = await sanctionDoc(reportSanctionId(id, created));
    assert.equal(sanction !== null, banned, "a sanction exists exactly when the ban committed");
    assert.equal((await userDoc(b)).status, banned ? "banned" : "active");
    assert.deepEqual(await tracesOf(id), NOTHING, `round ${round}`);
    // idempotent re-run of the closure of a report that is gone
    assert.deepEqual(await settleClosedReport(db, id), { state: "absent" });
    assert.deepEqual(await purgeReportReferences(db, id), {
      alertsDeleted: 0, auditsDeleted: 0, auditsDetached: 0, sanctionsDetached: 0, hideJobsDetached: 0, casesReleased: 0,
    });
  }
});

test("C5 a pending appeal keeps the evidence it is about — without the reporter — until the appeal is decided", async () => {
  const op = await seedOperator();
  const { a, b, email } = await pair();
  const id = await file(a, b);
  const created = await createdMs(id);
  await decide(op, id, "restrict", { effect: "suspend_account", endConditionCode: "case_decided" });
  const restrictionId = reportRestrictionId(id, created);
  assert.equal((await reportDoc(id)).investigationRestrictionId, restrictionId);
  assert.equal((await userDoc(b)).status, "suspended");
  assert.equal(await submitSafetyAppeal(db, {
    proof: "account_session", uid: b, userData: await userDoc(b), mailbox: email, partition: "production",
    text: "I am restricted for something I did not do, please review it.",
  }), "stored");

  const dismissed = await decide(op, id, "dismiss", { finding: "insufficient_evidence" });
  assert.equal(dismissed.investigationRestrictionCleared, true);
  assert.equal(dismissed.materialDestroyed, false);
  assert.deepEqual(dismissed.heldFor, ["pending_appeal_reported"]);
  assert.equal((await userDoc(b)).status, "active", "the case's restriction ended with the case");
  const stub = await reportDoc(id);
  assert.equal(stub.reportedId, b);
  assert.equal(stub.details, DETAILS);
  assert.equal("reporterId" in stub, false);
  assert.ok(!JSON.stringify(stub).includes(a), "the reporter is not kept for the reported account's appeal");
  for (const gone of ["dismissalReason", "dismissedBy", "deadlineAt"]) assert.equal(gone in stub, false, gone);
  const appeals = await db.collection(SAFETY_APPEAL_COLLECTION).where("sanctionIds", "array-contains", restrictionId).get();
  assert.equal(appeals.size, 1);
  await call("decideCommunityAppeal", asOperator(op), { appealId: appeals.docs[0].id, decision: "rejected", reason: "restriction was justified at the time" });
  assert.equal((await reportSnap(id)).exists, false, "the appeal is decided: the report is destroyed");
  assert.deepEqual({ ...(await tracesOf(id)), audits: 0 }, NOTHING);
  assert.equal((await appeals.docs[0].ref.get()).get("status"), "rejected", "the appeal itself is untouched by the closure");

  // The same with a confirmed violation: the sanction keeps the identity (and
  // with it the open appeal), so the hold lasts across retention runs until
  // an operator decides the appeal.
  const two = await pair();
  const second = await file(two.a, two.b);
  const secondCreated = await createdMs(second);
  await decide(op, second, "restrict", { effect: "suspend_account", endConditionCode: "case_decided" });
  assert.equal(await submitSafetyAppeal(db, {
    proof: "account_session", uid: two.b, userData: await userDoc(two.b), mailbox: two.email, partition: "production",
    text: "The restriction during the investigation is not justified.",
  }), "stored");
  const sanctioned = await decide(op, second, "suspend_temporary", { durationHours: 240 });
  assert.equal(sanctioned.materialDestroyed, false);
  assert.deepEqual(sanctioned.heldFor, ["pending_appeal_reported"]);
  const held = await reportDoc(second);
  assert.equal(held.status, "actioned");
  assert.equal(held.reportedId, two.b);
  assert.equal(held.details, DETAILS);
  for (const gone of ["reporterId", "actionReason", "actionedBy", "deadlineAt"]) assert.equal(gone in held, false, gone);
  await retain();
  await retain(Date.now() + 2 * DAY);
  assert.equal((await reportSnap(second)).exists, true, "the retention run keeps it while the appeal is open");
  assert.equal((await sanctionDoc(reportSanctionId(second, secondCreated)))?.kind, "suspension");
  const pending = await db.collection(SAFETY_APPEAL_COLLECTION)
    .where("sanctionIds", "array-contains", reportRestrictionId(second, secondCreated)).get();
  assert.equal(pending.size, 1, "the appeal is still there");
  await call("decideCommunityAppeal", asOperator(op), { appealId: pending.docs[0].id, decision: "rejected", reason: "confirmed by the decision" });
  assert.deepEqual(await tracesOf(second), NOTHING);
  assert.equal((await userDoc(two.b)).status, "suspended", "the sanction is not touched by the closure");
});

test("C6 one piece of evidence, several open reports: closing one leaves the other whole; the reported content stays hidden on its own record", async () => {
  const op = await seedOperator();
  const author = fresh("author");
  const r1 = fresh("r1"), r2 = fresh("r2");
  await Promise.all([seedUser(author), seedUser(r1), seedUser(r2)]);
  const postId = await seedBambooPost(author);
  const [first] = await reportPost(r1, postId);
  const [second] = await reportPost(r2, postId);
  assert.ok(first && second && first !== second);
  const created = await createdMs(first);

  const decided = await decide(op, first, "warn", { categoryCode: "harassment" });
  assert.equal(decided.contentAction, "hide_reported", "the reported content itself violates: only that document is hidden");
  assert.equal(decided.hiddenPosts, 1);
  assert.equal(decided.materialDestroyed, true);
  assert.deepEqual(await tracesOf(first), NOTHING);
  const post = (await db.collection("bamboo_posts").doc(postId).get()).data() ?? {};
  assert.equal(post.moderationHidden, true);
  assert.deepEqual(Object.keys(post).sort(), ["category", "content", "isDeleted", "moderationHidden"], "no author, no time, no report on the public document");
  const sanctionId = reportSanctionId(first, created);
  const job = (await db.collection(CONTENT_HIDE_JOB_COLLECTION).doc(contentHideJobId(sanctionId)).get()).data() ?? {};
  assert.equal(job.scope, "reported_content");
  assert.equal(job.basisKind, "content_violation");
  assert.equal(job.basisCode, "harassment");
  assert.equal(job.status, "done");
  assert.equal("reportId" in job, false);
  assert.equal((await userDoc(author)).status, "active", "a warning does not restrict");

  // the other open case still has its own evidence
  const other = await reportDoc(second);
  assert.equal(other.status, "pending");
  assert.equal(other.reporterId, r2);
  assert.equal((other.contentSnapshot as Result).content, "a post that breaks the rules");
  assert.equal((await tracesOf(second)).alerts >= 1, true);
  await retain();
  assert.equal((await reportDoc(second)).status, "pending", "an open report is never touched by the retention run");
  assert.equal((await decide(op, second, "dismiss", { finding: "insufficient_evidence" })).materialDestroyed, true);
  assert.deepEqual(await tracesOf(second), NOTHING);
  assert.equal((await db.collection("bamboo_posts").doc(postId).get()).get("moderationHidden"), true, "closing the second report does not un-hide");

  // the same reporter cannot file the destroyed report again for the same content
  assert.deepEqual(await reportPost(r1, postId), []);
  assert.equal((await db.collection("users").doc(r1).collection("bambooHiddenContent").doc(postId).get()).exists, true);
});

test("C7 a permanent ban stays effective after its report is gone: re-registration is still refused, the retention run keeps the guard", async () => {
  const op = await seedOperator();
  const { a, b, email } = await pair();
  const id = await file(a, b);
  const created = await createdMs(id);
  const banned = await decide(op, id, "ban", { categoryCode: "safety_risk" });
  assert.equal(banned.materialDestroyed, true);
  const sanctionId = reportSanctionId(id, created);
  assert.deepEqual(await tracesOf(id), NOTHING);
  assert.equal((await userDoc(b)).status, "banned");

  await withdraw(b);
  assert.equal((await db.collection("users").doc(b).get()).exists, false);
  const refused = await register(email, fresh("again"));
  assert.equal(refused.refused, true, "the mailbox cannot register again");
  // one year later the guard is still there (a permanent ban is reviewed, not purged)
  const later = await retain(Date.now() + 366 * DAY);
  assert.equal(later.closedReportsDestroyed, 0);
  assert.equal((await sanctionDoc(sanctionId))?.kind, "permanent_ban");
  assert.ok(await auditDoc(sanctionId), "with the audit record of the decision");
  assert.equal((await register(email, fresh("again"))).refused, true);
  assert.equal((await reportSnap(id)).exists, false);
});

test("C8 legal hold: nothing is destroyed while it stands; clearing it destroys the closed report", async () => {
  const op = await seedOperator();
  const { a, b } = await pair();
  const id = await file(a, b);
  await call("setCommunityLegalHold", asOperator(op), {
    reportId: id, basisCode: "serious_incident_evidence", ownerRole: "safety_lead",
    reviewAt: Date.now() + 90 * DAY, reason: "police request pending",
  });
  const dismissed = await decide(op, id, "dismiss", { finding: "insufficient_evidence" });
  assert.equal(dismissed.materialDestroyed, false);
  assert.deepEqual(dismissed.heldFor, ["legal_hold"]);
  const held = await reportDoc(id);
  assert.equal(held.status, "dismissed");
  assert.equal(held.details, DETAILS);
  assert.equal(held.reporterId, a);
  assert.equal(held.reportedId, b);
  await retain(Date.now() + 30 * DAY);
  assert.equal((await reportDoc(id)).details, DETAILS, "the retention run does not destroy held evidence");

  const cleared = await call("clearCommunityLegalHold", asOperator(op), { reportId: id, reason: "request withdrawn" });
  assert.equal(cleared.caseReleased, true);
  assert.equal(cleared.materialDestroyed, true);
  assert.deepEqual(await tracesOf(id), NOTHING);
  // a hold cannot bring a destroyed report back
  assert.equal((await failure(call("setCommunityLegalHold", asOperator(op), {
    reportId: id, basisCode: "litigation_hold", ownerRole: "legal_counsel", reviewAt: Date.now() + 90 * DAY, reason: "late",
  }))).code, "not-found");
  assert.equal((await reportSnap(id)).exists, false);
});

test("C9 closure racing the retention run, a destruction that did not finish, and an idempotent second run", async () => {
  const op = await seedOperator();
  const { a, b } = await pair();
  const id = await file(a, b);
  const [decided] = await Promise.all([
    decide(op, id, "dismiss", { finding: "insufficient_evidence" }),
    runSafetyRetention(db),
    runSafetyRetention(db),
  ]);
  assert.equal(decided.ok, true);
  await retain();
  assert.deepEqual(await tracesOf(id), NOTHING);

  // (a) a closed report whose destruction never ran (request died after the commit / pre-change data)
  const stale = fresh("stale");
  await db.collection("reports").doc(stale).set({
    reporterId: a, reportedId: b, reason: "spam", details: DETAILS, source: "profile", reportKind: "profile",
    contentSnapshot: null, status: "dismissed", dismissalFinding: "insufficient_evidence",
    dismissalReason: "old operator words", dismissedBy: op, dataPartition: "production",
    createdAt: Timestamp.fromMillis(Date.now() - 3 * DAY),
  });
  await db.collection("moderation_alerts").doc(`${stale}_new_once`).set({ reportId: stale, level: "new" });
  await db.collection("moderation_audit_logs").doc(fresh("aud")).set({ type: "report_dismissed", reportId: stale, reason: "old operator words" });
  // (b) references to a report that is already gone (cleanup stopped half-way)
  const gone = fresh("gone");
  const liveSanction = fresh("rs_live");
  await db.collection(SAFETY_SANCTION_COLLECTION).doc(liveSanction).set({
    kind: "warning", sourceReportId: gone, subjectUid: b, identityId: null, dataPartition: "production",
    confirmedAt: Timestamp.now(), expiresAt: Timestamp.fromMillis(Date.now() + 300 * DAY),
  });
  await db.collection("moderation_audit_logs").doc(liveSanction).set({ type: "warning", reportId: gone, sanctionId: liveSanction, reason: "kept", actorId: op });
  await db.collection("moderation_audit_logs").doc(fresh("aud")).set({ type: "report_reviewing", reportId: gone, actorId: op });
  await db.collection("moderation_alerts").doc(`${gone}_new_once`).set({ reportId: gone, level: "new" });
  await db.collection(CONTENT_HIDE_JOB_COLLECTION).doc(`hide_${liveSanction}`).set({
    userId: b, sanctionId: liveSanction, reportId: gone, status: "done", createdAt: Timestamp.now(), retentionFollowsSanction: true,
  });

  const first = await retain();
  assert.ok(first.closedReportsDestroyed >= 1 || !(await reportSnap(stale)).exists);
  assert.deepEqual(await tracesOf(stale), NOTHING);
  assert.deepEqual(await tracesOf(gone), NOTHING);
  assert.equal((await sanctionDoc(liveSanction))?.sourceReportId, null, "the sanction survives, without the pointer");
  const kept = await auditDoc(liveSanction);
  assert.ok(kept, "the audit record of a sanction that still exists survives");
  assert.equal("reportId" in kept, false);
  assert.equal((await db.collection(CONTENT_HIDE_JOB_COLLECTION).doc(`hide_${liveSanction}`).get()).exists, true);
  assert.deepEqual(await auditLogMentions(["old operator words"]), []);

  const second = await retain();
  assert.equal(second.closedReportsDestroyed, 0);
  assert.equal(second.orphanReportReferencesPurged, 0);
  assert.equal(second.reports.failed + second.moderationAlerts.failed + second.moderationAudits.failed, 0);

  // the sanction's audit record goes with the sanction (it does not outlive it)
  const after = await retain(Date.now() + 301 * DAY);
  assert.ok(after.orphanSanctionsDeleted >= 1);
  assert.equal(await sanctionDoc(liveSanction), null);
  assert.equal(await auditDoc(liveSanction), null);
});

test("C10 an unfinished follow-up keeps only what its retry reads; the retry finishes it and the report goes", async () => {
  const op = await seedOperator();
  const { a, b } = await pair();
  const id = await file(a, b);
  const created = await createdMs(id);
  failAuthFor = b;
  const refused = await failure(decide(op, id, "suspend"));
  failAuthFor = null;
  assert.equal(refused.code, "unavailable", "the sanction is stored, the sign-in block is not");
  const sanctionId = reportSanctionId(id, created);
  assert.equal((await sanctionDoc(sanctionId))?.kind, "suspension");
  const stub = await reportDoc(id);
  assert.equal(stub.status, "actioned");
  assert.deepEqual((stub.closureHold as Result).purposes, ["follow_up_pending"]);
  assert.equal(stub.reportedId, b);
  for (const gone of ["reporterId", "details", "reason", "actionReason", "actionedBy", "deadlineAt"]) {
    assert.equal(gone in stub, false, `${gone} is not needed to finish the sign-in block`);
  }
  assert.equal((await retain()).closedReportsDestroyed, 0, "kept while the sanction stands and the step is open");
  assert.equal((await reportSnap(id)).exists, true);

  authCalls.length = 0;
  const retried = await decide(op, id, "suspend");
  assert.equal(retried.signInBlockRetried, true);
  assert.ok(authCalls.some((entry) => entry.uid === b && entry.op === "updateUser"));
  assert.deepEqual(await tracesOf(id), NOTHING);
  assert.equal((await sanctionDoc(sanctionId))?.sourceReportId, null);

  // a follow-up whose sanction no longer stands is not waited for
  const two = await pair();
  const second = await file(two.a, two.b);
  const secondCreated = await createdMs(second);
  failAuthFor = two.b;
  await failure(decide(op, second, "suspend"));
  failAuthFor = null;
  await call("liftCommunitySanction", asOperator(op), {
    sanctionId: reportSanctionId(second, secondCreated), disposition: "clemency", reason: "lifted before the block was confirmed",
  });
  assert.deepEqual(await tracesOf(second), NOTHING, "the lift settled the report");
});

test("C11 a withdrawn target: the open report keeps its identity; closing the report releases it", async () => {
  const op = await seedOperator();
  const { a, b } = await pair();
  const id = await file(a, b);
  await withdraw(b);
  const identity = await db.collection(SAFETY_IDENTITY_COLLECTION).where("priorUids", "array-contains", b).get();
  assert.equal(identity.size, 1);
  await retain();
  assert.equal((await reportDoc(id)).status, "pending", "the retention run never closes or destroys an open report");
  assert.deepEqual((await identity.docs[0].ref.get()).get("openCaseIds"), [id]);
  const closed = await decide(op, id, "close", { closureCode: "no_further_action" });
  assert.equal(closed.materialDestroyed, true);
  assert.deepEqual(await tracesOf(id), NOTHING);
  const afterwards = await identity.docs[0].ref.get();
  assert.deepEqual(afterwards.exists ? afterwards.get("openCaseIds") ?? [] : [], []);
});
