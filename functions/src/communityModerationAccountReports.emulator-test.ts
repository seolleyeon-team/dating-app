/**
 * RES-03 — account (profile) reports in the moderation console, on the real
 * Firestore engine. Reports are filed through the real `reportAndBlockUser`
 * export; the console callables are built from the factory index.ts uses
 * (Auth is a recorder).
 *
 * 2026-12-12 (report closure): a decision destroys its report. What used to be
 * read from the closed report is read from what survives it — the sanction
 * record and its audit record (same id) — and every pin about the closed
 * report document itself is kept on a report under a legal hold, the one case
 * where the document outlives its decision whole.
 *
 * Does not wipe any collection, but M4 of communityModeration.emulator-test
 * and the deadline suite do: give this file an emulator session of its own.
 *   npx firebase-tools emulators:exec --only firestore --project demo-mod \
 *     "node --test functions/<outDir>/communityModerationAccountReports.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Auth } from "firebase-admin/auth";
import { FieldValue, getFirestore, Timestamp } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}

// restoreCommunityAccount lifts the sanction-identity entry of a verified mailbox (RES-24).
process.env.SANCTION_IDENTITY_HMAC_KEY = "emulator-only-sanction-identity-key-0123456789";

// index.ts performs initializeApp(); only import here.
import { reportAndBlockUser } from "./index";
import { createCommunityModerationCallables, reportSanctionId } from "./communityModeration";
import {
  CONTENT_HIDE_ITEM_COLLECTION,
  CONTENT_HIDE_JOB_COLLECTION,
  contentHideItemId,
  restoreCommunityContentHiddenByJob,
} from "./communityContentHideJob";
import { PAIR_LATEST_REPORT_FIELD, accountReportId } from "./reportAndBlock";

type Runnable = { run: (request: unknown) => Promise<unknown> };
type Result = Record<string, unknown>;
const db = getFirestore();
const HOUR = 3600_000;
let seq = 0;
const fresh = (p: string) => `${p}_acctq_${Date.now().toString(36)}_${++seq}`;

type AuthCall = { op: string; uid: string; disabled?: boolean };
const authCalls: AuthCall[] = [];
const auth = {
  async updateUser(uid: string, properties: { disabled?: boolean }) {
    authCalls.push({ op: "updateUser", uid, disabled: properties.disabled });
    return {};
  },
  async revokeRefreshTokens(uid: string) {
    authCalls.push({ op: "revoke", uid });
  },
} as unknown as Auth;

const callables = createCommunityModerationCallables({ firestore: db, auth });
type Name = keyof typeof callables;
function call(name: Name, authContext: unknown, data: Record<string, unknown> = {}) {
  return (callables[name] as unknown as Runnable).run({ data, auth: authContext, rawRequest: {} }) as Promise<Result>;
}
const asOperator = (uid: string) => ({ uid, token: { operations: true } });
const asUser = (uid: string) => ({ uid, token: {} });
function report(uid: string, data: Record<string, unknown>) {
  return (reportAndBlockUser as unknown as Runnable).run({ data, auth: { uid, token: {} }, rawRequest: {} }) as Promise<Result>;
}

async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    const e = error as { code?: string; message?: string; details?: { detail?: string } };
    return { code: String(e.code), message: String(e.message), detail: e.details?.detail ?? null };
  }
  return { code: "ok", message: "", detail: null };
}

/** An app account reportAndBlockUser accepts as caller and as target. */
async function seedUser(uid: string, extra: Record<string, unknown> = {}) {
  await db.collection("users").doc(uid).set({
    kakaoUserId: uid, isStudentVerified: true, studentEmail: `${uid.toLowerCase()}@yonsei.ac.kr`, nickname: uid,
    status: "active", isActive: true, ...extra,
  });
}
async function seedOperator(extra: Record<string, unknown> = {}) {
  const uid = fresh("op");
  await db.collection("users").doc(uid).set({ nickname: uid, status: "active", isActive: true, accountType: "operations", ...extra });
  await db.collection("admin").doc(uid).set({ accountType: "operations", active: true });
  return uid;
}
async function pair(extra: Record<string, unknown> = {}) {
  const a = fresh("a"), b = fresh("b");
  await seedUser(a, extra);
  await seedUser(b, extra);
  return { a, b };
}
/** Files a real account report a → b and returns its id. */
async function file(a: string, b: string, reason = "harassment") {
  const result = await report(a, { reportedUserId: b, reason, source: "profile" });
  return String(result.reportId);
}
const reportDoc = async (id: string) => (await db.collection("reports").doc(id).get()).data() ?? {};
const reportGone = async (id: string) => !(await db.collection("reports").doc(id).get()).exists;
/** The sanction id of ONE report instance (salted with its creation time). Call while the report exists. */
const sanctionIdOf = async (id: string) => reportSanctionId(id, ((await reportDoc(id)).createdAt as Timestamp).toMillis());
const auditDoc = async (id: string) => (await db.collection("moderation_audit_logs").doc(id).get()).data() ?? null;
const sanctionDoc = async (id: string) => (await db.collection("safetySanctions").doc(id).get()).data() ?? null;
const DESTROYED = { code: "not-found", detail: "report_not_found_or_destroyed" };
const refusal = async (promise: Promise<unknown>) => {
  const { code, detail } = await failure(promise);
  return { code, detail };
};
/** The fields `setCommunityLegalHold` writes on a report (written directly: no audit record of the hold in the trail). */
const hold = (id: string) => db.collection("reports").doc(id).update({
  legalHold: true,
  caseLegalHold: {
    basisCode: "serious_incident_evidence", ownerRole: "safety_lead",
    reviewAt: Timestamp.fromMillis(Date.now() + 90 * 24 * HOUR), setAt: Timestamp.now(), setBy: "op_seed",
  },
});
const HIDE_ALL = { contentAction: "hide_all", safetyNeedCode: "ongoing_harassment" };
const userDoc = async (id: string) => (await db.collection("users").doc(id).get()).data() ?? {};
const audits = async (field: string, value: string) =>
  (await db.collection("moderation_audit_logs").where(field, "==", value).get()).docs.map((d) => ({ id: d.id, ...d.data() } as Result));
const jobsOf = async (uid: string) =>
  (await db.collection(CONTENT_HIDE_JOB_COLLECTION).where("userId", "==", uid).get()).docs;
const pairReports = async (a: string, b: string) =>
  (await db.collection("reports").where("reporterId", "==", a).get()).docs.filter((d) => d.get("reportedId") === b);
const queueIds = async (op: string, queue: string | undefined, scope = "all") =>
  ((await call("listCommunityModerationReports", asOperator(op), { scope, ...(queue ? { queue } : {}) })).reports as Result[]);

test("R1 an operator handles an account report end to end: list, open, review, uphold with a suspension, history", async () => {
  const op = await seedOperator();
  const { a, b } = await pair();
  const id = await file(a, b);
  assert.equal(id, accountReportId(a, b));

  // its own queue, never the Bamboo queue (also not by default)
  const row = (await queueIds(op, "account")).find((r) => r.reportId === id);
  assert.ok(row, "listed in the account queue");
  assert.ok(!(await queueIds(op, "bamboo")).some((r) => r.reportId === id));
  assert.ok(!(await queueIds(op, undefined)).some((r) => r.reportId === id), "the default queue is still Bamboo only");
  assert.equal(row.queue, "account");
  assert.equal(row.status, "pending");
  assert.equal(row.reporterId, a);
  assert.equal(row.reportedId, b);
  assert.equal(row.reason, "harassment");
  assert.equal(row.dataPartition, "production");
  assert.ok(typeof row.deadlineAt === "number");
  // no content of any kind
  assert.deepEqual(row.contentSnapshot, {});
  assert.equal(row.contentType, null);
  assert.equal(row.contentId, null);
  assert.equal(row.parentContentId, null);
  assert.deepEqual((row.account as Result).reportCounts, { pending: 1, reviewing: 0, actioned: 0, dismissed: 0, closed: 0, total: 1 });

  // open
  const opened = await call("getCommunityModerationReport", asOperator(op), { reportId: id });
  assert.equal((opened.report as Result).reportId, id);
  assert.equal((opened.report as Result).queue, "account");
  assert.deepEqual(opened.history, []);

  // review
  assert.deepEqual(await call("setCommunityReportReviewing", asOperator(op), { reportId: id }), { ok: true });
  assert.equal((await reportDoc(id)).status, "reviewing");
  assert.equal(((await queueIds(op, "account")).find((r) => r.reportId === id) as Result).status, "reviewing");

  // uphold: the sanction of the existing model, through the same path as a Bamboo decision
  const sanctionId = await sanctionIdOf(id);
  authCalls.length = 0;
  const decided = await call("decideCommunityReport", asOperator(op), { reportId: id, decision: "suspend", reason: "confirmed harassment" });
  // FND-MOD-3: an account sanction hides no content by itself (contentAction "none").
  assert.deepEqual(decided, {
    ok: true, decision: "suspend", targetState: "live", identityBound: true,
    sanctionId, contentAction: "none", materialDestroyed: true, sanctionRecorded: true,
  });
  // The violation is confirmed and recorded: the report — the reporter's words
  // and uid — is destroyed with the decision. What stays is the sanction and
  // its own audit record (operator, reason, category), without the report.
  assert.equal(await reportGone(id), true);
  assert.ok(!(await queueIds(op, "account")).some((r) => r.reportId === id), "no longer in any queue");
  const sanction = (await sanctionDoc(sanctionId)) as Result;
  assert.equal(sanction.kind, "suspension");
  assert.equal(sanction.sourceReportId, null);
  const record = (await auditDoc(sanctionId)) as Result;
  assert.equal(record.type, "indefinite_suspension");
  assert.equal(record.reason, "confirmed harassment");
  assert.equal(record.actorId, op, "the server-only record keeps the operator");
  assert.equal(record.sanctionApplied, true);
  assert.equal(record.reportKind, "account");
  assert.equal(record.dataPartition, "production");
  assert.equal(record.reportedId, b);
  assert.equal("reportId" in record, false);
  assert.ok(!JSON.stringify([sanction, record]).includes(a), "the reporter is on neither surviving record");
  assert.deepEqual(await audits("reportId", id), [], "nothing points at the destroyed report (the reviewing record went with it)");
  const account = await userDoc(b);
  assert.equal(account.status, "suspended");
  assert.equal(account.loginDisabled, true);
  assert.equal(account.isActive, false);
  assert.equal(account.moderationActionType, "indefinite_suspension");
  assert.equal(account.moderationSanctionId, sanctionId);
  assert.equal(account.moderationActionedBy, undefined, "RES-12: no operator uid on the owner-readable account");
  assert.deepEqual(authCalls, [{ op: "updateUser", uid: b, disabled: true }, { op: "revoke", uid: b }]);
  assert.equal((await userDoc(a)).status, "active", "the reporter is untouched");
  assert.equal((await jobsOf(b)).length, 0);

  // destroyed: nothing can be decided, reviewed or opened again
  for (const decision of ["dismiss", "suspend", "ban"]) {
    assert.deepEqual(await refusal(call("decideCommunityReport", asOperator(op), { reportId: id, decision, reason: "again" })), DESTROYED, decision);
  }
  assert.deepEqual(await refusal(call("setCommunityReportReviewing", asOperator(op), { reportId: id })), DESTROYED);
  assert.deepEqual(await refusal(call("getCommunityModerationReport", asOperator(op), { reportId: id })), DESTROYED);
  assert.deepEqual(await audits("reportId", id), []);
  // the lift is recorded against the sanction
  await call("restoreCommunityAccount", asOperator(op), { userId: b, reason: "appeal accepted" });
  const [lift] = await audits("userId", b);
  assert.equal(lift.type, "suspension_lifted");
  assert.equal(lift.sanctionId, sanctionId);

  // The same flow on a report under a legal hold — the one case where the
  // report outlives its decision whole: the closed document, its trail and
  // its console history.
  const kept = await pair();
  const keptId = await file(kept.a, kept.b);
  await hold(keptId);
  await call("setCommunityReportReviewing", asOperator(op), { reportId: keptId });
  authCalls.length = 0;
  const keptDecision = await call("decideCommunityReport", asOperator(op), { reportId: keptId, decision: "suspend", reason: "confirmed harassment" });
  assert.equal(keptDecision.materialDestroyed, false);
  assert.deepEqual(keptDecision.heldFor, ["legal_hold"]);
  const closed = await reportDoc(keptId);
  assert.equal(closed.status, "actioned");
  assert.equal(closed.actionType, "indefinite_suspension");
  assert.equal(closed.actionReason, "confirmed harassment");
  assert.equal(closed.actionedBy, op, "the server-only report keeps the operator");
  assert.equal(closed.sanctionApplied, true);
  assert.ok(closed.authEnforcedAt instanceof Timestamp);
  assert.equal(closed.contentSnapshot, null, "still no snapshot");
  assert.equal(closed.sanctionId, keptDecision.sanctionId);
  assert.equal((await userDoc(kept.b)).moderationSanctionId, closed.sanctionId);
  assert.deepEqual(authCalls, [{ op: "updateUser", uid: kept.b, disabled: true }, { op: "revoke", uid: kept.b }]);
  // history: every transition, with its operator, from the server-only audit trail
  const trail = (await audits("reportId", keptId)).sort((x, y) => String(x.type).localeCompare(String(y.type)));
  assert.deepEqual(trail.map((t) => t.type), ["indefinite_suspension", "report_reviewing"]);
  for (const entry of trail) {
    assert.equal(entry.actorId, op);
    assert.equal(entry.reportKind, "account");
    assert.equal(entry.dataPartition, "production");
  }
  assert.equal(trail[0].id, closed.sanctionId);
  assert.equal(trail[0].reportedId, kept.b);
  const history = (await call("getCommunityModerationReport", asOperator(op), { reportId: keptId })).history as Result[];
  assert.deepEqual(history.map((h) => h.type), ["report_reviewing", "indefinite_suspension"]);
  assert.deepEqual(history.map((h) => h.actorId), [op, op]);
  assert.equal(history[1].reason, "confirmed harassment");
  // closed: nothing can be decided twice
  for (const decision of ["dismiss", "suspend", "ban"]) {
    assert.equal((await failure(call("decideCommunityReport", asOperator(op), { reportId: keptId, decision, reason: "again" }))).code, "failed-precondition", decision);
  }
  assert.equal((await failure(call("setCommunityReportReviewing", asOperator(op), { reportId: keptId }))).code, "failed-precondition");
  assert.equal((await audits("reportId", keptId)).length, 2);
  // the lift appears in the report's history
  await call("restoreCommunityAccount", asOperator(op), { userId: kept.b, reason: "appeal accepted" });
  const after = (await call("getCommunityModerationReport", asOperator(op), { reportId: keptId })).history as Result[];
  assert.deepEqual(after.map((h) => h.type), ["report_reviewing", "indefinite_suspension", "suspension_lifted"]);
});

test("R2 nobody but an active operator reaches an account report (ordinary user, reporter, sanctioned operator)", async () => {
  const { a, b } = await pair();
  const id = await file(a, b);
  const suspendedOp = await seedOperator({ status: "suspended", loginDisabled: true, isActive: false });
  const bannedOp = await seedOperator({ status: "banned" });
  const attempts: Array<[Name, Record<string, unknown>]> = [
    ["listCommunityModerationReports", { scope: "all", queue: "account" }],
    ["getCommunityModerationReport", { reportId: id }],
    ["setCommunityReportReviewing", { reportId: id }],
    ["decideCommunityReport", { reportId: id, decision: "dismiss", reason: "x" }],
    ["decideCommunityReport", { reportId: id, decision: "suspend", reason: "x" }],
  ];
  for (const [name, data] of attempts) {
    assert.equal((await failure(call(name, null, data))).code, "unauthenticated", name);
    assert.equal((await failure(call(name, asUser(a), data))).code, "permission-denied", `${name} reporter`);
    assert.equal((await failure(call(name, asUser(b), data))).code, "permission-denied", `${name} reported`);
    assert.equal((await failure(call(name, asOperator(a), data))).code, "permission-denied", `${name} claim without admin record`);
    assert.deepEqual(
      [(await failure(call(name, asOperator(suspendedOp), data))).detail, (await failure(call(name, asOperator(bannedOp), data))).detail],
      ["account_suspended", "account_banned"], name,
    );
  }
  assert.equal((await reportDoc(id)).status, "pending");
  assert.equal((await userDoc(b)).status, "active");
  assert.equal((await audits("reportId", id)).length, 0);
});

test("R3 partitions: scope isolates the account queue; a report only sanctions an account of its own partition", async () => {
  const op = await seedOperator();
  const production = await pair();
  const review = await pair({ dataPartition: "play_review" });
  const productionId = await file(production.a, production.b);
  // a review-partition account report (reportAndBlockUser writes these for the review session)
  const reviewId = fresh("acct_review");
  const created = Date.now() - HOUR;
  await db.collection("reports").doc(reviewId).set({
    reporterId: review.a, reportedId: review.b, reason: "spam", details: null, source: "profile",
    contentType: null, contentId: null, parentContentId: null, status: "pending", reportKind: "profile",
    contentSnapshot: null, dataPartition: "play_review", reviewFixture: true,
    createdAt: Timestamp.fromMillis(created), deadlineAt: Timestamp.fromMillis(created + 24 * HOUR),
  });
  const ids = async (scope: string) => (await queueIds(op, "account", scope)).map((r) => r.reportId);
  assert.ok((await ids("production")).includes(productionId));
  assert.ok(!(await ids("production")).includes(reviewId));
  assert.ok((await ids("play_review")).includes(reviewId));
  assert.ok(!(await ids("play_review")).includes(productionId));

  // a report whose partition is not the account's partition cannot sanction it
  const mismatched = fresh("acct_mismatch");
  await db.collection("reports").doc(mismatched).set({
    reporterId: production.a, reportedId: review.b, reason: "spam", source: "profile", status: "pending",
    reportKind: "profile", contentSnapshot: null, dataPartition: "production",
    createdAt: Timestamp.fromMillis(created), deadlineAt: Timestamp.fromMillis(created + 24 * HOUR),
  });
  authCalls.length = 0;
  for (const decision of ["suspend", "ban"]) {
    assert.equal((await failure(call("decideCommunityReport", asOperator(op), { reportId: mismatched, decision, reason: "x" }))).code, "failed-precondition");
    assert.equal((await failure(call("decideCommunityReport", asOperator(op), { reportId: mismatched, decision, reason: "x", ...HIDE_ALL }))).code, "failed-precondition");
  }
  assert.equal((await userDoc(review.b)).status, "active");
  assert.equal((await reportDoc(mismatched)).status, "pending");
  assert.equal((await audits("reportId", mismatched)).length, 0, "no audit record without a decision");
  assert.equal((await jobsOf(review.b)).length, 0);
  assert.deepEqual(authCalls, []);

  // inside its partition it works, and the records stay in that partition
  // (the hide job exists because the decision asks for the content to be hidden)
  const decided = await call("decideCommunityReport", asOperator(op), { reportId: reviewId, decision: "suspend", reason: "fixture", ...HIDE_ALL });
  assert.equal(decided.sanctionId, reportSanctionId(reviewId, created));
  assert.equal((await userDoc(review.b)).status, "suspended");
  assert.equal(((await auditDoc(String(decided.sanctionId))) as Result).dataPartition, "play_review");
  assert.equal((await jobsOf(review.b)).length, 1);
  assert.equal((await jobsOf(review.b))[0].get("dataPartition"), "play_review");
  assert.equal(await reportGone(reviewId), true);
});

test("R4 REPORT-DEDUP after a console decision: open blocks a duplicate, closed allows a new record; nothing of a closed report is kept unless it is held", async () => {
  const op = await seedOperator();
  const { a, b } = await pair();
  const first = await file(a, b, "first incident");
  // open → the same report is returned, nothing new
  const duplicate = await report(a, { reportedUserId: b, reason: "again", source: "profile" });
  assert.equal(duplicate.reportId, first);
  assert.equal(duplicate.duplicate, true);
  await call("setCommunityReportReviewing", asOperator(op), { reportId: first });
  assert.equal((await report(a, { reportedUserId: b, reason: "again", source: "chat" })).duplicate, true, "reviewing is still open");
  assert.equal((await pairReports(a, b)).length, 1);

  // dismissed in the console → the report is destroyed; a new incident creates a new record.
  // The pair's deterministic id is free again: it is a NEW report instance under the same id.
  const firstCreated = ((await reportDoc(first)).createdAt as Timestamp).toMillis();
  assert.deepEqual(await call("decideCommunityReport", asOperator(op), { reportId: first, decision: "dismiss", reason: "no violation" }), { ok: true, decision: "dismiss", finding: "unspecified", materialDestroyed: true });
  assert.equal((await pairReports(a, b)).length, 0, "nothing of the dismissed report is kept");
  const second = await file(a, b, "second incident");
  assert.equal(second, first, "the pair's report id");
  const secondDoc = await reportDoc(second);
  assert.equal(secondDoc.status, "pending");
  assert.equal(secondDoc.reason, "second incident");
  assert.equal(secondDoc.reportKind, "profile");
  assert.equal(secondDoc[PAIR_LATEST_REPORT_FIELD], undefined);
  assert.ok((secondDoc.createdAt as Timestamp).toMillis() > firstCreated, "a new instance");
  assert.ok(!JSON.stringify(secondDoc).includes("first incident"), "nothing of the first incident");
  assert.ok((await queueIds(op, "account")).some((r) => r.reportId === second && r.status === "pending"));
  assert.equal((await report(a, { reportedUserId: b, reason: "x", source: "profile" })).reportId, second, "one open report per pair");

  // upheld in the console → again a new record is possible, and exactly one is open at any time
  const secondSanction = await sanctionIdOf(second);
  assert.notEqual(secondSanction, reportSanctionId(first, firstCreated), "the decision ids of the two instances differ");
  await call("decideCommunityReport", asOperator(op), { reportId: second, decision: "suspend", reason: "confirmed" });
  assert.equal(((await sanctionDoc(secondSanction)) as Result).kind, "suspension");
  const third = await file(a, b, "third incident");
  assert.equal(third, first);
  const all = await pairReports(a, b);
  assert.deepEqual(all.map((d) => d.get("status")), ["pending"]);
  assert.equal(all[0].get("reason"), "third incident");
  const racing = await Promise.all(Array.from({ length: 6 }, () => report(a, { reportedUserId: b, reason: "burst", source: "profile" })));
  assert.deepEqual([...new Set(racing.map((r) => r.reportId))], [third]);
  assert.equal((await pairReports(a, b)).length, 1);
  // the reverse direction is its own pair
  assert.equal((await pairReports(b, a)).length, 0);

  // A closed report that is HELD (legal hold) keeps the pair's id: the new
  // incident gets its own record, and the held one — its history kept whole —
  // tracks the pair's newest report.
  const held = await pair();
  const heldFirst = await file(held.a, held.b, "first incident");
  await hold(heldFirst);
  const heldDismissal = await call("decideCommunityReport", asOperator(op), { reportId: heldFirst, decision: "dismiss", reason: "no violation" });
  assert.deepEqual(heldDismissal.heldFor, ["legal_hold"]);
  const heldSecond = await file(held.a, held.b, "second incident");
  assert.notEqual(heldSecond, heldFirst);
  assert.equal((await reportDoc(heldFirst)).status, "dismissed");
  assert.equal((await reportDoc(heldFirst)).reason, "first incident", "history is kept while the hold lasts");
  assert.equal((await reportDoc(heldFirst))[PAIR_LATEST_REPORT_FIELD], heldSecond, "the pair tracker points at the new report");
  assert.equal((await reportDoc(heldSecond)).status, "pending");
  assert.equal((await report(held.a, { reportedUserId: held.b, reason: "x", source: "profile" })).reportId, heldSecond, "one open report per pair");
  await call("decideCommunityReport", asOperator(op), { reportId: heldSecond, decision: "suspend", reason: "confirmed" });
  const heldThird = await file(held.a, held.b, "third incident");
  assert.ok(![heldFirst, heldSecond].includes(heldThird));
  assert.equal((await reportDoc(heldFirst))[PAIR_LATEST_REPORT_FIELD], heldThird);
  assert.deepEqual((await pairReports(held.a, held.b)).map((d) => d.get("status")).sort(), ["dismissed", "pending"]);
  const heldRacing = await Promise.all(Array.from({ length: 6 }, () => report(held.a, { reportedUserId: held.b, reason: "burst", source: "profile" })));
  assert.deepEqual([...new Set(heldRacing.map((r) => r.reportId))], [heldThird]);
  assert.equal((await pairReports(held.a, held.b)).length, 2);
});

test("R5 concurrent decisions on one account report: exactly one wins, the stored state matches it", async () => {
  const op = await seedOperator();
  const other = await seedOperator();
  for (let round = 0; round < 10; round++) {
    const { a, b } = await pair();
    const id = await file(a, b);
    const sanctionId = await sanctionIdOf(id);
    const decisions: Array<[string, string]> = [[op, "suspend"], [other, "dismiss"], [op, "ban"], [other, "suspend"]];
    const results = await Promise.allSettled([
      ...decisions.map(([who, decision]) => call("decideCommunityReport", asOperator(who), { reportId: id, decision, reason: `${decision} by ${who}` })),
      call("setCommunityReportReviewing", asOperator(other), { reportId: id }),
    ]);
    const won = results.slice(0, 4).map((r, i) => ({ r, i })).filter(({ r }) => r.status === "fulfilled");
    assert.equal(won.length, 1, `round ${round}: exactly one decision`);
    const [who, decision] = decisions[won[0].i];
    const account = await userDoc(b);
    // Whichever decision won, the report is destroyed by it — and a reviewing
    // transition that raced it never brings the document back.
    assert.equal(await reportGone(id), true, `round ${round}: a decision is never overwritten by reviewing`);
    assert.deepEqual(await audits("reportId", id), [], `round ${round}: nothing points at the destroyed report`);
    const record = await auditDoc(sanctionId);
    if (decision === "dismiss") {
      // unsubstantiated: no record of any kind, nobody sanctioned
      assert.equal(record, null, `round ${round}: a dismissal leaves no decision record`);
      assert.equal(await sanctionDoc(sanctionId), null);
      assert.equal(account.status, "active");
      assert.equal((await jobsOf(b)).length, 0);
    } else {
      assert.ok(record, `round ${round}: one decision record`);
      assert.equal(record.actorId, who);
      assert.equal(record.type, decision === "ban" ? "permanent_ban" : "indefinite_suspension");
      assert.equal(((await sanctionDoc(sanctionId)) as Result).kind, decision === "ban" ? "permanent_ban" : "suspension");
      assert.equal(account.status, decision === "ban" ? "banned" : "suspended");
      // FND-MOD2-5: the operator's words are on the audit record, the account carries a fixed code
      assert.equal(record.reason, `${decision} by ${who}`);
      assert.equal(account.moderationActionReason, undefined);
      assert.equal(account.moderationCategoryCode, "policy_violation");
      assert.equal(account.moderationSanctionId, sanctionId);
      // FND-MOD-3: no content action was asked for — no hide job
      assert.equal((await jobsOf(b)).length, 0);
    }
    assert.equal((await audits("reportedId", b)).length, decision === "dismiss" ? 0 : 1, `round ${round}: one decision record at most`);
    for (const { r } of results.slice(0, 4).map((r) => ({ r })).filter(({ r }) => r.status === "rejected")) {
      // refused as "already decided", or — when it arrived after the destruction — as "report gone"
      const code = ((r as PromiseRejectedResult).reason as { code?: string }).code;
      assert.ok(code === "failed-precondition" || code === "not-found", `round ${round}: ${code}`);
    }
  }
});

test("R6 no double sanction: reports of several reporters against one account sanction it once; a ban still escalates", async () => {
  const op = await seedOperator();
  const target = fresh("target");
  await seedUser(target);
  const reporters = [fresh("r"), fresh("r"), fresh("r"), fresh("r"), fresh("r"), fresh("r")];
  for (const reporter of reporters) await seedUser(reporter);
  const ids = [] as string[];
  for (const reporter of reporters) ids.push(await file(reporter, target));
  const sanctionIds = [] as string[];
  for (const id of ids) sanctionIds.push(await sanctionIdOf(id));

  // four operators' requests uphold four different reports at the same moment
  const results = await Promise.all(ids.slice(0, 4).map((id, i) =>
    call("decideCommunityReport", asOperator(op), { reportId: id, decision: "suspend", reason: `reason ${i}` })));
  assert.equal(results.filter((r) => r.alreadySanctioned !== true).length, 1, "one request applied the sanction");
  assert.equal(results.filter((r) => r.alreadySanctioned === true).length, 3);
  const trail = await audits("reportedId", target);
  const sanctions = trail.filter((t) => t.type === "indefinite_suspension");
  assert.equal(sanctions.length, 1, "one sanction record");
  assert.equal(trail.filter((t) => t.type === "report_actioned" && t.sanctionApplied === false).length, 3);
  assert.equal((await jobsOf(target)).length, 0, "FND-MOD-3: no decision asked for content to be hidden — no content-hide job");
  let account = await userDoc(target);
  assert.equal(account.status, "suspended");
  assert.equal(account.moderationSanctionId, sanctions[0].id);
  assert.equal(account.moderationActionReason, undefined, "FND-MOD2-5: no operator text on the account");
  assert.ok(!JSON.stringify(account).includes("reason "), "none of the four operator reasons reached the account");
  const actionedAt = (account.moderationActionedAt as Timestamp).toMillis();
  for (let i = 0; i < 4; i++) {
    // every report is closed — destroyed — against the one sanction: its own
    // record of the confirmed violation stays, and names the sanction in force
    assert.equal(await reportGone(ids[i]), true);
    assert.equal(results[i].sanctionId, sanctionIds[i]);
    assert.ok(await sanctionDoc(sanctionIds[i]), "the confirmed violation of this report is recorded");
    const own = (await auditDoc(sanctionIds[i])) as Result;
    if (sanctionIds[i] === sanctions[0].id) assert.equal(own.type, "indefinite_suspension");
    else assert.equal(own.existingSanction, "indefinite_suspension", "closed against the sanction in force");
    assert.equal("reportId" in own, false);
  }
  assert.ok(sanctionIds.slice(0, 4).includes(String(sanctions[0].id)));

  // a ban on a suspended account is a stronger sanction: applied once.
  // This decision also asks for the content to be hidden: one job, for it.
  const banned = await call("decideCommunityReport", asOperator(op), { reportId: ids[4], decision: "ban", reason: "escalation", ...HIDE_ALL });
  assert.equal(banned.alreadySanctioned, undefined);
  assert.deepEqual((await jobsOf(target)).map((job) => job.id), [`hide_${sanctionIds[4]}`], "one content-hide job");
  account = await userDoc(target);
  assert.equal(account.status, "banned");
  assert.equal(account.moderationActionType, "permanent_ban");
  assert.ok((account.moderationActionedAt as Timestamp).toMillis() >= actionedAt);
  assert.equal((await audits("reportedId", target)).filter((t) => t.type === "permanent_ban").length, 1);

  // a suspension on a banned account changes nothing
  const weaker = await call("decideCommunityReport", asOperator(op), { reportId: ids[5], decision: "suspend", reason: "late report" });
  assert.equal(weaker.alreadySanctioned, true);
  assert.equal((await userDoc(target)).status, "banned");
  const ban = (await audits("reportedId", target)).filter((t) => t.type === "permanent_ban")[0];
  assert.equal(ban.reason, "escalation");
  assert.equal((await userDoc(target)).moderationSanctionId, ban.id, "the later, weaker decision rewrote nothing");
  assert.equal((await userDoc(target)).moderationActionReason, undefined);
  assert.equal(await reportGone(ids[5]), true);
  assert.equal(((await auditDoc(sanctionIds[5])) as Result).existingSanction, "permanent_ban", "closed against the sanction in force");
  assert.equal((await audits("reportedId", target)).filter((t) => t.type === "indefinite_suspension" || t.type === "permanent_ban").length, 2);
  assert.equal((await jobsOf(target)).length, 1, "the later decision without a content action added no job");
});

test("R7 every transition writes its audit record in the same commit; a refused one writes nothing", async () => {
  const op = await seedOperator();
  const { a, b } = await pair();
  const id = await file(a, b);
  // refused before the transaction
  assert.equal((await failure(call("decideCommunityReport", asOperator(op), { reportId: id, decision: "suspend", reason: "" }))).code, "invalid-argument");
  assert.equal((await audits("reportId", id)).length, 0);
  // a withdrawing account keeps its deletion lock. With a verified mailbox the sanction is bound to
  // its safety identity (it follows the mailbox); the document under the lock is not touched and no
  // Auth user is touched (communityModerationLifecycle suite covers the withdrawn cases).
  await db.collection("users").doc(b).update({ status: "deleting", isWithdrawn: true, loginDisabled: true });
  const boundSanction = await sanctionIdOf(id);
  authCalls.length = 0;
  const bound = await call("decideCommunityReport", asOperator(op), { reportId: id, decision: "ban", reason: "x" });
  assert.equal(bound.targetState, "withdrawing");
  assert.equal(bound.identityBound, true);
  assert.equal((await userDoc(b)).status, "deleting");
  assert.equal((await userDoc(b)).moderationSanctionId, undefined);
  // the decision and its audit record (same id as the sanction) committed together; the report is destroyed
  assert.equal(await reportGone(id), true);
  assert.equal(((await sanctionDoc(boundSanction)) as Result).kind, "permanent_ban");
  const boundRecord = (await auditDoc(boundSanction)) as Result;
  assert.equal(boundRecord.type, "permanent_ban");
  assert.equal(boundRecord.targetState, "withdrawing");
  assert.equal(boundRecord.actorId, op);
  assert.equal((await audits("reportedId", b)).length, 1);
  assert.deepEqual(await audits("reportId", id), []);
  assert.equal((await jobsOf(b)).length, 0);
  assert.deepEqual(authCalls, []);

  // without a verified mailbox there is no identity a sanction could follow: refused in plain
  // words (target_unbindable), no sanction, no record, the report stays open
  const lone = await pair();
  const loneId = await file(lone.a, lone.b);
  await db.collection("users").doc(lone.b).update({
    studentEmail: FieldValue.delete(), isStudentVerified: false, status: "deleting", isWithdrawn: true, loginDisabled: true,
  });
  authCalls.length = 0;
  const refused = await failure(call("decideCommunityReport", asOperator(op), { reportId: loneId, decision: "ban", reason: "x" }));
  assert.equal(refused.code, "failed-precondition");
  assert.equal(refused.detail, "target_unbindable");
  assert.equal((await db.collection("safetySanctions").get()).docs.filter((doc) => doc.get("sourceReportId") === loneId).length, 0);
  assert.equal((await userDoc(lone.b)).status, "deleting");
  assert.equal((await reportDoc(loneId)).status, "pending");
  assert.equal((await audits("reportId", loneId)).length, 0);
  assert.equal((await jobsOf(lone.b)).length, 0);
  assert.deepEqual(authCalls, []);
  // …but it can be closed: destroyed, without a record of any kind
  const loneClosed = await call("decideCommunityReport", asOperator(op), { reportId: loneId, decision: "dismiss", reason: "account withdrew" });
  assert.equal(loneClosed.materialDestroyed, true);
  assert.equal(await reportGone(loneId), true);
  assert.deepEqual(await audits("reportId", loneId), []);
  // a dismissal of a HELD report is recorded with it, in the same commit
  const heldPair = await pair();
  const heldId = await file(heldPair.a, heldPair.b);
  await hold(heldId);
  await call("decideCommunityReport", asOperator(op), { reportId: heldId, decision: "dismiss", reason: "account withdrew" });
  const [dismissal] = await audits("reportId", heldId);
  assert.equal(dismissal.type, "report_dismissed");
  assert.equal(dismissal.actorId, op);
  assert.equal(dismissal.reason, "account withdrew");
  assert.equal((await reportDoc(heldId)).status, "dismissed");
  assert.equal((await reportDoc(heldId)).dismissedBy, op);

  // an account that no longer exists and left no safety identity: the sanction is refused in
  // plain words (never by restoring the account), the dismissal is possible
  const gone = await pair();
  const goneId = await file(gone.a, gone.b);
  await db.collection("users").doc(gone.b).delete();
  const unbindable = await failure(call("decideCommunityReport", asOperator(op), { reportId: goneId, decision: "suspend", reason: "x" }));
  assert.equal(unbindable.code, "failed-precondition");
  assert.equal(unbindable.detail, "target_unbindable");
  assert.equal((await db.collection("users").doc(gone.b).get()).exists, false, "the deleted account is never restored");
  assert.equal((await audits("reportId", goneId)).length, 0);
  assert.equal((await reportDoc(goneId)).status, "pending");
  assert.equal((await call("decideCommunityReport", asOperator(op), { reportId: goneId, decision: "dismiss", reason: "account deleted" })).materialDestroyed, true);
  assert.equal(await reportGone(goneId), true);
  assert.equal((await audits("reportId", goneId)).length, 0);
  // M2: a later report against the withdrawn uid gets the one uniform answer (no oracle about
  // whether the uid ever existed). Nothing of the pair is retained (the dismissed report was
  // destroyed), and the uid left no safety identity, so nothing new is stored.
  const reportsBefore = (await db.collection("reports").get()).size;
  const late = await report(gone.a, { reportedUserId: gone.b, reason: "x", source: "profile" });
  assert.deepEqual(Object.keys(late).sort(), ["blockedBothDirections", "reportId"]);
  assert.equal(late.blockedBothDirections, false);
  assert.equal((await db.collection("reports").get()).size, reportsBefore);
});

test("R8 an account report never exposes Bamboo authorship: separate queues and counts, and hidden content carries no link", async () => {
  const op = await seedOperator();
  const { a, b } = await pair();
  // b also wrote anonymous Bamboo content, one piece of it reported by someone else
  const postId = fresh("post"), otherPost = fresh("post"), commentId = fresh("comment");
  await db.collection("bamboo_posts").doc(postId).set({ content: "anonymous words", isDeleted: false, likeCount: 2 });
  await db.collection("bamboo_post_authors").doc(postId).set({ ownerUid: b, postId });
  await db.collection("bamboo_posts").doc(otherPost).set({ content: "someone else", isDeleted: false });
  await db.collection("bamboo_post_authors").doc(otherPost).set({ ownerUid: a, postId: otherPost });
  await db.collection("bamboo_posts").doc(otherPost).collection("comments").doc(commentId).set({ content: "reply", isDeleted: false });
  await db.collection("bamboo_comment_authors").doc(`${otherPost}_${commentId}`).set({ ownerUid: b, postId: otherPost, commentId });
  const bambooReport = fresh("bamboo");
  const created = Date.now() - HOUR;
  await db.collection("reports").doc(bambooReport).set({
    reporterId: fresh("someone"), reportedId: b, reason: "spam", source: "bamboo_post", contentType: "bamboo_post",
    contentId: postId, status: "pending", reportKind: "community", dataPartition: "production",
    contentSnapshot: { kind: "post", postId, content: "anonymous words", authorId: b },
    createdAt: Timestamp.fromMillis(created), deadlineAt: Timestamp.fromMillis(created + 24 * HOUR),
  });
  const id = await file(a, b);

  const accountRows = await queueIds(op, "account");
  const bambooRows = await queueIds(op, "bamboo");
  assert.ok(!accountRows.some((r) => r.reportId === bambooReport), "a Bamboo report is never listed as an account report");
  assert.ok(!bambooRows.some((r) => r.reportId === id));
  const row = accountRows.find((r) => r.reportId === id) as Result;
  // the account row counts account reports only — the Bamboo report about the same uid is not in it
  assert.deepEqual((row.account as Result).reportCounts, { pending: 1, reviewing: 0, actioned: 0, dismissed: 0, closed: 0, total: 1 });
  assert.equal((row.account as Result).previousReportCount, 1);
  assert.ok(!JSON.stringify(row).includes(postId), "nothing of the Bamboo report leaks into the account row");
  assert.ok(!JSON.stringify(row).includes("anonymous words"));
  const bambooRow = bambooRows.find((r) => r.reportId === bambooReport) as Result;
  assert.deepEqual((bambooRow.account as Result).reportCounts, { pending: 1, reviewing: 0, actioned: 0, dismissed: 0, closed: 0, total: 1 });
  const opened = await call("getCommunityModerationReport", asOperator(op), { reportId: id });
  assert.ok(!JSON.stringify(opened).includes(postId));

  // upholding the ACCOUNT report with the explicit content action (FND-MOD-3:
  // a recorded safety need) hides b's Bamboo content — without any link back
  const decided = await call("decideCommunityReport", asOperator(op), { reportId: id, decision: "suspend", reason: "confirmed", ...HIDE_ALL });
  assert.equal(decided.hiddenPosts, 1);
  assert.equal(decided.hiddenComments, 1);
  const sanctionId = String(decided.sanctionId);
  assert.match(sanctionId, /^rs_[0-9a-f]{40}$/);
  const secrets = [a, b, op, id, bambooReport, sanctionId, accountReportId(a, b), `hide_${sanctionId}`];
  for (const ref of [
    db.collection("bamboo_posts").doc(postId),
    db.collection("bamboo_posts").doc(otherPost).collection("comments").doc(commentId),
  ]) {
    const hidden = (await ref.get()).data() ?? {};
    assert.equal(hidden.moderationHidden, true, ref.path);
    assert.equal(hidden.isDeleted, true);
    for (const key of Object.keys(hidden)) {
      assert.ok(!/author|owner|reported|report|actionedBy|moderator|operator|sanction/i.test(key), `public field ${key}`);
      for (const secret of secrets) assert.notEqual(hidden[key], secret, `public field ${key} carries an identifier`);
    }
    // FND-MOD2-2: no time on a hidden document — two documents hidden by one
    // decision share no stored value an observer could join them on
    for (const key of Object.keys(hidden)) assert.ok(!(hidden[key] instanceof Timestamp), `public field ${key} is a time`);
  }
  // exactly the two flags were added to the post
  const after = (await db.collection("bamboo_posts").doc(postId).get()).data() ?? {};
  assert.deepEqual(Object.keys(after).sort(), ["content", "isDeleted", "likeCount", "moderationHidden"]);
  // the per-document record is server-only, under the job
  const items = (await db.collection(CONTENT_HIDE_JOB_COLLECTION).doc(`hide_${sanctionId}`).collection(CONTENT_HIDE_ITEM_COLLECTION).get()).docs;
  assert.deepEqual(items.map((d) => String(d.get("path"))).sort(), [`bamboo_posts/${otherPost}/comments/${commentId}`, `bamboo_posts/${postId}`].sort());
  for (const item of items) {
    assert.equal(item.id, contentHideItemId(String(item.get("path"))));
    assert.equal(item.get("wasDeleted"), false);
    assert.equal(item.get("restoredAt"), null);
    assert.ok(item.get("hiddenAt") instanceof Timestamp);
  }
  // the reporter can compute the id of their own report: no public document can be found by it
  for (const field of ["moderationReportId", "reportId", "moderationSanctionId"]) {
    for (const value of [id, sanctionId]) {
      assert.equal((await db.collection("bamboo_posts").where(field, "==", value).get()).size, 0, `${field} == ${value}`);
    }
  }
  // someone else's content is untouched
  assert.equal((await db.collection("bamboo_posts").doc(otherPost).get()).get("moderationHidden"), undefined);
  // the Bamboo report about the same author is still open in its own queue
  assert.equal((await reportDoc(bambooReport)).status, "pending");
});

test("R9 [FND-MOD2-5] the sanctioned account's own document carries a fixed code, never the operator's words or the reporter", async () => {
  const op = await seedOperator();
  const { a, b } = await pair();
  const id = await file(a, b);
  const words = `reporter ${a} sent screenshots; second complaint this term`;

  // the code is a closed list: anything else is refused and nothing is written
  for (const categoryCode of ["free text", "HARASSMENT", 7, { code: "harassment" }]) {
    const refused = await failure(call("decideCommunityReport", asOperator(op), { reportId: id, decision: "suspend", reason: words, categoryCode }));
    assert.equal(refused.code, "invalid-argument", String(categoryCode));
  }
  assert.equal((await userDoc(b)).status, "active");
  assert.equal((await audits("reportedId", b)).length, 0);

  const sanctionId = await sanctionIdOf(id);
  await call("decideCommunityReport", asOperator(op), { reportId: id, decision: "suspend", reason: words, categoryCode: "harassment" });
  let account = await userDoc(b);
  assert.equal(account.status, "suspended");
  // what the owner can read: kind, fixed code, start, where to appeal
  assert.equal(account.moderationActionType, "indefinite_suspension");
  assert.equal(account.moderationCategoryCode, "harassment");
  assert.equal(account.moderationAppealChannel, "in_app_appeal");
  assert.ok(account.moderationActionedAt instanceof Timestamp);
  assert.equal(account.suspensionEndsAt, undefined, "an indefinite suspension has no end");
  for (const key of ["moderationActionReason", "moderationRestoreReason", "moderationActionedBy", "moderationRestoredBy"]) {
    assert.equal(account[key], undefined, key);
  }
  // no value on the owner-readable document is the text, the reporter, the operator or the report
  const stored = JSON.stringify(account);
  for (const secret of [words, "screenshots", a, op, id]) assert.ok(!stored.includes(secret), "leaked onto users/{uid}");
  for (const key of Object.keys(account)) assert.ok(!/reporter|reportId|operator|actor/i.test(key), `users field ${key}`);

  // the operator's full reason is on the sanction's server-only audit record
  // (the report itself is destroyed by the decision)
  const sanctionRecord = (await auditDoc(sanctionId)) as Result;
  assert.equal(sanctionRecord.reason, words);
  assert.equal(sanctionRecord.categoryCode, "harassment");
  assert.equal(await reportGone(id), true);
  assert.equal((await failure(call("getCommunityModerationReport", asUser(b), { reportId: id }))).code, "permission-denied");
  assert.equal((await failure(call("getCommunityModerationReport", asUser(a), { reportId: id }))).code, "permission-denied");
  // …and while a report exists (here: under a legal hold) the operator reads it through the console callable only
  const kept = await pair();
  const keptId = await file(kept.a, kept.b);
  await hold(keptId);
  await call("decideCommunityReport", asOperator(op), { reportId: keptId, decision: "suspend", reason: words, categoryCode: "harassment" });
  const opened = await call("getCommunityModerationReport", asOperator(op), { reportId: keptId });
  const sanction = (opened.history as Result[]).find((h) => h.type === "indefinite_suspension") as Result;
  assert.equal(sanction.reason, words);
  assert.equal(sanction.categoryCode, "harassment");
  assert.equal((opened.report as Result).actionCategoryCode, "harassment");
  assert.equal((await failure(call("getCommunityModerationReport", asUser(kept.b), { reportId: keptId }))).code, "permission-denied");
  assert.equal((await failure(call("getCommunityModerationReport", asUser(kept.a), { reportId: keptId }))).code, "permission-denied");
  assert.ok(!JSON.stringify(await userDoc(kept.b)).includes("screenshots"));

  // a decision without a code stores the general one
  const second = await pair();
  const secondId = await file(second.a, second.b);
  await call("decideCommunityReport", asOperator(op), { reportId: secondId, decision: "ban", reason: "no code given" });
  assert.equal((await userDoc(second.b)).moderationCategoryCode, "policy_violation");
  assert.equal((await audits("reportedId", second.b)).filter((t) => t.type === "permanent_ban")[0].categoryCode, "policy_violation");

  // restore: the notice leaves with the sanction, the lift reason stays on the audit record
  assert.deepEqual(await call("restoreCommunityAccount", asOperator(op), { userId: b, reason: `appeal of ${b} accepted` }), { ok: true });
  account = await userDoc(b);
  assert.equal(account.status, "active");
  for (const key of ["moderationCategoryCode", "moderationAppealChannel", "moderationActionReason", "moderationRestoreReason", "suspensionEndsAt"]) {
    assert.equal(account[key], undefined, key);
  }
  assert.ok(!JSON.stringify(account).includes("accepted"));
  assert.equal((await audits("userId", b)).filter((t) => t.type === "suspension_lifted")[0].reason, `appeal of ${b} accepted`);

  // legacy document: free text written by an older build is removed by the next console write
  const legacy = await pair();
  await db.collection("users").doc(legacy.b).update({
    status: "suspended", loginDisabled: true, isActive: false, moderationActionType: "indefinite_suspension",
    moderationActionReason: "legacy operator words", moderationRestoreReason: "older lift words",
  });
  const legacyId = await file(legacy.a, legacy.b);
  await call("decideCommunityReport", asOperator(op), { reportId: legacyId, decision: "ban", reason: "escalated", categoryCode: "safety_risk" });
  account = await userDoc(legacy.b);
  assert.equal(account.status, "banned");
  assert.equal(account.moderationCategoryCode, "safety_risk");
  assert.ok(!JSON.stringify(account).includes("words"), "legacy free text removed");
});

test("R10 [FND-MOD2-2] un-hiding a finished hide job: only what the job hid comes back, a user-deleted post stays deleted, twice changes nothing", async () => {
  const op = await seedOperator();
  const { a, b } = await pair();
  const posts = db.collection("bamboo_posts");
  const live = fresh("post"), deletedByUser = fresh("post"), hiddenEarlier = fresh("post"), others = fresh("post"), commentId = fresh("comment");
  await posts.doc(live).set({ content: "live", isDeleted: false, likeCount: 1 });
  await posts.doc(deletedByUser).set({ content: "", isDeleted: true });
  await posts.doc(hiddenEarlier).set({ content: "earlier", isDeleted: true, moderationHidden: true });
  await posts.doc(others).set({ content: "someone else", isDeleted: false });
  await posts.doc(others).collection("comments").doc(commentId).set({ content: "reply", isDeleted: false });
  for (const postId of [live, deletedByUser, hiddenEarlier]) await db.collection("bamboo_post_authors").doc(postId).set({ ownerUid: b, postId });
  await db.collection("bamboo_post_authors").doc(others).set({ ownerUid: a, postId: others });
  await db.collection("bamboo_comment_authors").doc(`${others}_${commentId}`).set({ ownerUid: b, postId: others, commentId });

  const id = await file(a, b);
  const decided = await call("decideCommunityReport", asOperator(op), { reportId: id, decision: "suspend", reason: "confirmed", ...HIDE_ALL });
  const jobId = `hide_${String(decided.sanctionId)}`;
  assert.equal(decided.hideJobId, jobId);
  const comment = posts.doc(others).collection("comments").doc(commentId);
  for (const ref of [posts.doc(live), posts.doc(deletedByUser), comment]) {
    assert.deepEqual([(await ref.get()).get("isDeleted"), (await ref.get()).get("moderationHidden")], [true, true], ref.path);
  }
  const items = db.collection(CONTENT_HIDE_JOB_COLLECTION).doc(jobId).collection(CONTENT_HIDE_ITEM_COLLECTION);
  // the document an earlier decision hid was not written again; this job only
  // records that it holds the document too, with no known prior state
  const earlierItem = await items.doc(contentHideItemId(`bamboo_posts/${hiddenEarlier}`)).get();
  assert.equal(earlierItem.get("alreadyHidden"), true);
  assert.equal(earlierItem.get("wasDeleted"), null);
  assert.deepEqual((await posts.doc(hiddenEarlier).get()).data(), { content: "earlier", isDeleted: true, moderationHidden: true });
  assert.equal(decided.hiddenPosts, 2, "counted: what this job hid (the earlier one is not)");
  assert.equal((await items.doc(contentHideItemId(`bamboo_posts/${deletedByUser}`)).get()).get("wasDeleted"), true);

  // a job that does not exist / an unfinished job is refused
  await assert.rejects(restoreCommunityContentHiddenByJob(db, `hide_${fresh("nojob")}`), /content_hide_job_missing/);
  const first = await restoreCommunityContentHiddenByJob(db, jobId, { pageSize: 2 });
  // `restored` counts the documents that are readable again: the live post and the comment
  assert.deepEqual(first, { jobId, complete: true, restored: 2, stillHeldByOtherBasis: 0 });
  assert.deepEqual((await posts.doc(live).get()).data(), { content: "live", isDeleted: false, likeCount: 1 }, "exactly as before the hide, no time added");
  assert.deepEqual((await posts.doc(deletedByUser).get()).data(), { content: "", isDeleted: true }, "a post its author deleted stays deleted");
  assert.deepEqual((await comment.get()).data(), { content: "reply", isDeleted: false });
  // The earlier decision left no record of its own (no other job holds the
  // document) and its prior state is unknown: it never comes back as visible.
  const earlier = (await posts.doc(hiddenEarlier).get()).data() ?? {};
  assert.equal(earlier.isDeleted, true, "never visible again through this job's restore");
  assert.equal(earlier.content, "earlier");
  assert.equal((await posts.doc(others).get()).get("moderationHidden"), undefined);
  for (const item of (await items.get()).docs) assert.ok(item.get("restoredAt") instanceof Timestamp);
  assert.ok((await db.collection(CONTENT_HIDE_JOB_COLLECTION).doc(jobId).get()).get("contentRestoredAt") instanceof Timestamp);

  // again: nothing to do; a document hidden again meanwhile by another decision is not touched
  await posts.doc(live).update({ isDeleted: true, moderationHidden: true });
  assert.deepEqual(await restoreCommunityContentHiddenByJob(db, jobId), { jobId, complete: true, restored: 0, stillHeldByOtherBasis: 0 });
  assert.equal((await posts.doc(live).get()).get("moderationHidden"), true);
});
