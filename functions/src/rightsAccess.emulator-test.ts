/**
 * OWNER-Q-01 / OWNER-Q-04 — rights tickets and consent state on the emulators.
 *
 * Covers: each ticket purpose succeeds once, replay refused, wrong purpose
 * refused, expired refused, another account's ticket only ever reaches its
 * own account, an un-sanctioned stranger cannot mint a ticket, withdrawal by
 * ticket runs the real deletion pipeline (Firestore + Auth + the safety
 * identity), no ticket / mailbox in log lines or stored documents; consent
 * read, change, withdraw, idempotent repeat, untouched history, the gate.
 *
 * Run (repo root, JDK 21):
 *   npx tsc -p functions --outDir functions/.audit-lib-rights
 *   firebase emulators:exec --only firestore,auth,storage --project demo-rights-access \
 *     "node --test functions/.audit-lib-rights/rightsAccess.emulator-test.js"
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { getAuth, type Auth } from "firebase-admin/auth";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";

if (
  !process.env.FIRESTORE_EMULATOR_HOST ||
  !process.env.FIREBASE_AUTH_EMULATOR_HOST ||
  !process.env.FIREBASE_STORAGE_EMULATOR_HOST
) {
  throw new Error(
    "Run via `firebase emulators:exec --only firestore,auth,storage` (emulator hosts are not set)."
  );
}

const PROJECT = process.env.GCLOUD_PROJECT ?? "demo-rights-access";
const BUCKET = `${PROJECT}.appspot.com`;
process.env.SANCTION_IDENTITY_HMAC_KEY = "emulator-test-rights-key-0123456789abcdef";
process.env.ONBOARDING_PHOTO_BUCKET = BUCKET;
process.env.RESEND_API_KEY = "test-resend-key";
process.env.RESEND_FROM_EMAIL = "noreply@example.test";
process.env.RESEND_REPLY_TO = "";
process.env.KAKAO_APP_ID = "1234567";
{
  let config: Record<string, unknown> = {};
  try {
    config = JSON.parse(process.env.FIREBASE_CONFIG ?? "{}") as Record<string, unknown>;
  } catch (_) {
    config = {};
  }
  process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: PROJECT, storageBucket: BUCKET, ...config });
}

// Everything the process prints is kept: the last test proves that no ticket
// and no mailbox was ever logged.
const printed: string[] = [];
for (const stream of [process.stdout, process.stderr]) {
  const original = stream.write.bind(stream);
  stream.write = ((chunk: unknown, ...rest: unknown[]) => {
    printed.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
    return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof stream.write;
}

// index.ts performs initializeApp(); import only after the environment is set.
import {
  claimRightsTickets,
  cleanupAvatarMedia,
  getMyConsentState,
  recordTermsAcceptance,
  rightsTicketAction,
  submitInquiry,
  submitPrivacyRightsInquiry,
  updateMyOptionalConsents,
} from "./index";
import { OPTIONAL_CONSENT_EVENTS_FIELD } from "./optionalConsentLog";
import {
  CURRENT_TERMS_VERSION,
  REQUIRED_TERMS_DOCUMENT_IDS,
  createCompletePrimaryStudentEmailAuthFunction,
} from "./primaryEmailAuth";
import {
  ACCOUNT_WITHDRAWAL_CONFIRMATION,
  OPTIONAL_CONSENT_DAILY_GRANTS,
  handleRightsTicketAction,
  marketingDeliveryAllowed,
} from "./rightsAccess";
import {
  RIGHTS_TICKET_PURPOSES,
  SAFETY_APPEAL_TICKET_COLLECTION,
  SAFETY_RIGHTS_TICKET_COLLECTION,
  createSubmitSafetyAppealWithTicketFunction,
  issueSafetyAppealTicket,
  purgeSafetyAppealTickets,
  type RightsTicketPurpose,
} from "./safety/appeals";
import { SAFETY_APPEAL_COLLECTION } from "./safety/identity";
import { studentEmailBindingId } from "./studentEmailBinding";

const db = getFirestore();
let seq = 0;
const fresh = (p: string) => `${p}_rights_${Date.now().toString(36)}_${++seq}`;
// The "mbx" prefix keeps a mailbox local part from ever being a substring of
// a uid (uids may be logged as digests, mailboxes never are).
const mailbox = (p: string) => `mbx${p}${Date.now().toString(36)}x${++seq}@yonsei.ac.kr`;
const requestId = (p: string) => `${p}-${Date.now().toString(36)}-${String(++seq).padStart(12, "0")}`;
/** Values that must never be printed or stored in the clear. */
const secrets = new Set<string>();

type Runnable = { run: (req: never) => Promise<unknown> };
type Answer = Record<string, unknown>;
type Refusal = { code: string; detail: unknown; details: Record<string, unknown>; message: string };

const run = (fn: unknown, data: unknown, uid?: string) =>
  (fn as Runnable).run({
    data,
    ...(uid ? { auth: { uid, token: {} } } : {}),
    rawRequest: {},
  } as never) as Promise<Answer>;

async function refused(p: Promise<unknown>): Promise<Refusal> {
  try {
    await p;
  } catch (error) {
    assert.ok(error instanceof HttpsError, `expected HttpsError, got ${String(error)}`);
    const details = (error.details ?? {}) as Record<string, unknown>;
    return { code: error.code, detail: details.detail ?? null, details, message: error.message };
  }
  throw new assert.AssertionError({ message: "expected a refusal, the call succeeded" });
}

const TICKET_INVALID = { code: "permission-denied", detail: "rights_ticket_invalid" };
const short = (r: Refusal) => ({ code: r.code, detail: r.detail });
const ticketAction = (data: Record<string, unknown>) => run(rightsTicketAction, data);

const T0 = Date.now() - 40 * 24 * 60 * 60 * 1000;
const acceptance = (optional: Record<string, boolean> = {}, version = CURRENT_TERMS_VERSION) => ({
  schemaVersion: 1,
  version,
  requiredDocumentIds: [...REQUIRED_TERMS_DOCUMENT_IDS],
  acceptedAt: Timestamp.fromMillis(T0),
  source: "primary_auth_token",
  optionalConsents: { marketing: false, push: false, email: false, ...optional },
  optionalUpdatedAt: Timestamp.fromMillis(T0),
});

const SANCTIONS: Record<string, Record<string, unknown>> = {
  banned: {
    status: "banned", loginDisabled: true, isActive: false,
    moderationActionType: "permanent_ban", moderationCategoryCode: "harassment",
    moderationActionReason: "OPERATOR-MEMO-do-not-show", moderationActionedBy: "op",
  },
  suspended: {
    status: "suspended", loginDisabled: true, isActive: false,
    moderationActionType: "indefinite_suspension", moderationCategoryCode: "spam",
    moderationActionReason: "OPERATOR-MEMO-do-not-show", moderationActionedBy: "op",
  },
};

/** A verified account holding `email`, as the sign-up path leaves it. */
async function seedAccount(
  uid: string,
  email: string,
  options: { sanction?: "banned" | "suspended"; optional?: Record<string, boolean>; extra?: Record<string, unknown> } = {}
) {
  secrets.add(email);
  secrets.add(email.split("@")[0]);
  await Promise.all([
    db.collection("users").doc(uid).set({
      appUserId: uid, nickname: `nick-${uid}`, status: "active", isActive: true,
      studentEmail: email, isStudentVerified: true,
      termsAcceptance: acceptance(options.optional),
      ...(options.sanction
        ? { ...SANCTIONS[options.sanction], moderationActionedAt: Timestamp.fromMillis(Date.now() - 86_400_000) }
        : {}),
      ...(options.extra ?? {}),
    }),
    db.collection("studentEmailBindings").doc(studentEmailBindingId(email)).set({
      appUserId: uid, emailHash: studentEmailBindingId(email), status: "confirmed",
    }),
  ]);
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
const completePrimary = createCompletePrimaryStudentEmailAuthFunction(db, fakeAuth);
const submitAppealWithTicket = createSubmitSafetyAppealWithTicketFunction(db);

async function mailToken(email: string, options: { optional?: Record<string, boolean>; ageMs?: number } = {}) {
  const token = fresh("ptok");
  const createdAt = Date.now() - (options.ageMs ?? 0);
  await db.collection("emailLinkTokens").doc(token).set({
    email, purpose: "primary_auth",
    createdAt: Timestamp.fromMillis(createdAt),
    expiresAt: Timestamp.fromMillis(createdAt + 30 * 60 * 1000),
    termsVersion: CURRENT_TERMS_VERSION,
    termsAcceptedAt: Timestamp.fromMillis(createdAt),
    termsOptionalConsents: options.optional ?? {},
  });
  secrets.add(token);
  return token;
}

/** The sign-in completion of whoever proved control of `email` (a verified mail-link session). */
async function signIn(email: string, options: { optional?: Record<string, boolean> } = {}) {
  const authUid = fresh("mailuid");
  emailByAuthUid[authUid] = email;
  const token = await mailToken(email, options);
  return (completePrimary as unknown as Runnable).run({
    data: { token },
    auth: { uid: authUid, token: { email, email_verified: true } },
    rawRequest: {},
  } as never) as Promise<Answer>;
}

type Grant = { appeal: string; tickets: Record<RightsTicketPurpose, string>; expiresAtMs: number; details: Record<string, unknown> };

/** A refused sign-in of a sanctioned mailbox: the tickets its refusal carries. */
async function refusedSignIn(email: string): Promise<Grant> {
  const refusal = await refused(signIn(email));
  assert.deepEqual(short(refusal), { code: "failed-precondition", detail: "rejoin_restricted" });
  const rights = refusal.details.rights as { expiresAtMs: number; tickets: Record<RightsTicketPurpose, string> };
  const appeal = refusal.details.appeal as { ticket: string; expiresAtMs: number };
  assert.ok(rights && appeal, "the refusal carries the appeal ticket and the rights tickets");
  for (const value of [appeal.ticket, ...Object.values(rights.tickets)]) secrets.add(value);
  return { appeal: appeal.ticket, tickets: rights.tickets, expiresAtMs: rights.expiresAtMs, details: refusal.details };
}

const rightsDocId = (purpose: string, ticket: string) =>
  createHash("sha256").update(`safety_rights_ticket_v1\u0000${purpose}\u0000${ticket}`, "utf8").digest("hex");
const rightsDoc = async (purpose: string, ticket: string) =>
  (await db.collection(SAFETY_RIGHTS_TICKET_COLLECTION).doc(rightsDocId(purpose, ticket)).get()).data() ?? null;
const userDoc = async (uid: string) =>
  ((await db.collection("users").doc(uid).get()).data() ?? null) as Record<string, unknown> | null;
const events = async (uid: string) =>
  (((await userDoc(uid)) ?? {})[OPTIONAL_CONSENT_EVENTS_FIELD] ?? []) as Array<Record<string, unknown>>;
const item = (state: Answer, id: string) =>
  (state.items as Array<Record<string, unknown>>).find((entry) => entry.id === id) as Record<string, unknown>;

/** The action each purpose is redeemed by, with a valid request for it. */
const ACTION_OF: Record<RightsTicketPurpose, () => Record<string, unknown>> = {
  consent_read: () => ({ action: "consent_state" }),
  consent_change: () => ({ action: "consent_change", changes: { marketing: false } }),
  appeal_result: () => ({ action: "appeal_result" }),
  privacy_inquiry: () => ({
    action: "privacy_inquiry", clientRequestId: requestId("inq"), category: "privacy_access",
    content: "내 개인정보 처리 내역을 알고 싶습니다.",
  }),
  account_withdrawal: () => ({
    action: "account_withdrawal", clientRequestId: requestId("del"), confirm: ACCOUNT_WITHDRAWAL_CONFIRMATION,
  }),
};

// ---------------------------------------------------------------------------
// R1 — tickets
// ---------------------------------------------------------------------------

test("R1: a refused sign-in of a sanctioned account carries one ticket per purpose; only hashes are stored, bound to the account, never to a mailbox", async () => {
  const uid = fresh("u_issue");
  const email = mailbox("issue");
  await seedAccount(uid, email, { sanction: "banned" });
  const grant = await refusedSignIn(email);

  assert.deepEqual(Object.keys(grant.tickets).sort(), [...RIGHTS_TICKET_PURPOSES].sort());
  const all = [grant.appeal, ...Object.values(grant.tickets)];
  assert.equal(new Set(all).size, 6, "six different random values");
  for (const value of all) assert.match(value, /^[A-Za-z0-9_-]{43}$/);
  // What the refusal tells the caller: codes and times, nothing of the account.
  assert.deepEqual(Object.keys(grant.details).sort(), ["appeal", "detail", "rights", "sanction"]);
  assert.deepEqual(grant.details.sanction, { kind: "permanent_ban", categoryCode: "harassment", endsAtMs: null });
  const text = JSON.stringify(grant.details);
  for (const forbidden of [uid, email, email.split("@")[0], "OPERATOR-MEMO", "custom-token"]) {
    assert.equal(text.includes(forbidden), false, "no uid / mailbox / operator text / session in the refusal");
  }
  assert.ok(grant.expiresAtMs - Date.now() <= 30 * 60 * 1000 && grant.expiresAtMs > Date.now());

  for (const purpose of RIGHTS_TICKET_PURPOSES) {
    const stored = await rightsDoc(purpose, grant.tickets[purpose]);
    assert.ok(stored, `${purpose} ticket stored under its hash`);
    assert.deepEqual(Object.keys(stored).sort(), [
      "createdAt", "dataPartition", "expiresAt", "identityId", "purpose", "schemaVersion", "uid", "usedAt",
    ]);
    assert.equal(stored.purpose, purpose);
    assert.equal(stored.uid, uid);
    assert.equal(stored.usedAt, null);
    assert.equal((stored.expiresAt as Timestamp).toMillis(), grant.expiresAtMs);
    const serialized = JSON.stringify(stored);
    for (const forbidden of [grant.tickets[purpose], email, email.split("@")[0]]) {
      assert.equal(serialized.includes(forbidden), false, "no raw ticket and no mailbox at rest");
    }
    // The raw value is not a document id anywhere.
    assert.equal((await db.collection(SAFETY_RIGHTS_TICKET_COLLECTION).doc(grant.tickets[purpose]).get()).exists, false);
  }
  // The appeal tickets and their cap are untouched: one document per refusal.
  assert.equal((await db.collection(SAFETY_APPEAL_TICKET_COLLECTION).where("uid", "==", uid).get()).size, 1);
  assert.equal((await db.collection(SAFETY_RIGHTS_TICKET_COLLECTION).where("uid", "==", uid).get()).size, 5);
});

test("R1: an un-sanctioned stranger cannot mint a ticket — not by signing in, not by the mail-link token, not by guessing", async () => {
  const uid = fresh("u_clean");
  const email = mailbox("clean");
  await seedAccount(uid, email);
  const before = (await db.collection(SAFETY_RIGHTS_TICKET_COLLECTION).get()).size;

  const signedIn = await signIn(email);
  assert.equal(signedIn.appUserId, uid);
  assert.equal("rights" in signedIn || "appeal" in signedIn || "sanction" in signedIn, false, "an accepted sign-in carries no ticket");
  assert.equal(/"[A-Za-z0-9_-]{43}"/.test(JSON.stringify(signedIn)), false, "nothing ticket-shaped in the answer");
  assert.equal(await issueSafetyAppealTicket(db, { mailbox: email }), null);

  // The mail-link token of a mailbox without a sanction buys nothing and stays usable for the sign-in.
  const token = await mailToken(email);
  assert.deepEqual(short(await refused(run(claimRightsTickets, { token }))), {
    code: "failed-precondition", detail: "rights_claim_unavailable",
  });
  assert.equal((await db.collection("emailLinkTokens").doc(token).get()).exists, true);
  // No token, a made-up token, a mailbox instead of a token: the same refusal.
  for (const bad of [undefined, "", fresh("nope"), email, { token }, 42]) {
    assert.deepEqual(short(await refused(run(claimRightsTickets, { token: bad }))), {
      code: "failed-precondition", detail: "rights_claim_unavailable",
    });
  }
  // A request cannot name an account instead of presenting a ticket.
  const invented = Buffer.alloc(32, 7).toString("base64url");
  for (const purpose of RIGHTS_TICKET_PURPOSES) {
    for (const ticket of [invented, undefined, "", uid, email, 12, null]) {
      assert.deepEqual(
        short(await refused(ticketAction({ ...ACTION_OF[purpose](), ticket, uid, targetUid: uid, email }))),
        TICKET_INVALID,
        `${purpose} without a real ticket`
      );
    }
  }
  assert.deepEqual(short(await refused(ticketAction({ action: "issue", ticket: invented }))), {
    code: "invalid-argument", detail: "rights_action_invalid",
  });
  assert.equal((await db.collection(SAFETY_RIGHTS_TICKET_COLLECTION).get()).size, before, "nothing was minted");
  assert.equal((await db.collection(SAFETY_RIGHTS_TICKET_COLLECTION).where("uid", "==", uid).get()).size, 0);
  assert.equal(((await userDoc(uid)) ?? {}).status, "active");
});

test("R1: consent state and optional-consent change by ticket — each succeeds once, a replay is refused", async () => {
  const uid = fresh("u_consent");
  const email = mailbox("consent");
  await seedAccount(uid, email, { sanction: "suspended", optional: { marketing: true } });
  const grant = await refusedSignIn(email);

  const state = await ticketAction({ action: "consent_state", ticket: grant.tickets.consent_read });
  assert.equal(state.termsVersion, CURRENT_TERMS_VERSION);
  assert.equal(item(state, "marketing").state, "agreed");
  assert.equal(item(state, "termsOfService").state, "agreed");
  assert.equal(JSON.stringify(state).includes(uid), false);
  assert.deepEqual(
    short(await refused(ticketAction({ action: "consent_state", ticket: grant.tickets.consent_read }))),
    TICKET_INVALID,
    "a read ticket is spent by its one read"
  );

  // A malformed or refused change does not spend the ticket.
  assert.equal((await refused(ticketAction({ action: "consent_change", ticket: grant.tickets.consent_change, changes: {} }))).detail, "consent_changes_invalid");
  assert.equal(
    (await refused(ticketAction({ action: "consent_change", ticket: grant.tickets.consent_change, changes: { termsOfService: false } }))).detail,
    "required_consent_needs_account_withdrawal"
  );
  assert.equal((await rightsDoc("consent_change", grant.tickets.consent_change))?.usedAt, null);

  const changed = await ticketAction({ action: "consent_change", ticket: grant.tickets.consent_change, changes: { marketing: false } });
  assert.equal(changed.status, "updated");
  assert.deepEqual(changed.changed, ["marketing"]);
  assert.equal(item(changed.state as Answer, "marketing").state, "withdrawn");
  const stored = (await userDoc(uid)) ?? {};
  assert.equal((stored.termsAcceptance as Answer & { optionalConsents: Answer }).optionalConsents.marketing, false);
  const log = await events(uid);
  assert.equal(log.length, 1);
  assert.deepEqual(
    { seq: log[0].seq, key: log[0].key, granted: log[0].granted, source: log[0].source, termsVersion: log[0].termsVersion },
    { seq: 1, key: "marketing", granted: false, source: "ticket", termsVersion: CURRENT_TERMS_VERSION }
  );
  assert.deepEqual(
    short(await refused(ticketAction({ action: "consent_change", ticket: grant.tickets.consent_change, changes: { marketing: true } }))),
    TICKET_INVALID,
    "replay of a spent change ticket"
  );
  assert.equal((await events(uid)).length, 1, "the replay wrote nothing");
  // The ticket opened nothing else: the account is exactly as sanctioned as before.
  assert.equal(stored.status, "suspended");
  assert.equal(stored.loginDisabled, true);
});

test("R1: own appeal result and privacy inquiry by ticket — once each; the same inquiry request is answered the same receipt", async () => {
  const uid = fresh("u_appeal");
  const email = mailbox("appeal");
  await seedAccount(uid, email, { sanction: "banned" });
  const first = await refusedSignIn(email);

  const none = await ticketAction({ action: "appeal_result", ticket: first.tickets.appeal_result });
  assert.deepEqual(Object.keys(none).sort(), ["appeal", "sanction", "serverNow"]);
  assert.equal(none.appeal, null);
  assert.deepEqual(none.sanction, { kind: "permanent_ban", categoryCode: "harassment", endsAtMs: null });
  assert.deepEqual(short(await refused(ticketAction({ action: "appeal_result", ticket: first.tickets.appeal_result }))), TICKET_INVALID);

  // The appeal itself goes through the existing ticket callable (unchanged).
  assert.deepEqual(
    await run(submitAppealWithTicket, { ticket: first.appeal, text: "이의를 신청합니다. 다시 확인 부탁드립니다." }),
    { accepted: true }
  );
  const appeals = await db.collection(SAFETY_APPEAL_COLLECTION).where("uid", "==", uid).get();
  assert.equal(appeals.size, 1);

  const second = await refusedSignIn(email);
  const open = await ticketAction({ action: "appeal_result", ticket: second.tickets.appeal_result });
  const appeal = open.appeal as Answer;
  assert.deepEqual(Object.keys(appeal).sort(), ["decidedAtMs", "status", "submittedAtMs", "submittedToday"]);
  assert.equal(appeal.status, "open");
  assert.equal(appeal.submittedToday, true);
  assert.equal(appeal.decidedAtMs, null);
  assert.equal(JSON.stringify(open).includes("이의를"), false, "the result carries no text");

  // The operator decides; the next ticket reads the decision — and no operator note.
  await appeals.docs[0].ref.update({
    status: "rejected", decidedAt: Timestamp.now(), decidedBy: "op", decisionNote: "OPERATOR-MEMO-do-not-show",
  });
  const third = await refusedSignIn(email);
  const decided = await ticketAction({ action: "appeal_result", ticket: third.tickets.appeal_result });
  assert.equal((decided.appeal as Answer).status, "rejected");
  assert.equal(typeof (decided.appeal as Answer).decidedAtMs, "number");
  assert.equal(JSON.stringify(decided).includes("OPERATOR-MEMO"), false);

  // Privacy inquiry: one receipt per request; the same request again gets the same receipt.
  const request = ACTION_OF.privacy_inquiry();
  const receipt = await ticketAction({ ...request, ticket: first.tickets.privacy_inquiry });
  assert.deepEqual(Object.keys(receipt).sort(), ["duplicate", "receiptNumber"]);
  assert.equal(receipt.duplicate, false);
  const again = await ticketAction({ ...request, ticket: first.tickets.privacy_inquiry });
  assert.deepEqual(again, { receiptNumber: receipt.receiptNumber, duplicate: true });
  // …but the ticket does not file a second, different inquiry.
  assert.deepEqual(
    short(await refused(ticketAction({ ...ACTION_OF.privacy_inquiry(), ticket: first.tickets.privacy_inquiry }))),
    TICKET_INVALID
  );
  const cases = await db.collection("app_inquiries").where("inquirerId", "==", uid).get();
  assert.equal(cases.size, 1);
  assert.equal(cases.docs[0].get("channel"), "rights_ticket");
  assert.equal(cases.docs[0].get("supportRoomId"), null);
  assert.equal(cases.docs[0].get("assignment"), "unassigned");
  // No chat surface was opened for the banned account.
  assert.equal((await db.collection("chat_rooms").where("participantIds", "array-contains", uid).get()).size, 0);
  // A malformed inquiry is refused before the ticket is looked at.
  assert.equal(
    (await refused(ticketAction({ action: "privacy_inquiry", ticket: second.tickets.privacy_inquiry, clientRequestId: "short", category: "privacy_access", content: "내용입니다." }))).detail,
    "client_request_id_invalid"
  );
  assert.equal(
    (await refused(ticketAction({ ...ACTION_OF.privacy_inquiry(), category: "free text category", ticket: second.tickets.privacy_inquiry }))).detail,
    "privacy_inquiry_invalid"
  );
  assert.equal((await rightsDoc("privacy_inquiry", second.tickets.privacy_inquiry))?.usedAt, null);
});

test("R1: a ticket of one purpose is refused for every other purpose, and is not spent by the attempt", async () => {
  const uid = fresh("u_purpose");
  const email = mailbox("purpose");
  await seedAccount(uid, email, { sanction: "banned", optional: { marketing: true } });
  const grant = await refusedSignIn(email);
  const snapshot = JSON.stringify(await userDoc(uid));

  for (const held of RIGHTS_TICKET_PURPOSES) {
    for (const wanted of RIGHTS_TICKET_PURPOSES) {
      if (held === wanted) continue;
      assert.deepEqual(
        short(await refused(ticketAction({ ...ACTION_OF[wanted](), ticket: grant.tickets[held] }))),
        TICKET_INVALID,
        `${held} ticket used for ${wanted}`
      );
    }
    assert.equal((await rightsDoc(held, grant.tickets[held]))?.usedAt, null, `${held} ticket still unspent`);
  }
  // The appeal ticket is not a rights ticket, and a rights ticket stores no appeal.
  for (const wanted of RIGHTS_TICKET_PURPOSES) {
    assert.deepEqual(short(await refused(ticketAction({ ...ACTION_OF[wanted](), ticket: grant.appeal }))), TICKET_INVALID);
  }
  for (const held of RIGHTS_TICKET_PURPOSES) {
    assert.deepEqual(await run(submitAppealWithTicket, { ticket: grant.tickets[held], text: "이의를 신청합니다. 확인 부탁드립니다." }), { accepted: true });
  }
  assert.equal((await db.collection(SAFETY_APPEAL_COLLECTION).where("uid", "==", uid).get()).size, 0, "no appeal stored by a rights ticket");
  assert.equal(JSON.stringify(await userDoc(uid)), snapshot, "nothing changed, nothing deleted");
  assert.equal((await db.collection("app_inquiries").where("inquirerId", "==", uid).get()).size, 0);

  // Each one still works for its own purpose afterwards.
  assert.equal(item(await ticketAction({ action: "consent_state", ticket: grant.tickets.consent_read }), "marketing").state, "agreed");
  assert.equal((await ticketAction({ action: "consent_change", ticket: grant.tickets.consent_change, changes: { marketing: false } })).status, "updated");
});

test("R1: an expired ticket is refused for every purpose; the retention run removes it", async () => {
  const uid = fresh("u_expired");
  const email = mailbox("expired");
  await seedAccount(uid, email, { sanction: "banned", optional: { marketing: true } });
  const issuedAt = Date.now() - 31 * 60 * 1000;
  const old = await issueSafetyAppealTicket(db, { mailbox: email }, { nowMs: issuedAt });
  assert.ok(old);
  for (const value of [old.ticket, ...Object.values(old.rights)]) secrets.add(value as string);
  const snapshot = JSON.stringify(await userDoc(uid));
  for (const purpose of RIGHTS_TICKET_PURPOSES) {
    assert.deepEqual(
      short(await refused(ticketAction({ ...ACTION_OF[purpose](), ticket: old.rights[purpose] }))),
      TICKET_INVALID,
      `expired ${purpose} ticket`
    );
  }
  assert.equal(JSON.stringify(await userDoc(uid)), snapshot);

  // The boundary as the SERVER sees it: one millisecond before the end it works, at the end it does not.
  const live = await refusedSignIn(email);
  const at = (nowMs: number, ticket: string) =>
    handleRightsTicketAction({ db, nowMs: () => nowMs }, { action: "consent_state", ticket });
  assert.deepEqual(short(await refused(at(live.expiresAtMs, live.tickets.consent_read))), TICKET_INVALID);
  assert.equal(item(await at(live.expiresAtMs - 1, live.tickets.consent_read), "marketing").state, "agreed");

  // The expired rights tickets went with the expired appeal ticket at the next issuance.
  assert.equal((await db.collection(SAFETY_RIGHTS_TICKET_COLLECTION).where("uid", "==", uid).get()).size, 5);
  for (const purpose of RIGHTS_TICKET_PURPOSES) {
    assert.equal(await rightsDoc(purpose, old.rights[purpose] as string), null);
  }
  await purgeSafetyAppealTickets(db, { nowMs: live.expiresAtMs + 1 });
  assert.equal((await db.collection(SAFETY_RIGHTS_TICKET_COLLECTION).where("uid", "==", uid).get()).size, 0);
  assert.equal((await db.collection(SAFETY_APPEAL_TICKET_COLLECTION).where("uid", "==", uid).get()).size, 0);
});

test("R1: one account's ticket never reads or changes another account, whatever the request names", async () => {
  const a = fresh("u_a");
  const b = fresh("u_b");
  const emailA = mailbox("aa");
  const emailB = mailbox("bb");
  await seedAccount(a, emailA, { sanction: "banned", optional: { marketing: false } });
  await seedAccount(b, emailB, { sanction: "banned", optional: { marketing: true } });
  const grantA = await refusedSignIn(emailA);
  const grantB = await refusedSignIn(emailB);
  await run(submitAppealWithTicket, { ticket: grantB.appeal, text: "B 계정의 이의 신청입니다. 확인 부탁드립니다." });
  const snapshotB = JSON.stringify(await userDoc(b));
  const naming = { uid: b, targetUid: b, userId: b, appUserId: b, email: emailB, identityId: b };

  // A's tickets, with B named in every way a request could.
  const stateA = await ticketAction({ action: "consent_state", ticket: grantA.tickets.consent_read, ...naming });
  assert.equal(item(stateA, "marketing").state, "not_agreed", "A's own state (B has agreed)");
  const resultA = await ticketAction({ action: "appeal_result", ticket: grantA.tickets.appeal_result, ...naming });
  assert.equal(resultA.appeal, null, "A sees no appeal: the one on file is B's");
  await ticketAction({ ...ACTION_OF.privacy_inquiry(), ticket: grantA.tickets.privacy_inquiry, ...naming });
  assert.equal((await db.collection("app_inquiries").where("inquirerId", "==", b).get()).size, 0);
  assert.equal((await db.collection("app_inquiries").where("inquirerId", "==", a).get()).size, 1);
  await ticketAction({ action: "consent_change", ticket: grantA.tickets.consent_change, changes: { marketing: false }, ...naming });
  const deleted = await ticketAction({ ...ACTION_OF.account_withdrawal(), ticket: grantA.tickets.account_withdrawal, ...naming });
  assert.equal(deleted.status, "deleted");

  assert.equal(await userDoc(a), null, "A is gone");
  assert.equal(JSON.stringify(await userDoc(b)), snapshotB, "B is byte-for-byte untouched");
  assert.equal((await db.collection("studentEmailBindings").doc(studentEmailBindingId(emailB)).get()).exists, true);
  // B's tickets are B's and still work.
  assert.equal(item(await ticketAction({ action: "consent_state", ticket: grantB.tickets.consent_read }), "marketing").state, "agreed");
  assert.equal(((await ticketAction({ action: "appeal_result", ticket: grantB.tickets.appeal_result })).appeal as Answer).status, "open");
});

test("R1: withdrawal by ticket runs the real deletion pipeline (documents, mailbox binding, Auth user, safety identity); confirmation required; a retry repeats nothing", async () => {
  const uid = fresh("u_withdraw");
  const email = mailbox("withdraw");
  await seedAccount(uid, email, { sanction: "banned" });
  await getAuth().createUser({ uid, email, emailVerified: true, disabled: true });
  // Data the pipeline has to remove with the account.
  await db.collection("blocks").doc(uid).collection("targets").doc(fresh("t")).set({ source: "report", ownerVisible: true });
  const grant = await refusedSignIn(email);
  const request = ACTION_OF.account_withdrawal();

  // No confirmation, a wrong confirmation, a malformed request id: nothing happens, the ticket is unspent.
  for (const bad of [{ confirm: undefined }, { confirm: true }, { confirm: "yes" }]) {
    assert.equal(
      (await refused(ticketAction({ ...request, ...bad, ticket: grant.tickets.account_withdrawal }))).detail,
      "withdrawal_confirmation_required"
    );
  }
  assert.equal(
    (await refused(ticketAction({ ...request, clientRequestId: "x", ticket: grant.tickets.account_withdrawal }))).detail,
    "client_request_id_invalid"
  );
  assert.equal((await rightsDoc("account_withdrawal", grant.tickets.account_withdrawal))?.usedAt, null);
  assert.ok(await userDoc(uid));

  // An interrupted run: the ticket is bound to this request, which finishes it.
  let attempts = 0;
  const interrupted = await refused(
    handleRightsTicketAction(
      { db, deleteAccount: async () => { attempts += 1; throw new HttpsError("internal", "avatar_cleanup_failed"); } },
      { ...request, ticket: grant.tickets.account_withdrawal }
    )
  );
  assert.equal(interrupted.code, "internal");
  assert.equal(attempts, 1);
  assert.ok(await userDoc(uid), "nothing deleted by the failed run");
  assert.deepEqual(
    short(await refused(ticketAction({ ...ACTION_OF.account_withdrawal(), ticket: grant.tickets.account_withdrawal }))),
    TICKET_INVALID,
    "another request cannot take the ticket over"
  );

  const done = await ticketAction({ ...request, ticket: grant.tickets.account_withdrawal });
  assert.deepEqual(done, { status: "deleted", repeated: false });

  // The same result the signed-in deletion leaves (cleanupAvatarMedia, reason account_deletion).
  assert.equal(await userDoc(uid), null, "users document deleted");
  assert.equal((await db.collection("studentEmailBindings").doc(studentEmailBindingId(email)).get()).exists, false, "mailbox binding deleted");
  assert.equal((await db.collection("blocks").doc(uid).collection("targets").get()).size, 0);
  await assert.rejects(getAuth().getUser(uid), (error: { code?: string }) => error.code === "auth/user-not-found");
  const cleanup = await db
    .collection("avatarMediaCleanupRequests")
    .doc(createHash("sha256").update(`${uid}:${String(request.clientRequestId)}:avatar_cleanup_v1`).digest("hex").slice(0, 32))
    .get();
  assert.equal(cleanup.get("status"), "completed", "the pipeline's own request record");
  assert.equal(cleanup.get("reason"), "account_deletion");
  // The ban outlives the account: the mailbox still cannot register.
  const rejoin = await refused(signIn(email));
  assert.deepEqual(short(rejoin), { code: "failed-precondition", detail: "rejoin_restricted" });
  assert.equal(await userDoc(uid), null);

  // The same request again: the same answer, nothing runs. Any other request: refused.
  assert.deepEqual(await ticketAction({ ...request, ticket: grant.tickets.account_withdrawal }), { status: "deleted", repeated: true });
  assert.deepEqual(
    short(await refused(ticketAction({ ...ACTION_OF.account_withdrawal(), ticket: grant.tickets.account_withdrawal }))),
    TICKET_INVALID
  );
  // The spent ticket no longer names the account; the other account tickets are gone.
  const spent = await rightsDoc("account_withdrawal", grant.tickets.account_withdrawal);
  assert.equal(spent?.uid, null);
  assert.equal(spent?.identityId, null);
  assert.equal(await rightsDoc("consent_read", grant.tickets.consent_read), null);
  assert.equal(await rightsDoc("consent_change", grant.tickets.consent_change), null);
  assert.deepEqual(short(await refused(ticketAction({ action: "consent_state", ticket: grant.tickets.consent_read }))), TICKET_INVALID);

  // Reference: the session deletion of an equal account ends in the same state.
  const other = fresh("u_withdraw_ref");
  const otherEmail = mailbox("withdrawref");
  await seedAccount(other, otherEmail, { sanction: "banned" });
  const reference = (await run(cleanupAvatarMedia, { clientRequestId: requestId("ref"), reason: "account_deletion" }, other)) as Answer;
  assert.equal(reference.status, "completed");
  assert.equal(await userDoc(other), null);
});

test("R1: a banned account whose sign-in is disabled re-confirms the mailbox with the mail-link token (claimRightsTickets); the token is spent", async () => {
  const uid = fresh("u_claim");
  const email = mailbox("claim");
  await seedAccount(uid, email, { sanction: "banned", optional: { marketing: true } });
  await getAuth().createUser({ uid, email, emailVerified: true, disabled: true });

  // The premise: Firebase refuses the mail-link sign-in of a disabled user, so
  // the completion callable (which issues tickets next to its refusal) is never reached.
  const link = await getAuth().generateSignInWithEmailLink(email, { url: "https://example.test/finish", handleCodeInApp: true });
  const oobCode = new URL(link).searchParams.get("oobCode");
  const response = await fetch(
    `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithEmailLink?key=fake-key`,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, oobCode }) }
  );
  const body = (await response.json()) as { error?: { message?: string } };
  assert.equal(response.ok, false);
  assert.match(String(body.error?.message), /USER_DISABLED/);

  // Expired or already completed link tokens buy nothing.
  const expired = await mailToken(email, { ageMs: 31 * 60 * 1000 });
  assert.equal((await refused(run(claimRightsTickets, { token: expired }))).detail, "rights_claim_unavailable");
  const completed = await mailToken(email);
  await db.collection("emailLinkTokens").doc(completed).update({ status: "completed", completedAppUserId: uid, completedIsNewUser: false });
  assert.equal((await refused(run(claimRightsTickets, { token: completed }))).detail, "rights_claim_unavailable");

  const token = await mailToken(email);
  const claimed = await run(claimRightsTickets, { token });
  assert.deepEqual(Object.keys(claimed).sort(), ["appeal", "rights", "sanction"]);
  assert.deepEqual(claimed.sanction, { kind: "permanent_ban", categoryCode: "harassment", endsAtMs: null });
  const tickets = (claimed.rights as { tickets: Record<RightsTicketPurpose, string> }).tickets;
  for (const value of [(claimed.appeal as { ticket: string }).ticket, ...Object.values(tickets)]) secrets.add(value);
  assert.deepEqual(Object.keys(tickets).sort(), [...RIGHTS_TICKET_PURPOSES].sort());
  for (const forbidden of [uid, email, "custom-token", "OPERATOR-MEMO"]) {
    assert.equal(JSON.stringify(claimed).includes(forbidden), false);
  }
  assert.equal((await db.collection("emailLinkTokens").doc(token).get()).exists, false, "the link token is spent");
  assert.equal((await refused(run(claimRightsTickets, { token }))).detail, "rights_claim_unavailable");

  // The tickets are ordinary rights tickets of that account.
  assert.equal(item(await ticketAction({ action: "consent_state", ticket: tickets.consent_read }), "marketing").state, "agreed");
  const done = await ticketAction({ ...ACTION_OF.account_withdrawal(), ticket: tickets.account_withdrawal });
  assert.equal(done.status, "deleted");
  assert.equal(await userDoc(uid), null);
  await assert.rejects(getAuth().getUser(uid), (error: { code?: string }) => error.code === "auth/user-not-found");
});

// ---------------------------------------------------------------------------
// R2 — consent state and optional-consent change (own session)
// ---------------------------------------------------------------------------

test("R2: getMyConsentState lists every item with required / optional, state, version and last change — in any account state", async () => {
  const uid = fresh("u_state");
  await seedAccount(uid, mailbox("state"), { optional: { marketing: true } });
  const before = JSON.stringify(await userDoc(uid));
  const state = await run(getMyConsentState, {}, uid);
  assert.deepEqual(Object.keys(state).sort(), [
    "currentTermsVersion", "items", "reconsentRequired", "requiredWithdrawal", "serverNow", "termsVersion",
  ]);
  assert.equal(state.termsVersion, CURRENT_TERMS_VERSION);
  assert.equal(state.reconsentRequired, false);
  assert.equal(state.requiredWithdrawal, "account_withdrawal");
  const items = state.items as Array<Record<string, unknown>>;
  assert.deepEqual(items.map((entry) => entry.id), [...REQUIRED_TERMS_DOCUMENT_IDS, "marketing", "push", "email"]);
  for (const id of REQUIRED_TERMS_DOCUMENT_IDS) {
    assert.deepEqual(item(state, id), {
      id, kind: "required", state: "agreed", version: CURRENT_TERMS_VERSION, changedAtMs: T0,
      changeable: false, canGrant: false, scope: null,
    });
  }
  assert.deepEqual(item(state, "marketing"), {
    id: "marketing", kind: "optional", state: "agreed", version: CURRENT_TERMS_VERSION, changedAtMs: T0,
    changeable: true, canGrant: true, scope: "marketing_messages",
  });
  assert.equal(item(state, "push").state, "not_agreed");
  assert.equal(item(state, "push").canGrant, false);
  assert.equal(JSON.stringify(await userDoc(uid)), before, "reading writes nothing (no version bump, no acceptance)");

  // Suspended, banned and deletion-pending accounts read their own state too.
  for (const extra of [SANCTIONS.suspended, SANCTIONS.banned, { status: "deleting", isWithdrawn: true }]) {
    const restricted = fresh("u_state_r");
    await seedAccount(restricted, mailbox("stater"), { extra });
    assert.equal(item(await run(getMyConsentState, {}, restricted), "termsOfService").state, "agreed");
  }
  // An account without an acceptance record: nothing is invented.
  const legacy = fresh("u_state_l");
  await db.collection("users").doc(legacy).set({ status: "active", isActive: true, isStudentVerified: true });
  const empty = await run(getMyConsentState, {}, legacy);
  assert.equal(empty.termsVersion, null);
  assert.equal(empty.reconsentRequired, true);
  assert.equal(item(empty, "termsOfService").state, "not_recorded");
  assert.equal(item(empty, "termsOfService").changedAtMs, null);
  assert.equal((await userDoc(legacy))?.termsAcceptance, undefined);
  // No session, or a session without an account.
  assert.equal((await refused(run(getMyConsentState, {}))).code, "unauthenticated");
  assert.equal((await refused(run(getMyConsentState, {}, fresh("ghost")))).detail, "account_not_found");
  assert.equal((await refused(run(updateMyOptionalConsents, { changes: { marketing: false } }))).code, "unauthenticated");
});

test("R2: change, withdraw, repeat — an event is appended per change, the repeat writes nothing, earlier history and the accepted version are never touched", async () => {
  const uid = fresh("u_change");
  await seedAccount(uid, mailbox("change"));
  const recordBefore = ((await userDoc(uid)) ?? {}).termsAcceptance as Record<string, unknown>;

  const granted = await run(updateMyOptionalConsents, { changes: { marketing: true } }, uid);
  assert.equal(granted.status, "updated");
  assert.deepEqual(granted.changed, ["marketing"]);
  assert.equal(item(granted.state as Answer, "marketing").state, "agreed");
  const afterGrant = await events(uid);
  assert.equal(afterGrant.length, 1);
  assert.equal(afterGrant[0].granted, true);
  assert.equal(afterGrant[0].source, "session");
  const grantedAt = (afterGrant[0].at as Timestamp).toMillis();
  assert.ok(Math.abs(grantedAt - Date.now()) < 60_000, "server time of the change, not a past one");
  assert.equal(item(granted.state as Answer, "marketing").changedAtMs, grantedAt);

  // Idempotent repeat: distinguishable answer, no new event, no write.
  const snapshot = JSON.stringify(await userDoc(uid));
  const repeat = await run(updateMyOptionalConsents, { changes: { marketing: true } }, uid);
  assert.equal(repeat.status, "unchanged");
  assert.deepEqual(repeat.changed, []);
  assert.equal(JSON.stringify(await userDoc(uid)), snapshot);

  const withdrawn = await run(updateMyOptionalConsents, { changes: { marketing: false } }, uid);
  assert.equal(withdrawn.status, "updated");
  assert.equal(item(withdrawn.state as Answer, "marketing").state, "withdrawn");
  const afterWithdraw = await events(uid);
  assert.equal(afterWithdraw.length, 2);
  assert.deepEqual(afterWithdraw[0], afterGrant[0], "the earlier entry is exactly what it was");
  assert.deepEqual([afterWithdraw[1].seq, afterWithdraw[1].key, afterWithdraw[1].granted], [2, "marketing", false]);
  assert.equal((await run(updateMyOptionalConsents, { changes: { marketing: false } }, uid)).status, "unchanged");
  assert.equal((await events(uid)).length, 2);

  // The acceptance of the required terms is what it was: version, time, source, documents.
  const recordAfter = ((await userDoc(uid)) ?? {}).termsAcceptance as Record<string, unknown>;
  for (const key of ["schemaVersion", "version", "requiredDocumentIds", "acceptedAt", "source"]) {
    assert.deepEqual(recordAfter[key], recordBefore[key], `termsAcceptance.${key} untouched`);
  }
  assert.deepEqual(recordAfter.optionalConsents, { marketing: false, push: false, email: false });
  assert.ok((recordAfter.optionalUpdatedAt as Timestamp).toMillis() > T0);

  // Refusals are typed and write nothing.
  const cases: Array<[unknown, string, string]> = [
    [{ termsOfService: false }, "failed-precondition", "required_consent_needs_account_withdrawal"],
    [{ privacyPolicy: false, marketing: false }, "failed-precondition", "required_consent_needs_account_withdrawal"],
    [{ push: true }, "failed-precondition", "consent_not_offered"],
    [{ email: true }, "failed-precondition", "consent_not_offered"],
    [{ marketing: "false" }, "invalid-argument", "consent_changes_invalid"],
    [{ marketing: 0 }, "invalid-argument", "consent_changes_invalid"],
    [{ newsletter: true }, "invalid-argument", "consent_changes_invalid"],
    [{}, "invalid-argument", "consent_changes_invalid"],
    [undefined, "invalid-argument", "consent_changes_invalid"],
    [[["marketing", false]], "invalid-argument", "consent_changes_invalid"],
  ];
  const stable = JSON.stringify(await userDoc(uid));
  for (const [changes, code, detail] of cases) {
    assert.deepEqual(short(await refused(run(updateMyOptionalConsents, { changes }, uid))), { code, detail });
  }
  assert.equal(JSON.stringify(await userDoc(uid)), stable);
  // A stored `push: true` (never offered) can still be withdrawn.
  await db.collection("users").doc(uid).set({ termsAcceptance: { optionalConsents: { push: true } } }, { merge: true });
  assert.equal((await run(updateMyOptionalConsents, { changes: { push: false } }, uid)).status, "updated");
});

test("R2: new agreements are bounded per day, a withdrawal never is; a sanctioned account can withdraw but the gate is closed for it anyway", async () => {
  const uid = fresh("u_bound");
  await seedAccount(uid, mailbox("bound"));
  for (let i = 0; i < OPTIONAL_CONSENT_DAILY_GRANTS; i += 1) {
    assert.equal((await run(updateMyOptionalConsents, { changes: { marketing: true } }, uid)).status, "updated");
    assert.equal((await run(updateMyOptionalConsents, { changes: { marketing: false } }, uid)).status, "updated");
  }
  assert.deepEqual(short(await refused(run(updateMyOptionalConsents, { changes: { marketing: true } }, uid))), {
    code: "resource-exhausted", detail: "consent_rate_limited",
  });
  assert.equal((await events(uid)).length, OPTIONAL_CONSENT_DAILY_GRANTS * 2);
  // Yesterday's agreements do not count today.
  const log = await events(uid);
  const yesterday = Timestamp.fromMillis(Date.now() - 26 * 60 * 60 * 1000);
  await db.collection("users").doc(uid).update({ [OPTIONAL_CONSENT_EVENTS_FIELD]: log.map((entry) => ({ ...entry, at: yesterday })) });
  assert.equal((await run(updateMyOptionalConsents, { changes: { marketing: true } }, uid)).status, "updated");

  // The gate reads the CURRENT state on every call.
  assert.equal(marketingDeliveryAllowed(await userDoc(uid)), true);
  assert.equal(marketingDeliveryAllowed(await userDoc(uid), "push"), false, "channel consent never given");
  await db.collection("users").doc(uid).set({ notificationSettings: { marketing: false } }, { merge: true });
  assert.equal(marketingDeliveryAllowed(await userDoc(uid)), false, "the owner's own switch narrows it");
  await db.collection("users").doc(uid).set({ notificationSettings: { marketing: true } }, { merge: true });
  assert.equal(marketingDeliveryAllowed(await userDoc(uid)), true);
  await db.collection("users").doc(uid).set({ ...SANCTIONS.suspended }, { merge: true });
  assert.equal(marketingDeliveryAllowed(await userDoc(uid)), false, "a restricted account is never a marketing recipient");
  assert.equal((await run(updateMyOptionalConsents, { changes: { marketing: false } }, uid)).status, "updated", "a suspended account withdraws");
  await db.collection("users").doc(uid).set({ status: "active", isActive: true, loginDisabled: false }, { merge: true });
  assert.equal(marketingDeliveryAllowed(await userDoc(uid)), false, "withdrawn: the next message is not sent");
  assert.equal(marketingDeliveryAllowed(null), false);
  assert.equal(marketingDeliveryAllowed({ termsAcceptance: { optionalConsents: { marketing: "true" } }, status: "active" }), false);
});

test("R2: a second submission of the SAME terms version (re-consent callable or a returning sign-in with a stale device copy) changes nothing; a NEW version is recorded with a log entry", async () => {
  const uid = fresh("u_reconsent");
  const email = mailbox("reconsent");
  await seedAccount(uid, email, { optional: { marketing: true } });
  assert.equal((await run(updateMyOptionalConsents, { changes: { marketing: false } }, uid)).status, "updated");
  const snapshot = JSON.stringify(((await userDoc(uid)) ?? {}).termsAcceptance);
  const payload = (marketing: boolean) => ({
    version: CURRENT_TERMS_VERSION,
    acceptedDocumentIds: [...REQUIRED_TERMS_DOCUMENT_IDS],
    optionalConsents: { marketing },
  });

  // The device still holds the terms-screen copy with marketing ticked.
  assert.deepEqual(await run(recordTermsAcceptance, payload(true), uid), { recorded: true, version: CURRENT_TERMS_VERSION });
  assert.equal(JSON.stringify(((await userDoc(uid)) ?? {}).termsAcceptance), snapshot, "same version: not re-stamped, the withdrawal stands");
  const signedIn = await signIn(email, { optional: { marketing: true } });
  assert.equal(signedIn.appUserId, uid);
  assert.equal(JSON.stringify(((await userDoc(uid)) ?? {}).termsAcceptance), snapshot, "a returning sign-in does not bring the consent back");
  assert.equal((await events(uid)).length, 1);
  assert.equal(marketingDeliveryAllowed(await userDoc(uid)), false);

  // An account whose stored version is an older one accepts the current version.
  const old = fresh("u_reconsent_old");
  await seedAccount(old, mailbox("reconsentold"), { optional: { marketing: false } });
  await db.collection("users").doc(old).set({ termsAcceptance: { version: "2026-05-16" } }, { merge: true });
  assert.equal((await run(getMyConsentState, {}, old)).reconsentRequired, true);
  await run(recordTermsAcceptance, payload(true), old);
  const record = ((await userDoc(old)) ?? {}).termsAcceptance as Record<string, unknown>;
  assert.equal(record.version, CURRENT_TERMS_VERSION);
  assert.equal(record.source, "authenticated_reconsent");
  assert.ok((record.acceptedAt as Timestamp).toMillis() > T0, "the new version has its own acceptance time");
  assert.deepEqual(record.optionalConsents, { marketing: true, push: false, email: false });
  const log = await events(old);
  assert.deepEqual(
    log.map((entry) => [entry.seq, entry.key, entry.granted, entry.source, entry.termsVersion]),
    [[1, "marketing", true, "reconsent", CURRENT_TERMS_VERSION]]
  );
});

test("R4 / R1: the privacy-rights inquiry stays open for a sanctioned account's own session — one receipt per request, no chat room; the general inquiry stays closed", async () => {
  const uid = fresh("u_privacy");
  await seedAccount(uid, mailbox("privacy"), { sanction: "suspended" });
  const request = { clientRequestId: requestId("prv"), category: "privacy_deletion", content: "제 개인정보 삭제를 요청합니다." };
  const receipt = await run(submitPrivacyRightsInquiry, request, uid);
  assert.deepEqual(Object.keys(receipt).sort(), ["duplicate", "receiptNumber"]);
  assert.equal(receipt.duplicate, false);
  assert.deepEqual(await run(submitPrivacyRightsInquiry, request, uid), { receiptNumber: receipt.receiptNumber, duplicate: true });
  const cases = await db.collection("app_inquiries").where("inquirerId", "==", uid).get();
  assert.equal(cases.size, 1);
  assert.equal(cases.docs[0].get("channel"), "rights_session");
  assert.equal(cases.docs[0].get("category"), "privacy_deletion");
  assert.equal(cases.docs[0].get("supportRoomId"), null);
  assert.equal((await db.collection("chat_rooms").where("participantIds", "array-contains", uid).get()).size, 0);
  // The general inquiry is behind the active-account gate.
  await refused(run(submitInquiry, { clientRequestId: requestId("inq"), category: "계정", content: "일반 문의입니다.", allowOperationsFollowUp: true }, uid));
  assert.equal((await db.collection("app_inquiries").where("inquirerId", "==", uid).get()).size, 1);
  // Bounded input.
  for (const bad of [
    { ...request, clientRequestId: "short" },
    { ...request, clientRequestId: undefined },
  ]) {
    assert.equal((await refused(run(submitPrivacyRightsInquiry, bad, uid))).detail, "client_request_id_invalid");
  }
  for (const bad of [
    { ...request, clientRequestId: requestId("prv"), category: "anything" },
    { ...request, clientRequestId: requestId("prv"), content: "abc" },
    { ...request, clientRequestId: requestId("prv"), content: "가".repeat(4001) },
  ]) {
    assert.equal((await refused(run(submitPrivacyRightsInquiry, bad, uid))).detail, "privacy_inquiry_invalid");
  }
  assert.equal((await refused(run(submitPrivacyRightsInquiry, request))).code, "unauthenticated");
  assert.equal((await refused(run(submitPrivacyRightsInquiry, { ...request, clientRequestId: requestId("prv") }, fresh("ghost")))).detail, "account_not_found");
});

test("R1: no ticket, mail-link token or mailbox in any log line, case document or users document", async () => {
  const output = printed.join("");
  assert.ok(secrets.size > 40, "the run produced tickets and mailboxes to look for");
  for (const secret of secrets) {
    assert.equal(output.includes(secret), false, "a ticket / token / mailbox was printed");
  }
  assert.equal(output.includes("OPERATOR-MEMO"), false);
  assert.ok(output.includes("rights tickets claimed with a mail link"), "the log lines themselves were captured");
  const tickets = [...secrets].filter((value) => /^[A-Za-z0-9_-]{43}$/.test(value));
  for (const collection of ["app_inquiries", SAFETY_RIGHTS_TICKET_COLLECTION, SAFETY_APPEAL_TICKET_COLLECTION, SAFETY_APPEAL_COLLECTION, "avatarMediaCleanupRequests"]) {
    const serialized = JSON.stringify((await db.collection(collection).get()).docs.map((doc) => [doc.id, doc.data()]));
    for (const ticket of tickets) {
      assert.equal(serialized.includes(ticket), false, `raw ticket in ${collection}`);
    }
  }
});
