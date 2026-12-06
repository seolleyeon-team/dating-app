/**
 * RES-02 / B-11 — a sanctioned account cannot shed its sanction by deleting
 * itself and registering again with the same mailbox.
 *
 * Runs the REAL handlers against the emulators: account deletion
 * (cleanupAvatarMedia / handleCleanupAvatarMediaRequest with the production
 * executor), primary e-mail issuance and completion, legacy verification
 * issuance (sendStudentVerificationEmail) and completion
 * (completeStudentEmailLink), and the legacy Kakao sign-in bridge
 * (createFirebaseCustomToken, Kakao HTTP mocked).
 *
 * Run (repo root, JDK 21) — a session of its own is not required, ids and
 * mailboxes are unique per run:
 *   npx tsc -p functions --outDir functions/.audit-lib
 *   firebase emulators:exec --only firestore,auth,storage --project demo-sanction \
 *     "node --test functions/.audit-lib/sanctionIdentityRegistry.emulator-test.js"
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

const PROJECT = process.env.GCLOUD_PROJECT ?? "demo-sanction";
const BUCKET = `${PROJECT}.appspot.com`;
const HMAC_KEY = "emulator-test-sanction-key-0123456789abcdef";
process.env.SANCTION_IDENTITY_HMAC_KEY = HMAC_KEY;
process.env.SANCTION_IDENTITY_RETENTION_DAYS = "30";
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
  throw new Error("unexpected outbound request in the sanction registry test");
}) as unknown as typeof fetch;

// index.ts performs initializeApp(); import only after the environment is set.
import {
  cleanupAvatarMedia,
  createFirebaseCustomToken,
  sendStudentVerificationEmail,
} from "./index";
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
  purgeExpiredSanctionIdentities,
  sanctionIdentityDocId,
  type SanctionIdentityPartition,
} from "./sanctionIdentityRegistry";
import { studentEmailBindingId } from "./studentEmailBinding";

const db = getFirestore();
let seq = 0;
const fresh = (p: string) => `${p}_sanction_${Date.now().toString(36)}_${++seq}`;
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

const REJOIN = { ok: false, code: "failed-precondition", detail: "rejoin_restricted" };
const pick = (o: Outcome) => (o.ok ? { ok: true } : { ok: false, code: o.code, detail: o.detail });

// ---- tests ------------------------------------------------------------------

for (const kind of ["banned", "suspended"] as const) {
  test(`${kind} account deleted -> the same mailbox is refused on the primary e-mail path, a different mailbox is accepted`, async () => {
    const uid = fresh(`u_${kind}`);
    const email = mailbox(kind);
    await seedVerifiedAccount(uid, email);
    await sanction(uid, kind);

    const response = (await deleteAccount(uid)) as { status: string };
    assert.equal(response.status, "completed");
    await assertFullyDeleted(uid, email);

    const entry = await registryEntry(email);
    assert.ok(entry, "registry entry written");
    assert.equal(entry.sanctionKind, kind === "banned" ? "permanent_ban" : "suspension");
    assert.equal(entry.source, "moderation");
    assert.equal(entry.status, "active");
    assert.equal(entry.dataPartition, "production");
    assert.equal(entry.keyVersion, 1);
    assert.equal(entry.schemaVersion, 1);
    assert.equal(entry.sanctionEndsAt, null);
    const deletedAt = (entry.deletedAt as Timestamp).toMillis();
    assert.equal((entry.expiresAt as Timestamp).toMillis(), deletedAt + 30 * 24 * 60 * 60 * 1000, "expiresAt = deletedAt + configured retention");
    assert.ok(entry.sanctionedAt instanceof Timestamp);

    // The document holds nothing that identifies the deleted account.
    assert.deepEqual(Object.keys(entry).sort(), [
      "dataPartition", "deletedAt", "expiresAt", "identityHmac", "keyVersion", "liftedAt",
      "sanctionEndsAt", "sanctionKind", "sanctionedAt", "schemaVersion", "source", "status", "updatedAt",
    ]);
    const serialized = JSON.stringify(entry) + registryId(email);
    for (const forbidden of [uid, email, email.split("@")[0], `nick-${uid}`, studentEmailBindingId(email), createHash("sha256").update(email).digest("hex")]) {
      assert.equal(serialized.includes(forbidden), false, "registry document carries no uid / mailbox / plain hash");
    }

    const refused = await primaryComplete(email);
    assert.deepEqual(pick(refused), REJOIN);
    assert.equal((await db.collection("users").doc(refused.authUid).get()).exists, false, "no account created");
    assert.equal((await db.collection("studentEmailBindings").doc(studentEmailBindingId(email)).get()).exists, false, "no binding created");

    const other = await primaryComplete(mailbox("other"));
    assert.equal(other.ok, true, "a different mailbox registers normally");
  });
}

test("ordinary withdrawal leaves no entry and the same mailbox registers again (primary, legacy send, legacy completion)", async () => {
  const uid = fresh("u_plain");
  const email = mailbox("plain");
  await seedVerifiedAccount(uid, email);
  await deleteAccount(uid);
  await assertFullyDeleted(uid, email);
  assert.equal(await registryEntry(email), null);
  assert.equal((await db.collection(SANCTION_IDENTITY_REGISTRY_COLLECTION).where("identityHmac", "==", registryId(email).slice(3)).get()).size, 0);

  const kakao = fresh("k_plain");
  await seedKakaoShell(kakao);
  assert.equal((await legacySend(kakao, email)).ok, true, "legacy issuance accepted");
  assert.equal((await legacyComplete(kakao, email)).ok, true, "legacy completion accepted");
  // Released again, the primary path accepts it too.
  await deleteAccount(kakao);
  const rejoined = await primaryComplete(email);
  assert.equal(rejoined.ok, true);
  assert.equal((await db.collection("users").doc(rejoined.authUid).get()).get("studentEmail"), email);
});

test("an account that was sanctioned and restored withdraws like any other: no entry, even when the restore left no timestamp", async () => {
  for (const restoredFields of [
    // restoreCommunityAccount
    { status: "active", loginDisabled: false, isActive: true, moderationRestoredAt: Timestamp.now() },
    // restored by hand in the console: no moderationRestoredAt at all
    { status: "active", loginDisabled: false, isActive: true },
  ]) {
    const uid = fresh("u_restored");
    const email = mailbox("restored");
    await seedVerifiedAccount(uid, email);
    await sanction(uid, "suspended", { moderationActionedAt: Timestamp.fromMillis(Date.now() - 60_000) });
    await db.collection("users").doc(uid).set(restoredFields, { merge: true });
    await deleteAccount(uid);
    await assertFullyDeleted(uid, email);
    assert.equal(await registryEntry(email), null);
    assert.equal((await primaryComplete(email)).ok, true);
  }
});

test("primary e-mail issuance for a sanctioned mailbox: same response, nothing generated, nothing delivered, no marker", async () => {
  const uid = fresh("u_iss");
  const email = mailbox("iss");
  const clean = mailbox("issclean");
  await seedVerifiedAccount(uid, email);
  await sanction(uid, "banned");
  await deleteAccount(uid);

  const linksBefore = linksGenerated;
  const mailsBefore = primaryMailsDelivered;
  const requestId = fresh("preq").padEnd(16, "0");
  const suppressed = await primarySend(email, requestId);
  assert.deepEqual(suppressed, { ok: true, value: { accepted: true, duplicate: false } });
  assert.equal(linksGenerated, linksBefore, "no Firebase sign-in link is generated");
  assert.equal(primaryMailsDelivered, mailsBefore, "no mail is delivered");
  // The token document exists like for any request, but its id was never
  // sent, and presenting it changes nothing: completion refuses the mailbox.
  const tokens = await db.collection("emailLinkTokens").where("email", "==", email).get();
  assert.equal(tokens.size, 1);
  const authUid = fresh("mailuid");
  emailByAuthUid[authUid] = email;
  const withToken = await outcome(
    completePrimary.run({ data: { token: tokens.docs[0].id }, auth: { uid: authUid, token: { email, email_verified: true } }, rawRequest: {} } as never)
  );
  assert.deepEqual(pick(withToken), REJOIN);
  // A retry with the same request id answers like any delivered request.
  assert.deepEqual(await primarySend(email, requestId), { ok: true, value: { accepted: true, duplicate: true } });

  const cleanRequestId = fresh("preq").padEnd(16, "0");
  const delivered = await primarySend(clean, cleanRequestId);
  assert.deepEqual(delivered, { ok: true, value: { accepted: true, duplicate: false } }, "identical response for an ordinary mailbox");
  assert.equal(linksGenerated, linksBefore + 1);
  assert.equal(primaryMailsDelivered, mailsBefore + 1);

  // The request documents (keyed by a plain SHA-256 of the address) are
  // indistinguishable in shape: no field marks the sanctioned one.
  const sha = (v: string) => createHash("sha256").update(v).digest("hex");
  const docFor = async (address: string, id: string) =>
    (await db.collection("studentVerificationEmailRequests").doc(sha(`primary:${sha(address)}:${id}`)).get()).data() ?? {};
  const suppressedDoc = await docFor(email, requestId);
  const deliveredDoc = await docFor(clean, cleanRequestId);
  assert.deepEqual(Object.keys(suppressedDoc).sort(), Object.keys(deliveredDoc).sort());
  assert.equal(suppressedDoc.status, "sent");
});

test("legacy student verification path: issuance and completion refuse a sanctioned mailbox with the 'not available' shape", async () => {
  const uid = fresh("u_legacy");
  const email = mailbox("legacy");
  await seedVerifiedAccount(uid, email);
  await sanction(uid, "suspended");
  await deleteAccount(uid);

  const attacker = fresh("k_any");
  await seedKakaoShell(attacker);
  const mailsBefore = mailsDelivered;
  const refused = await legacySend(attacker, email);
  assert.equal(refused.ok, false);
  assert.equal(mailsDelivered, mailsBefore, "no verification mail is sent");
  assert.equal((await db.collection("studentEmailBindings").doc(studentEmailBindingId(email)).get()).exists, false, "no reservation: the hosted page cannot complete either");
  assert.equal((await db.collection("emailLinkTokens").where("kakaoUserId", "==", attacker).get()).size, 0);

  // Enumeration: identical to "bound to another account" in code, message and detail.
  const holder = fresh("u_holder");
  const boundEmail = mailbox("bound");
  await seedVerifiedAccount(holder, boundEmail);
  const bound = await legacySend(attacker, boundEmail);
  assert.deepEqual(refused, bound, "a sanctioned mailbox is indistinguishable from a mailbox another account holds");
  assert.deepEqual(pick(refused), { ok: false, code: "already-exists", detail: "bound_to_other_account" });

  // A token issued before the sanctioned deletion cannot complete either.
  const completion = await legacyComplete(attacker, email);
  assert.deepEqual(pick(completion), { ok: false, code: "already-exists", detail: "bound_to_other_account" });
  assert.notEqual((await db.collection("users").doc(attacker).get()).get("isStudentVerified"), true);

  assert.equal((await legacySend(attacker, mailbox("legacyother"))).ok, true, "a different mailbox is accepted");
});

test("Kakao login path: the sign-in itself carries no mailbox and is not blocked; verifying the sanctioned mailbox is", async () => {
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

  const refused = await legacySend(uid, email);
  assert.deepEqual(pick(refused), { ok: false, code: "already-exists", detail: "bound_to_other_account" });
  assert.deepEqual(pick(await legacyComplete(uid, email)), { ok: false, code: "already-exists", detail: "bound_to_other_account" });
  assert.notEqual((await db.collection("users").doc(uid).get()).get("isStudentVerified"), true, "the re-created account stays unverified");
});

test("suspension with an end time: refused before the end, accepted once it is reached", async () => {
  const uid = fresh("u_term");
  const email = mailbox("term");
  await seedVerifiedAccount(uid, email);
  const endsAt = Date.now() + 60 * 60 * 1000;
  await sanction(uid, "suspended", { suspensionEndsAt: Timestamp.fromMillis(endsAt) });
  await deleteAccount(uid);

  const entry = await registryEntry(email);
  assert.equal((entry?.sanctionEndsAt as Timestamp).toMillis(), endsAt);
  assert.equal((entry?.expiresAt as Timestamp).toMillis(), endsAt, "not kept past the sanction's own end");
  assert.deepEqual(pick(await primaryComplete(email)), REJOIN);

  // The end is reached while the document still exists (expiresAt is moved
  // out of the way so that only the end time decides).
  await db.collection(SANCTION_IDENTITY_REGISTRY_COLLECTION).doc(registryId(email)).update({
    sanctionEndsAt: Timestamp.fromMillis(Date.now() - 1000),
    expiresAt: Timestamp.fromMillis(Date.now() + 60 * 60 * 1000),
  });
  assert.equal((await primaryComplete(email)).ok, true, "accepted after the suspension ended");
});

test("lift: a suspension entry stops blocking; a permanent ban is lifted only by the explicit operator option", async () => {
  const suspended = fresh("u_lift_s");
  const suspendedEmail = mailbox("lifts");
  const banned = fresh("u_lift_b");
  const bannedEmail = mailbox("liftb");
  await Promise.all([seedVerifiedAccount(suspended, suspendedEmail), seedVerifiedAccount(banned, bannedEmail)]);
  await Promise.all([sanction(suspended, "suspended"), sanction(banned, "banned")]);
  await deleteAccount(suspended);
  await deleteAccount(banned);

  assert.deepEqual(await liftSanctionIdentityForMailbox(db, mailbox("never")), { lifted: 0, skippedPermanentBan: 0 });
  assert.deepEqual(await liftSanctionIdentityForMailbox(db, ` ${suspendedEmail.toUpperCase()} `), { lifted: 1, skippedPermanentBan: 0 });
  const lifted = await registryEntry(suspendedEmail);
  assert.equal(lifted?.status, "lifted");
  assert.ok(lifted?.liftedAt instanceof Timestamp);
  assert.ok(lifted?.expiresAt instanceof Timestamp, "a lifted entry still expires");
  const rejoined = await primaryComplete(suspendedEmail);
  assert.equal(rejoined.ok, true, "the mailbox registers again as a NEW account");
  assert.equal(rejoined.ok && rejoined.value.isNewUser, true);
  assert.notEqual(rejoined.authUid, suspended);

  assert.deepEqual(await liftSanctionIdentityForMailbox(db, bannedEmail), { lifted: 0, skippedPermanentBan: 1 });
  assert.deepEqual(pick(await primaryComplete(bannedEmail)), REJOIN);
  assert.deepEqual(await liftSanctionIdentityForMailbox(db, bannedEmail, { includePermanentBan: true }), { lifted: 1, skippedPermanentBan: 0 });
  assert.equal((await primaryComplete(bannedEmail)).ok, true);
});

test("expiry: an entry past expiresAt no longer blocks and is removed by the purge", async () => {
  const uid = fresh("u_exp");
  const email = mailbox("exp");
  await seedVerifiedAccount(uid, email);
  await sanction(uid, "banned");
  await deleteAccount(uid);
  assert.deepEqual(pick(await primaryComplete(email)), REJOIN);

  const ref = db.collection(SANCTION_IDENTITY_REGISTRY_COLLECTION).doc(registryId(email));
  await ref.update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
  assert.equal((await primaryComplete(email)).ok, true, "accepted after expiry, with or without a TTL policy");
  assert.ok((await purgeExpiredSanctionIdentities(db)) >= 1);
  assert.equal((await ref.get()).exists, false);
});

test("Play Review partition isolation: a review-partition entry never blocks a production mailbox", async () => {
  const uid = fresh("u_review");
  const email = mailbox("review");
  await seedVerifiedAccount(uid, email, { dataPartition: "play_review" });
  await sanction(uid, "banned");
  await deleteAccount(uid);

  assert.equal(await registryEntry(email, "production"), null);
  assert.equal((await registryEntry(email, "play_review"))?.dataPartition, "play_review");
  assert.equal((await primaryComplete(email)).ok, true, "production sign-up is unaffected");
});

test("duplicate triggers: concurrent and repeated deletions of one sanctioned account leave exactly one entry", async () => {
  const uid = fresh("u_dup");
  const email = mailbox("dup");
  await seedVerifiedAccount(uid, email);
  await sanction(uid, "banned");

  const sameRequest = fresh("delreq");
  const results = await Promise.allSettled([deleteAccount(uid, sameRequest), deleteAccount(uid, sameRequest), deleteAccount(uid)]);
  assert.ok(results.some((r) => r.status === "fulfilled"), "at least one run completes");
  // A run that lost a race is retried by the client; it must converge.
  await deleteAccount(uid, sameRequest);
  await deleteAccount(uid);
  await assertFullyDeleted(uid, email);

  const all = await db.collection(SANCTION_IDENTITY_REGISTRY_COLLECTION).where("identityHmac", "==", registryId(email).slice(3)).get();
  assert.equal(all.size, 1);
  assert.deepEqual(pick(await primaryComplete(email)), REJOIN);
});

test("partial failure and resume: the entry is durable before any identity document is deleted, and a retry completes", async () => {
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

  // State after the crash: locked, sanction recorded, nothing identifying deleted yet.
  const locked = (await db.collection("users").doc(uid).get()).data() ?? {};
  assert.equal(locked.status, "deleting", "the lock overwrote status:suspended");
  const first = await registryEntry(email);
  assert.equal(first?.sanctionKind, "suspension", "…but the sanction was captured in the same transaction");
  assert.equal((await db.collection("studentEmailBindings").doc(studentEmailBindingId(email)).get()).exists, true);
  assert.deepEqual(pick(await primaryComplete(email)), REJOIN, "refused while the half-deleted account exists");

  await new Promise((resolve) => setTimeout(resolve, 30));
  await deleteAccount(uid);
  await assertFullyDeleted(uid, email);
  const second = await registryEntry(email);
  assert.equal(second?.sanctionKind, "suspension", "the resumed run still sees the sanction behind status:deleting");
  assert.equal((second?.deletedAt as Timestamp).toMillis(), (first?.deletedAt as Timestamp).toMillis(), "the retention clock does not restart on a retry");
  assert.equal((second?.expiresAt as Timestamp).toMillis(), (first?.expiresAt as Timestamp).toMillis());
  assert.deepEqual(pick(await primaryComplete(email)), REJOIN);
});

test("a sanction applied AFTER the deletion lock is still captured before the users document disappears", async () => {
  const uid = fresh("u_late");
  const email = mailbox("late");
  await seedVerifiedAccount(uid, email);

  let captured: Record<string, unknown> | null = null;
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
              assert.equal(await registryEntry(email), null, "not sanctioned at lock time: no entry yet");
              await sanction(uid, "banned");
            }
            await real.apply(operation);
            if (operation.kind === "deletePublicUser") captured = await registryEntry(email);
          },
        };
      },
    },
    { auth: { uid, token: {} } as never, data: { clientRequestId: fresh("delreq"), reason: "account_deletion" } }
  );
  assert.equal((captured as Record<string, unknown> | null)?.sanctionKind, "permanent_ban");
  assert.deepEqual(pick(await primaryComplete(email)), REJOIN);
});

test("retention not configured: deleting a SANCTIONED account fails retryably and deletes nothing; an ordinary deletion is unaffected", async () => {
  const sanctionedUid = fresh("u_cfg_s");
  const sanctionedEmail = mailbox("cfgs");
  const plainUid = fresh("u_cfg_p");
  const plainEmail = mailbox("cfgp");
  await Promise.all([seedVerifiedAccount(sanctionedUid, sanctionedEmail), seedVerifiedAccount(plainUid, plainEmail)]);
  await sanction(sanctionedUid, "banned");

  for (const broken of [undefined, "forever", "0"]) {
    if (broken === undefined) delete process.env.SANCTION_IDENTITY_RETENTION_DAYS;
    else process.env.SANCTION_IDENTITY_RETENTION_DAYS = broken;
    try {
      const refused = await outcome(deleteAccount(sanctionedUid));
      assert.deepEqual(pick(refused), { ok: false, code: "unavailable", detail: "sanction_registry_unavailable" }, String(broken));
    } finally {
      process.env.SANCTION_IDENTITY_RETENTION_DAYS = "30";
    }
    const user = (await db.collection("users").doc(sanctionedUid).get()).data() ?? {};
    assert.equal(user.status, "banned", "not even locked");
    assert.equal(user.studentEmail, sanctionedEmail);
    assert.equal((await db.collection("studentEmailBindings").doc(studentEmailBindingId(sanctionedEmail)).get()).exists, true);
    assert.equal(await registryEntry(sanctionedEmail), null);
  }

  delete process.env.SANCTION_IDENTITY_RETENTION_DAYS;
  try {
    await deleteAccount(plainUid);
  } finally {
    process.env.SANCTION_IDENTITY_RETENTION_DAYS = "30";
  }
  await assertFullyDeleted(plainUid, plainEmail);

  // Configured again: the same request simply succeeds.
  await deleteAccount(sanctionedUid);
  await assertFullyDeleted(sanctionedUid, sanctionedEmail);
  assert.ok(await registryEntry(sanctionedEmail));
});

test("key not configured: every sign-up path fails closed instead of skipping the check", async () => {
  const email = mailbox("nokey");
  const kakao = fresh("k_nokey");
  await seedKakaoShell(kakao);
  delete process.env.SANCTION_IDENTITY_HMAC_KEY;
  try {
    const expected = { ok: false, code: "unavailable", detail: "sanction_registry_unavailable" };
    assert.deepEqual(pick(await primaryComplete(email)), expected);
    assert.deepEqual(pick(await primarySend(email)), expected);
    assert.deepEqual(pick(await legacySend(kakao, email)), expected);
    assert.deepEqual(pick(await legacyComplete(kakao, email)), expected);
  } finally {
    process.env.SANCTION_IDENTITY_HMAC_KEY = HMAC_KEY;
  }
  assert.equal((await db.collection("users").where("studentEmail", "==", email).get()).size, 0);
});

test("key rotation: an entry written with the previous key keeps blocking while that key stays in the list", async () => {
  const uid = fresh("u_rot");
  const email = mailbox("rot");
  await seedVerifiedAccount(uid, email);
  await sanction(uid, "banned");
  await deleteAccount(uid);

  const nextKey = "emulator-test-sanction-key-NEXT-0123456789abcdef";
  sensitive.add(computeSanctionIdentityHmac({ key: nextKey, partition: "production", normalizedMailbox: email }));
  process.env.SANCTION_IDENTITY_HMAC_KEY = `v2:${nextKey},v1:${HMAC_KEY}`;
  try {
    assert.deepEqual(pick(await primaryComplete(email)), REJOIN, "v1 entry found through the v1 candidate id");
    // A new sanctioned deletion is written with the current (v2) key.
    const uid2 = fresh("u_rot2");
    const email2 = mailbox("rot2");
    await seedVerifiedAccount(uid2, email2);
    await sanction(uid2, "suspended");
    await deleteAccount(uid2);
    const v2Hmac = computeSanctionIdentityHmac({ key: nextKey, partition: "production", normalizedMailbox: email2 });
    sensitive.add(v2Hmac);
    const v2 = await db.collection(SANCTION_IDENTITY_REGISTRY_COLLECTION).doc(sanctionIdentityDocId(2, v2Hmac)).get();
    assert.equal(v2.get("keyVersion"), 2);
    assert.deepEqual(pick(await primaryComplete(email2)), REJOIN);
  } finally {
    process.env.SANCTION_IDENTITY_HMAC_KEY = HMAC_KEY;
  }
});

test("concurrent deletion + sign-up of the same mailbox: the sign-up never wins (5 rounds, both sign-up paths)", async () => {
  for (let round = 0; round < 5; round += 1) {
    const uid = fresh(`u_race${round}`);
    const email = mailbox(`race${round}`);
    const other = fresh(`k_race${round}`);
    await Promise.all([seedVerifiedAccount(uid, email), seedKakaoShell(other)]);
    await sanction(uid, round % 2 === 0 ? "banned" : "suspended");

    // Under contention a transaction may also give up with a raw ABORTED
    // error; what matters is that neither sign-up ever succeeds.
    const [deletion, primary, legacy] = await Promise.allSettled([
      deleteAccount(uid),
      primaryComplete(email),
      legacySend(other, email),
    ]);
    assert.equal(primary.status === "fulfilled" && primary.value.ok, false, `round ${round}: primary completion must not create a session`);
    assert.equal(legacy.status === "fulfilled" && legacy.value.ok, false, `round ${round}: legacy issuance must not reserve the mailbox`);
    if (deletion.status !== "fulfilled") await deleteAccount(uid);
    await assertFullyDeleted(uid, email);

    assert.deepEqual(pick(await primaryComplete(email)), REJOIN, `round ${round}`);
    assert.equal((await legacySend(other, email)).ok, false, `round ${round}`);
    const holders = await db.collection("users").where("studentEmail", "==", email).get();
    assert.equal(holders.size, 0, `round ${round}: no account holds the sanctioned mailbox`);
  }
});

test("nothing printed by the handlers contains a mailbox, a mailbox hash or a registry hash", () => {
  const text = printed.join("");
  assert.ok(text.includes("registry capture"), "the capture log line itself was observed");
  assert.ok(sensitive.size > 20);
  for (const value of sensitive) {
    assert.equal(text.includes(value), false, "a mailbox / hash leaked into the process output");
  }
});

after(() => {
  globalThis.fetch = realFetch;
});
