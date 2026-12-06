/**
 * Safety lifecycle through the REAL handlers (09 §2): withdrawal →
 * re-registration → sanction inheritance, replacing the RES-02 registry
 * suite. An account that withdraws leaves a safety identity (30 days for an
 * ordinary withdrawal, longer with a sanction or an open report); the same
 * mailbox registering again gets what that identity carries.
 *
 * Runs against the emulators: account deletion (cleanupAvatarMedia /
 * handleCleanupAvatarMediaRequest with the production executor), primary
 * e-mail issuance and completion, legacy verification issuance
 * (sendStudentVerificationEmail) and completion (completeStudentEmailLink),
 * the legacy Kakao sign-in bridge (createFirebaseCustomToken, Kakao HTTP
 * mocked) and the appeal callable (submitSafetyAppeal).
 *
 * Run (repo root, JDK 21) — a session of its own is not required, ids and
 * mailboxes are unique per run:
 *   npx tsc -p functions --outDir functions/.audit-lib
 *   firebase emulators:exec --only firestore,auth,storage --project demo-safe-flow "node --test functions/.audit-lib/sanctionIdentityRegistry.emulator-test.js"
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, test } from "node:test";

import type { Auth } from "firebase-admin/auth";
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

const PROJECT = process.env.GCLOUD_PROJECT ?? "demo-safe-flow";
const BUCKET = `${PROJECT}.appspot.com`;
const HMAC_KEY = "emulator-test-sanction-key-0123456789abcdef";
process.env.SANCTION_IDENTITY_HMAC_KEY = HMAC_KEY;
process.env.ONBOARDING_PHOTO_BUCKET = BUCKET;
process.env.RESEND_API_KEY = "test-resend-key";
process.env.RESEND_FROM_EMAIL = "noreply@example.test";
process.env.RESEND_REPLY_TO = "";
process.env.KAKAO_APP_ID = "1234567";
{
  // index.ts calls initializeApp() with the ambient config; the deletion
  // executor needs a default bucket.
  let config: Record<string, unknown> = {};
  try {
    config = JSON.parse(process.env.FIREBASE_CONFIG ?? "{}") as Record<string, unknown>;
  } catch (_) {
    config = {};
  }
  process.env.FIREBASE_CONFIG = JSON.stringify({
    projectId: PROJECT,
    storageBucket: BUCKET,
    ...config,
  });
}

// Everything the process prints is kept so the last test can prove that no
// mailbox and no hash was ever logged.
const printed: string[] = [];
for (const stream of [process.stdout, process.stderr]) {
  const original = stream.write.bind(stream);
  stream.write = ((chunk: unknown, ...rest: unknown[]) => {
    printed.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
    return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof stream.write;
}

// Outbound HTTP: Resend is stubbed, Kakao is mocked, nothing else is allowed
// except the emulators.
let kakaoMemberId = "";
let mailsDelivered = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: unknown, init?: unknown) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as { url: string }).url;
  if (url.startsWith("https://api.resend.com/")) {
    mailsDelivered += 1;
    return new Response(JSON.stringify({ id: "stub-message" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  if (url.endsWith("/v1/user/access_token_info")) {
    return { ok: true, status: 200, json: async () => ({ id: Number(kakaoMemberId), app_id: 1234567, expires_in: 100 }) };
  }
  if (url.endsWith("/v2/user/me")) {
    return { ok: true, status: 200, json: async () => ({ id: Number(kakaoMemberId) }) };
  }
  if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(url)) {
    return (realFetch as (a: unknown, b?: unknown) => Promise<Response>)(input, init);
  }
  throw new Error("unexpected outbound request in the safety lifecycle test");
}) as unknown as typeof fetch;

// index.ts performs initializeApp(); import only after the environment is set.
import {
  cleanupAvatarMedia,
  createFirebaseCustomToken,
  sendStudentVerificationEmail,
  submitInquiry,
} from "./index";
import { classifyAccountState } from "./accountStatePolicy";
import { createSubmitSafetyAppealFunction } from "./safety/appeals";
import { runSafetyRetention } from "./safety/retentionEngine";
import {
  SAFETY_APPEAL_COLLECTION,
  SAFETY_BLOCK_CARRYOVER_COLLECTION,
  SAFETY_SANCTION_COLLECTION,
} from "./safety/identity";
import { confirmSafetySanction, listIdentityCaseHistory } from "./safety/store";
import {
  createAvatarCleanupFirestoreExecutor,
  handleCleanupAvatarMediaRequest,
  type CleanupOperation,
} from "./avatarCleanup";
import { createCompleteStudentEmailLinkFunction } from "./emailLinkCompletion";
import {
  CURRENT_TERMS_VERSION,
  REQUIRED_TERMS_DOCUMENT_IDS,
  createCompletePrimaryStudentEmailAuthFunction,
  createSendPrimaryStudentEmailLinkFunction,
} from "./primaryEmailAuth";
import {
  SANCTION_IDENTITY_REGISTRY_COLLECTION,
  computeSanctionIdentityHmac,
  liftSanctionIdentityForMailbox,
  sanctionIdentityDocId,
  type SanctionIdentityPartition,
} from "./sanctionIdentityRegistry";
import { studentEmailBindingId } from "./studentEmailBinding";

const db = getFirestore();
let seq = 0;
const fresh = (p: string) => `${p}_safeflow_${Date.now().toString(36)}_${++seq}`;
// The "mbx" prefix keeps a mailbox local part from ever being a substring
// of a uid (uids are legitimately logged, mailboxes never are).
const mailbox = (p: string) => `mbx${p}${Date.now().toString(36)}x${++seq}@yonsei.ac.kr`;
const sensitive = new Set<string>();

type Runnable = { run: (req: never) => Promise<unknown> };
type Outcome = { ok: true; value: Record<string, unknown> } | { ok: false; code: string; detail: unknown; message: string };

async function outcome(p: Promise<unknown>): Promise<Outcome> {
  try {
    return { ok: true, value: (await p) as Record<string, unknown> };
  } catch (error) {
    assert.ok(error instanceof HttpsError, `expected HttpsError, got ${String(error)}`);
    const details = error.details as { detail?: unknown } | undefined;
    return { ok: false, code: error.code, detail: details?.detail ?? null, message: error.message };
  }
}

function registryId(email: string, partition: SanctionIdentityPartition = "production"): string {
  const hmac = computeSanctionIdentityHmac({ key: HMAC_KEY, partition, normalizedMailbox: email });
  sensitive.add(hmac);
  return sanctionIdentityDocId(1, hmac);
}

async function registryEntry(email: string, partition: SanctionIdentityPartition = "production") {
  const snap = await db.collection(SANCTION_IDENTITY_REGISTRY_COLLECTION).doc(registryId(email, partition)).get();
  return snap.exists ? ((snap.data() ?? {}) as Record<string, unknown>) : null;
}

/** The sanction summaries of a mailbox's identity, by kind. */
async function sanctionKinds(email: string): Promise<string[]> {
  const entry = await registryEntry(email);
  return Object.values((entry?.sanctions ?? {}) as Record<string, { kind: string }>).map((s) => s.kind).sort();
}

const SANCTIONS: Record<string, Record<string, unknown>> = {
  banned: {
    status: "banned", loginDisabled: true, isActive: false,
    moderationActionType: "permanent_ban", moderationActionReason: "test", moderationActionedBy: "op",
  },
  suspended: {
    status: "suspended", loginDisabled: true, isActive: false,
    moderationActionType: "indefinite_suspension", moderationActionReason: "test", moderationActionedBy: "op",
  },
};

/** A verified account holding `email`, exactly as the sign-up paths leave it. */
async function seedVerifiedAccount(uid: string, email: string, extra: Record<string, unknown> = {}) {
  sensitive.add(email);
  sensitive.add(email.split("@")[0]);
  sensitive.add(studentEmailBindingId(email));
  await Promise.all([
    db.collection("users").doc(uid).set({
      kakaoUserId: uid, nickname: `nick-${uid}`, status: "active", isActive: true,
      studentEmail: email, isStudentVerified: true, ...extra,
    }),
    db.collection("studentEmailBindings").doc(studentEmailBindingId(email)).set({
      appUserId: uid, emailHash: studentEmailBindingId(email), status: "confirmed",
    }),
  ]);
}

async function sanction(uid: string, kind: "banned" | "suspended", extra: Record<string, unknown> = {}) {
  await db.collection("users").doc(uid).set(
    { ...SANCTIONS[kind], moderationActionedAt: Timestamp.now(), ...extra },
    { merge: true }
  );
}

function deleteAccount(uid: string, requestId = fresh("delreq")) {
  return (cleanupAvatarMedia as unknown as Runnable).run({
    data: { clientRequestId: requestId, reason: "account_deletion" },
    auth: { uid, token: {} },
    rawRequest: {},
  } as never);
}

async function assertFullyDeleted(uid: string, email: string) {
  assert.equal((await db.collection("users").doc(uid).get()).exists, false, "users doc deleted");
  assert.equal(
    (await db.collection("studentEmailBindings").doc(studentEmailBindingId(email)).get()).exists,
    false,
    "mailbox binding deleted"
  );
}

// ---- sign-up paths ----------------------------------------------------------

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
const completeLegacy = createCompleteStudentEmailLinkFunction(db, fakeAuth) as unknown as Runnable;
let linksGenerated = 0;
let primaryMailsDelivered = 0;
const sendPrimary = createSendPrimaryStudentEmailLinkFunction({
  db,
  secrets: [],
  requireSender: () => ({ from: "noreply@example.test" }),
  readApiKey: () => "test-resend-key",
  generateActionLink: async () => {
    linksGenerated += 1;
    return "https://example.test/action-link";
  },
  deliverEmail: async () => {
    primaryMailsDelivered += 1;
    return "stub-message";
  },
}) as unknown as Runnable;

/** Primary e-mail sign-in completion by a Firebase-verified session for `email`. */
async function primaryComplete(email: string): Promise<Outcome & { authUid: string }> {
  const authUid = fresh("mailuid");
  emailByAuthUid[authUid] = email;
  const token = fresh("ptok");
  const now = Date.now();
  await db.collection("emailLinkTokens").doc(token).set({
    email, purpose: "primary_auth",
    createdAt: Timestamp.fromMillis(now), expiresAt: Timestamp.fromMillis(now + 30 * 60 * 1000),
    termsVersion: CURRENT_TERMS_VERSION, termsAcceptedAt: Timestamp.fromMillis(now), termsOptionalConsents: {},
  });
  const result = await outcome(
    completePrimary.run({ data: { token }, auth: { uid: authUid, token: { email, email_verified: true } }, rawRequest: {} } as never)
  );
  return { ...result, authUid };
}

function primarySend(email: string, requestId = fresh("preq").padEnd(16, "0")) {
  return outcome(
    sendPrimary.run({
      data: {
        email, requestId,
        termsAcceptance: { version: CURRENT_TERMS_VERSION, acceptedDocumentIds: [...REQUIRED_TERMS_DOCUMENT_IDS] },
      },
      rawRequest: {},
    } as never)
  );
}

async function seedKakaoShell(uid: string) {
  await db.collection("users").doc(uid).set({ kakaoUserId: uid, status: "active", isActive: true });
}

function legacySend(uid: string, email: string) {
  return outcome(
    (sendStudentVerificationEmail as unknown as Runnable).run({
      data: { email, requestId: fresh("lreq").padEnd(16, "0") },
      auth: { uid, token: {} },
      rawRequest: {},
    } as never)
  );
}

async function legacyComplete(kakaoUid: string, email: string) {
  const authUid = fresh("mailuid");
  emailByAuthUid[authUid] = email;
  const token = fresh("ltok");
  const now = Date.now();
  await db.collection("emailLinkTokens").doc(token).set({
    email, kakaoUserId: kakaoUid,
    createdAt: Timestamp.fromMillis(now), expiresAt: Timestamp.fromMillis(now + 30 * 60 * 1000),
  });
  return outcome(
    completeLegacy.run({ data: { token }, auth: { uid: authUid, token: { email, email_verified: true } }, rawRequest: {} } as never)
  );
}

/** The `details` of a refused legacy completion (FND-SAFE-2: sanction notice + appeal ticket). */
async function legacyRefusalDetails(kakaoUid: string, email: string): Promise<Record<string, unknown>> {
  const authUid = fresh("mailuid");
  emailByAuthUid[authUid] = email;
  const token = fresh("ltok");
  const now = Date.now();
  await db.collection("emailLinkTokens").doc(token).set({
    email, kakaoUserId: kakaoUid,
    createdAt: Timestamp.fromMillis(now), expiresAt: Timestamp.fromMillis(now + 30 * 60 * 1000),
  });
  try {
    await completeLegacy.run({ data: { token }, auth: { uid: authUid, token: { email, email_verified: true } }, rawRequest: {} } as never);
  } catch (error) {
    assert.ok(error instanceof HttpsError);
    return (error.details ?? {}) as Record<string, unknown>;
  }
  return {};
}

const REJOIN = { ok: false, code: "failed-precondition", detail: "rejoin_restricted" };
const pick = (o: Outcome) => (o.ok ? { ok: true } : { ok: false, code: o.code, detail: o.detail });
const DAY = 24 * 60 * 60 * 1000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const userDoc = async (uid: string) =>
  ((await db.collection("users").doc(uid).get()).data() ?? null) as Record<string, unknown> | null;
const submitAppeal = createSubmitSafetyAppealFunction(db, fakeAuth) as unknown as Runnable;
const RESTRICTION_FIELDS = ["suspensionEndsAt", "moderationSanctionId", "moderationActionType", "moderationCategoryCode"];
const UNAVAILABLE = { ok: false, code: "unavailable", detail: "sanction_registry_unavailable" };
const NOT_AVAILABLE = { ok: false, code: "already-exists", detail: "bound_to_other_account" };

/** The registration response of a mailbox owner never shows what the server linked. */
function assertNoLinkageDisclosed(result: Outcome, ...secrets: string[]) {
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const text = JSON.stringify(result.value);
  for (const secret of secrets) {
    assert.equal(text.includes(secret), false, "prior uid / identity id / case id in a client response");
  }
  for (const key of Object.keys(result.value)) {
    assert.equal(/prior|identity|sanction|rejoin|carry|withdraw/i.test(key), false, `response key ${key}`);
  }
}

// ---- tests ------------------------------------------------------------------

test("ordinary withdrawal: a minimal 30-day identity and nothing else; the same mailbox registers again at once with normal access (primary, legacy send, legacy completion)", async () => {
  const uid = fresh("u_plain");
  const email = mailbox("plain");
  await seedVerifiedAccount(uid, email);
  const before = Date.now();
  assert.equal(((await deleteAccount(uid)) as { status: string }).status, "completed");
  await assertFullyDeleted(uid, email);

  const entry = await registryEntry(email);
  assert.ok(entry, "the withdrawal leaves its identity");
  assert.equal(entry.retentionCategory, "ordinary_withdrawal_identity");
  assert.equal(entry.status, "none");
  assert.deepEqual(entry.sanctions, {});
  assert.deepEqual(entry.openCaseIds, []);
  assert.deepEqual(entry.priorUids, [uid], "the old uid stays resolvable, server-side only");
  assert.equal(entry.currentUid, null);
  assert.equal(entry.withdrawalCount, 1);
  assert.equal(entry.legalHold, false);
  assert.equal(entry.reviewRequiredAt, null);
  assert.equal(entry.purgeStatus, "retained");
  const withdrawnAt = (entry.lastWithdrawnAt as Timestamp).toMillis();
  assert.ok(withdrawnAt >= before);
  assert.equal((entry.expiresAt as Timestamp).toMillis(), withdrawnAt + 30 * DAY, "30 days from the COMPLETION of the withdrawal");
  assert.equal((entry.retentionStartedAt as Timestamp).toMillis(), withdrawnAt);
  // No raw e-mail, nickname, profile or reversible hash on the document.
  const serialized = JSON.stringify(entry) + registryId(email);
  for (const forbidden of [email, email.split("@")[0], `nick-${uid}`, studentEmailBindingId(email), createHash("sha256").update(email).digest("hex")]) {
    assert.equal(serialized.includes(forbidden), false, "identity document carries no mailbox / nickname / plain hash");
  }
  assert.equal((await db.collection(SAFETY_SANCTION_COLLECTION).where("subjectUid", "==", uid).get()).size, 0);

  // Not a 30-day re-registration ban: the mailbox registers immediately.
  const again = await primaryComplete(email);
  assertNoLinkageDisclosed(again, uid, registryId(email));
  assert.equal(again.ok && again.value.isNewUser, true);
  const created = await userDoc(again.authUid);
  assert.equal(classifyAccountState(created), "active");
  for (const field of RESTRICTION_FIELDS) {
    assert.equal(created?.[field], undefined, `no restriction field on the new account (${field})`);
  }
  assert.equal(JSON.stringify(created).includes(uid), false, "no prior uid on the new account");
  const linked = await registryEntry(email);
  assert.equal(linked?.currentUid, again.authUid, "linked server-side to the new uid");
  assert.deepEqual(linked?.priorUids, [uid]);

  // Legacy verification path, another ordinary withdrawal.
  const uid2 = fresh("u_plain2");
  const email2 = mailbox("plain2");
  await seedVerifiedAccount(uid2, email2);
  await deleteAccount(uid2);
  assert.equal((await registryEntry(email2))?.status, "none");
  const shell = fresh("kshell");
  await seedKakaoShell(shell);
  const before2 = mailsDelivered;
  assert.equal((await legacySend(shell, email2)).ok, true);
  assert.equal(mailsDelivered, before2 + 1);
  assert.equal((await legacyComplete(shell, email2)).ok, true);
  assert.equal(classifyAccountState(await userDoc(shell)), "active");
  assert.equal((await registryEntry(email2))?.currentUid, shell);
});

test("permanently banned account deleted -> re-registration is refused with the generic rejoin refusal; a different mailbox is accepted", async () => {
  const uid = fresh("u_banned");
  const email = mailbox("banned");
  await seedVerifiedAccount(uid, email);
  await sanction(uid, "banned");
  await deleteAccount(uid);
  await assertFullyDeleted(uid, email);

  const entry = await registryEntry(email);
  assert.equal(entry?.status, "active");
  assert.equal(entry?.retentionCategory, "permanent_ban_guard");
  assert.equal(entry?.expiresAt, null, "a ban guard has no expiry");
  assert.ok(entry?.reviewRequiredAt instanceof Timestamp, "but it has a review date");
  assert.deepEqual(await sanctionKinds(email), ["permanent_ban"]);
  const sanctionDocs = await db.collection(SAFETY_SANCTION_COLLECTION).where("subjectUid", "==", uid).get();
  assert.equal(sanctionDocs.size, 1);
  const sanctionDoc = sanctionDocs.docs[0].data();
  assert.equal(sanctionDoc.kind, "permanent_ban");
  assert.equal(sanctionDoc.source, "legacy_user_doc");
  assert.equal(sanctionDoc.identityId, registryId(email));
  const sanctionText = JSON.stringify(sanctionDoc);
  for (const forbidden of [email, email.split("@")[0], `nick-${uid}`, "moderationActionReason", "moderationActionedBy"]) {
    assert.equal(sanctionText.includes(forbidden), false, "no mailbox, no nickname, no operator, no free-text reason on the sanction");
  }

  const refused = await primaryComplete(email);
  assert.deepEqual(pick(refused), REJOIN);
  assert.equal((await db.collection("users").doc(refused.authUid).get()).exists, false, "no account created");
  assert.equal((await db.collection("studentEmailBindings").doc(studentEmailBindingId(email)).get()).exists, false, "no binding created");
  assert.equal((await registryEntry(email))?.currentUid, null);
  if (!refused.ok) {
    assert.equal(/정지|제재|신고|ban/i.test(refused.message), false, "the refusal does not say why");
  }

  assert.equal((await primaryComplete(mailbox("other"))).ok, true, "a different mailbox is a different identity (stated limit)");
});

test("indefinitely suspended account deleted -> the new account exists but is suspended, and stays refused at the next sign-in", async () => {
  const uid = fresh("u_susp");
  const email = mailbox("susp");
  await seedVerifiedAccount(uid, email);
  await sanction(uid, "suspended");
  await deleteAccount(uid);
  assert.deepEqual(await sanctionKinds(email), ["suspension"]);

  const created = await primaryComplete(email);
  assertNoLinkageDisclosed(created, uid, registryId(email));
  const data = await userDoc(created.authUid);
  assert.equal(data?.status, "suspended");
  assert.equal(data?.loginDisabled, true);
  assert.equal(data?.isActive, false);
  assert.equal(data?.moderationActionType, "indefinite_suspension");
  assert.equal(data?.suspensionEndsAt, undefined);
  assert.equal(classifyAccountState(data), "suspended");
  for (const field of ["moderationActionReason", "moderationActionedBy", "priorUids", "identityId"]) {
    assert.equal(data?.[field], undefined, `the user-readable document carries no ${field}`);
  }
  assert.equal(JSON.stringify(data).includes(uid), false, "no prior uid on the new account");
  assert.equal((await primaryComplete(email)).ok, false, "a suspended account is not re-entered");
  assert.equal(classifyAccountState(await userDoc(created.authUid)), "suspended");
});

test("timed suspension: the new account is suspended until the ORIGINAL end time (never restarted), then has normal access without anyone lifting it", async () => {
  const uid = fresh("u_timed");
  const email = mailbox("timed");
  await seedVerifiedAccount(uid, email);
  const endsAtMs = Date.now() + 12_000;
  const sanctionId = fresh("san");
  const confirmed = await confirmSafetySanction(db, {
    sanctionId, subject: { uid }, kind: "suspension", categoryCode: "harassment", endsAtMs,
  });
  assert.equal(confirmed.appliedToUid, uid);
  assert.equal((await userDoc(uid))?.status, "suspended");

  await deleteAccount(uid); // a suspended account may still withdraw
  await assertFullyDeleted(uid, email);
  const created = await primaryComplete(email);
  assertNoLinkageDisclosed(created, uid, registryId(email), sanctionId);
  const data = await userDoc(created.authUid);
  assert.equal(data?.status, "suspended");
  assert.equal(data?.moderationActionType, "temporary_suspension");
  assert.equal(data?.moderationCategoryCode, "harassment");
  assert.equal((data?.suspensionEndsAt as Timestamp).toMillis(), endsAtMs, "the original end time, not a new period");
  assert.equal(classifyAccountState(data, endsAtMs - 1), "suspended");
  assert.equal(classifyAccountState(data, endsAtMs), "active", "ended exactly at the end time");
  assert.equal((await registryEntry(email))?.currentUid, created.authUid);

  await sleep(Math.max(0, endsAtMs - Date.now()) + 50);
  // Nobody wrote anything: the stored document still says suspended, the
  // classifier (every callable gate) already says active.
  assert.equal((await userDoc(created.authUid))?.status, "suspended");
  assert.equal(classifyAccountState(await userDoc(created.authUid)), "active");
  // The next sign-in is accepted and normalises the document.
  const back = await primaryComplete(email);
  assert.equal(back.ok, true);
  assert.equal(back.ok && back.value.appUserId, created.authUid);
  assert.equal(back.ok && back.value.isNewUser, false);
  const normalised = await userDoc(created.authUid);
  assert.equal(normalised?.status, "active");
  assert.equal(normalised?.loginDisabled, false);
  assert.equal(normalised?.isActive, true);
  assert.equal(normalised?.suspensionEndsAt, undefined);
  // The record of the suspension is kept for 1 year after its end.
  const record = (await db.collection(SAFETY_SANCTION_COLLECTION).doc(sanctionId).get()).data();
  assert.equal(record?.retentionCategory, "suspension_record");
  assert.equal((record?.retentionStartedAt as Timestamp).toMillis(), endsAtMs);
});

test("a suspension that ended before the re-registration is not inherited: normal access", async () => {
  const uid = fresh("u_ended");
  const email = mailbox("ended");
  await seedVerifiedAccount(uid, email);
  const endsAtMs = Date.now() + 1500;
  await confirmSafetySanction(db, { sanctionId: fresh("san"), subject: { uid }, kind: "suspension", categoryCode: "spam", endsAtMs });
  await deleteAccount(uid);
  await sleep(Math.max(0, endsAtMs - Date.now()) + 50);
  const created = await primaryComplete(email);
  assert.equal(created.ok, true);
  const data = await userDoc(created.authUid);
  assert.equal(classifyAccountState(data), "active");
  for (const field of RESTRICTION_FIELDS) assert.equal(data?.[field], undefined, field);
});

test("primary e-mail issuance treats a banned mailbox like any other: same response, link generated and delivered (the owner must be able to prove control to appeal)", async () => {
  const uid = fresh("u_issue");
  const email = mailbox("issue");
  await seedVerifiedAccount(uid, email);
  await sanction(uid, "banned");
  await deleteAccount(uid);
  const control = mailbox("control");
  sensitive.add(control);
  const linksBefore = linksGenerated;
  const mailsBefore = primaryMailsDelivered;
  const banned = await primarySend(email);
  const ordinary = await primarySend(control);
  assert.equal(banned.ok, true);
  assert.deepEqual(banned, ordinary, "no existence oracle on the pre-login endpoint");
  assert.equal(linksGenerated, linksBefore + 2);
  assert.equal(primaryMailsDelivered, mailsBefore + 2);
  assert.deepEqual(pick(await primaryComplete(email)), REJOIN, "and the ban is enforced at completion");
});

test("legacy student verification path: a reservation is refused for a banned AND for a suspended mailbox with the 'not available' shape; completion binds what the identity carries", async () => {
  for (const kind of ["banned", "suspended"] as const) {
    const uid = fresh(`u_leg_${kind}`);
    const email = mailbox(`leg${kind}`);
    await seedVerifiedAccount(uid, email);
    await sanction(uid, kind);
    await deleteAccount(uid);
    const shell = fresh("kshell");
    await seedKakaoShell(shell);
    const before = mailsDelivered;
    assert.deepEqual(pick(await legacySend(shell, email)), NOT_AVAILABLE, kind);
    assert.equal(mailsDelivered, before, "no mail for a reservation that was refused");
    const completed = await legacyComplete(shell, email);
    if (kind === "banned") {
      // FND-SAFE-2 (MOD M5): the completion is only reached with a Firebase
      // session whose VERIFIED e-mail is this mailbox, so its owner is told
      // the truth and handed an appeal ticket (a banned account has no other
      // way to appeal). The reservation above — any signed-in account, any
      // address, no proof — keeps the "not available" shape: no oracle.
      assert.deepEqual(pick(completed), REJOIN);
      const details = await legacyRefusalDetails(shell, email);
      assert.equal(details.detail, "rejoin_restricted");
      assert.equal((details.sanction as { kind?: string }).kind, "permanent_ban");
      assert.match(String((details.appeal as { ticket?: string }).ticket), /^[A-Za-z0-9_-]{43}$/);
      assert.ok(!JSON.stringify(details).includes(email), "the refusal does not echo the address");
      assert.notEqual((await userDoc(shell))?.isStudentVerified, true);
    } else {
      // The server completion binds the mailbox and applies the suspension.
      assert.equal(completed.ok, true);
      assert.equal((await userDoc(shell))?.status, "suspended");
      assert.equal((await registryEntry(email))?.currentUid, shell);
    }
  }
});

test("Kakao login path: the sign-in itself carries no mailbox and is not blocked; verifying the banned mailbox is", async () => {
  kakaoMemberId = String(4_100_000_000 + Math.floor(Math.random() * 1_000_000));
  const uid = kakaoMemberId;
  const email = mailbox("kakao");
  await seedVerifiedAccount(uid, email);
  await sanction(uid, "banned");
  await deleteAccount(uid);
  await assertFullyDeleted(uid, email);
  assert.ok(await registryEntry(email));

  const login = await outcome((createFirebaseCustomToken as unknown as Runnable).run({ data: { accessToken: "kakao-token" }, rawRequest: {} } as never));
  assert.equal(login.ok, true, "a Kakao sign-in has no mailbox to match");
  assert.equal(login.ok && login.value.created, true, "a fresh, unverified shell");
  assert.equal(login.ok && login.value.isStudentVerified, false);

  assert.deepEqual(pick(await legacySend(uid, email)), NOT_AVAILABLE, "no proof of the mailbox: the 'not available' shape");
  // with the mailbox proven (verified e-mail-link session): the refusal names the restriction (FND-SAFE-2)
  assert.deepEqual(pick(await legacyComplete(uid, email)), REJOIN);
  assert.notEqual((await db.collection("users").doc(uid).get()).get("isStudentVerified"), true, "the re-created account stays unverified");
});

test("lift (operator, legacy names): a lifted suspension is no longer inherited; a permanent ban is lifted only by the explicit option", async () => {
  const suspendedEmail = mailbox("liftsusp");
  const bannedEmail = mailbox("liftban");
  for (const [email, kind] of [[suspendedEmail, "suspended"], [bannedEmail, "banned"]] as const) {
    const uid = fresh("u_lift");
    await seedVerifiedAccount(uid, email);
    await sanction(uid, kind);
    await deleteAccount(uid);
  }
  assert.deepEqual(await liftSanctionIdentityForMailbox(db, suspendedEmail), { lifted: 1, skippedPermanentBan: 0 });
  assert.equal((await registryEntry(suspendedEmail))?.status, "lifted");
  const created = await primaryComplete(suspendedEmail);
  assert.equal(created.ok, true);
  assert.equal(classifyAccountState(await userDoc(created.authUid)), "active");

  assert.deepEqual(await liftSanctionIdentityForMailbox(db, bannedEmail), { lifted: 0, skippedPermanentBan: 1 });
  assert.deepEqual(pick(await primaryComplete(bannedEmail)), REJOIN);
  assert.deepEqual(await liftSanctionIdentityForMailbox(db, bannedEmail, { includePermanentBan: true }), { lifted: 1, skippedPermanentBan: 0 });
  assert.equal((await primaryComplete(bannedEmail)).ok, true);
  assert.deepEqual(await liftSanctionIdentityForMailbox(db, bannedEmail, { includePermanentBan: true }), { lifted: 0, skippedPermanentBan: 0 }, "idempotent");
});

test("Play Review partition isolation: a review-partition identity never restricts a production mailbox", async () => {
  const uid = fresh("u_review");
  const email = mailbox("review");
  await seedVerifiedAccount(uid, email, { dataPartition: "play_review" });
  await sanction(uid, "banned");
  await deleteAccount(uid);
  const review = await registryEntry(email, "play_review");
  assert.equal(review?.dataPartition, "play_review");
  assert.equal(review?.status, "active");
  assert.equal(await registryEntry(email, "production"), null, "the partition is part of the hash");
  assert.notEqual(registryId(email, "play_review"), registryId(email, "production"));
  const production = await primaryComplete(email);
  assert.equal(production.ok, true);
  assert.equal(classifyAccountState(await userDoc(production.authUid)), "active");
  assert.equal((await registryEntry(email, "play_review"))?.currentUid, null, "the review identity is not linked to a production account");
});

test("duplicate triggers: concurrent and repeated deletions of one account leave exactly one identity, one sanction and one withdrawal", async () => {
  const uid = fresh("u_dup");
  const email = mailbox("dup");
  await seedVerifiedAccount(uid, email);
  await sanction(uid, "banned");
  const results = await Promise.allSettled([deleteAccount(uid), deleteAccount(uid), deleteAccount(uid)]);
  assert.ok(results.some((r) => r.status === "fulfilled"));
  await deleteAccount(uid).catch(() => undefined);
  await assertFullyDeleted(uid, email);
  const entry = await registryEntry(email);
  assert.deepEqual(entry?.priorUids, [uid]);
  assert.equal(entry?.withdrawalCount, 1);
  assert.deepEqual(await sanctionKinds(email), ["permanent_ban"]);
  assert.equal((await db.collection(SAFETY_SANCTION_COLLECTION).where("subjectUid", "==", uid).get()).size, 1);
});

test("partial failure and resume: the identity is durable before any identity document is deleted, and a retry completes without restarting the clock at the lock", async () => {
  const uid = fresh("u_resume");
  const email = mailbox("resume");
  await seedVerifiedAccount(uid, email);
  await sanction(uid, "suspended");

  const applied: string[] = [];
  let failOnce = true;
  const failing = handleCleanupAvatarMediaRequest(
    {
      firestore: db,
      resolveUser: async () => { throw new Error("not used for account_deletion"); },
      executorFactory: (firestore, executorUid, authUid, options) => {
        const real = createAvatarCleanupFirestoreExecutor(firestore, executorUid, authUid, options);
        return {
          load: real.load,
          async apply(operation: CleanupOperation) {
            // First identity-document deletion of the pipeline.
            if (failOnce && operation.kind === "deleteUserPrivate") {
              failOnce = false;
              throw new Error("injected failure before the identity documents are deleted");
            }
            applied.push(operation.kind);
            await real.apply(operation);
          },
        };
      },
    },
    { auth: { uid, token: {} } as never, data: { clientRequestId: fresh("delreq"), reason: "account_deletion" } }
  );
  assert.equal((await outcome(failing)).ok, false);
  assert.ok(applied.includes("lockAccountForDeletion"));
  assert.equal(applied.includes("deleteStudentEmailBinding"), false);

  // State after the crash: locked, identity + sanction recorded, nothing identifying deleted yet.
  const locked = (await db.collection("users").doc(uid).get()).data() ?? {};
  assert.equal(locked.status, "deleting", "the lock overwrote status:suspended");
  assert.equal(locked.deletionLockSanction, "suspension");
  const first = await registryEntry(email);
  assert.deepEqual(await sanctionKinds(email), ["suspension"], "the sanction was captured in the same transaction as the lock");
  assert.deepEqual(first?.priorUids, [uid]);
  assert.equal(first?.lastWithdrawnAt, null, "the withdrawal has not completed");
  assert.ok(first?.withdrawalStartedAt instanceof Timestamp);
  assert.equal((await db.collection("studentEmailBindings").doc(studentEmailBindingId(email)).get()).exists, true);
  assert.equal((await primaryComplete(email)).ok, false, "refused while the half-deleted account exists");

  await sleep(30);
  await deleteAccount(uid);
  await assertFullyDeleted(uid, email);
  const second = await registryEntry(email);
  assert.deepEqual(await sanctionKinds(email), ["suspension"], "the resumed run still sees the sanction behind status:deleting");
  assert.equal(second?.withdrawalCount, 1);
  assert.equal(
    (second?.withdrawalStartedAt as Timestamp).toMillis(),
    (first?.withdrawalStartedAt as Timestamp).toMillis(),
    "the lock time is kept across the retry",
  );
  assert.ok((second?.lastWithdrawnAt as Timestamp).toMillis() > (first?.withdrawalStartedAt as Timestamp).toMillis());
});

test("a sanction applied AFTER the deletion lock is still captured before the users document disappears", async () => {
  const uid = fresh("u_late");
  const email = mailbox("late");
  await seedVerifiedAccount(uid, email);

  let atLock: string[] | null = null;
  await handleCleanupAvatarMediaRequest(
    {
      firestore: db,
      resolveUser: async () => { throw new Error("not used"); },
      executorFactory: (firestore, executorUid, authUid, options) => {
        const real = createAvatarCleanupFirestoreExecutor(firestore, executorUid, authUid, options);
        return {
          load: real.load,
          async apply(operation: CleanupOperation) {
            if (operation.kind === "deletePublicUser") {
              // Moderation decision racing the deletion (decideCommunityReport's write shape).
              atLock = await sanctionKinds(email);
              await sanction(uid, "banned");
            }
            await real.apply(operation);
          },
        };
      },
    },
    { auth: { uid, token: {} } as never, data: { clientRequestId: fresh("delreq"), reason: "account_deletion" } }
  );
  assert.deepEqual(atLock, [], "an ordinary identity at lock time");
  assert.deepEqual(await sanctionKinds(email), ["permanent_ban"]);
  assert.deepEqual(pick(await primaryComplete(email)), REJOIN);
});

test("report then immediate withdrawal: the open report keeps the identity past 30 days; the report alone restricts nothing", async () => {
  const uid = fresh("u_reported");
  const reporter = fresh("u_reporter");
  const email = mailbox("reported");
  await seedVerifiedAccount(uid, email);
  const reportRef = db.collection("reports").doc(fresh("rep"));
  await reportRef.set({ reporterId: reporter, reportedId: uid, status: "pending", reason: "spam", createdAt: Timestamp.now() });
  const closedRef = db.collection("reports").doc(fresh("rep"));
  await closedRef.set({ reporterId: reporter, reportedId: uid, status: "dismissed", reason: "spam", createdAt: Timestamp.now() });

  await deleteAccount(uid); // withdrawal is allowed and does not cancel the report
  await assertFullyDeleted(uid, email);
  assert.equal((await reportRef.get()).get("status"), "pending", "the report is untouched");
  const entry = await registryEntry(email);
  assert.deepEqual(entry?.openCaseIds, [reportRef.id], "only the OPEN report is linked");
  assert.equal(entry?.retentionCategory, "open_case_evidence");
  assert.equal(entry?.expiresAt, null, "no fixed date while the case is open");
  assert.equal(entry?.status, "none", "a report is not a sanction");
  assert.equal(JSON.stringify(entry).includes(reporter), false, "the reporter is not on the reported identity");

  const again = await primaryComplete(email);
  assertNoLinkageDisclosed(again, uid, reportRef.id, registryId(email));
  assert.equal(classifyAccountState(await userDoc(again.authUid)), "active", "no automatic restriction from a report");
  const history = await listIdentityCaseHistory(db, { uid: again.authUid });
  assert.deepEqual(history?.openCaseIds, [reportRef.id], "operator view: the open report follows the new uid");
  assert.deepEqual(history?.priorUids, [uid]);
  assert.equal(history?.withdrawalCount, 1);
});

test("block carry-over through the real deletion and re-registration: the blocker is blocked from the new uid, with ordinary block documents and nothing in the response", async () => {
  const uid = fresh("u_blocked");
  const blocker = fresh("u_blocker");
  const contact = fresh("u_contact");
  const email = mailbox("blocked");
  await seedVerifiedAccount(uid, email);
  await seedVerifiedAccount(blocker, mailbox("blocker"));
  await seedVerifiedAccount(contact, mailbox("contact"));
  const blockedAt = Timestamp.fromMillis(Date.now() - 5 * DAY);
  const edge = (from: string, to: string, reason: string, source: string) =>
    db.collection("blocks").doc(from).collection("targets").doc(to).set({
      fromUserId: from, toUserId: to, reason, source, dataPartition: "production", reviewFixture: false, createdAt: blockedAt,
    });
  await Promise.all([
    edge(blocker, uid, "user_report", "report"),
    edge(uid, blocker, "user_report", "report_mutual"),
    edge(contact, uid, "contact_block", "contacts"),
    edge(uid, contact, "contact_block", "contacts"),
  ]);

  await deleteAccount(uid);
  for (const other of [blocker, contact]) {
    assert.equal((await db.collection("blocks").doc(other).collection("targets").doc(uid).get()).exists, false, "P1-5: no block document names the deleted uid");
    assert.equal((await db.collection("blocks").doc(uid).collection("targets").doc(other).get()).exists, false);
  }
  const edges = db.collection(SAFETY_BLOCK_CARRYOVER_COLLECTION).doc(registryId(email)).collection("edges");
  assert.deepEqual((await edges.get()).docs.map((d) => d.id).sort(), [`u_${blocker}`, `u_${contact}`].sort());
  assert.equal((await registryEntry(email))?.hasBlockCarryover, true);

  const again = await primaryComplete(email);
  assertNoLinkageDisclosed(again, uid, blocker, contact);
  const newUid = again.authUid;
  const forward = (await db.collection("blocks").doc(blocker).collection("targets").doc(newUid).get()).data();
  const reverse = (await db.collection("blocks").doc(newUid).collection("targets").doc(blocker).get()).data();
  assert.deepEqual(Object.keys(forward ?? {}).sort(), ["createdAt", "dataPartition", "fromUserId", "reason", "reviewFixture", "source", "toUserId"], "an ordinary block document: no marker");
  assert.deepEqual(
    { from: forward?.fromUserId, to: forward?.toUserId, reason: forward?.reason, source: forward?.source },
    { from: blocker, to: newUid, reason: "user_report", source: "report" },
  );
  assert.deepEqual(
    { from: reverse?.fromUserId, to: reverse?.toUserId, source: reverse?.source },
    { from: newUid, to: blocker, source: "report_mutual" },
  );
  assert.equal(JSON.stringify([forward, reverse]).includes(uid), false, "no prior uid on the re-created blocks");
  assert.equal((await db.collection("blocks").doc(contact).collection("targets").doc(newUid).get()).get("source"), "contacts");
  assert.equal((await edges.get()).size, 0, "the edges are live blocks again");
  const after = await registryEntry(email);
  assert.equal(after?.blockCarryoverPendingUid, null);
  assert.equal(after?.hasBlockCarryover, false);
});

test("block carry-over on the legacy verification completion: the blocks exist before the session is minted", async () => {
  const uid = fresh("u_lblocked");
  const blocker = fresh("u_lblocker");
  const email = mailbox("lblocked");
  await seedVerifiedAccount(uid, email);
  await seedVerifiedAccount(blocker, mailbox("lblocker"));
  const doc = (from: string, to: string, source: string) =>
    db.collection("blocks").doc(from).collection("targets").doc(to).set({
      fromUserId: from, toUserId: to, reason: "user_report", source,
      dataPartition: "production", reviewFixture: false, createdAt: Timestamp.now(),
    });
  await Promise.all([doc(blocker, uid, "report"), doc(uid, blocker, "report_mutual")]);
  await deleteAccount(uid);

  const shell = fresh("kshell");
  await seedKakaoShell(shell);
  const completed = await legacyComplete(shell, email);
  assert.equal(completed.ok, true);
  assert.deepEqual(Object.keys(completed.ok ? completed.value : {}).sort(), ["customToken", "email", "kakaoUserId"]);
  assert.equal((await db.collection("blocks").doc(blocker).collection("targets").doc(shell).get()).get("source"), "report");
  assert.equal((await db.collection("blocks").doc(shell).collection("targets").doc(blocker).get()).get("source"), "report_mutual");
  assert.equal((await registryEntry(email))?.blockCarryoverPendingUid, null);
});

test("appeal callable: works for a refused re-registration and for a suspended account; one answer for every outcome; submitInquiry stays gated", async () => {
  const appealsWhere = async (field: string, value: string) =>
    (await db.collection(SAFETY_APPEAL_COLLECTION).where(field, "==", value).get()).docs.map((d) => d.data());
  const text = "제가 받은 조치에 대해 이의를 신청합니다.";
  const call = (auth: unknown, data: unknown) =>
    outcome(submitAppeal.run({ data, auth, rawRequest: {} } as never));

  // (a) banned, withdrew, re-registration refused: the mailbox session appeals
  const uid = fresh("u_appeal");
  const email = mailbox("appeal");
  await seedVerifiedAccount(uid, email);
  await sanction(uid, "banned");
  await deleteAccount(uid);
  const refused = await primaryComplete(email);
  assert.deepEqual(pick(refused), REJOIN);
  const session = { uid: refused.authUid, token: { email, email_verified: true } };
  const accepted = await call(session, { text });
  assert.deepEqual(accepted, { ok: true, value: { accepted: true } });
  let stored = await appealsWhere("identityId", registryId(email));
  assert.equal(stored.length, 1);
  assert.equal(stored[0].proof, "mailbox_session");
  assert.equal(stored[0].subjectKind, "permanent_ban");
  assert.equal(stored[0].status, "open");
  assert.equal(stored[0].uid, null);
  assert.equal(stored[0].text, text);
  assert.equal(JSON.stringify(stored[0]).includes(email.split("@")[0]), false, "no mailbox on the appeal");
  // rate limit: same answer, nothing new
  assert.deepEqual(await call(session, { text: `${text} 다시 한 번 요청합니다.` }), accepted);
  assert.equal((await appealsWhere("identityId", registryId(email))).length, 1);

  // (b) a mailbox with nothing on record: the SAME answer, nothing stored
  const cleanEmail = mailbox("clean");
  const cleanUid = fresh("mailuid");
  emailByAuthUid[cleanUid] = cleanEmail;
  sensitive.add(cleanEmail);
  assert.deepEqual(await call({ uid: cleanUid, token: { email: cleanEmail, email_verified: true } }, { text }), accepted);
  assert.equal((await appealsWhere("identityId", registryId(cleanEmail))).length, 0);

  // (c) a live suspended account (doc-borne sanction, no safety record yet)
  const live = fresh("u_livesusp");
  const liveEmail = mailbox("livesusp");
  await seedVerifiedAccount(live, liveEmail);
  await sanction(live, "suspended", { moderationSanctionId: "audit_abc" });
  assert.deepEqual(await call({ uid: live, token: {} }, { text }), accepted);
  stored = await appealsWhere("uid", live);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].proof, "account_session");
  assert.equal(stored[0].subjectKind, "suspension");
  assert.deepEqual(stored[0].sanctionIds, ["audit_abc"]);
  // The same account still cannot open a support case (operator chat room).
  const inquiry = await outcome((submitInquiry as unknown as Runnable).run({
    data: { category: "account", content: "문의합니다" }, auth: { uid: live, token: {} }, rawRequest: {},
  } as never));
  assert.equal(inquiry.ok === false && inquiry.code, "permission-denied");

  // (d) an active account: same answer, nothing stored
  const active = fresh("u_active");
  await seedVerifiedAccount(active, mailbox("active"));
  assert.deepEqual(await call({ uid: active, token: {} }, { text }), accepted);
  assert.equal((await appealsWhere("uid", active)).length, 0);

  // (e) refusals that say nothing about any record
  const unauthenticated = await call(null, { text });
  assert.equal(unauthenticated.ok === false && unauthenticated.code, "unauthenticated");
  for (const bad of ["짧음", "x".repeat(1001), 7, null]) {
    const invalid = await call(session, { text: bad });
    assert.equal(invalid.ok === false && invalid.code, "invalid-argument");
  }
  const unverified = await call({ uid: fresh("mailuid"), token: { email, email_verified: false } }, { text });
  assert.equal(unverified.ok === false && unverified.code, "failed-precondition");
  const spoofUid = fresh("mailuid");
  emailByAuthUid[spoofUid] = mailbox("someoneelse");
  const spoofed = await call({ uid: spoofUid, token: { email, email_verified: true } }, { text });
  assert.equal(spoofed.ok === false && spoofed.code, "failed-precondition", "the ID token alone is not the mailbox proof");
  assert.equal((await appealsWhere("identityId", registryId(email))).length, 1);
});

test("key not configured: a sanctioned or reported account cannot be deleted (retryable, nothing deleted); an ordinary account still withdraws; registration and appeal fail closed", async () => {
  const sanctionedUid = fresh("u_nokey_s");
  const sanctionedEmail = mailbox("nokeys");
  const reportedUid = fresh("u_nokey_r");
  const reportedEmail = mailbox("nokeyr");
  const plainUid = fresh("u_nokey_p");
  const plainEmail = mailbox("nokeyp");
  await seedVerifiedAccount(sanctionedUid, sanctionedEmail);
  await sanction(sanctionedUid, "banned");
  await seedVerifiedAccount(reportedUid, reportedEmail);
  await db.collection("reports").doc(fresh("rep")).set({ reporterId: fresh("r"), reportedId: reportedUid, status: "reviewing" });
  await seedVerifiedAccount(plainUid, plainEmail);

  for (const broken of [undefined, "too-short"]) {
    if (broken === undefined) delete process.env.SANCTION_IDENTITY_HMAC_KEY;
    else process.env.SANCTION_IDENTITY_HMAC_KEY = broken;
    try {
      for (const [uid, email] of [[sanctionedUid, sanctionedEmail], [reportedUid, reportedEmail]] as const) {
        assert.deepEqual(pick(await outcome(deleteAccount(uid))), UNAVAILABLE);
        const still = await userDoc(uid);
        assert.ok(still, "nothing deleted");
        assert.notEqual(still?.status, "deleting", "not even locked");
        assert.equal((await db.collection("studentEmailBindings").doc(studentEmailBindingId(email)).get()).exists, true);
      }
      assert.deepEqual(pick(await primaryComplete(mailbox("nokeynew"))), UNAVAILABLE, "registration never guesses");
      const shell = fresh("kshell");
      await seedKakaoShell(shell);
      assert.deepEqual(pick(await legacySend(shell, mailbox("nokeyleg"))), UNAVAILABLE);
      const appeal = await outcome(submitAppeal.run({ data: { text: "이의를 신청합니다. 확인 부탁드립니다." }, auth: { uid: sanctionedUid, token: {} }, rawRequest: {} } as never));
      assert.deepEqual(pick(appeal), UNAVAILABLE);
    } finally {
      process.env.SANCTION_IDENTITY_HMAC_KEY = HMAC_KEY;
    }
  }

  // The right to withdraw of an ordinary user outranks the 30-day marker.
  delete process.env.SANCTION_IDENTITY_HMAC_KEY;
  try {
    assert.equal(((await deleteAccount(plainUid)) as { status: string }).status, "completed");
  } finally {
    process.env.SANCTION_IDENTITY_HMAC_KEY = HMAC_KEY;
  }
  await assertFullyDeleted(plainUid, plainEmail);
  assert.equal(await registryEntry(plainEmail), null, "no identity was written without the key (stated trade-off)");

  // With the key back the two protected deletions go through and keep their records.
  await deleteAccount(sanctionedUid);
  await deleteAccount(reportedUid);
  assert.deepEqual(await sanctionKinds(sanctionedEmail), ["permanent_ban"]);
  assert.equal(((await registryEntry(reportedEmail))?.openCaseIds as string[]).length, 1);
});

test("key version change: an identity written with the previous key keeps working while that key stays in the list; new identities use the current key", async () => {
  const uid = fresh("u_rot");
  const email = mailbox("rot");
  await seedVerifiedAccount(uid, email);
  await sanction(uid, "banned");
  await deleteAccount(uid);
  const oldId = registryId(email);
  assert.ok(oldId.startsWith("k1_"));

  const NEW_KEY = "rotated-emulator-key-fedcba9876543210-fedcba";
  process.env.SANCTION_IDENTITY_HMAC_KEY = `v2:${NEW_KEY},v1:${HMAC_KEY}`;
  try {
    assert.deepEqual(pick(await primaryComplete(email)), REJOIN, "the v1 identity still refuses");
    // a new withdrawal is written under v2
    const uid2 = fresh("u_rot2");
    const email2 = mailbox("rot2");
    await seedVerifiedAccount(uid2, email2);
    await deleteAccount(uid2);
    const v2Hmac = computeSanctionIdentityHmac({ key: NEW_KEY, partition: "production", normalizedMailbox: email2 });
    sensitive.add(v2Hmac);
    assert.equal((await db.collection(SANCTION_IDENTITY_REGISTRY_COLLECTION).doc(sanctionIdentityDocId(2, v2Hmac)).get()).exists, true);
    assert.equal(await registryEntry(email2), null, "nothing new under the old key");
    // an update of the old identity stays on the old document (its id is referenced by its sanctions)
    assert.deepEqual(await liftSanctionIdentityForMailbox(db, email, { includePermanentBan: true }), { lifted: 1, skippedPermanentBan: 0 });
    assert.equal((await db.collection(SANCTION_IDENTITY_REGISTRY_COLLECTION).doc(oldId).get()).get("status"), "lifted");
    const v2OfOld = computeSanctionIdentityHmac({ key: NEW_KEY, partition: "production", normalizedMailbox: email });
    sensitive.add(v2OfOld);
    assert.equal((await db.collection(SANCTION_IDENTITY_REGISTRY_COLLECTION).doc(sanctionIdentityDocId(2, v2OfOld)).get()).exists, false);
    const created = await primaryComplete(email);
    assert.equal(created.ok, true);
    assert.equal((await db.collection(SANCTION_IDENTITY_REGISTRY_COLLECTION).doc(oldId).get()).get("currentUid"), created.authUid);
  } finally {
    process.env.SANCTION_IDENTITY_HMAC_KEY = HMAC_KEY;
  }
});

test("withdrawal racing re-registration: a banned mailbox never wins; an ordinary one ends consistent whichever side is first (5 rounds each)", async () => {
  for (let round = 0; round < 5; round += 1) {
    const uid = fresh("u_race_b");
    const email = mailbox(`raceb${round}`);
    await seedVerifiedAccount(uid, email);
    await sanction(uid, "banned");
    const [, signup] = await Promise.all([deleteAccount(uid), primaryComplete(email)]);
    assert.equal(signup.ok, false, `round ${round}: sign-up refused`);
    assert.deepEqual(pick(await primaryComplete(email)), REJOIN);
    await assertFullyDeleted(uid, email);
  }
  for (let round = 0; round < 5; round += 1) {
    const uid = fresh("u_race_o");
    const email = mailbox(`raceo${round}`);
    await seedVerifiedAccount(uid, email);
    const [, signup] = await Promise.all([deleteAccount(uid), primaryComplete(email)]);
    assert.equal((await db.collection("users").doc(uid).get()).exists, false);
    const entry = await registryEntry(email);
    assert.deepEqual(entry?.priorUids, [uid], `round ${round}: the withdrawn uid is recorded exactly once`);
    assert.equal(entry?.withdrawalCount, 1);
    assert.ok(entry?.lastWithdrawnAt instanceof Timestamp);
    const binding = await db.collection("studentEmailBindings").doc(studentEmailBindingId(email)).get();
    if (signup.ok && signup.value.appUserId !== uid) {
      // The sign-up came after the old binding was gone: a brand-new account.
      assert.equal(entry?.currentUid, signup.value.appUserId);
      assert.equal(classifyAccountState(await userDoc(String(signup.value.appUserId))), "active");
      assert.equal(binding.get("appUserId"), signup.value.appUserId);
    } else {
      // Signed in to the old account just before the lock, or refused while
      // it was being deleted: nothing of the mailbox is left bound.
      assert.equal(entry?.currentUid, null);
      assert.equal(binding.exists, false);
      assert.equal((await db.collection("users").doc(signup.authUid).get()).exists, false);
      assert.equal((await primaryComplete(email)).ok, true, "and the mailbox registers afterwards");
    }
  }
});

test("a retention run right after these withdrawals deletes nothing that is still retained", async () => {
  const uid = fresh("u_keep");
  const email = mailbox("keep");
  await seedVerifiedAccount(uid, email);
  await deleteAccount(uid);
  const summary = await runSafetyRetention(db, { budgetMs: 60_000 });
  assert.equal(summary.identitiesDeleted, 0);
  assert.equal(summary.sanctionsDeleted, 0);
  assert.ok(await registryEntry(email));
});

test("nothing printed by the handlers contains a mailbox, a mailbox hash or an identity hash", () => {
  const text = printed.join("");
  assert.ok(text.includes("safety identity capture"), "the capture log line itself was observed");
  assert.ok(sensitive.size > 20);
  for (const value of sensitive) {
    assert.equal(text.includes(value), false, "a mailbox / hash leaked into the process output");
  }
});

after(() => {
  globalThis.fetch = realFetch;
});
