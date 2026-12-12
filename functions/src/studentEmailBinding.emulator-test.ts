/**
 * P0-1 — one Yonsei mailbox ↔ at most one account, after the legacy e-mail
 * completion path was removed (FND-SAFE-4 / FND-AUTHX-11, 2026-12-12).
 *
 * `completePrimaryStudentEmailAuth` is the ONLY completion. This suite runs
 * the real handler against the Firestore Emulator and pins what the removal
 * must not break and what it must refuse:
 *   - a legacy-shaped token (kakaoUserId, no purpose) completes nothing;
 *   - a leftover legacy reservation is never ownership;
 *   - an account the hosted page once stamped (legacy holder without a
 *     confirmed binding) is still resolved to itself;
 *   - a confirmed binding resolves the returning owner.
 *
 * Run (repo root, JDK 21):
 *   firebase emulators:exec --only firestore --project demo-authz-binding \
 *     "node --test functions/<outDir>/studentEmailBinding.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { initializeApp } from "firebase-admin/app";
import type { Auth } from "firebase-admin/auth";
import { getFirestore, Timestamp } from "firebase-admin/firestore";

// The completion consults the safety identity and fails closed without its
// key (read at call time).
process.env.SANCTION_IDENTITY_HMAC_KEY = "emulator-test-sanction-key-0123456789abcdef";
if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error(
    "FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`."
  );
}

import {
  CURRENT_TERMS_VERSION,
  createCompletePrimaryStudentEmailAuthFunction,
} from "./primaryEmailAuth";
import { studentEmailBindingId } from "./studentEmailBinding";

initializeApp({ projectId: process.env.GCLOUD_PROJECT ?? "demo-authz-binding" });
const db = getFirestore();

let seq = 0;
const T0 = Date.now().toString(36);
const fresh = (prefix: string) => `${prefix}_authzbind_${T0}_${++seq}`;
const freshMailbox = () => `authzbind${T0}x${++seq}@yonsei.ac.kr`;

function fakeAuth(emailByUid: Record<string, string>): Auth {
  return {
    async getUser(uid: string) {
      return { uid, email: emailByUid[uid], emailVerified: true };
    },
    async createCustomToken(uid: string) {
      return `custom-token-for-${uid}`;
    },
  } as unknown as Auth;
}

async function bindingFor(email: string): Promise<Record<string, unknown> | null> {
  const snap = await db
    .collection("studentEmailBindings")
    .doc(studentEmailBindingId(email))
    .get();
  return snap.exists ? ((snap.data() ?? {}) as Record<string, unknown>) : null;
}

async function userDoc(uid: string): Promise<Record<string, unknown> | null> {
  const snap = await db.collection("users").doc(uid).get();
  return snap.exists ? ((snap.data() ?? {}) as Record<string, unknown>) : null;
}

async function primaryToken(
  email: string,
  overrides: Record<string, unknown> = {}
): Promise<string> {
  const tokenId = fresh("ptok");
  const now = Date.now();
  await db.collection("emailLinkTokens").doc(tokenId).set({
    email,
    purpose: "primary_auth",
    createdAt: Timestamp.fromMillis(now),
    expiresAt: Timestamp.fromMillis(now + 30 * 60 * 1000),
    termsVersion: CURRENT_TERMS_VERSION,
    termsAcceptedAt: Timestamp.fromMillis(now),
    termsOptionalConsents: { marketing: false, push: false, email: false },
    ...overrides,
  });
  return tokenId;
}

async function complete(sessionUid: string, email: string, token: string) {
  const fn = createCompletePrimaryStudentEmailAuthFunction(
    db,
    fakeAuth({ [sessionUid]: email })
  );
  return (await fn.run({
    data: { token },
    auth: { uid: sessionUid, token: { email, email_verified: true } },
    rawRequest: {},
  } as never)) as { appUserId: string; isNewUser: boolean; termsVersion: string | null };
}

async function refusal(promise: Promise<unknown>): Promise<{ code: string; detail?: unknown }> {
  try {
    await promise;
  } catch (error) {
    const e = error as { code?: string; details?: { detail?: unknown } };
    return { code: String(e.code), detail: e.details?.detail };
  }
  throw new Error("expected the call to be refused");
}

test("a legacy-shaped token (kakaoUserId, no purpose) completes nothing: no verified flag, no binding, token untouched", async () => {
  const kakaoUid = fresh("kakao");
  const email = freshMailbox();
  await db.collection("users").doc(kakaoUid).set({ kakaoUserId: kakaoUid, status: "active", isActive: true });
  const tokenId = fresh("ltok");
  const now = Date.now();
  await db.collection("emailLinkTokens").doc(tokenId).set({
    email,
    kakaoUserId: kakaoUid,
    createdAt: Timestamp.fromMillis(now),
    expiresAt: Timestamp.fromMillis(now + 30 * 60 * 1000),
  });
  const session = fresh("mailuid");

  const refused = await refusal(complete(session, email, tokenId));
  assert.equal(refused.code, "failed-precondition");

  const kakaoDoc = await userDoc(kakaoUid);
  assert.notEqual(kakaoDoc?.isStudentVerified, true);
  assert.equal(kakaoDoc?.studentEmail, undefined);
  assert.equal(await userDoc(session), null, "no shell for the mailbox session");
  assert.equal(await bindingFor(email), null);
  assert.equal((await db.collection("emailLinkTokens").doc(tokenId).get()).get("status"), undefined);
});

test("a leftover legacy reservation by another account never resolves the mailbox owner into that account", async () => {
  const reserver = fresh("kakao_att");
  const email = freshMailbox();
  await db.collection("users").doc(reserver).set({ kakaoUserId: reserver, status: "active", isActive: true });
  await db.collection("studentEmailBindings").doc(studentEmailBindingId(email)).set({
    appUserId: reserver,
    emailHash: studentEmailBindingId(email),
    status: "pending",
    expiresAt: Timestamp.fromMillis(Date.now() + 30 * 60 * 1000),
  });

  const victimSession = fresh("emaillink_victim");
  const result = await complete(victimSession, email, await primaryToken(email));

  assert.equal(result.appUserId, victimSession, "the mailbox owner gets their own account");
  assert.equal(result.isNewUser, true);
  const reserverDoc = await userDoc(reserver);
  assert.notEqual(reserverDoc?.isStudentVerified, true);
  assert.equal(reserverDoc?.studentEmail, undefined);
  const binding = await bindingFor(email);
  assert.equal(binding?.appUserId, victimSession);
  assert.equal(binding?.status, "confirmed");
  assert.equal("expiresAt" in (binding ?? {}), false);
});

test("an account the hosted page once stamped under an unconfirmed reservation is resolved to itself and its binding is confirmed", async () => {
  const holder = fresh("kakao_holder");
  const email = freshMailbox();
  await db.collection("users").doc(holder).set({
    kakaoUserId: holder,
    studentEmail: email,
    isStudentVerified: true,
    status: "active",
    isActive: true,
  });
  await db.collection("studentEmailBindings").doc(studentEmailBindingId(email)).set({
    appUserId: holder,
    emailHash: studentEmailBindingId(email),
    status: "pending",
    expiresAt: Timestamp.fromMillis(Date.now() - 60 * 1000),
  });

  const session = fresh("emaillink_holder");
  const result = await complete(session, email, await primaryToken(email));

  assert.equal(result.appUserId, holder);
  assert.equal(result.isNewUser, false);
  assert.equal(await userDoc(session), null, "no second account");
  const binding = await bindingFor(email);
  assert.equal(binding?.appUserId, holder);
  assert.equal(binding?.status, "confirmed");
});

test("a legacy holder WITHOUT any binding document gets one on its next sign-in (FND-AUTHX-9 self-heal)", async () => {
  const holder = fresh("kakao_nobinding");
  const email = freshMailbox();
  await db.collection("users").doc(holder).set({
    kakaoUserId: holder,
    studentEmail: email,
    isStudentVerified: true,
    status: "active",
    isActive: true,
  });
  const session = fresh("emaillink_nobinding");
  const result = await complete(session, email, await primaryToken(email));
  assert.equal(result.appUserId, holder);
  assert.equal((await bindingFor(email))?.appUserId, holder);
  assert.equal(await userDoc(session), null);
});

test("a confirmed binding resolves the returning owner; a stored older terms version is reported, never rewritten without a fresh acceptance", async () => {
  const owner = fresh("owner");
  const email = freshMailbox();
  await db.collection("users").doc(owner).set({
    appUserId: owner,
    isStudentVerified: true,
    studentEmail: email,
    status: "active",
    isActive: true,
    termsAcceptance: { schemaVersion: 1, version: "2026-05-16", source: "primary_auth_token" },
  });
  await db.collection("studentEmailBindings").doc(studentEmailBindingId(email)).set({
    appUserId: owner,
    emailHash: studentEmailBindingId(email),
    status: "confirmed",
  });

  // A token whose terms proof is the OLD version (issued before the bump).
  const session = fresh("emaillink_ret");
  const stale = await complete(
    session,
    email,
    await primaryToken(email, { termsVersion: "2026-05-16" })
  );
  assert.equal(stale.appUserId, owner, "an existing account is never locked out by its terms version");
  assert.equal(stale.termsVersion, "2026-05-16", "the client routes on the stored version");
  assert.equal(
    ((await userDoc(owner))?.termsAcceptance as { version?: string }).version,
    "2026-05-16",
    "the stored acceptance is not rewritten"
  );

  // A token carrying a fresh acceptance of the current version records it.
  const fresh2 = await complete(fresh("emaillink_ret"), email, await primaryToken(email));
  assert.equal(fresh2.appUserId, owner);
  assert.equal(fresh2.termsVersion, CURRENT_TERMS_VERSION);
  assert.equal(
    ((await userDoc(owner))?.termsAcceptance as { version?: string }).version,
    CURRENT_TERMS_VERSION
  );
});

test("a NEW account cannot be created from a token that carries the old terms version", async () => {
  const email = freshMailbox();
  const session = fresh("emaillink_new");
  const refused = await refusal(
    complete(session, email, await primaryToken(email, { termsVersion: "2026-05-16" }))
  );
  assert.deepEqual(refused, { code: "failed-precondition", detail: "terms_version_outdated" });
  assert.equal(await userDoc(session), null);
  assert.equal(await bindingFor(email), null);
});
