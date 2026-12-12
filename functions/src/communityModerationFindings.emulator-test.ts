/**
 * MOD findings that had no test of their own (ledger 09 §4.5), on the real
 * Firestore engine:
 *   F1  FND-MOD-13  the appeal ticket of a refused completion is capped per
 *                   subject (identity, else live account); expired tickets do
 *                   not count and are removed; a capped refusal stays a
 *                   plain refusal
 *   F2  FND-MOD-6   a report against a uid without an account document takes
 *                   the same (floored) time and gives the same answer whether
 *                   the uid never existed, withdrew without interaction, or
 *                   the report was stored
 *   F3  FND-MOD-7   an accepted appeal lifts a sanction that only the users
 *                   document carries (decided before the safety store) — and
 *                   only that one
 *   F4  FND-MOD-12  the Kakao custom-token bridge is not exported (no server
 *                   path re-creates the shell of a deleted Kakao uid)
 *   F5  FND-MOD-16  a banned / indefinitely suspended live account (Auth user
 *                   disabled, no session) appeals through the ticket of its
 *                   refused sign-in; an accepted appeal re-enables the sign-in
 *
 * Callables are built from the factories index.ts uses (Auth is a recorder).
 * Wipes nothing. Own emulator session:
 *   npx firebase-tools emulators:exec --only firestore --project demo-mod-findings \
 *     "node --test functions/<outDir>/communityModerationFindings.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Auth } from "firebase-admin/auth";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
process.env.SANCTION_IDENTITY_HMAC_KEY = "emulator-only-mod-findings-key-0123456789abcdef";

// index.ts performs initializeApp(); only import here.
import * as index from "./index";
import { createCommunityModerationCallables, reportSanctionId } from "./communityModeration";
import { createCommunitySafetyConsoleCallables } from "./communityModerationSafety";
import { buildDirectRoomId } from "./matchIdentity";
import {
  REPORT_AFTER_WITHDRAWAL_RESPONSE_FLOOR_MS,
  REPORT_AFTER_WITHDRAWAL_RESPONSE_JITTER_MS,
  accountReportId,
} from "./reportAndBlock";
import {
  SAFETY_APPEAL_TICKET_COLLECTION,
  SAFETY_APPEAL_TICKET_MAX_LIVE,
  createSubmitSafetyAppealFunction,
  createSubmitSafetyAppealWithTicketFunction,
  issueSafetyAppealTicket,
  purgeSafetyAppealTickets,
  submitSafetyAppeal,
  withAppealTicketOnRefusal,
} from "./safety/appeals";
import { SAFETY_APPEAL_COLLECTION, SAFETY_SANCTION_COLLECTION } from "./safety/identity";
import {
  DELETION_LOCK_SANCTION_FIELD,
  captureSafetyIdentityOnUserMutation,
  resolveSafetyIdentityForUid,
} from "./safety/store";

type Runnable = { run: (request: unknown) => Promise<unknown> };
type Result = Record<string, unknown>;
const db = getFirestore();
const MINUTE = 60_000;
const DAY = 24 * 3600_000;
const T0 = Date.now();
let seq = 0;
const fresh = (p: string) => `${p}_modfnd_${T0.toString(36)}_${++seq}`;
const mailbox = () => `mdf${T0.toString(36)}x${++seq}@yonsei.ac.kr`;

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
  async getUser(uid: string) {
    authCalls.push({ op: "getUser", uid });
    return { uid, emailVerified: false };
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
const submitWithSession = createSubmitSafetyAppealFunction(db, auth) as unknown as Runnable;
const asOperator = (uid: string) => ({ uid, token: { operations: true } });
function report(uid: string, data: Record<string, unknown>) {
  return (index.reportAndBlockUser as unknown as Runnable).run({ data, auth: { uid, token: {} }, rawRequest: {} }) as Promise<Result>;
}

async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    const e = error as { code?: string; message?: string; details?: Record<string, unknown> };
    return { code: String(e.code), detail: (e.details?.detail as string | undefined) ?? null, details: e.details ?? null, error };
  }
  return { code: "ok", detail: null, details: null, error: null };
}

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
async function file(a: string, b: string) {
  return String((await report(a, { reportedUserId: b, reason: "harassment", source: "profile" })).reportId);
}
/** Files a report a → b and decides it; returns the sanction id of that report instance. */
async function sanction(op: string, a: string, b: string, decision: string, extra: Record<string, unknown> = {}) {
  const id = await file(a, b);
  const created = ((await db.collection("reports").doc(id).get()).get("createdAt") as Timestamp).toMillis();
  const decided = await call("decideCommunityReport", asOperator(op), { reportId: id, decision, reason: `${decision} — operator words`, ...extra });
  assert.equal(decided.sanctionId, reportSanctionId(id, created));
  return String(decided.sanctionId);
}
/** The deletion pipeline's safety steps: lock (identity captured), final delete. */
async function withdraw(uid: string) {
  await captureSafetyIdentityOnUserMutation(db, uid, (transaction, userRef, held) => {
    transaction.set(userRef, {
      [DELETION_LOCK_SANCTION_FIELD]: held ?? "none", status: "deleting", isWithdrawn: true, loginDisabled: true,
    }, { merge: true });
  }, { stage: "lock" });
  await captureSafetyIdentityOnUserMutation(db, uid, (transaction, userRef) => {
    transaction.delete(userRef);
  }, { stage: "final" });
}
const userDoc = async (id: string) => (await db.collection("users").doc(id).get()).data() ?? {};
const ticketsOf = async (field: "identityId" | "uid", value: string) =>
  (await db.collection(SAFETY_APPEAL_TICKET_COLLECTION).where(field, "==", value).get()).docs;
const appealsOf = async (field: "identityId" | "uid", value: string) =>
  (await db.collection(SAFETY_APPEAL_COLLECTION).where(field, "==", value).get()).docs;
const REFUSAL = () => new HttpsError("failed-precondition", "이 계정으로는 다시 가입할 수 없어요.", { detail: "rejoin_restricted" });
const WORDS = "I would like this decision to be reviewed, please.";
const send = (ticket: unknown, text: unknown) => submitWithTicket.run({ data: { ticket, text }, rawRequest: {} }) as Promise<Result>;

// ---------------------------------------------------------------------------
// F1 — FND-MOD-13
// ---------------------------------------------------------------------------

test("F1 [FND-MOD-13] appeal tickets are capped per subject: at most three unexpired, expired ones do not count and are removed, a capped refusal stays plain", async () => {
  assert.equal(SAFETY_APPEAL_TICKET_MAX_LIVE, 3);
  const op = await seedOperator();

  // (a) subject = the safety identity (a banned account that withdrew)
  const one = await pair();
  await sanction(op, one.a, one.b, "ban");
  const identityId = String((await resolveSafetyIdentityForUid(db, one.b))?.identityId);
  await withdraw(one.b);
  const grants = [];
  for (let i = 0; i < SAFETY_APPEAL_TICKET_MAX_LIVE; i++) {
    const grant = await issueSafetyAppealTicket(db, { mailbox: one.email });
    assert.ok(grant, `ticket ${i + 1} of ${SAFETY_APPEAL_TICKET_MAX_LIVE}`);
    grants.push(grant);
  }
  assert.equal(new Set(grants.map((grant) => grant.ticket)).size, 3);
  assert.equal((await ticketsOf("identityId", identityId)).length, 3);
  // the fourth, fifth, … refused completion gets no ticket and adds no document
  for (let i = 0; i < 4; i++) assert.equal(await issueSafetyAppealTicket(db, { mailbox: one.email }), null);
  assert.equal((await ticketsOf("identityId", identityId)).length, 3);
  // …and the refusal the caller sees is the plain one (same error object, no ticket in it)
  const plain = REFUSAL();
  const capped = await failure(withAppealTicketOnRefusal(db, one.email, async () => { throw plain; }));
  assert.equal(capped.error, plain);
  assert.deepEqual(capped.details, { detail: "rejoin_restricted" });
  // the tickets already issued stay valid; a used ticket does not free a slot before it expires
  assert.deepEqual(await send(grants[0].ticket, WORDS), { accepted: true });
  const stored = await appealsOf("identityId", identityId);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].get("proof"), "mailbox_ticket");
  assert.equal(await issueSafetyAppealTicket(db, { mailbox: one.email }), null);
  // another ticket of the same subject cannot store a second appeal that day
  assert.deepEqual(await send(grants[1].ticket, `${WORDS} (again)`), { accepted: true });
  assert.equal((await appealsOf("identityId", identityId)).length, 1);
  // a different mailbox is not affected by this subject's cap
  const other = await pair();
  await sanction(op, other.a, other.b, "ban");
  assert.ok(await issueSafetyAppealTicket(db, { mailbox: other.email }));

  // (b) expired tickets do not count, and the next issuance removes them
  const two = await pair();
  await sanction(op, two.a, two.b, "ban");
  const twoIdentity = String((await resolveSafetyIdentityForUid(db, two.b))?.identityId);
  const longAgo = Date.now() - 31 * MINUTE;
  for (let i = 0; i < 3; i++) assert.ok(await issueSafetyAppealTicket(db, { mailbox: two.email }, { nowMs: longAgo }));
  assert.equal(await issueSafetyAppealTicket(db, { mailbox: two.email }, { nowMs: longAgo }), null, "capped at that time");
  assert.equal((await ticketsOf("identityId", twoIdentity)).length, 3);
  const renewed = await issueSafetyAppealTicket(db, { mailbox: two.email });
  assert.ok(renewed, "thirty-one minutes later the subject can get a ticket again");
  const left = await ticketsOf("identityId", twoIdentity);
  assert.equal(left.length, 1, "the expired tickets were removed");
  assert.ok((left[0].get("expiresAt") as Timestamp).toMillis() > Date.now());
  assert.ok(await issueSafetyAppealTicket(db, { mailbox: two.email }));
  assert.ok(await issueSafetyAppealTicket(db, { mailbox: two.email }));
  assert.equal(await issueSafetyAppealTicket(db, { mailbox: two.email }), null);

  // (c) subject = the live account, when the sanction is only on its document (no identity)
  const lone = fresh("lone");
  const loneEmail = (await seedUser(lone, mailbox(), {
    status: "banned", loginDisabled: true, isActive: false, moderationActionType: "permanent_ban",
    moderationCategoryCode: "harassment", moderationActionedAt: Timestamp.fromMillis(Date.now() - 3 * DAY),
  })) as string;
  assert.equal(await resolveSafetyIdentityForUid(db, lone), null);
  for (let i = 0; i < 3; i++) {
    const grant = await issueSafetyAppealTicket(db, { mailbox: loneEmail });
    assert.ok(grant);
    assert.deepEqual(grant.notice, { kind: "permanent_ban", categoryCode: "harassment", endsAtMs: null });
  }
  assert.equal(await issueSafetyAppealTicket(db, { mailbox: loneEmail }), null);
  const loneTickets = await ticketsOf("uid", lone);
  assert.equal(loneTickets.length, 3);
  for (const ticket of loneTickets) {
    assert.equal(ticket.get("identityId"), null);
    assert.ok(!JSON.stringify(ticket.data()).includes(loneEmail.split("@")[0]), "no mailbox on a ticket");
  }

  // (d) a concurrent burst cannot run away: afterwards the cap holds
  const burst = await pair();
  await sanction(op, burst.a, burst.b, "ban");
  const burstIdentity = String((await resolveSafetyIdentityForUid(db, burst.b))?.identityId);
  await Promise.all(Array.from({ length: 6 }, () => issueSafetyAppealTicket(db, { mailbox: burst.email })));
  const afterBurst = (await ticketsOf("identityId", burstIdentity)).length;
  assert.ok(afterBurst >= 3 && afterBurst <= 6, `burst left ${afterBurst}`);
  assert.equal(await issueSafetyAppealTicket(db, { mailbox: burst.email }), null);
  assert.equal((await ticketsOf("identityId", burstIdentity)).length, afterBurst);

  // the retention run removes what has expired (here: seen from 31 minutes ahead)
  assert.ok(await purgeSafetyAppealTickets(db, { nowMs: Date.now() + 31 * MINUTE }) >= 3);
  assert.equal((await ticketsOf("identityId", identityId)).length, 0);
});

// ---------------------------------------------------------------------------
// F2 — FND-MOD-6
// ---------------------------------------------------------------------------

test("F2 [FND-MOD-6] a report against a uid without an account: the same answer after the same floored time, stored or not", async () => {
  const reporter = fresh("r");
  await seedUser(reporter);
  // (1) a uid that never existed
  const never = fresh("never");
  // (2) withdrew, no retained interaction with the reporter
  const stranger = fresh("t");
  await seedUser(stranger);
  await withdraw(stranger);
  // (3) withdrew, with a retained 1:1 room between the two → the report is stored
  const met = fresh("t");
  await seedUser(met);
  await db.collection("chat_rooms").doc(buildDirectRoomId(reporter, met)).set({ participantIds: [reporter, met].sort(), status: "closed" });
  await withdraw(met);

  const timed = async (target: string) => {
    const started = Date.now();
    const response = await report(reporter, { reportedUserId: target, reason: "harassment", source: "profile" });
    return { response, elapsed: Date.now() - started, stored: (await db.collection("reports").doc(accountReportId(reporter, target)).get()).exists };
  };
  const results = [] as Array<Awaited<ReturnType<typeof timed>> & { target: string }>;
  for (const target of [never, stranger, met]) results.push({ target, ...(await timed(target)) });
  assert.deepEqual(results.map((entry) => entry.stored), [false, false, true], "only the report with retained proof of interaction is stored");
  for (const entry of results) {
    // one answer: the id the caller can compute itself, and "no block"
    assert.deepEqual(entry.response, { reportId: accountReportId(reporter, entry.target), blockedBothDirections: false });
    // one time: never before the floor (the stored case's extra transaction is inside it)
    assert.ok(entry.elapsed >= REPORT_AFTER_WITHDRAWAL_RESPONSE_FLOOR_MS - 5, `floor: ${entry.elapsed} ms`);
    assert.ok(
      entry.elapsed < REPORT_AFTER_WITHDRAWAL_RESPONSE_FLOOR_MS + REPORT_AFTER_WITHDRAWAL_RESPONSE_JITTER_MS + 2500,
      `the answer is released at the floor + jitter, not when the work happens to end: ${entry.elapsed} ms`);
  }
  // the work of the fastest case (nothing to look up twice) finishes far below the floor:
  // without the floor the three cases would be told apart by their duration
  assert.ok(REPORT_AFTER_WITHDRAWAL_RESPONSE_FLOOR_MS >= 1000);
  // nobody was blocked and nothing was restored
  assert.equal((await db.collection("blocks").doc(reporter).collection("targets").get()).size, 0);
  for (const target of [never, stranger, met]) assert.equal((await db.collection("users").doc(target).get()).exists, false);
});

// ---------------------------------------------------------------------------
// F3 — FND-MOD-7
// ---------------------------------------------------------------------------

test("F3 [FND-MOD-7] an accepted appeal lifts the sanction that only the users document carries — and nothing else", async () => {
  const op = await seedOperator();
  /** An account sanctioned before the safety store: the restriction is on its document only. */
  const legacy = async (extra: Record<string, unknown> = {}) => {
    const uid = fresh("legacy");
    const email = (await seedUser(uid, mailbox(), {
      status: "suspended", loginDisabled: true, isActive: false, moderationActionType: "indefinite_suspension",
      moderationActionReason: "old operator words", moderationActionedBy: "op_old",
      moderationActionedAt: Timestamp.fromMillis(Date.now() - 3 * DAY), ...extra,
    })) as string;
    return { uid, email };
  };
  const appeal = async (uid: string, email: string, nowMs = Date.now()) => {
    assert.equal(await submitSafetyAppeal(db, {
      proof: "account_session", uid, userData: await userDoc(uid), mailbox: email, partition: "production", text: WORDS,
    }, { nowMs }), "stored");
    const [doc] = await appealsOf("uid", uid);
    return doc.id;
  };

  // (a) a sanction older than `moderationSanctionId`: applied before the appeal was filed → lifted
  const first = await legacy();
  assert.equal(await resolveSafetyIdentityForUid(db, first.uid), null, "nothing in the safety store");
  const firstAppeal = await appeal(first.uid, first.email);
  assert.deepEqual((await db.collection(SAFETY_APPEAL_COLLECTION).doc(firstAppeal).get()).get("sanctionIds"), []);
  authCalls.length = 0;
  const accepted = await call("decideCommunityAppeal", asOperator(op), { appealId: firstAppeal, decision: "accepted", reason: "the old decision does not stand" });
  assert.equal(accepted.legacySanctionLifted, true);
  assert.equal(accepted.signInRestored, true);
  assert.equal(accepted.decided, true);
  assert.deepEqual(accepted.liftedSanctionIds, []);
  assert.equal("sanctionsNotInStore" in accepted, false);
  let account = await userDoc(first.uid);
  assert.equal(account.status, "active");
  assert.equal(account.loginDisabled, false);
  assert.equal(account.isActive, true);
  assert.equal(account.moderationRestoreId, `appeal_${firstAppeal}`);
  for (const field of ["moderationActionReason", "moderationActionedBy", "moderationCategoryCode", "moderationAppealChannel", "suspensionEndsAt", "moderationSanctionId"]) {
    assert.equal(account[field], undefined, field);
  }
  assert.deepEqual(authOf(first.uid), [{ op: "updateUser", uid: first.uid, disabled: false }]);
  // the same decision again: nothing twice
  authCalls.length = 0;
  const again = await call("decideCommunityAppeal", asOperator(op), { appealId: firstAppeal, decision: "accepted", reason: "again" });
  assert.equal(again.decided, false);
  assert.equal("legacySanctionLifted" in again, false);
  assert.deepEqual(authOf(first.uid).filter((entry) => entry.disabled === true), []);
  assert.equal((await userDoc(first.uid)).status, "active");

  // (b) a pre-store sanction that the document names by id: lifted when the appeal names it
  const named = await legacy({ status: "banned", moderationActionType: "permanent_ban", moderationSanctionId: fresh("oldaudit") });
  const namedAppeal = await appeal(named.uid, named.email);
  const namedId = String((await userDoc(named.uid)).moderationSanctionId);
  assert.deepEqual((await db.collection(SAFETY_APPEAL_COLLECTION).doc(namedAppeal).get()).get("sanctionIds"), [namedId]);
  assert.equal((await db.collection(SAFETY_SANCTION_COLLECTION).doc(namedId).get()).exists, false);
  const namedAccepted = await call("decideCommunityAppeal", asOperator(op), { appealId: namedAppeal, decision: "accepted", liftDisposition: "overturned", reason: "overturned" });
  assert.equal(namedAccepted.legacySanctionLifted, true);
  assert.equal("sanctionsNotInStore" in namedAccepted, false, "nothing is left unlifted");
  assert.equal((await userDoc(named.uid)).status, "active");

  // (c) a sanction applied AFTER the appeal was filed is not what the appeal is about: untouched
  const later = await legacy();
  const laterAppeal = await appeal(later.uid, later.email, Date.now() - 2 * DAY);
  await db.collection("users").doc(later.uid).update({ moderationActionedAt: Timestamp.fromMillis(Date.now() - DAY) });
  authCalls.length = 0;
  const laterAccepted = await call("decideCommunityAppeal", asOperator(op), { appealId: laterAppeal, decision: "accepted", reason: "the first decision" });
  assert.equal("legacySanctionLifted" in laterAccepted, false);
  assert.equal((await userDoc(later.uid)).status, "suspended");
  assert.deepEqual(authOf(later.uid), []);

  // (d) another restriction would survive the lift (a legacy flag; a deletion in progress): nothing is written
  for (const other of [{ isBanned: true }, { status: "deleting", isWithdrawn: true }]) {
    const held = await legacy();
    const heldAppeal = await appeal(held.uid, held.email);
    await db.collection("users").doc(held.uid).update(other);
    const before = (await db.collection("users").doc(held.uid).get()).updateTime?.toMillis();
    authCalls.length = 0;
    const heldAccepted = await call("decideCommunityAppeal", asOperator(op), { appealId: heldAppeal, decision: "accepted", reason: "accepted" });
    assert.equal("legacySanctionLifted" in heldAccepted, false, JSON.stringify(other));
    assert.equal((await db.collection("users").doc(held.uid).get()).updateTime?.toMillis(), before, JSON.stringify(other));
    assert.equal((await userDoc(held.uid)).moderationRestoredAt, undefined);
    assert.deepEqual(authOf(held.uid), []);
  }

  // (e) a rejected appeal changes nothing but the appeal
  const refused = await legacy();
  const refusedAppeal = await appeal(refused.uid, refused.email);
  const rejected = await call("decideCommunityAppeal", asOperator(op), { appealId: refusedAppeal, decision: "rejected", reason: "the decision stands" });
  assert.equal("legacySanctionLifted" in rejected, false);
  assert.equal((await userDoc(refused.uid)).status, "suspended");
  assert.equal((await userDoc(refused.uid)).moderationActionReason, "old operator words");

  // (f) a sanction the STORE holds is lifted by the store, not by this path
  const modern = await pair();
  const modernSanction = await sanction(op, modern.a, modern.b, "suspend");
  const modernAppeal = await appeal(modern.b, modern.email);
  const modernAccepted = await call("decideCommunityAppeal", asOperator(op), { appealId: modernAppeal, decision: "accepted", reason: "accepted" });
  assert.deepEqual(modernAccepted.liftedSanctionIds, [modernSanction]);
  assert.equal("legacySanctionLifted" in modernAccepted, false);
  assert.equal((await userDoc(modern.b)).status, "active");
  account = await userDoc(modern.b);
  assert.equal(account.moderationSanctionId, undefined);
});

// ---------------------------------------------------------------------------
// F4 — FND-MOD-12
// ---------------------------------------------------------------------------

test("F4 [FND-MOD-12] the Kakao custom-token bridge is gone: nothing exported re-creates a deleted account's shell", async () => {
  const exported = Object.keys(index);
  assert.ok(exported.includes("reportAndBlockUser"), "the export list is the real one");
  for (const name of ["createFirebaseCustomToken", "createFirebaseCustomTokenFromEmailLinkToken", "buildKakaoUserShell"]) {
    assert.equal(exported.includes(name), false, name);
  }
  assert.equal(exported.filter((name) => /customtoken/i.test(name)).length, 0, "no custom-token mint of any name");
  // what replaces it for the cases above stays exported
  for (const name of ["refreshMyAccountState", "submitSafetyAppeal", "submitSafetyAppealWithTicket"]) {
    assert.ok(exported.includes(name), name);
  }
});

// ---------------------------------------------------------------------------
// F5 — FND-MOD-16
// ---------------------------------------------------------------------------

test("F5 [FND-MOD-16] a banned or indefinitely suspended live account has no session: it appeals with the ticket of its refused sign-in, and an accepted appeal gives the sign-in back", async () => {
  const op = await seedOperator();
  for (const [decision, kind, status] of [["ban", "permanent_ban", "banned"], ["suspend", "suspension", "suspended"]] as const) {
    const { a, b, email } = await pair();
    authCalls.length = 0;
    const sanctionId = await sanction(op, a, b, decision, { categoryCode: "harassment" });
    // the Auth user is disabled and its tokens revoked: no Firebase session from here on
    assert.deepEqual(authOf(b), [{ op: "updateUser", uid: b, disabled: true }, { op: "revoke", uid: b }], decision);
    assert.equal((await userDoc(b)).status, status);
    // the session path needs a session
    assert.equal((await failure(submitWithSession.run({ data: { text: WORDS }, rawRequest: {} }))).code, "unauthenticated");

    // the next sign-in attempt proves the mailbox and is refused — with the notice and a ticket
    const refused = await failure(withAppealTicketOnRefusal(db, email, async () => { throw REFUSAL(); }));
    assert.equal(refused.code, "failed-precondition");
    assert.equal(refused.detail, "rejoin_restricted");
    const details = refused.details as { sanction: Result; appeal: { ticket: string; expiresAtMs: number } };
    assert.deepEqual(details.sanction, { kind, categoryCode: "harassment", endsAtMs: null });
    assert.match(details.appeal.ticket, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(details.appeal.expiresAtMs > Date.now() + 25 * MINUTE && details.appeal.expiresAtMs <= Date.now() + 30 * MINUTE);
    // codes and times only: nothing of the operator, the reporter or the report in the refusal
    const shown = JSON.stringify(refused.details);
    for (const secret of [op, a, "operator words", sanctionId]) assert.ok(!shown.includes(secret), "leaked into the refusal");

    // the appeal, without any session
    assert.deepEqual(await send(details.appeal.ticket, WORDS), { accepted: true });
    const [stored] = await appealsOf("uid", b);
    assert.ok(stored, "the appeal is stored for the live account");
    assert.equal(stored.get("proof"), "mailbox_ticket");
    assert.equal(stored.get("subjectKind"), kind);
    assert.deepEqual(stored.get("sanctionIds"), [sanctionId]);
    assert.equal(stored.get("status"), "open");

    // accepted: the sanction is lifted, the account restored, the sign-in re-enabled
    authCalls.length = 0;
    const accepted = await call("decideCommunityAppeal", asOperator(op), {
      appealId: stored.id, decision: "accepted", liftDisposition: "overturned", reason: "the decision was wrong",
    });
    assert.deepEqual(accepted.liftedSanctionIds, [sanctionId]);
    assert.equal(accepted.accountsRestored, 1);
    assert.equal(accepted.signInRestored, true);
    assert.deepEqual(authOf(b), [{ op: "updateUser", uid: b, disabled: false }], decision);
    const account = await userDoc(b);
    assert.equal(account.status, "active");
    assert.equal(account.loginDisabled, false);
    assert.equal((await db.collection(SAFETY_SANCTION_COLLECTION).doc(sanctionId).get()).get("liftDisposition"), "overturned");
    // nothing left to appeal: the next refusal (if any) carries no ticket
    assert.equal(await issueSafetyAppealTicket(db, { mailbox: email }), null);
  }
});
