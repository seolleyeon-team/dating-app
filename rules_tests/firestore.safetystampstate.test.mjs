/**
 * chat_rooms/{room}/promises/{promise}/safetyStampState/{doc} is server-only
 * (functions/src/safetyStampProximity.ts keeps the per-promise proximity
 * secret of the arrival stamp there). No client session — a participant of
 * the room, a signed-in non-participant, a signed-out client — may get, list,
 * query or write it. The promise document above it keeps its own rules.
 */
import test from "node:test";

import {
  anon,
  assertFails,
  assertSucceeds,
  getTestEnv,
  kakaoSession,
  seedActiveUser,
  withClearedDb,
} from "./helpers.mjs";

import {
  collection,
  collectionGroup,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  setDoc,
  updateDoc,
  where,
} from "firebase/firestore";

const A = "kakao_stampstate_a";
const B = "kakao_stampstate_b";
const OUTSIDER = "kakao_stampstate_outsider";
const ROOM = "room_stampstate";
const PROMISE = "promise_stampstate";
const NEW_MEETING_TIME = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

const promise = (overrides = {}) => ({
  promiseId: PROMISE, messageId: "msg_1", requestedBy: A, requestedTo: B,
  dateTime: NEW_MEETING_TIME, place: "신촌", placeCategory: "cafe", status: "requested",
  createdAt: new Date("2026-09-01T00:00:00Z"), updatedAt: new Date("2026-09-01T00:00:00Z"),
  isEdited: false, editedAt: null, acceptedAt: null, ...overrides,
});

async function seed(db) {
  for (const uid of [A, B, OUTSIDER]) await seedActiveUser(db, uid);
  await setDoc(doc(db, "chat_rooms", ROOM), { roomId: ROOM, participantIds: [A, B], lastMessage: "hello" });
  await setDoc(doc(db, "chat_rooms", ROOM, "promises", PROMISE), promise());
  await setDoc(doc(db, "chat_rooms", ROOM, "promises", PROMISE, "safetyStampState", "proximity"), {
    secret: "server-only-proximity-secret", promiseId: PROMISE,
  });
}

const MEETING = "meeting_stampstate";

async function seedMeeting(db) {
  for (const uid of [A, B, OUTSIDER]) await seedActiveUser(db, uid);
  await setDoc(doc(db, "blindMeetings", MEETING), { meetingId: MEETING, participantIds: [A, B], status: "confirmed" });
  await setDoc(doc(db, "blindMeetings", MEETING, "participants", A), { userId: A, status: "confirmed" });
  await setDoc(doc(db, "blindMeetings", MEETING, "safetyStampState", "proximity"), {
    secret: "server-only-beacon-secret", meetingId: MEETING, present: [A],
  });
}

test.after(async () => (await getTestEnv()).cleanup());

test("blindMeetings/{id}/safetyStampState is closed for get / list / query / write to a participant, a non-participant and a signed-out client", async () => {
  await withClearedDb(seedMeeting);
  const sessions = { participant: await kakaoSession(A), otherParticipant: await kakaoSession(B), outsider: await kakaoSession(OUTSIDER), signedOut: await anon() };
  for (const [name, db] of Object.entries(sessions)) {
    const state = collection(db, "blindMeetings", MEETING, "safetyStampState");
    await assertFails(getDoc(doc(state, "proximity")), `${name}: get`);
    await assertFails(getDoc(doc(state, "missing")), `${name}: get of a missing document`);
    await assertFails(getDocs(state), `${name}: list`);
    await assertFails(getDocs(query(state, limit(1))), `${name}: list with a limit`);
    await assertFails(getDocs(query(state, where("meetingId", "==", MEETING))), `${name}: query`);
    await assertFails(getDocs(query(collectionGroup(db, "safetyStampState"), where("meetingId", "==", MEETING))), `${name}: collection group`);
    await assertFails(setDoc(doc(state, "proximity"), { secret: "forged" }), `${name}: overwrite`);
    await assertFails(setDoc(doc(state, "proximity"), { present: [name] }, { merge: true }), `${name}: merge`);
    await assertFails(updateDoc(doc(state, "proximity"), { secret: "forged" }), `${name}: update`);
    await assertFails(setDoc(doc(state, "other"), { secret: "planted" }), `${name}: create`);
    await assertFails(deleteDoc(doc(state, "proximity")), `${name}: delete`);
  }
  // The meeting above it keeps its rules: a participant still reads the meeting and its own participant document.
  const a = await kakaoSession(A);
  await assertSucceeds(getDoc(doc(a, "blindMeetings", MEETING)));
  await assertSucceeds(getDoc(doc(a, "blindMeetings", MEETING, "participants", A)));
  await assertFails(getDoc(doc(await kakaoSession(OUTSIDER), "blindMeetings", MEETING)));
});

test("safetyStampState is closed for get / list / query / write to a participant, a non-participant and a signed-out client", async () => {
  await withClearedDb(seed);
  const sessions = { participant: await kakaoSession(A), otherParticipant: await kakaoSession(B), outsider: await kakaoSession(OUTSIDER), signedOut: await anon() };
  for (const [name, db] of Object.entries(sessions)) {
    const state = collection(db, "chat_rooms", ROOM, "promises", PROMISE, "safetyStampState");
    await assertFails(getDoc(doc(state, "proximity")), `${name}: get`);
    await assertFails(getDoc(doc(state, "missing")), `${name}: get of a missing document`);
    await assertFails(getDocs(state), `${name}: list`);
    await assertFails(getDocs(query(state, limit(1))), `${name}: list with a limit`);
    await assertFails(getDocs(query(state, where("promiseId", "==", PROMISE))), `${name}: query`);
    await assertFails(getDocs(query(collectionGroup(db, "safetyStampState"), where("promiseId", "==", PROMISE))), `${name}: collection group`);
    await assertFails(setDoc(doc(state, "proximity"), { secret: "forged" }), `${name}: overwrite`);
    await assertFails(setDoc(doc(state, "proximity"), { seen: true }, { merge: true }), `${name}: merge`);
    await assertFails(updateDoc(doc(state, "proximity"), { secret: "forged" }), `${name}: update`);
    await assertFails(setDoc(doc(state, "other"), { secret: "planted" }), `${name}: create`);
    await assertFails(deleteDoc(doc(state, "proximity")), `${name}: delete`);
  }
});

test("the promise document above it keeps its rules: participants read and act on it, others do not, nobody deletes it", async () => {
  await withClearedDb(seed);
  const a = await kakaoSession(A);
  const b = await kakaoSession(B);
  const outsider = await kakaoSession(OUTSIDER);
  const ref = (db) => doc(db, "chat_rooms", ROOM, "promises", PROMISE);
  await assertSucceeds(getDoc(ref(a)));
  await assertSucceeds(getDocs(collection(a, "chat_rooms", ROOM, "promises")));
  await assertFails(getDoc(ref(outsider)));
  await assertFails(getDoc(ref(await anon())));
  // the recipient accepts (an existing allowed transition), the outsider cannot
  await assertFails(updateDoc(ref(outsider), { status: "confirmed", acceptedAt: new Date(), updatedAt: new Date() }));
  await assertSucceeds(updateDoc(ref(b), { status: "confirmed", acceptedAt: new Date(), updatedAt: new Date() }));
  await assertFails(deleteDoc(ref(a)));
  // a participant still creates a promise next to it
  await assertSucceeds(setDoc(doc(a, "chat_rooms", ROOM, "promises", "promise_stampstate_2"),
    promise({ promiseId: "promise_stampstate_2" })));
});
