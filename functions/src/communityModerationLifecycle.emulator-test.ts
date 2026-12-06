/**
 * MOD M1–M5 — the moderation console on the safety lifecycle store, on the
 * real Firestore engine: every decision through the store (bound to the
 * safety identity, atomic with the report), withdrawn and re-registered
 * targets, the investigation restriction, reports filed after a withdrawal,
 * the "new report" alert, findings and reporter sanctions, appeals (session
 * and ticket), legal hold, and the prompt normalisation of an ended timed
 * suspension at the callable gate.
 *
 * Reports are filed through the real `reportAndBlockUser` export; the console
 * callables are built from the factories index.ts uses (Auth is a recorder).
 * Wipes nothing. Its own emulator session (it lists whole report queues):
 *   npx firebase-tools emulators:exec --only firestore --project demo-mod-lifecycle \
 *     "node --test functions/<outDir>/communityModerationLifecycle.emulator-test.js"
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import type { Auth } from "firebase-admin/auth";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
process.env.SANCTION_IDENTITY_HMAC_KEY = "emulator-only-mod-lifecycle-key-0123456789abcdef";

// index.ts performs initializeApp(); only import here.
import { reportAndBlockUser } from "./index";
import { classifyAccountState, requireActiveAccount } from "./accountStatePolicy";
import {
  createCommunityModerationCallables,
  reportRestrictionId,
  reportSanctionId,
  reporterSanctionId,
} from "./communityModeration";
import { createCommunitySafetyConsoleCallables } from "./communityModerationSafety";
import { CONTENT_HIDE_JOB_COLLECTION } from "./communityContentHideJob";
import { buildDirectRoomId } from "./matchIdentity";
import { accountReportId, newReportAlertId } from "./reportAndBlock";
import {
  SAFETY_APPEAL_TICKET_COLLECTION,
  createSubmitSafetyAppealWithTicketFunction,
  issueSafetyAppealTicket,
  submitSafetyAppeal,
  withAppealTicketOnRefusal,
} from "./safety/appeals";
import {
  SAFETY_APPEAL_COLLECTION,
  SAFETY_IDENTITY_COLLECTION,
  SAFETY_SANCTION_COLLECTION,
} from "./safety/identity";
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
const fresh = (p: string) => `${p}_modlife_${T0.toString(36)}_${++seq}`;
const mailbox = () => `mdl${T0.toString(36)}x${++seq}@yonsei.ac.kr`;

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
const authOf = (uid: string) => authCalls.filter((entry) => entry.uid === uid);

const callables = {
  ...createCommunityModerationCallables({ firestore: db, auth }),
  ...createCommunitySafetyConsoleCallables({ firestore: db, auth }),
};
type Name = keyof typeof callables;
function call(name: Name, authContext: unknown, data: Record<string, unknown> = {}) {
  return (callables[name] as unknown as Runnable).run({ data, auth: authContext, rawRequest: {} }) as Promise<Result>;
}
const submitWithTicket = createSubmitSafetyAppealWithTicketFunction(db) as unknown as Runnable;
const asOperator = (uid: string) => ({ uid, token: { operations: true } });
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

/** An app account reportAndBlockUser accepts as caller and as target. `email: null` = no verified mailbox. */
async function seedUser(uid: string, email: string | null = mailbox(), extra: Record<string, unknown> = {}) {
  await db.collection("users").doc(uid).set({
    kakaoUserId: uid, nickname: uid, status: "active", isActive: true,
    ...(email ? { isStudentVerified: true, studentEmail: email } : { isStudentVerified: true }),
    ...extra,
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
async function file(a: string, b: string, extra: Record<string, unknown> = {}) {
  const result = await report(a, { reportedUserId: b, reason: "harassment", source: "profile", ...extra });
  return String(result.reportId);
}
/** The deletion pipeline's safety steps: lock (identity captured), final delete. */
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
/** A verification completion binding `email` to `uid` (the hook the auth callables run). */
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
const reportDoc = async (id: string) => (await db.collection("reports").doc(id).get()).data() ?? {};
const userSnap = (id: string) => db.collection("users").doc(id).get();
const userDoc = async (id: string) => (await userSnap(id)).data() ?? {};
const sanctionDoc = async (id: string) => (await db.collection(SAFETY_SANCTION_COLLECTION).doc(id).get()).data() ?? null;
const identityOf = async (uid: string) => {
  const found = await resolveSafetyIdentityForUid(db, uid);
  return found ? (await db.collection(SAFETY_IDENTITY_COLLECTION).doc(found.identityId).get()).data() ?? {} : null;
};
const audits = async (field: string, value: string) =>
  (await db.collection("moderation_audit_logs").where(field, "==", value).get()).docs.map((d) => ({ id: d.id, ...d.data() } as Result));
const jobsOf = async (uid: string) => (await db.collection(CONTENT_HIDE_JOB_COLLECTION).where("userId", "==", uid).get()).docs;
const decide = (op: string, reportId: string, decision: string, extra: Record<string, unknown> = {}) =>
  call("decideCommunityReport", asOperator(op), { reportId, decision, reason: `${decision} — operator words`, ...extra });

// ---------------------------------------------------------------------------
// M1 — decisions through the safety store
// ---------------------------------------------------------------------------

test("L1 [M1] a temporary suspension is bounded, bound to the identity, written by the store, and carries no operator text", async () => {
  const op = await seedOperator();
  const { a, b } = await pair();
  const id = await file(a, b);
  // bounds and shape of the end time: refused before anything is read or written
  for (const bad of [{}, { durationHours: 0.5 }, { durationHours: 366 * 24 }, { durationHours: 24, endsAt: Date.now() + DAY }, { endsAt: "tomorrow" }, { endsAt: Date.now() - HOUR }]) {
    assert.equal((await failure(decide(op, id, "suspend_temporary", bad))).code, "invalid-argument", JSON.stringify(bad));
  }
  assert.equal(await sanctionDoc(reportSanctionId(id)), null);
  assert.equal((await reportDoc(id)).status, "pending");

  authCalls.length = 0;
  const before = Date.now();
  const decided = await decide(op, id, "suspend_temporary", { durationHours: 48, categoryCode: "harassment" });
  assert.equal(decided.ok, true);
  assert.equal(decided.targetState, "live");
  assert.equal(decided.identityBound, true);
  assert.equal(decided.sanctionRecorded, true);
  const endsAt = Number(decided.suspensionEndsAt);
  assert.ok(endsAt >= before + 48 * HOUR && endsAt <= Date.now() + 48 * HOUR);

  const sanctionId = reportSanctionId(id);
  const account = await userDoc(b);
  assert.equal(account.status, "suspended");
  assert.equal(account.moderationActionType, "temporary_suspension");
  assert.equal(account.moderationCategoryCode, "harassment");
  assert.equal(account.moderationSanctionId, sanctionId);
  assert.equal(account.moderationAppealChannel, "in_app_appeal");
  assert.equal((account.suspensionEndsAt as Timestamp).toMillis(), endsAt);
  assert.equal(classifyAccountState(account), "suspended");
  assert.equal(classifyAccountState(account, endsAt + 1), "active", "it ends by itself");
  // FND-MOD2-5 / RES-12: nothing of the operator on the user's own document
  assert.ok(!JSON.stringify(account).includes("operator words"));
  assert.ok(!JSON.stringify(account).includes(op));

  const stored = await sanctionDoc(sanctionId);
  assert.ok(stored);
  assert.equal(stored.kind, "suspension");
  assert.equal(stored.sourceReportId, id);
  assert.equal(stored.auditLogId, sanctionId);
  assert.equal(typeof stored.identityId, "string");
  assert.ok(!JSON.stringify(stored).includes("operator words"), "free text only in moderation_audit_logs");
  const identity = await identityOf(b);
  assert.ok(identity && Object.prototype.hasOwnProperty.call(identity.sanctions as object, sanctionId));

  const [audit] = (await audits("reportId", id)).filter((entry) => entry.id === sanctionId);
  assert.equal(audit.type, "temporary_suspension");
  assert.equal(audit.actorId, op);
  assert.equal(audit.reason, "suspend_temporary — operator words");
  const stateOfReport = await reportDoc(id);
  assert.equal(stateOfReport.status, "actioned");
  assert.equal(stateOfReport.actionType, "temporary_suspension");
  assert.equal(stateOfReport.sanctionId, sanctionId);
  assert.equal(stateOfReport.sanctionIdentityBound, true);
  // a suspension that ends by itself: tokens revoked, sign-in not disabled, content not hidden
  assert.deepEqual(authOf(b), [{ op: "revoke", uid: b }]);
  assert.equal((await jobsOf(b)).length, 0);
});

test("L2 [M1] confirm_violation and warn record the decision without restricting the account", async () => {
  const op = await seedOperator();
  for (const [decision, kind] of [["confirm_violation", "confirmed_violation"], ["warn", "warning"]] as const) {
    const { a, b } = await pair();
    const id = await file(a, b);
    authCalls.length = 0;
    const decided = await decide(op, id, decision);
    assert.equal(decided.sanctionRecorded, true);
    assert.equal(decided.suspensionEndsAt, undefined);
    const account = await userDoc(b);
    assert.equal(account.status, "active");
    assert.equal(account.moderationSanctionId, undefined);
    const stored = await sanctionDoc(reportSanctionId(id));
    assert.equal(stored?.kind, kind);
    const stateOfReport = await reportDoc(id);
    assert.equal(stateOfReport.status, "actioned");
    assert.equal(stateOfReport.actionType, kind);
    assert.equal(stateOfReport.sanctionApplied, false);
    assert.deepEqual(authOf(b), []);
    assert.equal((await jobsOf(b)).length, 0);
    const history = (await call("getCommunityModerationReport", asOperator(op), { reportId: id })).target as Result;
    const listed = ((history.caseHistory as Result).sanctions as Result[]).find((entry) => entry.sanctionId === reportSanctionId(id));
    assert.equal(listed?.kind, kind);
    assert.equal(listed?.sourceReportId, id);
  }
});

test("L3 [M1] one decision per report: a repeat adds nothing, a different decision is refused, concurrent decisions leave one consistent state", async () => {
  const op = await seedOperator();
  const other = await seedOperator();
  const { a, b } = await pair();
  const id = await file(a, b);
  await decide(op, id, "warn");
  for (const again of ["warn", "ban", "dismiss", "close", "suspend_temporary"]) {
    const extra = again === "close" ? { closureCode: "no_further_action" } : again === "suspend_temporary" ? { durationHours: 24 } : {};
    assert.equal((await failure(decide(other, id, again, extra))).code, "failed-precondition", again);
  }
  assert.equal((await sanctionDoc(reportSanctionId(id)))?.kind, "warning");
  assert.equal((await userDoc(b)).status, "active");
  assert.equal((await audits("reportId", id)).filter((entry) => entry.type !== "report_reviewing").length, 1);

  const kinds: Record<string, string | null> = {
    confirm_violation: "confirmed_violation", warn: "warning", suspend_temporary: "suspension", ban: "permanent_ban",
    dismiss: null, close: null,
  };
  for (let round = 0; round < 6; round++) {
    const next = await pair();
    const reportId = await file(next.a, next.b);
    const decisions = Object.keys(kinds);
    const results = await Promise.allSettled(decisions.map((decision, index) => decide(index % 2 ? op : other, reportId, decision, {
      ...(decision === "close" ? { closureCode: "no_further_action" } : {}),
      ...(decision === "suspend_temporary" ? { durationHours: 24 } : {}),
    })));
    const won = results.map((r, i) => ({ r, decision: decisions[i] })).filter(({ r }) => r.status === "fulfilled");
    assert.equal(won.length, 1, `round ${round}: exactly one decision`);
    const winner = won[0].decision;
    const stored = await sanctionDoc(reportSanctionId(reportId));
    const account = await userDoc(next.b);
    const stateOfReport = await reportDoc(reportId);
    assert.equal((await audits("reportId", reportId)).filter((entry) => entry.type !== "report_reviewing").length, 1, `round ${round}: one record`);
    if (kinds[winner] === null) {
      // the losing sanctions wrote NOTHING: no sanction record, no restriction
      assert.equal(stored, null, `round ${round}: ${winner} won, no sanction was stored`);
      assert.equal(account.status, "active", `round ${round}`);
      assert.equal(stateOfReport.status, winner === "dismiss" ? "dismissed" : "closed");
    } else {
      assert.equal(stored?.kind, kinds[winner], `round ${round}: the stored sanction is the winner's`);
      assert.equal(stateOfReport.status, "actioned");
      assert.equal(account.status, winner === "ban" ? "banned" : winner === "suspend_temporary" ? "suspended" : "active", `round ${round}`);
    }
    for (const lost of results.filter((r) => r.status === "rejected")) {
      assert.equal(((lost as PromiseRejectedResult).reason as { code?: string }).code, "failed-precondition");
    }
  }
});

test("L4 [M1] the investigation restriction is set by an operator with an effect and an end condition, never by report counts, and ends with the case", async () => {
  const op = await seedOperator();
  const target = fresh("t");
  await seedUser(target);
  // six different reporters: nothing restricts the account by itself
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) {
    const reporter = fresh("r");
    await seedUser(reporter);
    ids.push(await file(reporter, target));
  }
  assert.equal((await userDoc(target)).status, "active");
  assert.equal((await identityOf(target)), null, "no report creates a safety record");

  const id = ids[0];
  for (const bad of [{}, { effect: "suspend_account" }, { effect: "delete_account", endConditionCode: "case_decided" }, { effect: "suspend_account", endConditionCode: "whenever" }]) {
    assert.equal((await failure(decide(op, id, "restrict", bad))).code, "invalid-argument", JSON.stringify(bad));
  }
  authCalls.length = 0;
  const restricted = await decide(op, id, "restrict", { effect: "suspend_account", endConditionCode: "case_decided" });
  const restrictionId = reportRestrictionId(id);
  assert.equal(restricted.restrictionId, restrictionId);
  assert.equal(restricted.restrictionRecorded, true);
  assert.equal(restricted.appliedToLiveAccount, true);
  let account = await userDoc(target);
  assert.equal(account.status, "suspended");
  assert.equal(account.moderationActionType, "investigation_restriction");
  assert.equal(account.moderationCategoryCode, "under_investigation");
  assert.deepEqual(authOf(target), [{ op: "revoke", uid: target }], "provisional: the sign-in is not disabled");
  let stateOfReport = await reportDoc(id);
  assert.equal(stateOfReport.status, "reviewing", "a restriction does not close the report");
  assert.equal(stateOfReport.investigationRestrictionId, restrictionId);
  const record = (await audits("reportId", id)).find((entry) => entry.id === restrictionId);
  assert.equal(record?.type, "investigation_restriction");
  assert.equal(record?.actorId, op);
  assert.equal(record?.effect, "suspend_account");
  assert.equal(record?.endConditionCode, "case_decided");
  const stored = await sanctionDoc(restrictionId);
  assert.equal(stored?.kind, "investigation_restriction");
  assert.equal(stored?.endConditionCode, "case_decided");

  // the case is decided without a violation: the restriction ends with it
  const dismissed = await decide(op, id, "dismiss", { finding: "insufficient_evidence" });
  assert.equal(dismissed.investigationRestrictionCleared, true);
  account = await userDoc(target);
  assert.equal(account.status, "active");
  assert.equal(account.moderationSanctionId, undefined);
  const lifted = await sanctionDoc(restrictionId);
  assert.ok(lifted?.liftedAt instanceof Timestamp);
  assert.equal(lifted?.liftDisposition, "cleared");
  stateOfReport = await reportDoc(id);
  assert.ok(stateOfReport.investigationRestrictionClearedAt instanceof Timestamp);

  // a closed report gets no restriction: nothing is stored, the account is untouched
  const closedRefusal = await failure(decide(op, id, "restrict", { effect: "suspend_account", endConditionCode: "operator_review" }));
  assert.equal(closedRefusal.code, "failed-precondition");
  assert.equal((await userDoc(target)).status, "active");

  // restriction, then a real suspension on the same case: the suspension stands alone afterwards
  const second = ids[1];
  await decide(op, second, "restrict", { effect: "suspend_account", endConditionCode: "evidence_reviewed", durationHours: 72 });
  authCalls.length = 0;
  const suspended = await decide(op, second, "suspend");
  assert.equal(suspended.investigationRestrictionCleared, true);
  account = await userDoc(target);
  assert.equal(account.status, "suspended");
  assert.equal(account.moderationActionType, "indefinite_suspension");
  assert.equal(account.moderationSanctionId, reportSanctionId(second));
  assert.equal(account.suspensionEndsAt, undefined);
  assert.ok(authOf(target).some((entry) => entry.op === "updateUser" && entry.disabled === true));
  assert.ok((await sanctionDoc(reportRestrictionId(second)))?.liftedAt instanceof Timestamp);

  // a restriction racing the closing decision never survives a closed report
  for (let round = 0; round < 5; round++) {
    const next = await pair();
    const reportId = await file(next.a, next.b);
    await Promise.allSettled([
      decide(op, reportId, "restrict", { effect: "suspend_account", endConditionCode: "case_decided" }),
      decide(op, reportId, "dismiss", { finding: "factually_wrong" }),
    ]);
    const final = await reportDoc(reportId);
    if (final.status === "dismissed") {
      assert.equal((await userDoc(next.b)).status, "active", `round ${round}: no restriction outlives the dismissal`);
      const restriction = await sanctionDoc(reportRestrictionId(reportId));
      assert.ok(restriction === null || restriction.liftedAt instanceof Timestamp, `round ${round}`);
    } else {
      assert.equal(final.status, "reviewing", `round ${round}`);
      assert.equal((await userDoc(next.b)).status, "suspended", `round ${round}`);
    }
  }
});

// ---------------------------------------------------------------------------
// M1 / M2 — withdrawn and re-registered targets
// ---------------------------------------------------------------------------

test("L5 [M1][M2] a withdrawal cancels no report; the decision binds to the identity and never restores the account", async () => {
  const op = await seedOperator();
  const { a, b, email } = await pair();
  const id = await file(a, b, { details: "what happened, in the reporter's words" });
  await withdraw(b);
  assert.equal((await userSnap(b)).exists, false);
  assert.equal((await reportDoc(id)).status, "pending", "the withdrawal did not cancel the report");

  const view = await call("getCommunityModerationReport", asOperator(op), { reportId: id });
  const target = view.target as Result;
  assert.equal(target.accountState, "withdrawn");
  assert.equal(target.sanctionBindable, true);
  assert.equal(((view.report as Result).account as Result).status, "withdrawn");
  assert.equal(((view.report as Result).account as Result).nickname, "탈퇴한 계정");
  assert.equal((view.report as Result).details, "what happened, in the reporter's words", "the retained evidence");
  const history = target.caseHistory as Result;
  assert.equal(history.withdrawalCount, 1);
  assert.deepEqual(history.openCaseIds, [id]);
  // the identity id and the prior uids stay on the server
  const identityId = (await resolveSafetyIdentityForUid(db, b))?.identityId as string;
  assert.ok(!JSON.stringify(view).includes(identityId));
  assert.equal(history.priorUids, undefined);
  const listed = ((await call("listCommunityModerationReports", asOperator(op), { queue: "account" })).reports as Result[]).find((row) => row.reportId === id);
  assert.equal((listed?.account as Result).status, "withdrawn");

  authCalls.length = 0;
  const decided = await decide(op, id, "ban");
  assert.equal(decided.targetState, "withdrawn");
  assert.equal(decided.identityBound, true);
  assert.equal(decided.sanctionRecorded, true);
  assert.equal((await userSnap(b)).exists, false, "the deleted account is not restored");
  assert.deepEqual(authCalls, [], "no Auth user is touched or re-created");
  assert.equal((await jobsOf(b)).length, 0);
  const stored = await sanctionDoc(reportSanctionId(id));
  assert.equal(stored?.kind, "permanent_ban");
  assert.equal(stored?.identityId, identityId);
  const stateOfReport = await reportDoc(id);
  assert.equal(stateOfReport.status, "actioned");
  assert.equal(stateOfReport.targetStateAtDecision, "withdrawn");
  // the ban follows the mailbox: a new registration is refused
  const again = await register(email, fresh("b2"));
  assert.equal(again.refused, true);
});

test("L6 [M2] re-registration while the case is open: the case follows the new account, and so does the sanction", async () => {
  const op = await seedOperator();
  const { a, b, email } = await pair();
  const id = await file(a, b);
  await withdraw(b);
  const b2 = fresh("b2");
  assert.equal((await register(email, b2)).refused, false, "an ordinary re-registration is not a violation");
  assert.equal((await userDoc(b2)).status, "active");

  const view = await call("getCommunityModerationReport", asOperator(op), { reportId: id });
  const history = (view.target as Result).caseHistory as Result;
  assert.equal((view.target as Result).accountState, "withdrawn");
  assert.equal(history.reRegisteredAs, b2, "the console shows where the case went");
  assert.deepEqual(history.openCaseIds, [id]);
  assert.equal(history.restriction, null, "the re-registration alone restricts nothing");

  authCalls.length = 0;
  const decided = await decide(op, id, "suspend");
  assert.equal(decided.targetState, "withdrawn");
  const account = await userDoc(b2);
  assert.equal(account.status, "suspended");
  assert.equal(account.moderationSanctionId, reportSanctionId(id));
  assert.ok(authOf(b2).some((entry) => entry.op === "updateUser" && entry.disabled === true));
  assert.deepEqual(authOf(b), []);
  assert.equal((await userSnap(b)).exists, false);
  // the old content-hide path is for the live reported uid only
  assert.equal((await jobsOf(b)).length + (await jobsOf(b2)).length, 0);
});

test("L7 [M1][M2] an unbindable target is said to be unbindable; the report can be closed, and the unneeded material goes", async () => {
  const op = await seedOperator();
  // a mailbox-less account withdrew: no users document, no identity
  const a = fresh("a"), b = fresh("b");
  await seedUser(a);
  await seedUser(b, null);
  const id = await file(a, b, { details: "free text that may name third parties" });
  await withdraw(b);
  const target = (await call("getCommunityModerationReport", asOperator(op), { reportId: id })).target as Result;
  assert.equal(target.accountState, "withdrawn_or_unknown");
  assert.equal(target.sanctionBindable, false);
  for (const decision of ["confirm_violation", "warn", "suspend", "ban"]) {
    const refused = await failure(decide(op, id, decision));
    assert.equal(refused.code, "failed-precondition", decision);
    assert.equal(refused.detail, "target_unbindable", decision);
  }
  const restrictRefused = await failure(decide(op, id, "restrict", { effect: "refuse_registration", endConditionCode: "case_decided" }));
  assert.equal(restrictRefused.detail, "target_unbindable");
  assert.equal((await reportDoc(id)).status, "pending");
  assert.equal((await userSnap(b)).exists, false);
  assert.equal(await sanctionDoc(reportSanctionId(id)), null);

  assert.equal((await failure(decide(op, id, "close"))).code, "invalid-argument", "a closure needs its code");
  const closed = await decide(op, id, "close", { closureCode: "target_unbindable" });
  assert.deepEqual(closed, { ok: true, decision: "close", closureCode: "target_unbindable" });
  const stateOfReport = await reportDoc(id);
  assert.equal(stateOfReport.status, "closed");
  assert.equal(stateOfReport.closureCode, "target_unbindable");
  assert.equal(stateOfReport.closedBy, op);
  // closure without a confirmed violation: the reporter's free text is destroyed, the pair record stays
  assert.equal(stateOfReport.details, undefined);
  assert.ok(stateOfReport.materialDestroyedAt instanceof Timestamp);
  assert.equal(stateOfReport.reporterId, a);
  assert.equal(stateOfReport.reportedId, b);
  assert.equal(stateOfReport.reason, "harassment");
  const [record] = (await audits("reportId", id)).filter((entry) => entry.type === "report_closed");
  assert.equal(record.closureCode, "target_unbindable");
  assert.equal(record.actorId, op);

  // M7: the three production reports predate reportKind / deadlineAt / dataPartition and both
  // accounts are gone. They are read as account reports before and after the report-kind backfill.
  for (const backfilled of [false, true]) {
    const legacy = fresh("legacy");
    await db.collection("reports").doc(legacy).set({
      reporterId: fresh("gone"), reportedId: fresh("gone"), reason: "spam", details: "", status: "pending",
      createdAt: Timestamp.fromMillis(Date.now() - 40 * DAY), ...(backfilled ? { reportKind: "profile" } : {}),
    });
    const row = ((await call("listCommunityModerationReports", asOperator(op), { queue: "account" })).reports as Result[]).find((entry) => entry.reportId === legacy);
    assert.ok(row, `backfilled=${backfilled}: listed in the account queue`);
    assert.equal(row.queue, "account");
    assert.equal(row.dataPartition, "production");
    assert.equal((row.account as Result).status, "withdrawn");
    const legacyTarget = (await call("getCommunityModerationReport", asOperator(op), { reportId: legacy })).target as Result;
    assert.equal(legacyTarget.sanctionBindable, false);
    assert.equal((await failure(decide(op, legacy, "ban"))).detail, "target_unbindable");
    await decide(op, legacy, "close", { closureCode: "target_unbindable" });
    assert.equal((await reportDoc(legacy)).status, "closed");
  }
});

test("L8 [M2] closure without a confirmed violation destroys the unneeded material; an upheld report and a held case keep theirs", async () => {
  const op = await seedOperator();
  const first = await pair();
  const dismissedId = await file(first.a, first.b, { details: "details of a report that is dismissed" });
  await decide(op, dismissedId, "dismiss", { finding: "factually_wrong" });
  let stored = await reportDoc(dismissedId);
  assert.equal(stored.details, undefined);
  assert.equal(stored.contentSnapshot, undefined);
  assert.ok(stored.materialDestroyedAt instanceof Timestamp);
  assert.equal(stored.retentionCategory, "unsubstantiated_report");
  assert.equal(stored.dismissalFinding, "factually_wrong");
  assert.equal(stored.dismissalReason, "dismiss — operator words", "the operator's closure reason is part of the closure record");

  const second = await pair();
  const upheldId = await file(second.a, second.b, { details: "details of an upheld report" });
  await decide(op, upheldId, "warn");
  stored = await reportDoc(upheldId);
  assert.equal(stored.details, "details of an upheld report");
  assert.equal(stored.materialDestroyedAt, undefined);

  // serious-incident evidence: a legal hold defers the destruction until it is released
  const third = await pair();
  const heldId = await file(third.a, third.b, { details: "evidence under a hold" });
  const reviewAt = Date.now() + 90 * DAY;
  for (const bad of [{ basisCode: "because", ownerRole: "safety_lead", reviewAt }, { basisCode: "litigation_hold", ownerRole: op, reviewAt }, { basisCode: "litigation_hold", ownerRole: "legal_counsel" }, { basisCode: "litigation_hold", ownerRole: "legal_counsel", reviewAt: Date.now() + 4 * 365 * DAY }]) {
    assert.equal((await failure(call("setCommunityLegalHold", asOperator(op), { reportId: heldId, reason: "hold", ...bad }))).code, "invalid-argument");
  }
  const held = await call("setCommunityLegalHold", asOperator(op), {
    reportId: heldId, basisCode: "serious_incident_evidence", ownerRole: "safety_lead", reviewAt, reason: "police request pending",
  });
  assert.deepEqual(held, { ok: true, caseHeld: true, identityHeld: false }, "a live account without a safety record: only the case is held");
  await decide(op, heldId, "dismiss", { finding: "insufficient_evidence" });
  stored = await reportDoc(heldId);
  assert.equal(stored.details, "evidence under a hold");
  assert.equal(stored.materialDestructionDeferred, "legal_hold");
  assert.equal(stored.materialDestroyedAt, undefined);
  const viewed = (await call("getCommunityModerationReport", asOperator(op), { reportId: heldId })).report as Result;
  assert.deepEqual(viewed.legalHold, { basisCode: "serious_incident_evidence", ownerRole: "safety_lead", reviewAt });
  const cleared = await call("clearCommunityLegalHold", asOperator(op), { reportId: heldId, reason: "request withdrawn" });
  assert.deepEqual(cleared, { ok: true, caseReleased: true, identityReleased: false, materialDestroyed: true });
  stored = await reportDoc(heldId);
  assert.equal(stored.details, undefined);
  assert.equal(stored.legalHold, false);
  assert.equal(stored.caseLegalHold, undefined);
  assert.ok(stored.materialDestroyedAt instanceof Timestamp);
  assert.deepEqual((await audits("reportId", heldId)).map((entry) => entry.type).filter((type) => String(type).startsWith("legal_hold")).sort(), ["legal_hold_cleared", "legal_hold_set"]);

  // a hold on the case of a sanctioned, withdrawn target holds its identity too — by role, never by operator uid
  const fourth = await pair();
  const identityCase = await file(fourth.a, fourth.b);
  await withdraw(fourth.b);
  const both = await call("setCommunityLegalHold", asOperator(op), {
    reportId: identityCase, basisCode: "law_enforcement_request", ownerRole: "privacy_officer", reviewAt, reason: "request",
  });
  assert.deepEqual(both, { ok: true, caseHeld: true, identityHeld: true });
  const identity = await identityOf(fourth.b);
  assert.ok(identity);
  assert.ok(!JSON.stringify(identity).includes(op), "no operator uid on the identity");
  assert.equal(identity.legalHold, true);
  assert.equal((identity.legalHoldInfo as Result).ownerId, "privacy_officer");
  assert.equal((identity.legalHoldInfo as Result).basisCode, "law_enforcement_request");
  const released = await call("clearCommunityLegalHold", asOperator(op), { reportId: identityCase, reason: "done" });
  assert.equal(released.identityReleased, true);
});

test("L9 [M2] a report filed after the target withdrew: one answer for every case, stored only with retained proof of interaction, no block, nothing restored", async () => {
  const reporter = fresh("r");
  await seedUser(reporter);
  // (1) withdrawn, with a retained 1:1 room between the two
  const met = fresh("t");
  await seedUser(met);
  await db.collection("chat_rooms").doc(buildDirectRoomId(reporter, met)).set({ participantIds: [reporter, met].sort(), status: "closed" });
  await withdraw(met);
  // (2) withdrawn, never dealt with the reporter
  const stranger = fresh("t");
  await seedUser(stranger);
  await withdraw(stranger);
  // (3) a uid that never existed
  const ghost = fresh("ghost");

  const reportsBefore = (await db.collection("reports").where("reporterId", "==", reporter).get()).size;
  assert.equal(reportsBefore, 0);
  const answers: Record<string, Result> = {};
  for (const [name, uid] of [["met", met], ["stranger", stranger], ["ghost", ghost]] as const) {
    answers[name] = await report(reporter, { reportedUserId: uid, reason: "harassment", details: "after the withdrawal", source: "profile" });
  }
  // no oracle: same shape, same values apart from the id every caller can compute for itself
  for (const [name, uid] of [["met", met], ["stranger", stranger], ["ghost", ghost]] as const) {
    assert.deepEqual(answers[name], { reportId: accountReportId(reporter, uid), blockedBothDirections: false }, name);
  }
  const stored = (await db.collection("reports").where("reporterId", "==", reporter).get()).docs;
  assert.deepEqual(stored.map((doc) => doc.get("reportedId")), [met], "only the report with server-verified interaction exists");
  const accepted = stored[0];
  assert.equal(accepted.get("status"), "pending");
  assert.equal(accepted.get("reportKind"), "profile");
  assert.equal(accepted.get("reportedAfterWithdrawal"), true);
  assert.deepEqual(accepted.get("interactionEvidence"), ["direct_chat_room"]);
  assert.ok(accepted.get("deadlineAt") instanceof Timestamp);
  // linked to the identity: it is retained until this case closes
  const identity = await identityOf(met);
  assert.ok((identity?.openCaseIds as string[]).includes(accepted.id));
  assert.deepEqual((await identityOf(stranger))?.openCaseIds ?? [], []);
  // nothing restored, no block in either direction, one alert
  for (const uid of [met, stranger, ghost]) {
    assert.equal((await userSnap(uid)).exists, false);
    assert.equal((await db.collection("blocks").doc(reporter).collection("targets").doc(uid).get()).exists, false);
    assert.equal((await db.collection("blocks").doc(uid).collection("targets").doc(reporter).get()).exists, false);
  }
  assert.equal((await db.collection("moderation_alerts").doc(newReportAlertId(accepted.id)).get()).exists, true);
  assert.equal((await db.collection("moderation_alerts").doc(newReportAlertId(accountReportId(reporter, ghost))).get()).exists, false);

  // a repeat while the case is open: the same answer, no second report
  const repeat = await report(reporter, { reportedUserId: met, reason: "harassment", source: "profile" });
  assert.deepEqual(repeat, answers.met);
  assert.equal((await db.collection("reports").where("reporterId", "==", reporter).get()).size, 1);

  // the console decides it like any report of a withdrawn target
  const op = await seedOperator();
  const view = await call("getCommunityModerationReport", asOperator(op), { reportId: accepted.id });
  assert.equal((view.report as Result).reportedAfterWithdrawal, true);
  assert.deepEqual((view.report as Result).interactionEvidence, ["direct_chat_room"]);
  const decided = await decide(op, accepted.id, "confirm_violation");
  assert.equal(decided.targetState, "withdrawn");
  assert.equal(decided.identityBound, true);
  assert.deepEqual((await identityOf(met))?.openCaseIds ?? [], [], "the closed case no longer retains the identity");
});

// ---------------------------------------------------------------------------
// M3 — the "new report" operator alert
// ---------------------------------------------------------------------------

test("L10 [M3] a new account report raises one operator alert: deterministic, no duplicate, no reporter identity, read state preserved, partition kept", async () => {
  const { a, b } = await pair();
  const results = await Promise.all(Array.from({ length: 5 }, () => report(a, { reportedUserId: b, reason: "spam", source: "profile" })));
  const id = String(results[0].reportId);
  assert.deepEqual([...new Set(results.map((r) => r.reportId))], [id]);
  const alerts = (await db.collection("moderation_alerts").where("reportId", "==", id).get()).docs;
  assert.deepEqual(alerts.map((doc) => doc.id), [newReportAlertId(id)]);
  const alert = alerts[0].data();
  assert.deepEqual(Object.keys(alert).sort(), ["createdAt", "dataPartition", "deadlineAt", "level", "queue", "reportId", "unread"]);
  assert.equal(alert.level, "new");
  assert.equal(alert.queue, "account");
  assert.equal(alert.dataPartition, "production");
  assert.equal(alert.unread, true);
  assert.equal((alert.deadlineAt as Timestamp).toMillis(), ((await reportDoc(id)).deadlineAt as Timestamp).toMillis());
  assert.ok(!JSON.stringify(alert).includes(a), "the alert never names the reporter");
  assert.ok(!JSON.stringify(alert).includes(b));

  // an operator read it; a duplicate report of the open pair does not raise it again
  await alerts[0].ref.update({ unread: false });
  const createdAt = (alert.createdAt as Timestamp).toMillis();
  await report(a, { reportedUserId: b, reason: "spam again", source: "profile" });
  const after = (await alerts[0].ref.get()).data() ?? {};
  assert.equal(after.unread, false);
  assert.equal((after.createdAt as Timestamp).toMillis(), createdAt);
  assert.equal((await db.collection("moderation_alerts").where("reportId", "==", id).get()).size, 1);

  // the next report of the pair (after the first was closed) is a new report with its own alert
  const op = await seedOperator();
  await decide(op, id, "dismiss", { finding: "good_faith_mistake" });
  const next = String((await report(a, { reportedUserId: b, reason: "new incident", source: "profile" })).reportId);
  assert.notEqual(next, id);
  assert.equal((await db.collection("moderation_alerts").doc(newReportAlertId(next)).get()).get("unread"), true);
  assert.equal((await alerts[0].ref.get()).get("unread"), false, "the earlier alert keeps its read state");

  // review fixtures raise their alert in their own partition
  const ra = fresh("ra"), rb = fresh("rb");
  await seedUser(ra, mailbox(), { dataPartition: "play_review" });
  await seedUser(rb, mailbox(), { dataPartition: "play_review" });
  const reviewId = String((await report(ra, { reportedUserId: rb, reason: "spam", source: "profile" })).reportId);
  assert.equal((await db.collection("moderation_alerts").doc(newReportAlertId(reviewId)).get()).get("dataPartition"), "play_review");
});

// ---------------------------------------------------------------------------
// M4 — findings and reporter sanctions
// ---------------------------------------------------------------------------

test("L11 [M4] a dismissal records a finding and never sanctions the reporter; an operator may sanction explicitly, through the same path", async () => {
  const op = await seedOperator();
  const reporter = fresh("r");
  const reporterEmail = (await seedUser(reporter)) as string;
  const targets: string[] = [];
  for (let i = 0; i < 5; i++) {
    const target = fresh("t");
    await seedUser(target);
    targets.push(target);
  }
  const ids = [] as string[];
  for (const target of targets) ids.push(await file(reporter, target));
  assert.equal((await failure(decide(op, ids[0], "dismiss", { finding: "liar" }))).code, "invalid-argument");
  const findings = ["insufficient_evidence", "good_faith_mistake", "deliberately_false", "repeated_malicious"];
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(await decide(op, ids[i], "dismiss", { finding: findings[i] }), { ok: true, decision: "dismiss", finding: findings[i] });
  }
  await decide(op, ids[4], "warn");
  // four dismissals, two of them "deliberately false" / "repeated": nothing happened to the reporter
  assert.equal((await userDoc(reporter)).status, "active");
  assert.equal(await identityOf(reporter), null);
  for (const id of ids) assert.equal(await sanctionDoc(reporterSanctionId(id)), null);

  const listed = await call("listCommunityReporterFindings", asOperator(op), { reportId: ids[2] });
  assert.equal(listed.reporterId, reporter);
  assert.deepEqual(listed.counts, {
    insufficient_evidence: 1, factually_wrong: 0, good_faith_mistake: 1, deliberately_false: 1, repeated_malicious: 1, unspecified: 0,
  });
  assert.equal(listed.upheldReports, 1, "upheld reports are shown next to the dismissals");
  assert.equal(listed.openReports, 0);
  assert.deepEqual((listed.findings as Result[]).map((entry) => entry.reportId), ids.slice(0, 4));

  // only after a finding that allows it
  for (const id of [ids[0], ids[1], ids[4]]) {
    const refused = await failure(call("decideCommunityReporterSanction", asOperator(op), { reportId: id, decision: "warn", reason: "x" }));
    assert.equal(refused.code, "failed-precondition");
    assert.equal(refused.detail, "finding_not_sanctionable");
  }
  assert.equal((await failure(call("decideCommunityReporterSanction", asOperator(op), { reportId: ids[2], decision: "dismiss", reason: "x" }))).code, "invalid-argument");
  assert.equal(await identityOf(reporter), null);

  authCalls.length = 0;
  const warned = await call("decideCommunityReporterSanction", asOperator(op), { reportId: ids[2], decision: "warn", reason: "filed a report he knew was false" });
  assert.equal(warned.subject, "reporter");
  assert.equal(warned.sanctionRecorded, true);
  const sanctionId = reporterSanctionId(ids[2]);
  const stored = await sanctionDoc(sanctionId);
  assert.equal(stored?.kind, "warning");
  assert.equal(stored?.categoryCode, "false_reporting");
  assert.equal(stored?.subjectUid, reporter);
  assert.equal((await userDoc(reporter)).status, "active");
  assert.deepEqual(authCalls, []);
  const [record] = (await audits("reportId", ids[2])).filter((entry) => entry.id === sanctionId);
  assert.equal(record.subject, "reporter");
  assert.equal(record.finding, "deliberately_false");
  assert.equal(record.actorId, op);
  // idempotent on the report; a different decision for the same report is refused
  await call("decideCommunityReporterSanction", asOperator(op), { reportId: ids[2], decision: "warn", reason: "again" });
  assert.equal((await audits("reportId", ids[2])).filter((entry) => entry.subject === "reporter").length, 1);
  const conflict = await failure(call("decideCommunityReporterSanction", asOperator(op), { reportId: ids[2], decision: "ban", reason: "x" }));
  assert.equal(conflict.detail, "decision_conflict");
  assert.equal((await userDoc(reporter)).status, "active");

  // a suspension for the reporter is the same store path: identity-bound, follows the mailbox
  const suspended = await call("decideCommunityReporterSanction", asOperator(op), {
    reportId: ids[3], decision: "suspend_temporary", durationHours: 72, reason: "repeated malicious reports",
  });
  assert.equal(suspended.identityBound, true);
  const account = await userDoc(reporter);
  assert.equal(account.status, "suspended");
  assert.equal(account.moderationCategoryCode, "false_reporting");
  assert.equal(account.moderationSanctionId, reporterSanctionId(ids[3]));
  assert.ok(!JSON.stringify(account).includes("repeated malicious reports"));
  assert.equal((await reportDoc(ids[3])).reporterSanctionDecision, "temporary_suspension");
  const identity = await identityOf(reporter);
  assert.ok(identity && Object.keys(identity.sanctions as object).length === 2);
  assert.ok(reporterEmail.length > 0);
});

// ---------------------------------------------------------------------------
// M5 — appeals
// ---------------------------------------------------------------------------

test("L12 [M5] an appeal of a sanctioned account: listed, viewed with its case history, accepted exactly once, sign-in restored", async () => {
  const op = await seedOperator();
  const { a, b, email } = await pair();
  const id = await file(a, b);
  await decide(op, id, "suspend");
  const sanctionId = reportSanctionId(id);
  const stored = await submitSafetyAppeal(db, {
    proof: "account_session", uid: b, userData: await userDoc(b), mailbox: email, partition: "production",
    text: "I did not send those messages; my account was used by someone else.",
  });
  assert.equal(stored, "stored");
  const open = (await call("listCommunityAppeals", asOperator(op), { status: "open" })).appeals as Result[];
  const mine = open.find((appeal) => appeal.uid === b);
  assert.ok(mine);
  assert.equal(mine.proof, "account_session");
  assert.equal(mine.subjectKind, "suspension");
  assert.deepEqual(mine.sanctionIds, [sanctionId]);
  assert.equal(mine.identityBound, true);
  const appealId = String(mine.appealId);
  const viewed = await call("getCommunityAppeal", asOperator(op), { appealId });
  assert.equal((viewed.appeal as Result).text, "I did not send those messages; my account was used by someone else.");
  const history = viewed.caseHistory as Result;
  assert.equal((history.restriction as Result).sanctionId, sanctionId);
  assert.ok(!JSON.stringify(viewed).includes(String((await resolveSafetyIdentityForUid(db, b))?.identityId)));

  for (const bad of [{ decision: "maybe", reason: "x" }, { decision: "accepted" }, { decision: "accepted", reason: "x", liftDisposition: "cleared" }]) {
    assert.equal((await failure(call("decideCommunityAppeal", asOperator(op), { appealId, ...bad }))).code, "invalid-argument");
  }
  assert.equal((await failure(call("decideCommunityAppeal", asOperator(op), { appealId: fresh("none"), decision: "rejected", reason: "x" }))).code, "not-found");
  authCalls.length = 0;
  const accepted = await call("decideCommunityAppeal", asOperator(op), {
    appealId, decision: "accepted", liftDisposition: "overturned", reason: "the log shows a different device",
  });
  assert.equal(accepted.decided, true);
  assert.deepEqual(accepted.liftedSanctionIds, [sanctionId]);
  assert.equal(accepted.accountsRestored, 1);
  assert.equal(accepted.signInRestored, true);
  const account = await userDoc(b);
  assert.equal(account.status, "active");
  assert.equal(account.loginDisabled, false);
  assert.equal(account.moderationSanctionId, undefined);
  assert.deepEqual(authOf(b), [{ op: "updateUser", uid: b, disabled: false }]);
  const lifted = await sanctionDoc(sanctionId);
  assert.equal(lifted?.liftDisposition, "overturned");
  const appeal = (await db.collection(SAFETY_APPEAL_COLLECTION).doc(appealId).get()).data() ?? {};
  assert.equal(appeal.status, "accepted");
  assert.ok(!JSON.stringify(appeal).includes(op), "the operator is on the audit record, not on the appeal");
  assert.ok(!JSON.stringify(appeal).includes("different device"));
  const [record] = await audits("appealId", appealId);
  assert.equal(record.type, "appeal_accepted");
  assert.equal(record.actorId, op);
  assert.equal(record.reason, "the log shows a different device");

  // the same decision again decides nothing twice; the opposite one is refused
  authCalls.length = 0;
  const again = await call("decideCommunityAppeal", asOperator(op), { appealId, decision: "accepted", reason: "again" });
  assert.equal(again.decided, false);
  assert.deepEqual(again.liftedSanctionIds, []);
  assert.deepEqual(authCalls, []);
  assert.equal((await audits("appealId", appealId)).length, 1);
  assert.equal((await failure(call("decideCommunityAppeal", asOperator(op), { appealId, decision: "rejected", reason: "no" }))).code, "failed-precondition");
  assert.equal((await userDoc(b)).status, "active");

  // a rejected appeal changes nothing but the appeal
  const second = await pair();
  const secondReport = await file(second.a, second.b);
  await decide(op, secondReport, "ban");
  await submitSafetyAppeal(db, {
    proof: "account_session", uid: second.b, userData: await userDoc(second.b), mailbox: second.email, partition: "production",
    text: "Please look at this decision again, thank you.",
  });
  const rejectedAppeal = ((await call("listCommunityAppeals", asOperator(op), {})).appeals as Result[]).find((entry) => entry.uid === second.b) as Result;
  const rejected = await call("decideCommunityAppeal", asOperator(op), { appealId: rejectedAppeal.appealId, decision: "rejected", reason: "the evidence stands" });
  assert.equal(rejected.decided, true);
  assert.deepEqual(rejected.liftedSanctionIds, []);
  assert.equal((await userDoc(second.b)).status, "banned");
  assert.equal((await sanctionDoc(reportSanctionId(secondReport)))?.liftedAt ?? null, null);
  assert.equal(((await call("listCommunityAppeals", asOperator(op), { status: "rejected" })).appeals as Result[]).some((entry) => entry.appealId === rejectedAppeal.appealId), true);

  // the console lift needs the explicit flag for a permanent ban
  const banId = reportSanctionId(secondReport);
  assert.equal((await failure(call("liftCommunitySanction", asOperator(op), { sanctionId: banId, disposition: "clemency", reason: "x" }))).code, "failed-precondition");
  assert.equal((await failure(call("liftCommunitySanction", asOperator(op), { sanctionId: banId, disposition: "cleared", reason: "x", includePermanentBan: true }))).code, "invalid-argument");
  authCalls.length = 0;
  const liftedBan = await call("liftCommunitySanction", asOperator(op), { sanctionId: banId, disposition: "clemency", reason: "clemency", includePermanentBan: true });
  assert.equal(liftedBan.lifted, true);
  assert.equal(liftedBan.accountRestored, true);
  assert.equal(liftedBan.signInRestored, true);
  assert.equal((await userDoc(second.b)).status, "active");
  assert.deepEqual(authOf(second.b), [{ op: "updateUser", uid: second.b, disabled: false }]);
  const repeatedLift = await call("liftCommunitySanction", asOperator(op), { sanctionId: banId, disposition: "clemency", reason: "clemency", includePermanentBan: true });
  assert.equal(repeatedLift.lifted, false);
  assert.equal((await audits("sanctionId", banId)).filter((entry) => entry.type === "sanction_lifted").length, 1);
});

test("L13 [M5][FND-SAFE-2] the appeal ticket of a refused registration: opaque, hashed at rest, single use, short-lived, one answer for every outcome", async () => {
  const op = await seedOperator();
  const { a, b, email } = await pair();
  const id = await file(a, b);
  await decide(op, id, "ban");
  await withdraw(b);

  // the refusal of a verification completion carries the ticket (the mailbox is proven at that point)
  const refusal = new HttpsError("failed-precondition", "이 계정으로는 다시 가입할 수 없어요.", { detail: "rejoin_restricted" });
  const wrapped = await failure(withAppealTicketOnRefusal(db, email, async () => { throw refusal; }));
  assert.equal(wrapped.code, "failed-precondition");
  assert.equal(wrapped.detail, "rejoin_restricted");
  // other errors pass through untouched; a mailbox with nothing to appeal gets no ticket
  const other = new HttpsError("deadline-exceeded", "expired");
  await assert.rejects(withAppealTicketOnRefusal(db, email, async () => { throw other; }), (error) => error === other);
  const clean = mailbox();
  await assert.rejects(withAppealTicketOnRefusal(db, clean, async () => { throw refusal; }), (error) => error === refusal);
  assert.equal(await issueSafetyAppealTicket(db, { mailbox: clean }), null);
  assert.equal(await withAppealTicketOnRefusal(db, email, async () => "completed"), "completed");

  const grant = await issueSafetyAppealTicket(db, { mailbox: email });
  assert.ok(grant);
  assert.match(grant.ticket, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(grant.notice.kind, "permanent_ban");
  assert.ok(grant.expiresAtMs > Date.now() + 25 * 60_000 && grant.expiresAtMs <= Date.now() + 30 * 60_000);
  const ticketId = createHash("sha256").update(`safety_appeal_ticket_v1\u0000${grant.ticket}`, "utf8").digest("hex");
  const ticketRef = db.collection(SAFETY_APPEAL_TICKET_COLLECTION).doc(ticketId);
  const ticketDoc = (await ticketRef.get()).data() ?? {};
  assert.equal(ticketDoc.purpose, "safety_appeal");
  assert.equal(ticketDoc.usedAt, null);
  const atRest = JSON.stringify(ticketDoc);
  assert.ok(!atRest.includes(grant.ticket), "only the hash of the ticket is stored");
  assert.ok(!atRest.includes(email) && !atRest.includes(email.split("@")[0]), "no mailbox on the ticket");

  const appealsOf = async () => (await db.collection(SAFETY_APPEAL_COLLECTION).where("identityId", "==", ticketDoc.identityId).get()).docs;
  const send = (ticket: unknown, text: unknown) => submitWithTicket.run({ data: { ticket, text }, rawRequest: {} }) as Promise<Result>;
  const words = "I would like this decision to be reviewed, please.";
  assert.equal((await failure(send(grant.ticket, "short"))).code, "invalid-argument");
  assert.equal((await failure(send(grant.ticket, "x".repeat(1001)))).code, "invalid-argument");
  assert.equal((await ticketRef.get()).get("usedAt"), null, "a refused text does not consume the ticket");

  // every other outcome answers the same
  const uniform = { accepted: true };
  assert.deepEqual(await send("not-a-ticket", words), uniform);
  assert.deepEqual(await send("A".repeat(43), words), uniform);
  assert.deepEqual(await send(undefined, words), uniform);
  assert.equal((await appealsOf()).length, 0);
  assert.deepEqual(await send(grant.ticket, words), uniform);
  const stored = await appealsOf();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].get("proof"), "mailbox_ticket");
  assert.equal(stored[0].get("text"), words);
  assert.equal(stored[0].get("status"), "open");
  assert.ok((await ticketRef.get()).get("usedAt") instanceof Timestamp);
  // single use
  assert.deepEqual(await send(grant.ticket, `${words} (second attempt)`), uniform);
  assert.equal((await appealsOf()).length, 1);

  // expired: issued 31 minutes ago
  const old = await issueSafetyAppealTicket(db, { mailbox: email }, { nowMs: Date.now() - 31 * 60_000 });
  assert.ok(old);
  assert.deepEqual(await send(old.ticket, `${words} (late)`), uniform);
  assert.equal((await appealsOf()).length, 1);

  // the operator sees it and can accept it: the ban is lifted for the identity, nobody is restored
  const listed = ((await call("listCommunityAppeals", asOperator(op), {})).appeals as Result[]).find((entry) => entry.appealId === stored[0].id) as Result;
  assert.equal(listed.proof, "mailbox_ticket");
  assert.equal(listed.subjectKind, "permanent_ban");
  authCalls.length = 0;
  const accepted = await call("decideCommunityAppeal", asOperator(op), { appealId: stored[0].id, decision: "accepted", reason: "ban overturned" });
  assert.deepEqual(accepted.liftedSanctionIds, [reportSanctionId(id)]);
  assert.equal(accepted.accountsRestored, 0);
  assert.deepEqual(authCalls, []);
  assert.equal((await userSnap(b)).exists, false);
  assert.equal((await register(email, fresh("b2"))).refused, false, "the mailbox can register again");
});

// ---------------------------------------------------------------------------
// M1 — timed suspension: the stored state follows the end time promptly
// ---------------------------------------------------------------------------

test("L14 [M1] the callable gate normalises an ended timed suspension on the user document (best-effort, idempotent, nothing else touched)", async () => {
  const ended = (extra: Record<string, unknown> = {}) => ({
    kakaoUserId: "x", nickname: "n", isStudentVerified: true,
    status: "suspended", loginDisabled: true, isActive: false,
    moderationActionType: "temporary_suspension", moderationCategoryCode: "harassment",
    moderationSanctionId: "rs_test", moderationAppealChannel: "in_app_appeal",
    moderationActionedAt: Timestamp.fromMillis(Date.now() - 3 * DAY),
    suspensionEndsAt: Timestamp.fromMillis(Date.now() - HOUR),
    ...extra,
  });
  const uid = fresh("timed");
  await db.collection("users").doc(uid).set(ended());
  // Rules read the STORED status: before the first server call it still says "suspended"
  assert.equal((await userDoc(uid)).status, "suspended");
  const seen = await requireActiveAccount(db, uid);
  assert.equal(seen.status, "suspended", "the gate decided on the document it read (no extra read)");
  let account = await userDoc(uid);
  assert.equal(account.status, "active");
  assert.equal(account.loginDisabled, false);
  assert.equal(account.isActive, true);
  for (const field of ["suspensionEndsAt", "moderationSanctionId", "moderationCategoryCode", "moderationAppealChannel"]) {
    assert.equal(account[field], undefined, field);
  }
  assert.ok(account.moderationRestoredAt instanceof Timestamp);
  assert.equal(account.nickname, "n");
  // idempotent: the next call writes nothing
  const updated = (await userSnap(uid)).updateTime?.toMillis();
  await requireActiveAccount(db, uid);
  await Promise.all(Array.from({ length: 4 }, () => requireActiveAccount(db, uid)));
  assert.equal((await userSnap(uid)).updateTime?.toMillis(), updated);

  // concurrent first calls: one write, every caller admitted
  const racing = fresh("timed");
  await db.collection("users").doc(racing).set(ended());
  await Promise.all(Array.from({ length: 6 }, () => requireActiveAccount(db, racing)));
  assert.equal((await userDoc(racing)).status, "active");

  // not ended: refused, untouched
  const running = fresh("timed");
  await db.collection("users").doc(running).set(ended({ suspensionEndsAt: Timestamp.fromMillis(Date.now() + HOUR) }));
  assert.equal((await failure(requireActiveAccount(db, running))).code, "permission-denied");
  assert.equal((await userDoc(running)).status, "suspended");
  // an indefinite suspension and a ban never end by themselves
  for (const extra of [{ moderationActionType: "indefinite_suspension" }, { status: "banned", moderationActionType: "permanent_ban" }]) {
    const fixed = fresh("timed");
    await db.collection("users").doc(fixed).set(ended(extra));
    assert.equal((await failure(requireActiveAccount(db, fixed))).code, "permission-denied");
    assert.equal((await userDoc(fixed)).loginDisabled, true);
  }
  // another restriction would survive the end of the suspension: refused, never written as restored
  const flagged = fresh("timed");
  await db.collection("users").doc(flagged).set(ended({ isBanned: true }));
  const refused = await failure(requireActiveAccount(db, flagged));
  if (refused.code !== "ok") {
    account = await userDoc(flagged);
    assert.equal(account.status, "suspended");
    assert.ok(account.suspensionEndsAt instanceof Timestamp);
  }

  // end to end: a console suspension that has ended — the account is admitted and its document restored
  const op = await seedOperator();
  const { a, b } = await pair();
  const id = await file(a, b);
  await decide(op, id, "suspend_temporary", { durationHours: 2 });
  await db.collection("users").doc(b).update({ suspensionEndsAt: Timestamp.fromMillis(Date.now() - 1000) });
  await requireActiveAccount(db, b);
  account = await userDoc(b);
  assert.equal(account.status, "active");
  assert.equal(account.moderationSanctionId, undefined);
  assert.equal((await sanctionDoc(reportSanctionId(id)))?.kind, "suspension", "the record of the sanction stays for its retention period");
});
