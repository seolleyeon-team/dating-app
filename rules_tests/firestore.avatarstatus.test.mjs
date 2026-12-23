import test from "node:test";
import {
  assertFails,
  assertSucceeds,
  getTestEnv,
  kakaoSession,
  withClearedDb,
} from "./helpers.mjs";
import { doc, setDoc, updateDoc } from "firebase/firestore";

// ---------------------------------------------------------------------------
// users/{uid}.avatar is server-owned.
//
// Regression lock for the 2026-09-02 false-approved incident: a client wrote
// users/{uid}.avatar = {status: "approved"} without the canonical approval
// write set (approvedAvatarUrl, approvedAvatarStoragePath, selectedCandidateId,
// sourceJobId), which locked the user out of every avatar flow. Only the
// approveAvatarCandidate transaction (Admin SDK) may produce an approved avatar
// state; clients may not create, replace, or edit any field of the avatar map.
// ---------------------------------------------------------------------------

const USER = "kakao_avatar_status_user_1";

function verifiedUserDoc(uid, avatar) {
  return {
    kakaoUserId: uid,
    isStudentVerified: true,
    studentEmail: "student@yonsei.ac.kr",
    nickname: "테스트",
    onboarding: { nickname: "테스트", birthYear: "2003", major: "컴퓨터과학" },
    ...(avatar ? { avatar } : {}),
  };
}

async function seedUser(avatar) {
  return withClearedDb(async (db) => {
    await setDoc(doc(db, "users", USER), verifiedUserDoc(USER, avatar));
  });
}

test.after(async () => {
  const env = await getTestEnv();
  await env.cleanup();
});

test("client cannot set users.avatar.status = approved (status-only false approval)", async () => {
  await seedUser({ status: "queued" });
  const db = await kakaoSession(USER);
  await assertFails(updateDoc(doc(db, "users", USER), { "avatar.status": "approved" }));
});

test("client cannot set users.avatar.status = terminal_failed", async () => {
  await seedUser({ status: "queued" });
  const db = await kakaoSession(USER);
  await assertFails(updateDoc(doc(db, "users", USER), { "avatar.status": "terminal_failed" }));
});

test("client cannot create the avatar map on a user document that has none", async () => {
  await seedUser(undefined);
  const db = await kakaoSession(USER);
  await assertFails(updateDoc(doc(db, "users", USER), { avatar: { status: "approved" } }));
});

test("client cannot replace the avatar map wholesale", async () => {
  await seedUser({ status: "queued", sourceJobId: "avatar_job_real_0001" });
  const db = await kakaoSession(USER);
  await assertFails(
    updateDoc(doc(db, "users", USER), {
      avatar: { status: "approved", approvedAvatarUrl: "https://cdn.example/forged.png" },
    }),
  );
});

test("client cannot update a nested avatar field", async () => {
  await seedUser({ status: "queued", sourceJobId: "avatar_job_real_0001" });
  const db = await kakaoSession(USER);
  await assertFails(updateDoc(doc(db, "users", USER), { "avatar.sourceJobId": "avatar_job_forged" }));
});

test("client cannot seed an avatar map on create", async () => {
  await withClearedDb();
  const db = await kakaoSession(USER);
  await assertFails(
    setDoc(doc(db, "users", USER), {
      ...verifiedUserDoc(USER, undefined),
      isStudentVerified: false,
      avatar: { status: "approved" },
    }),
  );
});

test("ordinary profile updates still succeed while the avatar map stays untouched", async () => {
  await seedUser({ status: "queued" });
  const db = await kakaoSession(USER);
  await assertSucceeds(updateDoc(doc(db, "users", USER), { "onboarding.selfIntroduction": "안녕하세요" }));
});

// ---------------------------------------------------------------------------
// T11: the approved avatar reference (avatarApprovalFieldsUnchanged,
// approvedAvatarStoragePathWriteOk). Both guards sit on the users update rule;
// neither refuses a write the allowlists accept.
// ---------------------------------------------------------------------------

const APPROVED_PATH = `gs://seolleyeon-final-approved-avatars/users/${USER}/avatar/a1.png`;

test("T11: a client cannot write the approved avatar reference — not a well-formed approved-bucket path, not another bucket, not a removal", async () => {
  const stored = { status: "approved", approvedAvatarUrl: "https://cdn.example/a1.png", approvedAvatarStoragePath: APPROVED_PATH };
  const attempts = (db) => [
    updateDoc(doc(db, "users", USER), { "avatar.approvedAvatarStoragePath": `gs://seolleyeon-final-approved-avatars/users/${USER}/avatar/other.png` }),
    updateDoc(doc(db, "users", USER), { "avatar.approvedAvatarStoragePath": `gs://seolleyeon-festival-approved-avatars/users/${USER}/avatar/a1.png` }),
    updateDoc(doc(db, "users", USER), { "avatar.approvedAvatarStoragePath": `gs://seolleyeon-final-private-source-photos/users/${USER}/source/1.jpg` }),
    updateDoc(doc(db, "users", USER), { "avatar.approvedAvatarStoragePath": "https://evil.example/a.png" }),
    updateDoc(doc(db, "users", USER), { "avatar.approvedAvatarUrl": "https://cdn.example/other.png" }),
    updateDoc(doc(db, "users", USER), { avatar: { status: "approved" } }),
    updateDoc(doc(db, "users", USER), { avatar: "approved" }),
    updateDoc(doc(db, "users", USER), { nickname: "새닉", "avatar.approvedAvatarStoragePath": APPROVED_PATH.replace("a1", "a2") }),
  ];
  await seedUser(stored);
  for (const attempt of attempts(await kakaoSession(USER))) await assertFails(attempt);
  // …and cannot add one to a document that has none.
  await seedUser({ status: "queued" });
  const db = await kakaoSession(USER);
  await assertFails(updateDoc(doc(db, "users", USER), { "avatar.approvedAvatarStoragePath": APPROVED_PATH }));
  await assertFails(updateDoc(doc(db, "users", USER), { avatar: { status: "queued", approvedAvatarStoragePath: APPROVED_PATH } }));
});

test("T11: the guards never lock an owner out — whatever reference the server stored (also one outside the approved buckets, or none), ordinary edits pass", async () => {
  for (const avatar of [
    { status: "approved", approvedAvatarUrl: "https://cdn.example/a1.png", approvedAvatarStoragePath: APPROVED_PATH },
    { status: "approved", approvedAvatarStoragePath: "gs://some-older-bucket/users/x/avatar/a.png" },
    { status: "approved", approvedAvatarStoragePath: 7 },
    { status: "queued" },
    "legacy-string",
    undefined,
  ]) {
    await seedUser(avatar);
    const db = await kakaoSession(USER);
    await assertSucceeds(updateDoc(doc(db, "users", USER), { nickname: "새닉네임", updatedAt: new Date() }));
    await assertSucceeds(updateDoc(doc(db, "users", USER), { "onboarding.major": "수학", onboardingUpdatedAt: new Date() }));
    await assertSucceeds(updateDoc(doc(db, "users", USER), { notificationSettings: { chat: false }, notificationSettingsUpdatedAt: new Date() }));
  }
});
