/**
 * Zone hardening — users/{uid}.onboarding.campusLifeZones.
 *
 * The field is written by the client (onboarding save and the life-zone
 * repair flow: user_service.dart → buildOnboardingFieldUpdates, dotted
 * `onboarding.campusLifeZones`) and "same life zone" is a hard matching
 * constraint. Whenever a write sets or changes it, it must be a list of at
 * most two distinct canonical zone ids (`sinchon`, `songdo` —
 * functions/src/campusLifeZones.ts, lib/constants/campus_life_zones.dart).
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

import { deleteField, doc, serverTimestamp, setDoc, updateDoc } from "firebase/firestore";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ME = "kakao_zone_owner";

const VALID = [["sinchon"], ["songdo"], ["sinchon", "songdo"], ["songdo", "sinchon"], []];
const INVALID = [
  ["gangnam"],
  ["sinchon", "garbage"],
  ["sinchon", "songdo", "sinchon"],
  ["sinchon", "songdo", "gangnam"],
  ["sinchon", "sinchon"],
  [" sinchon"],
  ["Sinchon"],
  [1],
  [null],
  "sinchon",
  { 0: "sinchon" },
  7,
  true,
];

/** user_service.dart saveBasicInfo / the repair flow: dotted onboarding paths. */
const zonePatch = (zones) => ({
  "onboarding.campusLifeZones": zones,
  "onboarding.campusLifeZoneLabels": ["신촌 생활권"],
  onboardingUpdatedAt: serverTimestamp(),
});

async function seedOwner(db, onboarding = { grade: "2", department: "컴퓨터과학과" }, extra = {}) {
  await seedActiveUser(db, ME, { isStudentVerified: true, studentEmail: "zone@yonsei.ac.kr", onboarding, ...extra });
}

test.after(async () => {
  const env = await getTestEnv();
  await env.cleanup();
});

test("the canonical set in the rules matches the server and the client constants", () => {
  const server = readFileSync(resolve(repoRoot, "functions/src/campusLifeZones.ts"), "utf8");
  const client = readFileSync(resolve(repoRoot, "lib/constants/campus_life_zones.dart"), "utf8");
  const rules = readFileSync(resolve(repoRoot, "firestore.rules"), "utf8");
  assert.deepEqual([...server.matchAll(/CAMPUS_LIFE_ZONE_[A-Z]+ = "([a-z]+)"/g)].map((m) => m[1]).sort(), ["sinchon", "songdo"]);
  assert.deepEqual([...client.matchAll(/static const String [a-z]+ = '([a-z]+)';/g)].map((m) => m[1]).sort(), ["sinchon", "songdo"]);
  assert.ok(rules.includes("zones.hasOnly(['sinchon', 'songdo'])"));
});

test("ALLOW: every legitimate value through the real write shape, for both session kinds", async () => {
  for (const session of [() => kakaoSession(ME), () => appSession(ME)]) {
    for (const zones of VALID) {
      await withClearedDb((db) => seedOwner(db));
      await assertSucceeds(updateDoc(doc(await session(), "users", ME), zonePatch(zones)));
    }
  }
});

test("ALLOW: the whole onboarding map written at once (set-merge) with valid zones", async () => {
  await withClearedDb((db) => seedOwner(db, {}));
  const me = await kakaoSession(ME);
  await assertSucceeds(setDoc(doc(me, "users", ME), {
    onboarding: { grade: "1", department: "언더우드국제대학", campusLifeZones: ["songdo"], campusLifeZoneLabels: ["송도 생활권"] },
    onboardingUpdatedAt: serverTimestamp(),
  }, { merge: true }));
});

test("DENY: any other value, through the dotted path and through the whole map", async () => {
  await withClearedDb((db) => seedOwner(db));
  const me = await kakaoSession(ME);
  const canonical = await appSession(ME);
  for (const zones of INVALID) {
    await assertFails(updateDoc(doc(me, "users", ME), zonePatch(zones)));
    await assertFails(updateDoc(doc(canonical, "users", ME), { "onboarding.campusLifeZones": zones }));
    await assertFails(setDoc(doc(me, "users", ME), { onboarding: { campusLifeZones: zones } }, { merge: true }));
    await assertFails(updateDoc(doc(me, "users", ME), { onboarding: { grade: "2", campusLifeZones: zones } }));
  }
});

test("DENY also for an account that is not student-verified yet (profile-edit branch)", async () => {
  await withClearedDb((db) => seedOwner(db, { grade: "1" }, { isStudentVerified: false, studentEmail: null }));
  const me = await kakaoSession(ME);
  await assertFails(updateDoc(doc(me, "users", ME), zonePatch(["gangnam"])));
  await assertFails(updateDoc(doc(me, "users", ME), zonePatch(["sinchon", "songdo", "sinchon"])));
  // OWNER-Q-07: without a verified school mailbox no onboarding value is
  // writable, a valid zone included (this request was accepted before).
  await assertFails(updateDoc(doc(me, "users", ME), zonePatch(["songdo"])));
});

test("the profile-edit branch of a verified account still validates the value (kakaoUserId omitted from the write)", async () => {
  await withClearedDb((db) => seedOwner(db, { grade: "1" }));
  const me = await kakaoSession(ME);
  await assertFails(updateDoc(doc(me, "users", ME), zonePatch(["gangnam"])));
  await assertFails(updateDoc(doc(me, "users", ME), zonePatch(["sinchon", "songdo", "sinchon"])));
  await assertSucceeds(updateDoc(doc(me, "users", ME), zonePatch(["songdo"])));
});

test("a legacy malformed stored value does not lock the owner out: other edits pass, the repair write passes, re-writing garbage does not", async () => {
  for (const stored of ["sinchon", ["sinchon", "garbage"], ["a", "b", "c"], 7]) {
    await withClearedDb((db) => seedOwner(db, { grade: "2", department: "컴퓨터과학과", campusLifeZones: stored }));
    const me = await kakaoSession(ME);
    // Unrelated edits leave the stored value untouched.
    await assertSucceeds(updateDoc(doc(me, "users", ME), { nickname: "새닉네임", updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(doc(me, "users", ME), { "onboarding.mbti": "ENFP", onboardingUpdatedAt: serverTimestamp() }));
    // Changing it to another invalid value is refused…
    await assertFails(updateDoc(doc(me, "users", ME), zonePatch(["gangnam"])));
    // …the repair flow's valid value is accepted.
    await assertSucceeds(updateDoc(doc(me, "users", ME), zonePatch(["sinchon"])));
    await assertFails(updateDoc(doc(me, "users", ME), zonePatch(stored)));
  }
});

test("removing the value is allowed (the account simply stops being zone-eligible)", async () => {
  await withClearedDb((db) => seedOwner(db, { grade: "2", campusLifeZones: ["sinchon"] }));
  const me = await kakaoSession(ME);
  await assertSucceeds(updateDoc(doc(me, "users", ME), { "onboarding.campusLifeZones": deleteField() }));
});

// FND-HIDE-3: the account document is created by the server only, so no
// client create can carry the value at all — valid, invalid or absent. The
// value reaches a document through the update rule tested above.
test("create: no client-created shell, whatever the value", async () => {
  const shell = (zones) => ({
    kakaoUserId: ME, nickname: "새내기", createdAt: serverTimestamp(),
    onboarding: zones === undefined ? { grade: "1" } : { grade: "1", campusLifeZones: zones },
  });
  await withClearedDb();
  const me = await kakaoSession(ME);
  for (const zones of [...INVALID, ["sinchon", "songdo"], undefined]) {
    await assertFails(setDoc(doc(me, "users", ME), shell(zones)));
    await assertFails(setDoc(doc(me, "users", ME), shell(zones), { merge: true }));
  }
});

test("nobody else can write the field", async () => {
  await withClearedDb(async (db) => {
    await seedOwner(db);
    await seedActiveUser(db, "kakao_other");
  });
  const other = await kakaoSession("kakao_other");
  await assertFails(updateDoc(doc(other, "users", ME), zonePatch(["sinchon"])));
});
