/**
 * OWNER-Q-07 — no ordinary participation without a verified school mailbox,
 * on the real handlers and the real Firestore engine.
 *
 *   V1  the shared resolver: only the server-written flag AND the school
 *       mailbox pass; a token claim, a mailbox string, a look-alike domain or
 *       developer / review looking fields do not.
 *   V2  every callable declared `app_user`, `review_capable` or `module_gate`
 *       in callableAccountStatePolicy.ts: an unverified account never gets an
 *       answer, and no document of the account is written.
 *   V3  one callable per ordinary activity (hearts, chat, posts, reports,
 *       purchases, profile, support, meetings) answers the verification
 *       refusal itself, with well-formed input.
 *   V4  the Play Review account keeps exactly its scope: fixed uid + claims +
 *       review document, on the callables that opted in, and nowhere else.
 *   V5  what an account without a mailbox needs stays open: its own state,
 *       its consents, the privacy-rights inquiry.
 *
 * Direct writes are covered by rules_tests/firestore.directwrites.test.mjs.
 *
 * Run (repo root, JDK 21):
 *   firebase emulators:exec --only firestore --project demo-rights-verified \
 *     "node --test functions/<outDir>/verifiedMailboxGate.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { getFirestore } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
process.env.PHONE_HASH_HMAC_KEY = "emulator-test-verified-gate-phone-hash-key-0123456789abcdef";

// index.ts performs initializeApp(); only import here.
import * as indexModule from "./index";
import { hasVerifiedSchoolMailbox, requireVerifiedActiveAccount } from "./accountStatePolicy";
import { BLIND_MEETING_ACTIONS } from "./blindMeeting/callables";
import { CALLABLE_ACCOUNT_STATE_POLICY } from "./callableAccountStatePolicy";
import { PLAY_REVIEWER_UID } from "./playReviewAccess";

type Runnable = { run: (request: unknown) => Promise<unknown> };
type Auth = { uid: string; token: Record<string, unknown> };
const db = getFirestore();
let seq = 0;
const fresh = (p: string) => `${p}_vmg_${Date.now().toString(36)}_${++seq}`;
const index = indexModule as unknown as Record<string, unknown>;

const VERIFICATION_REFUSAL = /학생 인증이 완료된 계정으로 다시 로그인해주세요|학교 인증을 완료한 계정만/;

/** Accounts that are active and are NOT verified, however they look. */
const UNVERIFIED: Record<string, (uid: string) => Record<string, unknown>> = {
  "flag false, no mailbox": () => ({ isStudentVerified: false, studentEmail: null }),
  "flag absent": () => ({}),
  "flag is the string 'true'": (uid) => ({ isStudentVerified: "true", studentEmail: `${uid}@yonsei.ac.kr` }),
  "flag is 1": (uid) => ({ isStudentVerified: 1, studentEmail: `${uid}@yonsei.ac.kr` }),
  "school mailbox string without the flag": (uid) => ({ isStudentVerified: false, studentEmail: `${uid}@yonsei.ac.kr`, email: `${uid}@yonsei.ac.kr` }),
  "flag without a mailbox": () => ({ isStudentVerified: true }),
  "flag with another domain": (uid) => ({ isStudentVerified: true, studentEmail: `${uid}@example.com` }),
  "flag with a look-alike domain": (uid) => ({ isStudentVerified: true, studentEmail: `${uid}@yonsei.ac.kr.example.com` }),
  "developer-looking fields": (uid) => ({
    isStudentVerified: false, accountType: "developer", isDeveloper: true, isTester: true, role: "admin", email: `${uid}@example.com`,
  }),
  "review-looking fields on an ordinary uid": () => ({
    isStudentVerified: false, accountType: "google_play_review", dataPartition: "play_review", reviewAccess: true, reviewProfileReady: true,
  }),
};

async function seedUser(uid: string, extra: Record<string, unknown> = {}) {
  await db.collection("users").doc(uid).set({
    kakaoUserId: uid,
    isStudentVerified: true,
    studentEmail: `${uid}@yonsei.ac.kr`,
    nickname: uid,
    status: "active",
    isActive: true,
    loginDisabled: false,
    adultVerified: true,
    realNameVerified: true,
    hearts: 100,
    ...extra,
  });
}

async function seedUnverified(uid: string, variant: keyof typeof UNVERIFIED | string) {
  await seedUser(uid, { studentEmail: null });
  const fields = UNVERIFIED[variant](uid);
  // set() replaces: the variant decides every verification field itself.
  const base = (await db.collection("users").doc(uid).get()).data() ?? {};
  delete base.isStudentVerified;
  delete base.studentEmail;
  await db.collection("users").doc(uid).set({ ...base, ...fields });
}

function call(name: string, auth: Auth | null, data: Record<string, unknown> = {}) {
  const fn = index[name];
  assert.ok(fn && typeof (fn as Runnable).run === "function", `${name} is not an exported callable`);
  return (fn as Runnable).run({ data, auth, rawRequest: {} }) as Promise<Record<string, unknown>>;
}

type Outcome = { code: string; detail: unknown; message: string; value?: unknown };
async function outcome(promise: Promise<unknown>, timeoutMs = 20_000): Promise<Outcome> {
  let timer: NodeJS.Timeout | undefined;
  let value: unknown;
  try {
    value = await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("no answer in time"), { code: "test-timeout" })), timeoutMs);
      }),
    ]);
  } catch (error) {
    const e = error as { code?: string; details?: { detail?: unknown }; message?: string };
    return { code: String(e.code), detail: e.details?.detail ?? null, message: String(e.message) };
  } finally {
    if (timer) clearTimeout(timer);
  }
  return { code: "ok", detail: null, message: "", value };
}

/**
 * The one answer that is not a refusal: the invite callables answer a request
 * WITHOUT a token "invalid link" before they look at the caller. Nothing is
 * read or written for it; with a token the caller is resolved first (V3).
 */
const isInvalidLinkAnswer = (o: Outcome) =>
  o.code === "ok" && JSON.stringify(Object.keys((o.value ?? {}) as object).sort()) === '["message","status"]' &&
  (o.value as { status?: unknown }).status === "invalid";

const session = (uid: string, claims: Record<string, unknown> = {}): Auth => ({ uid, token: claims });
const isVerificationRefusal = (o: Outcome) => o.code === "failed-precondition" && VERIFICATION_REFUSAL.test(o.message);
const stored = async (uid: string) => JSON.stringify((await db.collection("users").doc(uid).get()).data());

test("V1 the shared resolver: the server-written flag and the school mailbox, nothing else", async () => {
  const verified = fresh("ok");
  await seedUser(verified);
  // spendHearts is retired: reaching its own refusal proves the resolver let the caller through.
  const passed = await outcome(call("spendHearts", session(verified)));
  assert.equal(passed.code, "failed-precondition");
  assert.equal(isVerificationRefusal(passed), false, "a verified account is not asked to verify");
  assert.equal((await call("updateProfileVisibility", session(verified), { visible: false })).visible, false);

  for (const variant of Object.keys(UNVERIFIED)) {
    const uid = fresh("unv");
    await seedUnverified(uid, variant);
    const data = (await db.collection("users").doc(uid).get()).data();
    assert.equal(hasVerifiedSchoolMailbox(data), false, variant);
    const before = await stored(uid);
    for (const claims of [
      {},
      // A verified-mailbox CLAIM on the token is not ownership of a verified account.
      { email: `${uid}@yonsei.ac.kr`, email_verified: true },
      { appSession: true, primaryAuth: "yonsei_email", studentVerified: true },
      // Review claims on an ordinary uid.
      { playReviewer: true, dataPartition: "play_review", appSession: true },
    ]) {
      const refused = await outcome(call("spendHearts", session(uid, claims)));
      assert.equal(isVerificationRefusal(refused), true, `${variant} / ${JSON.stringify(Object.keys(claims))}: ${refused.code}`);
      const write = await outcome(call("updateProfileVisibility", session(uid, claims), { visible: false }));
      assert.equal(isVerificationRefusal(write), true, `${variant} / ${JSON.stringify(Object.keys(claims))}: ${write.code} ${write.detail}`);
    }
    assert.equal(await stored(uid), before, `${variant}: nothing written`);
    await assert.rejects(requireVerifiedActiveAccount(db, uid), (error: unknown) => {
      const e = error as { code?: string; details?: { detail?: unknown } };
      return e.code === "failed-precondition" && e.details?.detail === "student_verification_required";
    });
  }
  assert.equal((await requireVerifiedActiveAccount(db, verified)).kakaoUserId, verified);
});

test("V2 every app_user / review_capable / module_gate callable: an unverified account never gets an answer and its document is untouched", async () => {
  const gated = Object.entries(CALLABLE_ACCOUNT_STATE_POLICY)
    .filter(([, policy]) => ["app_user", "review_capable", "module_gate"].includes(policy.gate))
    .map(([name]) => name)
    .sort();
  assert.ok(gated.length >= 40, `the policy lists ${gated.length} gated callables`);

  const uid = fresh("unv_all");
  await seedUnverified(uid, "flag false, no mailbox");
  const before = await stored(uid);
  const answeredByTheGate: string[] = [];
  const refusedEarlier: Array<[string, string]> = [];
  const invalidLinkAnswers: string[] = [];
  for (const name of gated) {
    const result = await outcome(call(name, session(uid), {}));
    assert.notEqual(result.code, "test-timeout", `${name} did not answer`);
    if (isInvalidLinkAnswer(result)) {
      invalidLinkAnswers.push(name);
      continue;
    }
    assert.notEqual(result.code, "ok", `${name} answered an unverified account`);
    if (isVerificationRefusal(result)) answeredByTheGate.push(name);
    else refusedEarlier.push([name, result.code]);
  }
  assert.deepEqual(invalidLinkAnswers, ["acceptFriendInvite"], "the only request answered before the gate is a token-less invite link");
  assert.equal(await stored(uid), before, "no callable wrote to the account document");
  // A callable that does not reach the gate with an empty request refused the
  // request itself first (argument / configuration); none of them may be an
  // answer. Printed so a change of the split is visible in the run.
  console.log(`V2_SPLIT gate=${answeredByTheGate.length} earlier=${refusedEarlier.length}`);
  console.log(`V2_EARLIER ${refusedEarlier.map(([name, code]) => `${name}:${code}`).join(" ")}`);
  for (const [name, code] of refusedEarlier) {
    assert.ok(
      ["invalid-argument", "failed-precondition", "permission-denied", "unavailable", "not-found", "unimplemented", "internal"].includes(code),
      `${name}: ${code}`
    );
  }
  assert.ok(answeredByTheGate.length >= 20, `${answeredByTheGate.length} callables answered with the verification refusal on an empty request`);

  // No other collection got a document of this account either.
  for (const collection of ["chat_rooms", "bamboo_posts", "reports", "app_inquiries", "app_issue_reports", "friendInvites", "blindMeetingApplications"]) {
    const direct = await db.collection(collection).doc(uid).get();
    assert.equal(direct.exists, false, collection);
  }
  assert.equal((await db.collection("chat_rooms").where("participantIds", "array-contains", uid).get()).size, 0);
  assert.equal((await db.collection("app_inquiries").where("userId", "==", uid).get()).size, 0);
  assert.equal((await db.collection("reports").where("reporterId", "==", uid).get()).size, 0);
});

test("V2b every blind-meeting action: an unverified account is refused, whatever the action", async () => {
  assert.ok(BLIND_MEETING_ACTIONS.length >= 15, `${BLIND_MEETING_ACTIONS.length} actions`);
  const uid = fresh("unv_bm");
  await seedUnverified(uid, "flag false, no mailbox");
  const before = await stored(uid);
  const notByTheGate: string[] = [];
  for (const action of BLIND_MEETING_ACTIONS) {
    const result = await outcome(call("blindMeetingAction", session(uid), { action }));
    assert.notEqual(result.code, "ok", `${action} answered an unverified account`);
    assert.notEqual(result.code, "test-timeout", action);
    if (!isVerificationRefusal(result)) notByTheGate.push(`${action}:${result.code}`);
  }
  console.log(`V2B_NOT_BY_GATE ${notByTheGate.join(" ") || "(none)"}`);
  assert.equal(await stored(uid), before);
  for (const collection of ["blindMeetingApplications", "blindMeetingDnaDrafts", "blindMeetingParties"]) {
    assert.equal((await db.collection(collection).doc(uid).get()).exists, false, collection);
  }
});

test("V3 one callable per ordinary activity answers the verification refusal for well-formed input; the same input from a verified account passes the gate", async () => {
  const partner = fresh("partner");
  await seedUser(partner);
  const requestId = (label: string) => `${label}_${"a".repeat(20)}`.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
  const ACTIVITIES: Record<string, [string, Record<string, unknown>]> = {
    "chat: open a direct chat": ["unlockDirectChat", { partnerId: partner }],
    "chat: send a message": ["sendChatText", { roomId: "room_none", text: "hello", clientMessageId: requestId("msg") }],
    "posts: write a post": ["createCommunityPost", { content: "오늘 날씨가 좋네요", clientRequestId: requestId("post") }],
    "posts: write a comment": ["createCommunityComment", { postId: "post_none", content: "동의해요", clientRequestId: requestId("comment") }],
    "reports: report and block": ["reportAndBlockUser", { reportedUserId: partner, reason: "spam", description: "", clientRequestId: requestId("report") }],
    "purchases: hearts": ["grantPurchasedHearts", { productId: "hearts_10", purchaseToken: "token", platform: "android" }],
    "purchases: recommendation refresh": ["purchaseRecommendationRefresh", { clientRequestId: requestId("refresh") }],
    "profile: visibility": ["updateProfileVisibility", { visible: true }],
    "friends: invite": ["createFriendInvite", {}],
    "support: inquiry": ["submitInquiry", { clientRequestId: requestId("inq"), category: "기타", content: "문의 내용입니다." }],
    "support: issue report": ["submitIssueReport", { clientRequestId: requestId("issue"), category: "기타", content: "오류 내용입니다." }],
    "meetings: blind meeting": ["blindMeetingAction", { action: "submitBlindMeetingApplication" }],
    "friends: accept an invite": ["acceptFriendInvite", { token: "A".repeat(43) }],
    "meetings: season roulette": ["spinSeasonMeetingRoulette", {}],
    "meetings: season team request": ["createTeamMeetingRequest", { targetTeamId: "team_none" }],
    "meetings: schedule change": ["proposePromiseScheduleChange", { roomId: "room_none", promiseId: "p_none", clientRequestId: requestId("change") }],
  };
  const unverified = fresh("unv_act");
  await seedUnverified(unverified, "flag false, no mailbox");
  const verified = fresh("ok_act");
  await seedUser(verified);
  const before = await stored(unverified);
  const notByTheGate: string[] = [];
  for (const [activity, [name, data]] of Object.entries(ACTIVITIES)) {
    const refused = await outcome(call(name, session(unverified), data));
    assert.notEqual(refused.code, "ok", activity);
    if (!isVerificationRefusal(refused)) notByTheGate.push(`${activity} -> ${name}:${refused.code}`);
    const passed = await outcome(call(name, session(verified), data));
    assert.equal(isVerificationRefusal(passed), false, `${activity}: a verified account was asked to verify (${passed.message})`);
  }
  assert.deepEqual(notByTheGate, [], "each activity is refused by the verification gate itself");
  assert.equal(await stored(unverified), before);
  assert.equal((await db.collection("chat_rooms").where("participantIds", "array-contains", unverified).get()).size, 0);
  assert.equal((await db.collection("blocks").doc(unverified).collection("targets").get()).size, 0);
});

test("V4 the Play Review account keeps exactly its scope: fixed uid, claims and review document, only on the callables that opted in", async () => {
  const reviewerRef = db.collection("users").doc(PLAY_REVIEWER_UID);
  const reviewerDoc = {
    accountType: "google_play_review",
    dataPartition: "play_review",
    reviewAccess: true,
    reviewProfileReady: true,
    nickname: "reviewer",
  };
  const reviewClaims = { playReviewer: true, dataPartition: "play_review", appSession: true };
  await reviewerRef.set(reviewerDoc);
  try {
    assert.equal(hasVerifiedSchoolMailbox(reviewerDoc), false, "the review account has no mailbox");
    const reviewer = session(PLAY_REVIEWER_UID, reviewClaims);
    const reviewCapable = Object.entries(CALLABLE_ACCOUNT_STATE_POLICY).filter(([, p]) => p.gate === "review_capable").map(([name]) => name).sort();
    const appUser = Object.entries(CALLABLE_ACCOUNT_STATE_POLICY).filter(([, p]) => p.gate === "app_user").map(([name]) => name).sort();
    // The set that opted in is the set it was: a new entry is a widening and must be a decision.
    assert.deepEqual(reviewCapable, [
      "createCommunityComment", "createCommunityPost", "deleteCommunityComment", "deleteCommunityPost", "grantPurchasedHearts",
      "proposePromiseScheduleChange", "purchaseRecommendationRefresh", "reportAndBlockUser", "reportBambooContent",
      "respondPromiseScheduleChange", "sendChatText", "unlockDirectChat",
    ]);
    // On a callable that did not opt in the review session is not an app account.
    for (const name of appUser) {
      const refused = await outcome(call(name, reviewer, {}));
      if (isInvalidLinkAnswer(refused)) continue;
      assert.notEqual(refused.code, "ok", `${name} answered the review session`);
    }
    assert.equal(isVerificationRefusal(await outcome(call("acceptFriendInvite", reviewer, { token: "A".repeat(43) }))), true);
    assert.equal(isVerificationRefusal(await outcome(call("updateProfileVisibility", reviewer, { visible: true }))), true);
    // On one that did, the review session is resolved by its own rule, not by a mailbox.
    const opted = await outcome(call("unlockDirectChat", reviewer, { partnerId: "production_nobody" }));
    assert.equal(isVerificationRefusal(opted), false, opted.message);

    // The same document and the same claims on any other uid are an ordinary unverified account.
    const lookalike = fresh("lookalike");
    await db.collection("users").doc(lookalike).set({ ...reviewerDoc, kakaoUserId: lookalike, status: "active", isActive: true });
    for (const name of [...reviewCapable, "updateProfileVisibility", "spendHearts"]) {
      for (const claims of [reviewClaims, {}]) {
        const refused = await outcome(call(name, session(lookalike, claims), {}));
        if (isInvalidLinkAnswer(refused)) continue;
        assert.notEqual(refused.code, "ok", `${name} answered a look-alike (${JSON.stringify(Object.keys(claims))})`);
      }
    }
    assert.equal(isVerificationRefusal(await outcome(call("updateProfileVisibility", session(lookalike), { visible: true }))), true);
    const forged = await outcome(call("unlockDirectChat", session(lookalike, reviewClaims), { partnerId: "production_nobody" }));
    assert.equal(forged.code, "permission-denied", "review claims on another uid are refused outright");

    // The review uid without the claims (or with part of them) has no review scope either.
    for (const claims of [{}, { playReviewer: true }, { playReviewer: true, dataPartition: "production", appSession: true }, { dataPartition: "play_review", appSession: true }]) {
      const refused = await outcome(call("unlockDirectChat", session(PLAY_REVIEWER_UID, claims), { partnerId: "production_nobody" }));
      assert.notEqual(refused.code, "ok", JSON.stringify(claims));
      assert.ok(refused.code === "permission-denied" || isVerificationRefusal(refused), `${JSON.stringify(claims)}: ${refused.code}`);
    }
  } finally {
    await reviewerRef.delete();
  }
});

test("V5 an account without a verified mailbox keeps its own state, its consents and the privacy-rights channel", async () => {
  const uid = fresh("unv_rights");
  await seedUnverified(uid, "flag false, no mailbox");
  const auth = session(uid);
  const state = await call("refreshMyAccountState", auth);
  assert.equal(typeof state.serverNow, "number");
  const consent = await call("getMyConsentState", auth);
  assert.ok(Array.isArray(consent.items));
  const inquiry = await call("submitPrivacyRightsInquiry", auth, {
    clientRequestId: `privacy_${"b".repeat(20)}`,
    category: "privacy_access",
    content: "내 개인정보 처리 내역을 알고 싶어요.",
  });
  assert.equal(typeof inquiry.receiptNumber, "string");
  // …and nothing more: the general inquiry (which opens a support chat room) is ordinary participation.
  const general = await outcome(call("submitInquiry", auth, {
    clientRequestId: `general_${"c".repeat(20)}`, category: "기타", content: "일반 문의입니다.",
  }));
  assert.equal(isVerificationRefusal(general), true);
});

test("V6 the stamp and icebreaker callables (gate in their own module): an unverified account is refused by the verification gate; the review session keeps the scope it had and a look-alike gets none", async () => {
  // These four do not go through the shared resolver of index.ts; before
  // OWNER-Q-07 reached them they asked for an ACTIVE account only.
  const CALLS: Record<string, Record<string, unknown>> = {
    meetingIcebreakerAction: { action: "getMeetingIcebreakerEntry", roomId: "room_none" },
    submitSafetyStamp: { roomId: "room_none", promiseId: "p_none" },
    submitSafetyStampFollowUp: { roomId: "room_none", promiseId: "p_none" },
    prepareSafetyStampProximity: { roomId: "room_none", promiseId: "p_none" },
  };
  for (const variant of Object.keys(UNVERIFIED)) {
    const uid = fresh("unv_stamp");
    await seedUnverified(uid, variant);
    const before = await stored(uid);
    for (const [name, data] of Object.entries(CALLS)) {
      const refused = await outcome(call(name, session(uid), data));
      assert.equal(isVerificationRefusal(refused), true, `${variant} / ${name}: ${refused.code} ${refused.message}`);
      // A verified-mailbox claim on the token is not a verified account either.
      const claimed = await outcome(call(name, session(uid, { email: `${uid}@yonsei.ac.kr`, email_verified: true, studentVerified: true }), data));
      assert.equal(isVerificationRefusal(claimed), true, `${variant} / ${name} with token claims: ${claimed.code}`);
    }
    assert.equal(await stored(uid), before, `${variant}: nothing written`);
  }

  const REVIEW_REFUSAL = /Play review access is required/;
  const verified = fresh("ok_stamp");
  await seedUser(verified);
  for (const [name, data] of Object.entries(CALLS)) {
    const passed = await outcome(call(name, session(verified), data));
    assert.equal(isVerificationRefusal(passed), false, `${name}: a verified account was asked to verify (${passed.message})`);
    // What comes after the gate is the callable's own business (a room that does
    // not exist is a refusal for a stamp and "no entry" for the icebreaker).
    assert.equal(REVIEW_REFUSAL.test(passed.message), false, name);
  }

  const reviewerRef = db.collection("users").doc(PLAY_REVIEWER_UID);
  const reviewerDoc = {
    accountType: "google_play_review",
    dataPartition: "play_review",
    reviewAccess: true,
    reviewProfileReady: true,
    nickname: "reviewer",
  };
  const reviewClaims = { playReviewer: true, dataPartition: "play_review", appSession: true };
  await reviewerRef.set(reviewerDoc);
  try {
    const lookalike = fresh("lookalike_stamp");
    await db.collection("users").doc(lookalike).set({ ...reviewerDoc, kakaoUserId: lookalike, status: "active", isActive: true });
    for (const [name, data] of Object.entries(CALLS)) {
      // The review session passes the account gate (the room check behind it refuses the request).
      const review = await outcome(call(name, session(PLAY_REVIEWER_UID, reviewClaims), data));
      assert.equal(isVerificationRefusal(review), false, `${name}: the review session was asked for a mailbox`);
      assert.equal(REVIEW_REFUSAL.test(review.message), false, `${name}: the review session was not recognised`);
      // Review claims on another uid: refused outright, whatever its document says.
      const forged = await outcome(call(name, session(lookalike, reviewClaims), data));
      assert.equal(forged.code, "permission-denied", `${name}: ${forged.code}`);
      assert.match(forged.message, REVIEW_REFUSAL, name);
      // The same document without the claims is an ordinary unverified account.
      assert.equal(isVerificationRefusal(await outcome(call(name, session(lookalike), data))), true, name);
      // The review uid without its claims (or with part of them) has no review scope.
      assert.equal(isVerificationRefusal(await outcome(call(name, session(PLAY_REVIEWER_UID), data))), true, name);
      for (const claims of [{ playReviewer: true }, { playReviewer: true, dataPartition: "production", appSession: true }]) {
        const partial = await outcome(call(name, session(PLAY_REVIEWER_UID, claims), data));
        assert.equal(partial.code, "permission-denied", `${name} ${JSON.stringify(claims)}: ${partial.code}`);
      }
    }
    // A restricted review account is refused like any other (same account-state policy).
    await reviewerRef.set({ ...reviewerDoc, loginDisabled: true });
    for (const [name, data] of Object.entries(CALLS)) {
      const restricted = await outcome(call(name, session(PLAY_REVIEWER_UID, reviewClaims), data));
      assert.equal(["permission-denied", "failed-precondition"].includes(restricted.code), true, `${name}: ${restricted.code}`);
    }
  } finally {
    await reviewerRef.delete();
  }
});
