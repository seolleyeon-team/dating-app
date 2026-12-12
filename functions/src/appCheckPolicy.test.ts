import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import { withAppCheck } from "./appCheckPolicy";

// Compiled tests live under lib/; source under src/.
const indexSrc = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8");

test("withAppCheck always sets enforceAppCheck", () => {
  assert.equal(withAppCheck().enforceAppCheck, true);
  assert.equal(
    withAppCheck({ memory: "256MiB", timeoutSeconds: 30 }).enforceAppCheck,
    true
  );
  assert.equal(withAppCheck({ memory: "256MiB" }).memory, "256MiB");
});

test("index callables never use bare onCall without options", () => {
  // `onCall(async` means App Check cannot be configured on that callable.
  assert.doesNotMatch(indexSrc, /onCall\(\s*async\b/);
});

test("auth and bootstrap callables pass through withAppCheck", () => {
  const required = [
    "recordTermsAcceptance",
    "verifyAdultIdentityAfterLogin",
    "createFriendInvite",
    "acceptFriendInvite",
    "ensureEventTeamSetup",
    "createEventTeamInvite",
    "respondEventTeamInvite",
    "spinSeasonMeetingRoulette",
    "syncContactBlocks",
    "syncKakaoTalkFriendBlocks",
  ];

  for (const name of required) {
    const pattern = new RegExp(
      `export const ${name} = onCall\\(\\s*withAppCheck\\(`
    );
    assert.match(
      indexSrc,
      pattern,
      `${name} must be declared as onCall(withAppCheck(...))`
    );
  }
});

test("removed email-link custom-token bridge stays absent", () => {
  assert.doesNotMatch(
    indexSrc,
    /export const createFirebaseCustomTokenFromEmailLinkToken\s*=/
  );
});

test("primary auth and kakao identity factories enforce App Check", () => {
  for (const file of [
    "../src/primaryEmailAuth.ts",
    "../src/kakaoIdentityLink.ts",
    "../src/kakaoFriendPairs.ts",
  ]) {
    const src = readFileSync(resolve(__dirname, file), "utf8");
    assert.doesNotMatch(src, /onCall\(\s*async\b/, file);
    assert.match(src, /onCall\(\s*withAppCheck\(/, file);
  }

  // index.ts wires the new callables exclusively through those factories.
  assert.match(
    indexSrc,
    /export const sendPrimaryStudentEmailLink = createSendPrimaryStudentEmailLinkFunction\(/
  );
  assert.match(
    indexSrc,
    /export const completePrimaryStudentEmailAuth =\s*\n?\s*createCompletePrimaryStudentEmailAuthFunction\(/
  );
  assert.match(
    indexSrc,
    /export const linkKakaoFriendIdentity = createLinkKakaoFriendIdentityFunction\(/
  );
  assert.match(
    indexSrc,
    /export const createKakaoFriendPairsOnce =\s*\n?\s*createCreateKakaoFriendPairsOnceFunction\(/
  );
  assert.match(
    indexSrc,
    /export const setKakaoFriendAvoidanceEnabled =\s*\n?\s*createSetKakaoFriendAvoidanceEnabledFunction\(/
  );
});

test("snapshot callable carries the contract §4 timeout and memory options", () => {
  const pairsSrc = readFileSync(
    resolve(__dirname, "../src/kakaoFriendPairs.ts"),
    "utf8"
  );
  assert.match(
    pairsSrc,
    /withAppCheck\(\{ timeoutSeconds: 180, memory: "512MiB" \}\)/
  );
});

test("the legacy Kakao e-mail verification endpoints and the Kakao sign-in bridge are gone; no legacy marker is left", () => {
  // FND-SAFE-4 / FND-AUTHX-11 (2026-12-12): sendStudentVerificationEmail and
  // completeStudentEmailLink were removed with their markers. FND-MOD-12:
  // the last one, createFirebaseCustomToken, is removed too.
  const markers = indexSrc.match(
    /LEGACY_KAKAO_AUTH_BACKEND_STILL_REQUIRED_FOR_OLD_CLIENTS/g
  );
  assert.equal((markers ?? []).length, 0);
  assert.doesNotMatch(indexSrc, /export const createFirebaseCustomToken\b/);
  assert.doesNotMatch(indexSrc, /export const sendStudentVerificationEmail\b/);
  assert.doesNotMatch(indexSrc, /export const completeStudentEmailLink\b/);
});
