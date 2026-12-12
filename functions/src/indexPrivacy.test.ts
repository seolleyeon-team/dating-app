import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import * as indexModule from "./index";
import {
  readSafePhotoUrl,
  verifiedYonseiEmailFromAuthToken,
} from "./index";

test("backend display resolver rejects unsafe approved avatar and onboarding fallback", () => {
  const unsafeApproved = readSafePhotoUrl({
    avatar: {
      status: "approved",
      approvedAvatarUrl:
        "https://storage.googleapis.com/seolleyeon-avatar-temp/users/u/jobs/j/c.png?x-goog-signature=secret",
    },
    onboarding: {
      avatarUrls: [
        "https://storage.googleapis.com/public-bucket/users/u/source/src.jpg?X-Amz-Signature=secret",
        "https://cdn.example/safe-but-not-first.png",
      ],
    },
  });

  assert.equal(unsafeApproved, null);
});

test("backend display resolver rejects final private/temp buckets and encoded source paths", () => {
  for (const approvedAvatarUrl of [
    "https://storage.googleapis.com/seolleyeon-final-avatar-temp/users/u/jobs/j/c.png",
    "https://seolleyeon-final-private-source-photos.storage.googleapis.com/users/u/source/src.jpg",
    "https://seolleyeon-festival-private-source-photos.storage.googleapis.com/users/u/source/src.jpg",
    "https://seolleyeon-festival-avatar-temp.storage.googleapis.com/users/u/jobs/j/c.png",
    "https://seolleyeon-festival-chat-profile-photos.storage.googleapis.com/users/u/chat-profile/p.jpg",
    "https://firebasestorage.googleapis.com/v0/b/public/o/users%2Fu%2Fsource%2Fsrc.jpg?alt=media",
    "https://cdn.example/users%2Fu%2Fcandidates%2Fcand.png",
  ]) {
    assert.equal(
      readSafePhotoUrl({
        avatar: { status: "approved", approvedAvatarUrl },
      }),
      null,
      approvedAvatarUrl
    );
  }
});

test("backend display resolver allows safe approved avatar before safe onboarding fallback", () => {
  const resolved = readSafePhotoUrl({
    avatar: {
      status: "approved",
      approvedAvatarUrl: "https://cdn.example/avatar.png",
    },
    onboarding: {
      avatarUrls: ["https://cdn.example/fallback.png"],
    },
  });

  assert.equal(resolved, "https://cdn.example/avatar.png");
});

test("email fallback requires verified Yonsei auth email", () => {
  assert.equal(
    verifiedYonseiEmailFromAuthToken({
      email: "student@yonsei.ac.kr",
      email_verified: false,
    }),
    null
  );
  assert.equal(
    verifiedYonseiEmailFromAuthToken({
      email: "student@yonsei.ac.kr",
      email_verified: true,
    }),
    "student@yonsei.ac.kr"
  );
});

test("FND-MOD-12: the Kakao custom-token bridge and its user-shell writer are gone", () => {
  // The bridge minted a session for any Kakao uid and wrote users/{kakaoUserId}
  // when none existed: the uid of a withdrawn or sanctioned account came back
  // as an active account past the re-registration guard. No client calls it.
  const index = indexModule as Record<string, unknown>;
  assert.equal("createFirebaseCustomToken" in index, false);
  assert.equal("buildKakaoUserShell" in index, false);
  const source = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8");
  assert.doesNotMatch(source, /export const createFirebaseCustomToken\b/);
  assert.doesNotMatch(source, /function buildKakaoUserShell\b/);
  // No callable mints a custom token from a Kakao access token any more.
  assert.doesNotMatch(source, /createCustomToken\([^)]*kakao/i);
});
