/**
 * FND-sanction-4/5, FND-ZONE-9 — the ownership transactions under concurrent
 * callers (2, 10 and 25), on the real handlers and the real Firestore engine:
 *
 *   - completePrimaryStudentEmailAuth (the ONLY e-mail completion since the
 *     legacy issuance / completion were removed, FND-SAFE-4): new mailbox,
 *     returning owner, and a mailbox that still carries a leftover legacy
 *     reservation
 *   - respondTeamMeetingRequest       (team-request accept)
 *
 * Two different things are asserted and reported separately:
 *   1. the INVARIANT (one mailbox ↔ one account, one active match per team):
 *      exactly the expected number of winners, and the stored data agrees;
 *   2. CONTENTION: no caller may fail with a lock / retry-exhaustion error
 *      (aborted, deadline-exceeded, internal, a raw Firestore error). A caller
 *      that loses must lose with the handler's own typed refusal.
 *
 * Every scenario prints one `CONTENTION …` line with its tally and duration.
 *
 * Run (repo root, JDK 21) in an emulator session of its own (the suite is
 * deliberately heavy):
 *   firebase emulators:exec --only firestore --project demo-authx-contention \
 *     "node --test functions/<outDir>/authTransactionContention.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { getApps, initializeApp } from "firebase-admin/app";
import type { Auth } from "firebase-admin/auth";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { HttpsError, type CallableRequest } from "firebase-functions/v2/https";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
process.env.SANCTION_IDENTITY_HMAC_KEY = "emulator-test-authx-contention-key-0123456789abcdef";
if (getApps().length === 0) {
  initializeApp({ projectId: process.env.GCLOUD_PROJECT ?? "demo-authx-contention" });
}

import {
  CURRENT_TERMS_VERSION,
  REQUIRED_TERMS_DOCUMENT_IDS,
  createCompletePrimaryStudentEmailAuthFunction,
  createSendPrimaryStudentEmailLinkFunction,
} from "./primaryEmailAuth";
import { STUDENT_VERIFICATION_MAX_PER_MINUTE } from "./studentVerificationEmail";
import { studentEmailBindingId } from "./studentEmailBinding";
import {
  createRespondTeamMeetingRequestFunction,
  createTeamMeetingRequestFunction,
} from "./teamMeetingRequest";

const db = getFirestore();
const LEVELS = [2, 10, 25];
const T0 = Date.now();
let seq = 0;
const fresh = (p: string) => `${p}_authxtc_${T0.toString(36)}_${++seq}`;
const freshMailbox = () => `authxtc${T0.toString(36)}x${++seq}@yonsei.ac.kr`;

type Runnable = { run: (request: never) => Promise<unknown> };
type Tally = {
  ok: unknown[];
  /** The handler's own typed refusals, by code. */
  refused: Record<string, number>;
  /** Everything else: lock timeouts, exhausted retries, raw engine errors. */
  contention: Record<string, number>;
  /** Index of every call counted under `contention`. */
  contended: number[];
  ms: number;
};
const TYPED_REFUSALS = new Set(["already-exists", "failed-precondition", "permission-denied"]);
/**
 * FND-AUTHX-12: the one contention outcome a same-mailbox completion may
 * have - the handler's typed, retryable `aborted` (detail
 * `completion_contended`). A raw engine error (code 10) is tallied as "10"
 * and is never accepted.
 */
const SERIALISED = "aborted:completion_contended";

async function runConcurrently(label: string, n: number, calls: Array<() => Promise<unknown>>): Promise<Tally> {
  const started = Date.now();
  const settled = await Promise.allSettled(calls.map((call) => call()));
  const tally: Tally = { ok: [], refused: {}, contention: {}, contended: [], ms: Date.now() - started };
  for (const [index, result] of settled.entries()) {
    if (result.status === "fulfilled") {
      tally.ok.push(result.value);
      continue;
    }
    const error = result.reason as { code?: unknown; message?: unknown };
    const detail = (error as { details?: { detail?: unknown } })?.details?.detail;
    const code =
      error instanceof HttpsError && error.code === "aborted" && typeof detail === "string"
        ? `aborted:${detail}`
        : String(error?.code ?? "no-code");
    const typed = error instanceof HttpsError && TYPED_REFUSALS.has(code);
    const bucket = typed ? tally.refused : tally.contention;
    bucket[code] = (bucket[code] ?? 0) + 1;
    if (!typed) tally.contended.push(index);
  }
  console.log(
    `CONTENTION ${label} n=${n} ok=${tally.ok.length} refused=${JSON.stringify(tally.refused)} ` +
      `contention=${JSON.stringify(tally.contention)} ms=${tally.ms}`
  );
  return tally;
}

const emailByAuthUid: Record<string, string> = {};
const fakeAuth = {
  async getUser(uid: string) {
    return { uid, email: emailByAuthUid[uid], emailVerified: true };
  },
  async createCustomToken(uid: string) {
    return `custom-token-for-${uid}`;
  },
} as unknown as Auth;
const completePrimary = createCompletePrimaryStudentEmailAuthFunction(db, fakeAuth) as unknown as Runnable;

const holdersOf = async (email: string) =>
  (await db.collection("users").where("studentEmail", "==", email).get()).docs.map((doc) => doc.id);
const bindingOwner = async (email: string) =>
  (await db.collection("studentEmailBindings").doc(studentEmailBindingId(email)).get()).get("appUserId") as
    | string
    | undefined;

/** A primary completion: a Firebase-verified session for `email` with its own token. */
async function preparePrimaryCompletion(email: string): Promise<{ authUid: string; call: () => Promise<unknown> }> {
  const authUid = fresh("mailuid");
  const token = fresh("ptok");
  emailByAuthUid[authUid] = email;
  const now = Date.now();
  await db.collection("emailLinkTokens").doc(token).set({
    email,
    purpose: "primary_auth",
    createdAt: Timestamp.fromMillis(now),
    expiresAt: Timestamp.fromMillis(now + 30 * 60 * 1000),
    termsVersion: CURRENT_TERMS_VERSION,
    termsAcceptedAt: Timestamp.fromMillis(now),
    termsOptionalConsents: {},
  });
  return {
    authUid,
    call: () =>
      completePrimary.run({
        data: { token },
        auth: { uid: authUid, token: { email, email_verified: true } },
        rawRequest: {},
      } as never),
  };
}

for (const n of LEVELS) {
  test(`T4 primary completion, ONE mailbox, ${n} verified sessions: one account, every session signs into it`, async () => {
    const email = freshMailbox();
    const prepared = await Promise.all(Array.from({ length: n }, () => preparePrimaryCompletion(email)));
    const tally = await runConcurrently("primary-completion same-mailbox", n, prepared.map((p) => p.call));
    // Invariant (P0-1): one account, one binding, and nobody was signed into a second account.
    const holders = await holdersOf(email);
    assert.equal(holders.length, 1, "one account holds the mailbox");
    assert.equal(await bindingOwner(email), holders[0]);
    const signedInto = new Set(tally.ok.map((value) => (value as { appUserId: string }).appUserId));
    assert.deepEqual([...signedInto], [holders[0]]);
    assert.equal(tally.ok.filter((value) => (value as { isNewUser: boolean }).isNewUser).length, 1);
    assert.deepEqual(tally.refused, {});
    // Contention. Every one of these transactions writes the SAME binding
    // document, so they are serialised by the engine whatever the code reads;
    // no query is involved any more. Up to 10 at once none may fail. At 25 the
    // emulator's lock wait can run out for some (nothing written): the
    // handler's typed retryable refusal is the only failure allowed - never a
    // raw engine error - and the same link must then work.
    if (n <= 10) assert.deepEqual(tally.contention, {});
    assert.deepEqual(Object.keys(tally.contention).filter((code) => code !== SERIALISED), []);
    assert.equal(tally.ok.length + tally.contended.length, n);
    for (const index of tally.contended) {
      const retried = (await prepared[index].call()) as { appUserId: string; isNewUser: boolean };
      assert.equal(retried.appUserId, holders[0]);
      assert.equal(retried.isNewUser, false);
    }
    assert.deepEqual(await holdersOf(email), holders);
    assert.equal(await bindingOwner(email), holders[0]);
  });

  test(`T4b primary completion, ONE mailbox with a RETURNING owner, ${n} verified sessions: nobody gets a second account`, async () => {
    const email = freshMailbox();
    const owner = fresh("owner");
    await Promise.all([
      db.collection("users").doc(owner).set({
        appUserId: owner,
        studentEmail: email,
        isStudentVerified: true,
        status: "active",
        isActive: true,
      }),
      db.collection("studentEmailBindings").doc(studentEmailBindingId(email)).set({
        appUserId: owner,
        emailHash: studentEmailBindingId(email),
        status: "confirmed",
      }),
    ]);
    const prepared = await Promise.all(Array.from({ length: n }, () => preparePrimaryCompletion(email)));
    const tally = await runConcurrently("primary-completion returning-owner", n, prepared.map((p) => p.call));
    assert.deepEqual(tally.refused, {});
    assert.deepEqual(Object.keys(tally.contention).filter((code) => code !== SERIALISED), []);
    assert.equal(tally.ok.length + tally.contended.length, n);
    for (const value of tally.ok) {
      assert.equal((value as { appUserId: string }).appUserId, owner);
      assert.equal((value as { isNewUser: boolean }).isNewUser, false);
    }
    for (const index of tally.contended) {
      assert.equal(((await prepared[index].call()) as { appUserId: string }).appUserId, owner);
    }
    assert.deepEqual(await holdersOf(email), [owner]);
    assert.equal(await bindingOwner(email), owner);
    for (const p of prepared) {
      assert.equal((await db.collection("users").doc(p.authUid).get()).exists, false, "no shell for a session uid");
    }
  });

  test(`T4c primary completion, ONE mailbox under a LEFTOVER legacy reservation, ${n} verified sessions: one account, the reserver gets nothing`, async () => {
    const email = freshMailbox();
    const reserver = fresh("reserver");
    await Promise.all([
      db.collection("users").doc(reserver).set({ kakaoUserId: reserver, status: "active", isActive: true }),
      db.collection("studentEmailBindings").doc(studentEmailBindingId(email)).set({
        appUserId: reserver,
        emailHash: studentEmailBindingId(email),
        status: "pending",
        expiresAt: Timestamp.fromMillis(Date.now() + 30 * 60 * 1000),
      }),
    ]);
    const prepared = await Promise.all(Array.from({ length: n }, () => preparePrimaryCompletion(email)));
    const tally = await runConcurrently("primary-completion leftover-reservation", n, prepared.map((p) => p.call));
    const holders = await holdersOf(email);
    assert.equal(holders.length, 1, "one account holds the mailbox");
    assert.notEqual(holders[0], reserver);
    assert.equal(await bindingOwner(email), holders[0]);
    assert.deepEqual(tally.refused, {});
    assert.deepEqual(Object.keys(tally.contention).filter((code) => code !== SERIALISED), []);
    for (const value of tally.ok) assert.equal((value as { appUserId: string }).appUserId, holders[0]);
    for (const index of tally.contended) {
      assert.equal(((await prepared[index].call()) as { appUserId: string }).appUserId, holders[0]);
    }
    const reserverDoc = (await db.collection("users").doc(reserver).get()).data() ?? {};
    assert.notEqual(reserverDoc.isStudentVerified, true);
    assert.equal(reserverDoc.studentEmail, undefined);
    const binding = (await db.collection("studentEmailBindings").doc(studentEmailBindingId(email)).get()).data() ?? {};
    assert.equal(binding.status, "confirmed");
    assert.equal("expiresAt" in binding, false);
  });

  test(`T5 primary completion, ${n} DIFFERENT mailboxes: ${n} accounts`, async () => {
    const emails = Array.from({ length: n }, () => freshMailbox());
    const prepared = await Promise.all(emails.map((email) => preparePrimaryCompletion(email)));
    const tally = await runConcurrently("primary-completion distinct-mailboxes", n, prepared.map((p) => p.call));
    assert.deepEqual(tally.contention, {});
    assert.equal(tally.ok.length, n);
    for (let i = 0; i < n; i += 1) assert.deepEqual(await holdersOf(emails[i]), [prepared[i].authUid]);
  });
}

// ---- sign-in mail request (same-mailbox reservation) -------------------------
//
// FND-AUTHX-12: what serialises requests for ONE mailbox is the rate document
// of that mailbox and the reservation document of the request id, both read
// and written by id in one transaction. The legacy issuance (which reserved
// the BINDING for an account) is gone, so a mail request can no longer take a
// mailbox away from anybody: it writes no binding and no account.

// Like the mail provider, the stub treats its idempotency key as one
// delivery however often it is presented.
const deliveryKeys = new Set<string>();
const sendPrimary = createSendPrimaryStudentEmailLinkFunction({
  db,
  secrets: [],
  requireSender: () => ({ from: "noreply@example.test" }),
  readApiKey: () => "test-resend-key",
  generateActionLink: async () => "https://example.test/action-link",
  deliverEmail: async ({ requestId }) => {
    deliveryKeys.add(requestId);
    return "stub-message";
  },
}) as unknown as Runnable;
const sendCall = (email: string, requestId: string) => () =>
  sendPrimary.run({
    data: {
      email,
      requestId,
      termsAcceptance: { version: CURRENT_TERMS_VERSION, acceptedDocumentIds: [...REQUIRED_TERMS_DOCUMENT_IDS] },
    },
    rawRequest: {},
  } as never);
const tokensOf = async (email: string) =>
  (await db.collection("emailLinkTokens").where("email", "==", email).get()).size;
/** Outcomes of a mail request that are the handler's own decision. */
const SEND_TYPED = new Set(["resource-exhausted", "aborted"]);
async function runSends(label: string, n: number, calls: Array<() => Promise<unknown>>) {
  const started = Date.now();
  const settled = await Promise.allSettled(calls.map((call) => call()));
  const accepted = settled.filter((r) => r.status === "fulfilled").map((r) => (r as PromiseFulfilledResult<unknown>).value);
  const refused: Record<string, number> = {};
  const raw: Record<string, number> = {};
  for (const result of settled) {
    if (result.status === "fulfilled") continue;
    const error = result.reason as { code?: unknown };
    const code = String(error?.code ?? "no-code");
    const bucket = error instanceof HttpsError && SEND_TYPED.has(code) ? refused : raw;
    bucket[code] = (bucket[code] ?? 0) + 1;
  }
  console.log(
    `CONTENTION ${label} n=${n} ok=${accepted.length} refused=${JSON.stringify(refused)} ` +
      `contention=${JSON.stringify(raw)} ms=${Date.now() - started}`
  );
  return { accepted: accepted as Array<{ accepted: boolean; duplicate: boolean }>, refused, raw };
}

for (const n of LEVELS) {
  test(`T8 mail request, ONE mailbox, ${n} different request ids at once: the per-mailbox limit holds exactly, no binding, no account`, async () => {
    const email = freshMailbox();
    const before = deliveryKeys.size;
    const outcome = await runSends(
      "mail-request same-mailbox",
      n,
      Array.from({ length: n }, () => sendCall(email, fresh("preq").padEnd(16, "0")))
    );
    assert.deepEqual(outcome.raw, {}, "no raw engine error reaches a caller");
    const fresh_ = outcome.accepted.filter((value) => value.accepted && !value.duplicate).length;
    assert.equal(fresh_, Math.min(n, STUDENT_VERIFICATION_MAX_PER_MINUTE));
    assert.equal(outcome.accepted.length, fresh_);
    assert.deepEqual(Object.keys(outcome.refused), n > STUDENT_VERIFICATION_MAX_PER_MINUTE ? ["resource-exhausted"] : []);
    // One token and one delivery per accepted request; nothing for a refused one.
    assert.equal(await tokensOf(email), fresh_);
    assert.equal(deliveryKeys.size - before, fresh_);
    // A mail request reserves nothing: the mailbox is still nobody's.
    assert.equal(await bindingOwner(email), undefined);
    assert.deepEqual(await holdersOf(email), []);
  });

  test(`T9 mail request, ONE mailbox, ONE request id sent ${n} times at once: one token, one delivery`, async () => {
    const email = freshMailbox();
    const requestId = fresh("preq").padEnd(16, "0");
    const before = deliveryKeys.size;
    const outcome = await runSends(
      "mail-request same-request",
      n,
      Array.from({ length: n }, () => sendCall(email, requestId))
    );
    assert.deepEqual(outcome.raw, {}, "no raw engine error reaches a caller");
    assert.equal(outcome.accepted.filter((value) => !value.duplicate).length, 1, "exactly one call sends");
    // The others either see the finished send (duplicate) or are told to
    // retry while it is being prepared; neither sends a second mail.
    assert.deepEqual(Object.keys(outcome.refused).filter((code) => code !== "aborted"), []);
    assert.equal(await tokensOf(email), 1);
    assert.equal(deliveryKeys.size - before, 1);
    // The same request again, afterwards: the finished send, no new mail.
    assert.deepEqual(await sendCall(email, requestId)(), { accepted: true, duplicate: true });
    assert.equal(deliveryKeys.size - before, 1);
  });
}

// ---- team-request accept ----------------------------------------------------

type TeamSpec = { teamId: string; memberUids: string[] };
const resolveUser = async (request: CallableRequest<unknown>) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "auth required");
  return { userId: uid };
};
const callableRequest = (uid: string, data: Record<string, unknown>) =>
  ({ data, auth: { uid }, rawRequest: {} }) as unknown as CallableRequest<unknown>;
const createRequest = createTeamMeetingRequestFunction(db, resolveUser);
const respond = createRespondTeamMeetingRequestFunction(db, resolveUser);

function newTeam(): TeamSpec {
  const teamId = fresh("team");
  return { teamId, memberUids: [1, 2, 3].map((i) => `${teamId}_m${i}`) };
}
async function seedTeam(team: TeamSpec): Promise<void> {
  const batch = db.batch();
  for (const uid of team.memberUids) {
    batch.set(db.collection("users").doc(uid), {
      status: "active",
      isActive: true,
      onboarding: { campusLifeZones: ["sinchon"] },
    });
  }
  batch.set(db.collection("meetingGroups").doc(team.teamId), {
    memberUids: team.memberUids,
    memberCount: team.memberUids.length,
    membersSnapshot: team.memberUids.map((uid) => ({ uid, nickname: uid, campusLifeZones: ["sinchon"] })),
    active: true,
    status: "open",
  });
  await batch.commit();
}
/** `from` asks `to`; returns the accept call of a member of `to`. */
async function prepareAccept(from: TeamSpec, to: TeamSpec): Promise<() => Promise<unknown>> {
  const resultId = fresh("spin");
  const snapshot = (team: TeamSpec) => ({
    groupId: team.teamId,
    membersSnapshot: team.memberUids.map((uid) => ({ uid, nickname: uid })),
  });
  await db.collection("eventTeamMatches").doc(resultId).set({
    dateKey: "20261204",
    groupIds: [from.teamId, to.teamId],
    participantUids: [...from.memberUids, ...to.memberUids],
    requestingTeamSnapshot: snapshot(from),
    matchedTeamSnapshot: snapshot(to),
    status: "created",
  });
  const created = (await createRequest.run(
    callableRequest(from.memberUids[0], { sourceResultId: resultId, viewerGroupId: from.teamId })
  )) as { requestId: string };
  return () => respond.run(callableRequest(to.memberUids[0], { requestId: created.requestId, accept: true }));
}
async function activeMatchesOf(teamId: string): Promise<number> {
  const matches = db.collection("eventThreeVsThreeMatches");
  const [left, right] = await Promise.all([
    matches.where("leftTeamId", "==", teamId).get(),
    matches.where("rightTeamId", "==", teamId).get(),
  ]);
  const active = new Set<string>();
  for (const doc of [...left.docs, ...right.docs]) {
    if (!["cancelled", "canceled", "expired"].includes(String(doc.get("status") ?? "").toLowerCase())) {
      active.add(doc.id);
    }
  }
  return active.size;
}

for (const n of LEVELS) {
  test(`T6 team accept, ONE team asked ${n} teams, all accept at once: exactly one active match`, async () => {
    const hub = newTeam();
    const others = Array.from({ length: n }, () => newTeam());
    await Promise.all([seedTeam(hub), ...others.map((team) => seedTeam(team))]);
    const accepts: Array<() => Promise<unknown>> = [];
    for (const other of others) accepts.push(await prepareAccept(hub, other));
    const tally = await runConcurrently("team-accept shared-team", n, accepts);
    // Invariant: one active match per team (P1-1 class).
    assert.equal(await activeMatchesOf(hub.teamId), 1);
    assert.equal(tally.ok.length, 1);
    // Contention.
    assert.deepEqual(tally.contention, {});
    assert.deepEqual(tally.refused, n > 1 ? { "failed-precondition": n - 1 } : {});
  });

  test(`T7 team accept, ${n} DISJOINT pairs: all succeed`, async () => {
    const pairs = Array.from({ length: n }, () => [newTeam(), newTeam()] as const);
    await Promise.all(pairs.flatMap(([a, b]) => [seedTeam(a), seedTeam(b)]));
    const accepts: Array<() => Promise<unknown>> = [];
    for (const [a, b] of pairs) accepts.push(await prepareAccept(a, b));
    const tally = await runConcurrently("team-accept disjoint-pairs", n, accepts);
    assert.deepEqual(tally.contention, {});
    assert.equal(tally.ok.length, n);
    for (const [a, b] of pairs) {
      assert.equal(await activeMatchesOf(a.teamId), 1);
      assert.equal(await activeMatchesOf(b.teamId), 1);
    }
  });
}
