/**
 * T11 — the Rules compiler must report NOTHING for the released rule files.
 *
 * Releasing `firestore.rules` printed
 *   [W] 1948:11 - Invalid variable name: request.
 * The cause was not that line itself: `isRoomParticipant(roomId)` was a
 * helper no rule called any more. The compiler does not bind `request` /
 * `resource` (nor `get` / `exists`) inside a function that is never
 * reachable from a rule, and reports every such name next to the
 * "Unused function" warning. The emulator returns the compiler's complete
 * diagnostics (`issues`) when a rule source is loaded, which is what this
 * test reads; the deploy command prints only part of them.
 *
 * A warning is not cosmetic: an unused helper is a check somebody believed
 * to be enforced.
 *
 * The rule sources are loaded under a project id of their own, and the
 * canonical file is loaded last, so the other suites of this emulator
 * session keep the rules they loaded themselves.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { collection, doc, getDoc, getDocs, setDoc } from "firebase/firestore";

import {
  assertFails,
  assertSucceeds,
  getTestEnv,
  kakaoSession,
  seedActiveUser,
  withClearedDb,
} from "./helpers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const COMPILER_PROJECT = "seolleyeon-rules-compiler-check";
const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080";

async function compile(source) {
  const response = await fetch(
    `http://${EMULATOR}/emulator/v1/projects/${COMPILER_PROJECT}:securityRules`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rules: { files: [{ name: "firestore.rules", content: source }] } }),
    },
  );
  const body = await response.json().catch(() => ({}));
  return {
    status: response.status,
    issues: (body.issues ?? []).map(
      (issue) =>
        `${issue.severity} ${issue.sourcePosition?.line}:${issue.sourcePosition?.column} ${issue.description}`,
    ),
  };
}

const CONTROL_WITH_UNUSED_HELPER = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function neverCalled(roomId) {
      return request.auth != null &&
          request.auth.uid in get(/databases/$(database)/documents/chat_rooms/$(roomId)).data.participantIds;
    }
    match /{document=**} {
      allow read, write: if false;
    }
  }
}
`;

test("T11 control: the emulator reports the compiler's warnings (the detector works)", async () => {
  const result = await compile(CONTROL_WITH_UNUSED_HELPER);
  assert.equal(result.status, 200);
  assert.ok(
    result.issues.some((issue) => issue.includes("Unused function: neverCalled")),
    `expected an unused-function warning, got: ${JSON.stringify(result.issues)}`,
  );
  // The warning of the release log: `request` is not bound in such a helper.
  assert.ok(
    result.issues.some((issue) => issue.includes("Invalid variable name: request")),
    `expected the "Invalid variable name: request" warning, got: ${JSON.stringify(result.issues)}`,
  );
});

test("T11: the transition rule file compiles without a single diagnostic", async () => {
  const source = readFileSync(resolve(repoRoot, "firestore.p03-transition.rules"), "utf8");
  const result = await compile(source);
  assert.equal(result.status, 200);
  assert.deepEqual(result.issues, []);
});

test("T11: firestore.rules compiles without a single diagnostic", async () => {
  const source = readFileSync(resolve(repoRoot, "firestore.rules"), "utf8");
  const result = await compile(source);
  assert.equal(result.status, 200);
  assert.deepEqual(result.issues, []);
});

test("T11: the removed helper is gone and nothing refers to it", () => {
  const source = readFileSync(resolve(repoRoot, "firestore.rules"), "utf8");
  assert.equal(/\bisRoomParticipant\b/.test(source), false);
});

// ---------------------------------------------------------------------------
// The participant gate the removed helper duplicated. `isRoomParticipant` had
// no caller; the rules that decide "is this caller in the room" are the ones
// below (isChatRoomParticipant on the room, isExistingChatRoomParticipant on
// its messages and promises). Their behaviour is pinned here so the clean-up
// cannot have changed who reads a room.
// ---------------------------------------------------------------------------

const MEMBER_A = "t11_member_a";
const MEMBER_B = "t11_member_b";
const OUTSIDER = "t11_outsider";
const ROOM = "t11_room";

async function seedRoom(db) {
  for (const uid of [MEMBER_A, MEMBER_B, OUTSIDER]) await seedActiveUser(db, uid);
  await setDoc(doc(db, "chat_rooms", ROOM), {
    roomId: ROOM,
    roomType: "direct",
    type: "direct",
    status: "active",
    participantIds: [MEMBER_A, MEMBER_B],
    updatedAt: new Date(),
  });
  await setDoc(doc(db, "chat_rooms", ROOM, "messages", "m1"), {
    senderId: MEMBER_A,
    type: "text",
    text: "hello",
    createdAt: new Date(),
  });
  await setDoc(doc(db, "chat_rooms", ROOM, "promises", "p1"), {
    requestedBy: MEMBER_A,
    requestedTo: MEMBER_B,
    status: "requested",
    createdAt: new Date(),
  });
}

test("T11: a participant reads the room, its messages and its promises", async () => {
  await withClearedDb(seedRoom);
  for (const uid of [MEMBER_A, MEMBER_B]) {
    const db = await kakaoSession(uid);
    await assertSucceeds(getDoc(doc(db, "chat_rooms", ROOM)));
    await assertSucceeds(getDoc(doc(db, "chat_rooms", ROOM, "messages", "m1")));
    await assertSucceeds(getDocs(collection(db, "chat_rooms", ROOM, "messages")));
    await assertSucceeds(getDoc(doc(db, "chat_rooms", ROOM, "promises", "p1")));
  }
});

test("T11: a non-participant reads nothing of the room", async () => {
  await withClearedDb(seedRoom);
  const outsider = await kakaoSession(OUTSIDER);
  await assertFails(getDoc(doc(outsider, "chat_rooms", ROOM)));
  await assertFails(getDoc(doc(outsider, "chat_rooms", ROOM, "messages", "m1")));
  await assertFails(getDocs(collection(outsider, "chat_rooms", ROOM, "messages")));
  await assertFails(getDoc(doc(outsider, "chat_rooms", ROOM, "promises", "p1")));
  await assertFails(
    setDoc(doc(outsider, "chat_rooms", ROOM, "messages", "forged"), {
      senderId: OUTSIDER,
      type: "promise_request",
      createdAt: new Date(),
    }),
  );
});

test("T11: a missing room refuses every read and write below it", async () => {
  await withClearedDb(async (db) => {
    await seedActiveUser(db, MEMBER_A);
  });
  const member = await kakaoSession(MEMBER_A);
  await assertFails(getDoc(doc(member, "chat_rooms", "t11_no_such_room")));
  await assertFails(getDoc(doc(member, "chat_rooms", "t11_no_such_room", "messages", "m1")));
  await assertFails(getDocs(collection(member, "chat_rooms", "t11_no_such_room", "messages")));
  await assertFails(getDoc(doc(member, "chat_rooms", "t11_no_such_room", "promises", "p1")));
  await assertFails(
    setDoc(doc(member, "chat_rooms", "t11_no_such_room", "messages", "m1"), {
      senderId: MEMBER_A,
      type: "promise_request",
      createdAt: new Date(),
    }),
  );
});

test.after(async () => {
  await (await getTestEnv()).cleanup();
});
