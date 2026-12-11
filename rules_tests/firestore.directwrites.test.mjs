/**
 * NEW-24 (FND-sanction-1/2) — a sanctioned account and its direct Firestore
 * writes.
 *
 * Callables read the account state on every call; a direct write used to be
 * gated only for likes, asks and (with a narrower list) chat. A suspended,
 * banned or deletion-pending account kept every other client-writable path
 * for as long as its ID token stayed valid.
 *
 * This suite is driven by rules_tests/DIRECT_WRITE_INVENTORY.md:
 *   1. the inventory lists exactly the write rules of firestore.rules that a
 *      client can pass (a new writable rule fails here until it is classified),
 *   2. every inventory row has a case below with the same expectation,
 *   3. each case is run for an active account (ALLOW) and for a suspended,
 *      banned and deletion-pending account and an account whose users
 *      document is gone (DENY, or ALLOW for the deliberately open paths),
 *   4. Play Review sessions behave as before.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  appSession,
  assertFails,
  assertSucceeds,
  getTestEnv,
  kakaoSession,
  seedActiveUser,
  withClearedDb,
} from "./helpers.mjs";

import {
  Timestamp,
  deleteDoc,
  doc,
  getDoc,
  increment,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from "firebase/firestore";

const here = dirname(fileURLToPath(import.meta.url));
const RULES = readFileSync(resolve(here, "..", "firestore.rules"), "utf8");
const INVENTORY = readFileSync(resolve(here, "DIRECT_WRITE_INVENTORY.md"), "utf8");

const ALICE = "kakao_alice";
const BOB = "kakao_bob";
const BLOCKED = "kakao_blocked_by_alice";
const REVIEWER = "play-reviewer-v1";
const FIXTURE = "play-fixture-b-01";
const ROOM = "dm_alice_bob";

/** Restricted states exactly as the server writes them. */
const RESTRICTED = {
  suspended: { status: "suspended", loginDisabled: true, isActive: false, moderationActionType: "indefinite_suspension" },
  banned: { status: "banned", loginDisabled: true, isActive: false, moderationActionType: "permanent_ban" },
  // avatarCleanup lockAccountForDeletion
  deletion_pending: { status: "deleting", isWithdrawn: true, loginDisabled: true, canRejoin: false, profileVisible: false },
  // A time-bound suspension whose end has passed but whose document the
  // server has not normalised yet: Rules read the stored status (fail-closed).
  timed_suspension_past_end: {
    status: "suspended", loginDisabled: true, isActive: false, moderationActionType: "temporary_suspension",
    suspensionEndsAt: Timestamp.fromMillis(Date.now() - 3_600_000),
  },
};

test.after(async () => {
  const env = await getTestEnv();
  await env.cleanup();
});

// ---------------------------------------------------------------------------
// 1. Inventory ↔ rules
// ---------------------------------------------------------------------------

/** Every write `allow` of the rules file whose condition is not literally `false`. */
function writableRules(source) {
  const lines = source.split(/\r?\n/).map((line) => line.replace(/(^|\s)\/\/.*$/, ""));
  const found = new Set();
  const stack = [];
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const match = /^\s*match\s+(\S+)\s*\{\s*$/.exec(line);
    if (match) {
      stack.push({ depth, path: match[1] });
      depth += 1;
      continue;
    }
    if (/^\s*allow\s/.test(line)) {
      let statement = line;
      while (!/;\s*$/.test(lines[i]) && i + 1 < lines.length) statement += `\n${lines[++i]}`;
      line = statement;
      const [, ops, condition] = /^\s*allow\s+([a-z,\s]+):\s*if\s+([\s\S]*);\s*$/.exec(statement) ?? [];
      assert.ok(ops, `unparsed allow statement near line ${i + 1}`);
      const path = stack.map((entry) => entry.path).join("").replace(/^\/databases\/\{database\}\/documents\//, "");
      const writes = ops.split(",").map((op) => op.trim())
        .flatMap((op) => (op === "write" ? ["create", "update", "delete"] : [op]))
        .filter((op) => ["create", "update", "delete"].includes(op));
      if (condition.trim() !== "false") writes.forEach((op) => found.add(`${path} ${op}`));
    }
    depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
    while (stack.length > 0 && depth <= stack.at(-1).depth) stack.pop();
  }
  return found;
}

/** Table 1 of the inventory: `path op` → expectation for a sanctioned account. */
function inventoryRows(markdown) {
  const rows = new Map();
  const table = markdown.split("## 1. Paths a client can write")[1].split("## 2.")[0];
  for (const line of table.split(/\r?\n/)) {
    const cells = line.split("|").map((cell) => cell.trim());
    const path = /^`([^`]+)`$/.exec(cells[1] ?? "");
    if (!path) continue;
    const key = `${path[1]} ${cells[2]}`;
    assert.equal(rows.has(key), false, `inventory lists ${key} twice`);
    assert.ok(cells[3] && cells[4] && cells[6], `inventory row ${key} is incomplete`);
    rows.set(key, cells[5]);
  }
  return rows;
}

test("the inventory lists exactly the client-writable rules of firestore.rules", () => {
  const rules = [...writableRules(RULES)].sort();
  const inventory = [...inventoryRows(INVENTORY).keys()].sort();
  assert.ok(rules.length >= 30, `rules parser found only ${rules.length} writable rules`);
  assert.deepEqual(inventory, rules);
  for (const expectation of inventoryRows(INVENTORY).values()) {
    assert.ok(["denied", "allowed", "partly", "review-only"].includes(expectation), expectation);
  }
});

// ---------------------------------------------------------------------------
// 2–3. Every production row against the emulator
// ---------------------------------------------------------------------------

const future = () => Timestamp.fromMillis(Date.now() + 2 * 86_400_000);
const promiseCard = (extra = {}) => ({
  senderId: ALICE, text: "약속 요청", type: "promise_request", promiseId: "p_new",
  dateTime: future(), place: "신촌", placeCategory: "cafe", status: "requested",
  isEdited: false, editedAt: null, createdAt: new Date(), updatedAt: new Date(), ...extra,
});
const recEvent = () => ({
  userId: ALICE, targetType: "user_profile", targetId: BOB, targetUserId: BOB, candidateUserId: BOB,
  type: "like", eventType: "like", surface: "profile_card", source: "profile_card", cardVariant: "real_profile",
  eventTime: "2026-07-27T00:00:00.000Z", createdAt: "2026-07-27T00:00:00.000Z", exposureId: "exp-1", dateKey: "2026-07-27",
});
const supportReport = (idField) => ({
  [idField]: ALICE, category: "account", content: "이의제기합니다", allowContact: true,
  sourceScreen: "settings", platform: "android", status: "open",
});
const analyticsEvent = (event) => ({ event, params: {}, createdAt: serverTimestamp() });

/** World around ALICE. `aliceState === null` means her users document is gone. */
async function seedWorld(db, aliceState) {
  if (aliceState !== null) await seedActiveUser(db, ALICE, { isStudentVerified: true, nickname: "앨리스", ...aliceState });
  await seedActiveUser(db, BOB);
  await setDoc(doc(db, "chat_rooms", ROOM), {
    roomId: ROOM, type: "one_to_one", status: "active", participantIds: [ALICE, BOB],
    participantInfo: { [ALICE]: { nickname: "Alice", avatarUrl: "" }, [BOB]: { nickname: "Bob", avatarUrl: "" } },
    dataPartition: "production", lastMessage: "hello", updatedAt: new Date(),
    unreadCounts: { [ALICE]: 2, [BOB]: 0 }, lastReadAt: {},
  });
  await setDoc(doc(db, "chat_rooms", ROOM, "messages", "m_promise"), promiseCard({ promiseId: "p_old" }));
  await setDoc(doc(db, "chat_rooms", ROOM, "promises", "p_old"), {
    promiseId: "p_old", messageId: "m_promise", requestedBy: ALICE, requestedTo: BOB, status: "requested",
    dateTime: future(), place: "신촌", placeCategory: "cafe",
  });
  await setDoc(doc(db, "users", ALICE, "deviceTokens", "tok_old"), { userId: ALICE, token: "tok_old", platform: "android" });
  await setDoc(doc(db, "users", ALICE, "notifications", "n1"), { type: "community_comment", isRead: false });
  await setDoc(doc(db, "recEvents", ALICE), { lastEventAt: "2026-07-26T00:00:00.000Z" });
  await setDoc(doc(db, "bamboo_posts", "post1"), {
    postId: "post1", content: "글", category: "고민", tags: [], likeCount: 1, commentCount: 1, score7d: 2, isDeleted: false,
  });
  await setDoc(doc(db, "bamboo_posts", "post1", "comments", "c1"), { commentId: "c1", content: "댓글", likeCount: 1, isDeleted: false });
  await setDoc(doc(db, "bamboo_posts", "post2"), {
    postId: "post2", content: "글2", category: "고민", tags: [], likeCount: 1, commentCount: 1, score7d: 2, isDeleted: false,
  });
  await setDoc(doc(db, "bamboo_posts", "post2", "likes", ALICE), { userId: ALICE, createdAt: new Date() });
  await setDoc(doc(db, "bamboo_posts", "post2", "comments", "c2"), { commentId: "c2", content: "댓글", likeCount: 1, isDeleted: false });
  await setDoc(doc(db, "bamboo_posts", "post2", "comments", "c2", "likes", ALICE), { userId: ALICE, createdAt: new Date() });
  await setDoc(doc(db, "blocks", ALICE), { updatedAt: new Date() });
  // Not BOB: a block between ALICE and BOB would refuse their chat, asks and likes by itself.
  await setDoc(doc(db, "blocks", ALICE, "targets", BLOCKED), { blockedAt: new Date() });
  await setDoc(doc(db, "asks", "from_bob"), { fromUserId: BOB, toUserId: ALICE, text: "안녕", status: "sent", readAt: null });
  await setDoc(doc(db, "matches", "m1"), { userIds: [ALICE, BOB], status: "active" });
}

const like = (db, post, extra = {}) => {
  const batch = writeBatch(db);
  batch.set(doc(db, "bamboo_posts", post, "likes", ALICE), { userId: ALICE, createdAt: new Date() });
  batch.update(doc(db, "bamboo_posts", post), { likeCount: increment(1), score7d: increment(1), updatedAt: new Date(), ...extra });
  return batch.commit();
};
const unlike = (db, post) => {
  const batch = writeBatch(db);
  batch.delete(doc(db, "bamboo_posts", post, "likes", ALICE));
  batch.update(doc(db, "bamboo_posts", post), { likeCount: increment(-1), score7d: increment(-1), updatedAt: new Date() });
  return batch.commit();
};
const commentLike = (db) => {
  const batch = writeBatch(db);
  batch.set(doc(db, "bamboo_posts", "post1", "comments", "c1", "likes", ALICE), { userId: ALICE, createdAt: new Date() });
  batch.update(doc(db, "bamboo_posts", "post1", "comments", "c1"), { likeCount: increment(1), updatedAt: new Date() });
  return batch.commit();
};
const commentUnlike = (db) => {
  const batch = writeBatch(db);
  batch.delete(doc(db, "bamboo_posts", "post2", "comments", "c2", "likes", ALICE));
  batch.update(doc(db, "bamboo_posts", "post2", "comments", "c2"), { likeCount: increment(-1), updatedAt: new Date() });
  return batch.commit();
};

/**
 * inventory key → [expectation for a sanctioned account, writes].
 * Each write is a legitimate request of the app: it must be ALLOWED for an
 * active account, so a denial for a sanctioned one is the account gate.
 * `needsAccount: true` marks a write that cannot succeed without a users
 * document for a reason other than the gate (it updates that document).
 */
const CASES = {
  "users/{kakaoUserId} update": ["partly", {
    "profile content (nickname)": (db) => updateDoc(doc(db, "users", ALICE), { nickname: "새이름", updatedAt: new Date() }),
    "profile content (onboarding)": (db) => updateDoc(doc(db, "users", ALICE), { "onboarding.selfIntroduction": "안녕하세요", onboardingUpdatedAt: new Date() }),
    "ideal type": (db) => updateDoc(doc(db, "users", ALICE), { "idealType.minAge": 20, idealTypeUpdatedAt: new Date() }),
    "tutorial / bootstrap flags": (db) => updateDoc(doc(db, "users", ALICE), { hasSeenTutorial: true, initialSetupComplete: true }),
  }],
  "users/{kakaoUserId}/deviceTokens/{token} create": ["denied", {
    "register a device": (db) => setDoc(doc(db, "users", ALICE, "deviceTokens", "tok_new"), { userId: ALICE, token: "tok_new", platform: "android" }),
  }],
  "users/{kakaoUserId}/deviceTokens/{token} update": ["denied", {
    "refresh the delivery context": (db) => setDoc(doc(db, "users", ALICE, "deviceTokens", "tok_old"),
      { userId: ALICE, token: "tok_old", deliveryContext: { appState: "foreground" } }, { merge: true }),
  }],
  "recEvents/{userId} create": ["denied", {
    // The world seeds the parent; the create branch is exercised on a second id below (update covers the rule).
    "first event metadata": async (db) => {
      const env = await getTestEnv();
      await env.withSecurityRulesDisabled((ctx) => deleteDoc(doc(ctx.firestore(), "recEvents", ALICE)));
      return setDoc(doc(db, "recEvents", ALICE), { lastEventAt: "2026-07-27T00:00:00.000Z" }, { merge: true });
    },
  }],
  "recEvents/{userId} update": ["denied", {
    "event metadata": (db) => setDoc(doc(db, "recEvents", ALICE), { lastEventAt: "2026-07-27T00:00:00.000Z" }, { merge: true }),
  }],
  "recEvents/{userId}/events/{eventId} create": ["denied", {
    "append an event": (db) => setDoc(doc(db, "recEvents", ALICE, "events", "e_new"), recEvent()),
  }],
  "chat_rooms/{roomId} update": ["denied", {
    "room metadata": (db) => updateDoc(doc(db, "chat_rooms", ROOM), { lastMessage: "약속 요청", lastMessageAt: new Date(), updatedAt: new Date() }),
    "own read state": (db) => updateDoc(doc(db, "chat_rooms", ROOM), { [`unreadCounts.${ALICE}`]: 0, [`lastReadAt.${ALICE}`]: serverTimestamp() }),
  }],
  "chat_rooms/{roomId}/messages/{messageId} create": ["denied", {
    "promise card": (db) => setDoc(doc(db, "chat_rooms", ROOM, "messages", "m_new"), promiseCard()),
  }],
  "chat_rooms/{roomId}/messages/{messageId} update": ["denied", {
    "promise card lifecycle": (db) => updateDoc(doc(db, "chat_rooms", ROOM, "messages", "m_promise"), { status: "cancelled", updatedAt: new Date() }),
  }],
  "chat_rooms/{roomId}/promises/{promiseId} create": ["denied", {
    "promise": (db) => setDoc(doc(db, "chat_rooms", ROOM, "promises", "p_new"), {
      promiseId: "p_new", messageId: "m_new", requestedBy: ALICE, requestedTo: BOB, dateTime: future(),
      place: "신촌", placeCategory: "cafe", status: "requested", createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
      isEdited: false, editedAt: null, acceptedAt: null,
    }),
  }],
  "chat_rooms/{roomId}/promises/{promiseId} update": ["denied", {
    "cancel a promise": (db) => updateDoc(doc(db, "chat_rooms", ROOM, "promises", "p_old"), { status: "cancelled", updatedAt: serverTimestamp() }),
  }],
  "blindMeetingAnalytics/{eventId} create": ["denied", {
    "telemetry": (db) => setDoc(doc(db, "blindMeetingAnalytics", "a_new"), analyticsEvent("blind_meeting_entry_viewed")),
  }],
  "meetingIcebreakerAnalytics/{eventId} create": ["denied", {
    "telemetry": (db) => setDoc(doc(db, "meetingIcebreakerAnalytics", "a_new"), analyticsEvent("meeting_icebreaker_opened")),
  }],
  "bamboo_posts/{postId} update": ["denied", {
    "like counter": (db) => like(db, "post1"),
    "unlike counter": (db) => unlike(db, "post2"),
  }],
  "bamboo_posts/{postId}/likes/{userId} create": ["denied", { "like": (db) => like(db, "post1") }],
  "bamboo_posts/{postId}/likes/{userId} delete": ["denied", { "unlike": (db) => unlike(db, "post2") }],
  "bamboo_posts/{postId}/comments/{commentId} update": ["denied", {
    "comment like counter": commentLike,
    "comment unlike counter": commentUnlike,
  }],
  "bamboo_posts/{postId}/comments/{commentId}/likes/{userId} create": ["denied", { "comment like": commentLike }],
  "bamboo_posts/{postId}/comments/{commentId}/likes/{userId} delete": ["denied", { "comment unlike": commentUnlike }],
  "blocks/{viewerUid} delete": ["denied", { "remove the block list": (db) => deleteDoc(doc(db, "blocks", ALICE)) }],
  "blocks/{viewerUid}/targets/{targetUid} delete": ["denied", { "unblock": (db) => deleteDoc(doc(db, "blocks", ALICE, "targets", BLOCKED)) }],
  "asks/{askId} create": ["denied", {
    "ask": (db) => setDoc(doc(db, "asks", "a_new"), {
      fromUserId: ALICE, toUserId: BOB, text: "질문이 있어요", status: "sent", createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(), readAt: null, sourceScreen: "profile_specific_detail_screen",
    }),
  }],
  "asks/{askId} update": ["denied", {
    "read mark": (db) => updateDoc(doc(db, "asks", "from_bob"), { status: "read", readAt: serverTimestamp(), updatedAt: serverTimestamp() }),
  }],
  "interactions/{interactionId} create": ["denied", Object.fromEntries(["like", "super_like", "nope", "view", "message"].map((action) => [
    action, (db) => setDoc(doc(db, "interactions", `${ALICE}_${BOB}_${action}`), {
      fromUserId: ALICE, toUserId: BOB, action, source: "profile_specific_detail_screen", metadata: null, createdAt: serverTimestamp(),
    }),
  ]))],
  "matches/{matchId} update": ["denied", {
    "unmatch": (db) => updateDoc(doc(db, "matches", "m1"), { status: "unmatched", unmatchedAt: new Date() }),
  }],

  // ---- deliberately open ---------------------------------------------------
  "users/{kakaoUserId}/deviceTokens/{token} delete": ["allowed", {
    "sign-out cleanup": (db) => deleteDoc(doc(db, "users", ALICE, "deviceTokens", "tok_old")),
  }],
  "users/{kakaoUserId}/notifications/{notificationId} update": ["allowed", {
    "mark own notification read": (db) => updateDoc(doc(db, "users", ALICE, "notifications", "n1"), { isRead: true, readAt: new Date() }),
  }],
  "app_issue_reports/{reportId} create": ["allowed", {
    "support / appeal": (db) => setDoc(doc(db, "app_issue_reports", "r_new"), supportReport("reporterId")),
  }],
  "app_inquiries/{inquiryId} create": ["allowed", {
    "support / appeal": (db) => setDoc(doc(db, "app_inquiries", "i_new"), supportReport("inquirerId")),
  }],
};

/** The personal-data keys of the `partly` row: open in every state that still has a document. */
const OPEN_OWN_DOC_UPDATES = {
  "consent withdrawal": (db) => updateDoc(doc(db, "users", ALICE), { legalConsents: { optionalConsentKeys: [], version: "2026-11" } }),
  "privacy choice": (db) => updateDoc(doc(db, "users", ALICE), {
    "privacySettings.avoidSameDepartment": true, privacySettingsUpdatedAt: new Date(), updatedAt: new Date(),
  }),
  "notification preferences": (db) => updateDoc(doc(db, "users", ALICE), {
    notificationSettings: { marketing: false }, notificationSettingsUpdatedAt: new Date(), updatedAt: new Date(),
  }),
};

test("every production row of the inventory has a case with the same expectation", () => {
  const rows = inventoryRows(INVENTORY);
  for (const [key, expectation] of rows) {
    if (expectation === "review-only") continue;
    assert.ok(CASES[key], `no test case for inventory row: ${key}`);
    assert.equal(CASES[key][0], expectation, key);
  }
  for (const key of Object.keys(CASES)) assert.ok(rows.has(key), `case without an inventory row: ${key}`);
});

async function run(state, write) {
  await withClearedDb((db) => seedWorld(db, state));
  return write(await kakaoSession(ALICE));
}

for (const [key, [expectation, writes]] of Object.entries(CASES)) {
  test(`${key}: active allowed; suspended / banned / deletion-pending ${expectation === "allowed" ? "still allowed (deliberately open)" : "denied"}`, async () => {
    for (const [name, write] of Object.entries(writes)) {
      await assertSucceeds(run({}, write), `active: ${name}`);
      for (const [stateName, state] of Object.entries(RESTRICTED)) {
        const attempt = run(state, write);
        if (expectation === "allowed") await assertSucceeds(attempt, `${stateName}: ${name}`);
        else await assertFails(attempt, `${stateName}: ${name}`);
      }
      // The users document is gone (deletion finished) but the ID token is still valid.
      const orphan = run(null, write);
      if (expectation === "allowed") await assertSucceeds(orphan, `no users document: ${name}`);
      else await assertFails(orphan, `no users document: ${name}`);
    }
  });
}

test("chat uses the one account-state predicate: every signal the former chat-only list missed is refused", async () => {
  const roomUpdate = (db) => updateDoc(doc(db, "chat_rooms", ROOM), { lastMessage: "약속 요청", lastMessageAt: new Date(), updatedAt: new Date() });
  const missed = [
    { status: "deleting" }, { status: "restricted_rejoin" }, { status: "disabled" }, { status: "inactive" },
    { status: " Suspended " }, { accountStatus: "banned" }, { isBanned: true }, { isSuspended: true },
    { isWithdrawn: true }, { isDeleted: true },
  ];
  for (const state of missed) {
    await assertFails(run(state, roomUpdate), JSON.stringify(state));
    await assertFails(run(state, (db) => setDoc(doc(db, "chat_rooms", ROOM, "messages", "m_new"), promiseCard())), JSON.stringify(state));
  }
  await assertSucceeds(run({}, roomUpdate));
});

test("users/{uid} update (partly): personal-data choices stay open for a sanctioned account, everything else on the document is closed", async () => {
  for (const [name, write] of Object.entries(OPEN_OWN_DOC_UPDATES)) {
    await assertSucceeds(run({}, write), `active: ${name}`);
    for (const [stateName, state] of Object.entries(RESTRICTED)) {
      await assertSucceeds(run(state, write), `${stateName}: ${name}`);
    }
  }
  // An open key cannot carry a closed one along, and the state itself is never client-writable.
  for (const state of Object.values(RESTRICTED)) {
    await assertFails(run(state, (db) => updateDoc(doc(db, "users", ALICE), { legalConsents: { version: "x" }, nickname: "우회" })));
    // seedActiveUser defaults + the state: a patch equal to the stored value changes nothing and is not a probe.
    const stored = { status: "active", loginDisabled: false, isActive: true, ...state };
    for (const patch of [{ status: "active" }, { loginDisabled: false }, { isActive: true }, { isWithdrawn: false },
      { moderationCategoryCode: "none" }, { suspensionEndsAt: new Date(0) }, { moderationActionType: "none" }]) {
      const [[key, value]] = Object.entries(patch);
      if (stored[key] === value) continue;
      await assertFails(run(state, (db) => updateDoc(doc(db, "users", ALICE), patch)));
    }
  }
});

test("FND-HIDE-3 users/{uid} has no client create: a live token of a deleted account cannot re-create its document", async () => {
  await withClearedDb((db) => seedActiveUser(db, BOB));
  const env = await getTestEnv();
  // ALICE's document is gone (withdrawal, or deletion while sanctioned); her ID token is still valid.
  const shells = [
    { kakaoUserId: ALICE, nickname: "앨리스", createdAt: new Date() },
    { kakaoUserId: ALICE, nickname: "앨리스", createdAt: new Date(), lastLoginAt: new Date(), email: null, profileImageUrl: null },
    { kakaoUserId: ALICE, nickname: "앨리스", legalConsents: { terms: true }, onboarding: { nickname: "앨리스" }, initialSetupComplete: true },
    { kakaoUserId: ALICE, nickname: "앨리스", status: "active", isActive: true },
    { kakaoUserId: ALICE, nickname: "앨리스", isStudentVerified: true },
    { kakaoUserId: ALICE },
    {},
  ];
  const sessions = {
    kakao: await kakaoSession(ALICE),
    app: await appSession(ALICE),
    emailLink: env.authenticatedContext("email-link-uid", { email: "alice@yonsei.ac.kr", email_verified: true }).firestore(),
    admin: env.authenticatedContext(ALICE, { admin: true, operations: true, appSession: true }).firestore(),
    playReview: env.authenticatedContext(ALICE, { appSession: true, playReviewer: true, dataPartition: "play_review" }).firestore(),
  };
  for (const [who, session] of Object.entries(sessions)) {
    for (const shell of shells) {
      await assertFails(setDoc(doc(session, "users", ALICE), shell), `${who} ${JSON.stringify(Object.keys(shell))}`);
      await assertFails(setDoc(doc(session, "users", ALICE), shell, { merge: true }), `${who} merge`);
    }
    const batch = writeBatch(session);
    batch.set(doc(session, "users", ALICE), shells[0]);
    await assertFails(batch.commit(), `${who} batch`);
    await assertFails(runTransaction(session, async (tx) => { tx.set(doc(session, "users", ALICE), shells[0]); }), `${who} transaction`);
  }
  await assertFails(setDoc(doc(sessions.kakao, "users", BOB), { kakaoUserId: BOB, nickname: "밥" }));
  await assertFails(setDoc(doc(sessions.kakao, "users", "someone_new"), { kakaoUserId: "someone_new" }));
  // withSecurityRulesDisabled resolves to nothing: carry the answer out of the callback.
  let created = null;
  await env.withSecurityRulesDisabled(async (ctx) => {
    created = (await getDoc(doc(ctx.firestore(), "users", ALICE))).exists();
  });
  assert.equal(created, false, "nothing was created");

  // The released upsertKakaoUser: read the document, update it when it exists. The server created it.
  await env.withSecurityRulesDisabled((ctx) => seedActiveUser(ctx.firestore(), ALICE, { nickname: "서버가 만든 문서" }));
  const alice = sessions.kakao;
  assert.equal((await assertSucceeds(getDoc(doc(alice, "users", ALICE)))).exists(), true);
  await assertSucceeds(updateDoc(doc(alice, "users", ALICE), { nickname: "앨리스", lastLoginAt: new Date() }));
});

// ---------------------------------------------------------------------------
// 4. Play Review sessions: unchanged
// ---------------------------------------------------------------------------

async function reviewSession(uid) {
  const env = await getTestEnv();
  return env.authenticatedContext(uid, { appSession: true, playReviewer: true, dataPartition: "play_review" }).firestore();
}

async function seedReview(db, reviewerState = {}) {
  await setDoc(doc(db, "users", REVIEWER), { kakaoUserId: REVIEWER, isActive: true, status: "active", dataPartition: "play_review", ...reviewerState });
  // Review fixtures carry loginDisabled by design.
  await setDoc(doc(db, "users", FIXTURE), { isActive: true, status: "active", dataPartition: "play_review", loginDisabled: true });
  await setDoc(doc(db, "playReviewBambooPosts", "rv1"), {
    postId: "rv1", content: "심사 글", category: "일상", tags: [], dataPartition: "play_review",
    likeCount: 0, commentCount: 0, score7d: 0, isDeleted: false,
  });
  await setDoc(doc(db, "playReviewBambooPosts", "rv1", "comments", "rc1"), {
    commentId: "rc1", content: "댓글", likeCount: 0, isDeleted: false, dataPartition: "play_review",
  });
  await setDoc(doc(db, "bamboo_posts", "post1"), { postId: "post1", content: "글", likeCount: 0, commentCount: 0, score7d: 0, isDeleted: false });
  await setDoc(doc(db, "blocks", FIXTURE, "targets", "someone"), { blockedAt: new Date() });
  await setDoc(doc(db, "matches", "rm1"), { userIds: [REVIEWER, FIXTURE], status: "active", dataPartition: "play_review" });
  await setDoc(doc(db, "chat_rooms", "review_room"), {
    roomId: "review_room", type: "one_to_one", status: "active", participantIds: [REVIEWER, FIXTURE],
    dataPartition: "play_review", lastMessage: "hi", updatedAt: new Date(),
  });
}

test("Play Review: the partition's exemption from the account gate is exactly what it was", async () => {
  await withClearedDb(seedReview);
  // The fixture account carries loginDisabled, and a review session is still exempt where it was.
  const fixture = await reviewSession(FIXTURE);
  const reviewLike = (db, uid) => {
    const batch = writeBatch(db);
    batch.set(doc(db, "playReviewBambooPosts", "rv1", "likes", uid), { userId: uid, createdAt: new Date(), dataPartition: "play_review" });
    batch.update(doc(db, "playReviewBambooPosts", "rv1"), { likeCount: increment(1), score7d: increment(1), updatedAt: new Date() });
    return batch.commit();
  };
  await assertSucceeds(reviewLike(fixture, FIXTURE));
  const commentLikeBatch = writeBatch(fixture);
  commentLikeBatch.set(doc(fixture, "playReviewBambooPosts", "rv1", "comments", "rc1", "likes", FIXTURE),
    { userId: FIXTURE, createdAt: new Date(), dataPartition: "play_review" });
  commentLikeBatch.update(doc(fixture, "playReviewBambooPosts", "rv1", "comments", "rc1"), { likeCount: increment(1), updatedAt: new Date() });
  await assertSucceeds(commentLikeBatch.commit());
  await assertSucceeds(setDoc(doc(fixture, "interactions", `${FIXTURE}_${REVIEWER}_nope`), {
    fromUserId: FIXTURE, toUserId: REVIEWER, action: "nope", source: "profile_specific_detail_screen",
    metadata: null, createdAt: serverTimestamp(), dataPartition: "play_review",
  }));
  await assertSucceeds(setDoc(doc(fixture, "users", FIXTURE, "deviceTokens", "tok_f"), { userId: FIXTURE, token: "tok_f" }));
  await assertSucceeds(deleteDoc(doc(fixture, "blocks", FIXTURE, "targets", "someone")));
  await assertSucceeds(updateDoc(doc(fixture, "matches", "rm1"), { status: "unmatched", unmatchedAt: new Date() }));
  await assertSucceeds(updateDoc(doc(fixture, "users", FIXTURE), { nickname: "픽스처", updatedAt: new Date() }));
  // Chat never exempted a review session: an account that is not active cannot write a room.
  await assertFails(updateDoc(doc(fixture, "chat_rooms", "review_room"), { lastMessage: "x", updatedAt: new Date() }));

  // What a review session could not write before, it still cannot.
  const reviewer = await reviewSession(REVIEWER);
  await assertFails(setDoc(doc(reviewer, "recEvents", REVIEWER), { lastEventAt: "x" }, { merge: true }));
  await assertFails(setDoc(doc(reviewer, "blindMeetingAnalytics", "a1"), analyticsEvent("blind_meeting_entry_viewed")));
  await assertFails(setDoc(doc(reviewer, "app_issue_reports", "r1"), { ...supportReport("reporterId"), reporterId: REVIEWER }));
  const prodLike = writeBatch(reviewer);
  prodLike.set(doc(reviewer, "bamboo_posts", "post1", "likes", REVIEWER), { userId: REVIEWER, createdAt: new Date() });
  prodLike.update(doc(reviewer, "bamboo_posts", "post1"), { likeCount: increment(1), score7d: increment(1), updatedAt: new Date() });
  await assertFails(prodLike.commit());
});

test("Play Review: an ordinary sanctioned account gains nothing from the review collections, and partition isolation holds", async () => {
  await withClearedDb(async (db) => {
    await seedReview(db);
    await seedActiveUser(db, ALICE, RESTRICTED.suspended);
    await seedActiveUser(db, BOB);
  });
  for (const session of [await kakaoSession(ALICE), await kakaoSession(BOB)]) {
    const batch = writeBatch(session);
    batch.set(doc(session, "playReviewBambooPosts", "rv1", "likes", ALICE), { userId: ALICE, createdAt: new Date(), dataPartition: "play_review" });
    batch.update(doc(session, "playReviewBambooPosts", "rv1"), { likeCount: increment(1), score7d: increment(1), updatedAt: new Date() });
    await assertFails(batch.commit());
  }
  // An active review session keeps the chat write it had.
  const reviewer = await reviewSession(REVIEWER);
  await assertSucceeds(updateDoc(doc(reviewer, "chat_rooms", "review_room"), { lastMessage: "hello", lastMessageAt: new Date(), updatedAt: new Date() }));
});
