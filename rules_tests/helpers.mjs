import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from "@firebase/rules-unit-testing";
import { doc, setDoc } from "firebase/firestore";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

export const PROJECT_ID = "seolleyeon-rules-test";

let testEnvPromise = null;

export function getTestEnv() {
  if (!testEnvPromise) {
    testEnvPromise = initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: {
        rules: readFileSync(resolve(repoRoot, "firestore.rules"), "utf8"),
        host: "127.0.0.1",
        port: 8080,
      },
    });
  }
  return testEnvPromise;
}

export async function withClearedDb(seed) {
  const env = await getTestEnv();
  await env.clearFirestore();
  if (seed) {
    await env.withSecurityRulesDisabled((ctx) => seed(ctx.firestore()));
  }
  return env;
}

/**
 * Minimal server-seeded active account required by the live chat gate.
 * P1-7: dating writes also require the server-written adult-verification
 * evidence, so the default fixture carries it; tests of the gate itself pass
 * `adultVerified: false` explicitly.
 */
export async function seedActiveUser(db, uid, overrides = {}) {
  await setDoc(doc(db, "users", uid), {
    kakaoUserId: uid,
    isActive: true,
    loginDisabled: false,
    status: "active",
    adultVerified: true,
    realNameVerified: true,
    // OWNER-Q-07: an account in good standing has a verified school mailbox
    // (server-written). Pass `isStudentVerified: false` to seed one without.
    isStudentVerified: true,
    ...overrides,
  });
}

/** Unauthenticated client, as an attacker hitting the REST/SDK API directly. */
export async function anon() {
  const env = await getTestEnv();
  return env.unauthenticatedContext().firestore();
}

/**
 * Kakao-bridged app session: uid is the Kakao user id, no email claim.
 * This is what `createFirebaseCustomToken` mints.
 */
export async function kakaoSession(uid) {
  const env = await getTestEnv();
  return env.authenticatedContext(uid, { kakaoUserId: uid }).firestore();
}

/**
 * Email-link browser session: a distinct Firebase uid carrying a verified
 * Yonsei email claim. This is what `public/index.html` runs as.
 */
export async function emailLinkSession(uid, email) {
  const env = await getTestEnv();
  return env
    .authenticatedContext(uid, { email, email_verified: true })
    .firestore();
}

/**
 * Canonical app session minted by `completePrimaryStudentEmailAuth`
 * (auth re-architecture): uid is the appUserId, claims carry
 * `appSession: true` and `primaryAuth: "yonsei_email"` but no kakaoUserId.
 */
export async function appSession(uid) {
  const env = await getTestEnv();
  return env
    .authenticatedContext(uid, { appSession: true, primaryAuth: "yonsei_email" })
    .firestore();
}

export { assertFails, assertSucceeds };
