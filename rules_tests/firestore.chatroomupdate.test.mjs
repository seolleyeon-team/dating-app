/**
 * RES-18 — the chat_rooms update rule and the 1,000-expression limit.
 *
 * The rule used to be two `allow update` statements whose full evaluation ran
 * past the limit (the emulator reported "maximum of 1000 expressions" on
 * denied updates). It is one statement now. This suite pins
 *   - the longest legitimate paths (ALLOW), on documents as large as the
 *     product writes them,
 *   - the refusals that must survive the restructuring (DENY), and
 *   - a budget guard: the longest legitimate update must still be allowed
 *     with HEADROOM extra expressions appended to the rule, so a later
 *     addition that eats the budget fails here instead of in production.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  PROJECT_ID,
  assertFails,
  assertSucceeds,
  getTestEnv,
  kakaoSession,
  seedActiveUser,
  withClearedDb,
} from "./helpers.mjs";

import { Timestamp, deleteField, doc, serverTimestamp, setDoc, updateDoc } from "firebase/firestore";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RULES_PATH = resolve(repoRoot, "firestore.rules");

/** Extra expressions the longest legitimate update must still tolerate. */
const HEADROOM = 300;

const A = "kakao_a";
const B = "kakao_b";
const GROUP = [A, B, "kakao_c", "kakao_d", "kakao_e", "kakao_f"];
const OUTSIDER = "kakao_outsider";
const SUSPENDED = "kakao_suspended";

const STAMP = { stampedBy: [A, B], updatedAt: Timestamp.fromMillis(1_700_000_000_000) };
const mirror = (extra = {}) => ({
  promiseId: "p1", messageId: "m1", status: "confirmed", requestedBy: A, requestedTo: B,
  place: "신촌역 3번 출구 앞 카페", placeCategory: "cafe", placeId: "place_1", placeAddress: "서울 서대문구",
  placeLat: 37.55, placeLng: 126.93, placeThumbnailUrl: "",
  dateTime: Timestamp.fromMillis(Date.now() + 86_400_000),
  safetyStamp: STAMP,
  ...extra,
});
const info = (ids) => Object.fromEntries(ids.map((id, i) => [id, {
  nickname: `멤버${i}`, avatarUrl: "", department: "컴퓨터과학과", mbti: "ENFP", intro: "안녕하세요 ".repeat(20),
}]));
const counters = (ids, value) => Object.fromEntries(ids.map((id) => [id, value]));

/** Rooms as large as the server writes them (worst case for document size). */
const ROOMS = {
  dm: {
    roomId: "dm", type: "one_to_one", status: "active", dataPartition: "production", matchId: "match_ab",
    participantIds: [A, B], participantInfo: info([A, B]), unreadCounts: counters([A, B], 4), lastReadAt: {},
    unreadModelVersion: 1, lastMessage: "x".repeat(500), activePromise: mirror(), heartCost: 3, unlockedBy: A,
  },
  season: {
    roomId: "season", type: "group", roomType: "season_meeting_group", eventType: "season_meeting",
    threeVsThreeMatchId: "tvt_1", seasonMeetingMatchId: "sm_1", status: "active", writable: true,
    participantIds: GROUP, participantInfo: info(GROUP), unreadCounts: counters(GROUP, 7), lastReadAt: {},
    unreadModelVersion: 1, lastMessage: "x".repeat(500), activePromise: mirror(),
  },
  legacy_season: {
    roomId: "legacy_season", type: "three_vs_three", eventThreeVsThreeMatchId: "legacy_1",
    participantIds: GROUP, participantInfo: info(GROUP), activePromise: mirror(),
  },
  blind: {
    roomId: "blind", type: "group", roomType: "blind_meeting_group", meetingId: "bm_1", status: "active", writable: true,
    participantIds: GROUP, participantInfo: info(GROUP), unreadCounts: counters(GROUP, 1),
  },
  blind_read_only: {
    roomId: "blind_read_only", type: "group", roomType: "blind_meeting_group", meetingId: "bm_2", status: "active", writable: false,
    participantIds: GROUP,
  },
  support: {
    roomId: "support", type: "one_to_one", roomType: "support", status: "active", participantIds: [A, B],
    supportCaseId: "case_1", assignedStaffId: B,
  },
  suspended_dm: {
    roomId: "suspended_dm", type: "one_to_one", status: "active", participantIds: [SUSPENDED, B], unreadCounts: counters([SUSPENDED, B], 2),
  },
};

async function seed(db) {
  for (const uid of [...GROUP, OUTSIDER]) await seedActiveUser(db, uid);
  await seedActiveUser(db, SUSPENDED, { status: "suspended", loginDisabled: true, isActive: false });
  for (const [id, room] of Object.entries(ROOMS)) await setDoc(doc(db, "chat_rooms", id), room);
}

const meta = () => ({ lastMessage: "약속을 요청했어요", lastMessageAt: serverTimestamp(), updatedAt: serverTimestamp() });
const metaAndMirror = () => ({ ...meta(), activePromise: mirror({ place: "홍대입구역", status: "requested" }) });
const ownRead = (uid) => ({ [`unreadCounts.${uid}`]: 0, [`lastReadAt.${uid}`]: serverTimestamp() });

test.after(async () => {
  const env = await getTestEnv();
  await env.cleanup();
});

test("longest legitimate paths are allowed: 1:1, season, legacy season, blind, support, own read state", async () => {
  await withClearedDb(seed);
  const a = await kakaoSession(A);
  await assertSucceeds(updateDoc(doc(a, "chat_rooms", "dm"), metaAndMirror()));
  await assertSucceeds(updateDoc(doc(a, "chat_rooms", "dm"), { ...meta(), activePromise: deleteField() }));
  await assertSucceeds(updateDoc(doc(a, "chat_rooms", "season"), metaAndMirror()));
  await assertSucceeds(updateDoc(doc(a, "chat_rooms", "legacy_season"), metaAndMirror()));
  await assertSucceeds(updateDoc(doc(a, "chat_rooms", "blind"), meta()));
  await assertSucceeds(updateDoc(doc(a, "chat_rooms", "support"), meta()));
  for (const room of ["dm", "season", "blind"]) {
    await assertSucceeds(updateDoc(doc(a, "chat_rooms", room), ownRead(A)));
  }
  // Every member of the 6-person room, on the same large document.
  for (const uid of GROUP) {
    const session = await kakaoSession(uid);
    await assertSucceeds(updateDoc(doc(session, "chat_rooms", "season"), meta()));
  }
});

test("unauthorised writers are refused on every room, whatever they send", async () => {
  await withClearedDb(seed);
  const outsider = await kakaoSession(OUTSIDER);
  const env = await getTestEnv();
  const anonymous = env.unauthenticatedContext().firestore();
  for (const room of Object.keys(ROOMS)) {
    for (const session of [outsider, anonymous]) {
      await assertFails(updateDoc(doc(session, "chat_rooms", room), meta()));
      await assertFails(updateDoc(doc(session, "chat_rooms", room), ownRead(OUTSIDER)));
      await assertFails(updateDoc(doc(session, "chat_rooms", room), { participantIds: [...ROOMS[room].participantIds, OUTSIDER] }));
    }
  }
});

test("a sanctioned participant is refused on both branches (general update and own read state)", async () => {
  const env = await withClearedDb(seed);
  const suspended = await kakaoSession(SUSPENDED);
  await assertFails(updateDoc(doc(suspended, "chat_rooms", "suspended_dm"), meta()));
  await assertFails(updateDoc(doc(suspended, "chat_rooms", "suspended_dm"), ownRead(SUSPENDED)));
  // A token issued before the sanction: active → allowed, then sanctioned → refused.
  const a = await kakaoSession(A);
  await assertSucceeds(updateDoc(doc(a, "chat_rooms", "season"), meta()));
  await env.withSecurityRulesDisabled((ctx) =>
    setDoc(doc(ctx.firestore(), "users", A), { status: "banned", loginDisabled: true, isActive: false }, { merge: true })
  );
  await assertFails(updateDoc(doc(a, "chat_rooms", "season"), meta()));
  await assertFails(updateDoc(doc(a, "chat_rooms", "season"), ownRead(A)));
});

test("a blocked 1:1 pair: the general update is refused in both directions, the own read state is not", async () => {
  await withClearedDb(async (db) => {
    await seed(db);
    await setDoc(doc(db, "blocks", B, "targets", A), { createdAt: new Date() });
  });
  const a = await kakaoSession(A);
  const b = await kakaoSession(B);
  await assertFails(updateDoc(doc(a, "chat_rooms", "dm"), meta()));
  await assertFails(updateDoc(doc(b, "chat_rooms", "dm"), metaAndMirror()));
  await assertSucceeds(updateDoc(doc(a, "chat_rooms", "dm"), ownRead(A)));
  await assertSucceeds(updateDoc(doc(b, "chat_rooms", "dm"), ownRead(B)));
  // A block does not apply to a group room.
  await assertSucceeds(updateDoc(doc(a, "chat_rooms", "season"), meta()));
});

test("an unverified adult is refused the general update but may still clear its own badge", async () => {
  await withClearedDb(async (db) => {
    await seed(db);
    await seedActiveUser(db, A, { adultVerified: false });
  });
  const a = await kakaoSession(A);
  await assertFails(updateDoc(doc(a, "chat_rooms", "dm"), meta()));
  await assertFails(updateDoc(doc(a, "chat_rooms", "season"), metaAndMirror()));
  await assertSucceeds(updateDoc(doc(a, "chat_rooms", "dm"), ownRead(A)));
});

test("server-owned fields stay server-owned on every room kind (partition, lifecycle, identity, links, unread model, disclosure)", async () => {
  await withClearedDb(seed);
  const a = await kakaoSession(A);
  const forbidden = [
    { dataPartition: "play_review" },
    { status: "closed" },
    { writable: false },
    { type: "forged_type" },
    { roomType: "forged_room_type" },
    { participantIds: [A] },
    { participantIds: [...GROUP, OUTSIDER] },
    { participantInfo: { [A]: { nickname: "운영팀" } } },
    { matchId: "other" },
    { meetingId: "other" },
    { threeVsThreeMatchId: "other" },
    { eventType: "forged_event" },
    { unreadModelVersion: 9 },
    { [`unreadCounts.${B}`]: 0 },
    { photoBlurUnlocked: true },
    { heartCost: 0 },
    { chatRealPhotoUrl: "https://example.test/x.jpg" },
    { signedUrl: "https://example.test/x.jpg" },
    { bigUnknownField: "y".repeat(50_000) },
  ];
  for (const room of ["dm", "season", "legacy_season", "blind", "support"]) {
    for (const patch of forbidden) {
      await assertFails(updateDoc(doc(a, "chat_rooms", room), { ...meta(), ...patch }));
    }
  }
});

test("a room cannot enter or leave the season classification, and the type-specific limits hold", async () => {
  await withClearedDb(seed);
  const a = await kakaoSession(A);
  // not season → season (every discriminator the classifier reads)
  for (const patch of [{ roomType: "season_meeting_group" }, { seasonMeetingMatchId: "sm_x", type: "group" }, { eventType: "season_meeting", type: "group" }]) {
    await assertFails(updateDoc(doc(a, "chat_rooms", "dm"), { ...meta(), ...patch }));
  }
  // season → not season
  for (const patch of [{ roomType: deleteField(), eventType: deleteField(), threeVsThreeMatchId: deleteField(), seasonMeetingMatchId: deleteField() }, { type: "one_to_one", roomType: "direct" }]) {
    await assertFails(updateDoc(doc(a, "chat_rooms", "season"), { ...meta(), ...patch }));
  }
  await assertFails(updateDoc(doc(a, "chat_rooms", "legacy_season"), { ...meta(), eventThreeVsThreeMatchId: deleteField() }));
  // blind: a read-only room accepts nothing; lifecycle fields are frozen.
  await assertFails(updateDoc(doc(a, "chat_rooms", "blind_read_only"), meta()));
  await assertSucceeds(updateDoc(doc(a, "chat_rooms", "blind_read_only"), ownRead(A)));
  for (const patch of [{ writable: false }, { status: "archived" }, { meetingId: "bm_9" }, { roomType: "blind_meeting_direct" }]) {
    await assertFails(updateDoc(doc(a, "chat_rooms", "blind"), { ...meta(), ...patch }));
  }
  // support: preview fields only — not even the promise mirror.
  await assertFails(updateDoc(doc(a, "chat_rooms", "support"), metaAndMirror()));
  await assertFails(updateDoc(doc(a, "chat_rooms", "support"), { ...meta(), assignedStaffId: A }));
});

test("the promise mirror cannot carry a forged stamp or a non-map value; the own-read write stays exact", async () => {
  await withClearedDb(seed);
  const a = await kakaoSession(A);
  await assertFails(updateDoc(doc(a, "chat_rooms", "dm"), { ...meta(), activePromise: mirror({ safetyStamp: { stampedBy: GROUP } }) }));
  await assertFails(updateDoc(doc(a, "chat_rooms", "dm"), { ...meta(), activePromise: mirror({ safetyStamp: null }) }));
  await assertFails(updateDoc(doc(a, "chat_rooms", "dm"), { ...meta(), activePromise: "not a map" }));
  await assertFails(updateDoc(doc(a, "chat_rooms", "season"), { ...meta(), activePromise: mirror({ safetyStamp: { stampedBy: GROUP } }) }));
  // own read state: nothing may ride along, in either direction.
  await assertFails(updateDoc(doc(a, "chat_rooms", "dm"), { ...ownRead(A), lastMessage: "x" }));
  await assertFails(updateDoc(doc(a, "chat_rooms", "dm"), { ...meta(), ...ownRead(A) }));
  await assertFails(updateDoc(doc(a, "chat_rooms", "dm"), { [`unreadCounts.${A}`]: 1, [`lastReadAt.${A}`]: serverTimestamp() }));
  await assertFails(updateDoc(doc(a, "chat_rooms", "dm"), { [`unreadCounts.${A}`]: 0, [`lastReadAt.${A}`]: Timestamp.fromMillis(1) }));
  await assertFails(updateDoc(doc(a, "chat_rooms", "season"), { ...ownRead(A), [`unreadCounts.${B}`]: 0 }));
});

// ---- expression budget ------------------------------------------------------

async function loadRules(text) {
  const response = await fetch(`http://127.0.0.1:8080/emulator/v1/projects/${PROJECT_ID}:securityRules`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ rules: { files: [{ name: "firestore.rules", content: text }] } }),
  });
  assert.equal(response.ok, true, `rules did not load: ${(await response.text()).slice(0, 300)}`);
}

/** One flat list literal = one expression per element, no nesting depth. */
const padding = (count) => ` && [${Array(count).fill("true").join(",")}].size() >= 0`;

function padRules(rules, anchor, count) {
  assert.equal(rules.split(anchor).length - 1, 1, `anchor not found exactly once: ${anchor}`);
  return rules.replace(anchor, anchor.replace(/;$/, `${padding(count)};`));
}

test(`budget guard: the longest legitimate updates still pass with ${HEADROOM} extra expressions in the rule`, async () => {
  const rules = readFileSync(RULES_PATH, "utf8");
  const GENERAL = "!hasOneToOneChatBlock(resource.data) &&\n          isAdultVerifiedCaller();";
  const UNREAD = "after.lastReadAt[uid] == request.time;";
  try {
    await loadRules(padRules(rules, GENERAL, HEADROOM));
    await withClearedDb(seed);
    const a = await kakaoSession(A);
    await assertSucceeds(updateDoc(doc(a, "chat_rooms", "dm"), metaAndMirror()));
    await assertSucceeds(updateDoc(doc(a, "chat_rooms", "season"), metaAndMirror()));
    await assertSucceeds(updateDoc(doc(a, "chat_rooms", "legacy_season"), metaAndMirror()));
    await assertSucceeds(updateDoc(doc(a, "chat_rooms", "blind"), meta()));
    await assertSucceeds(updateDoc(doc(a, "chat_rooms", "support"), meta()));

    await loadRules(padRules(rules, UNREAD, HEADROOM));
    await assertSucceeds(updateDoc(doc(a, "chat_rooms", "season"), ownRead(A)));

    // The guard is real: far past the limit the same update is refused.
    await loadRules(padRules(rules, GENERAL, 1100));
    await assertFails(updateDoc(doc(a, "chat_rooms", "dm"), metaAndMirror()));
  } finally {
    await loadRules(rules);
  }
  const a = await kakaoSession(A);
  await assertSucceeds(updateDoc(doc(a, "chat_rooms", "dm"), meta()));
});
