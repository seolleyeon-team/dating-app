/**
 * Pins requested for the meeting modules (AUD-02 / AUD-04 / AUD-07):
 *
 *   - the server-only schedule-change state of a promise (`scheduleChange`)
 *     and its card (`schedule_change_request`) cannot be written by a client;
 *     participants can read both;
 *   - a meeting room cannot be left, hidden, closed or deleted through Rules,
 *     and the season meeting documents (and their server-only
 *     subcollections) cannot be written;
 *   - what a participant of a season room legitimately writes still works.
 *
 *   - the no-show records of a blind meeting are server-only.
 *
 * Apart from the explicit noShowInputs match no rule was changed for these:
 * they hold by the allow-lists and the final deny. The tests fail if a later edit opens one of them.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  assertFails,
  assertSucceeds,
  getTestEnv,
  kakaoSession,
  seedActiveUser,
  withClearedDb,
} from "./helpers.mjs";

import {
  Timestamp,
  arrayRemove,
  collection,
  collectionGroup,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from "firebase/firestore";

const A = "kakao_a";
const B = "kakao_b";
const GROUP = [A, B, "kakao_c", "kakao_d", "kakao_e", "kakao_f"];
const OUTSIDER = "kakao_outsider";
const ROOM = "season_room";
const MATCH = "tvt_1";
const PROMISE = "promise_1";
const future = (days) => Timestamp.fromMillis(Date.now() + days * 86_400_000);

const scheduleChange = () => ({
  status: "proposed", proposedBy: A, dateTime: future(9), place: "홍대", placeCategory: "restaurant",
  proposedAt: Timestamp.now(), messageId: "msg_change",
});
const promise = (overrides = {}) => ({
  promiseId: PROMISE, messageId: "msg_1", requestedBy: A, requestedTo: B,
  dateTime: future(7), place: "신촌", placeCategory: "cafe", status: "confirmed",
  createdAt: Timestamp.now(), updatedAt: Timestamp.now(), isEdited: false, editedAt: null,
  acceptedAt: Timestamp.now(), ...overrides,
});

async function seed(db) {
  for (const uid of [...GROUP, OUTSIDER]) await seedActiveUser(db, uid);
  await setDoc(doc(db, "chat_rooms", ROOM), {
    roomId: ROOM, type: "group", roomType: "season_meeting_group", eventType: "season_meeting",
    threeVsThreeMatchId: MATCH, eventThreeVsThreeMatchId: MATCH, seasonMeetingMatchId: "sm_1",
    status: "active", writable: true, participantIds: GROUP,
    unreadCounts: Object.fromEntries(GROUP.map((id) => [id, 3])), lastReadAt: {}, lastMessage: "hello",
  });
  await setDoc(doc(db, "chat_rooms", ROOM, "promises", PROMISE), promise({ scheduleChange: scheduleChange() }));
  await setDoc(doc(db, "chat_rooms", ROOM, "promises", "promise_plain"), promise({ promiseId: "promise_plain", status: "requested", acceptedAt: null }));
  await setDoc(doc(db, "chat_rooms", ROOM, "messages", "msg_change"), {
    senderId: A, type: "schedule_change_request", text: "일정 변경 제안", promiseId: PROMISE,
    dateTime: future(9), place: "홍대", placeCategory: "restaurant", status: "proposed", createdAt: Timestamp.now(),
  });
  await setDoc(doc(db, "eventThreeVsThreeMatches", MATCH), {
    participantUids: GROUP, seasonPhase: "confirmed", status: "active", chatRoomId: ROOM,
    attendance: { [A]: "unknown" }, attendanceDueAtMs: Date.now() + 86_400_000,
    attendanceSweepSkipped: { reason: "record_unreadable", at: Timestamp.now() },
  });
  for (const [name, id] of [["noShowInputs", "in_1"], ["noShowReports", "ns_1"], ["serverState", "schedule"], ["replacementSeats", "seat_1"]]) {
    await setDoc(doc(db, "eventThreeVsThreeMatches", MATCH, name, id), { createdAt: Timestamp.now(), uid: A });
  }
  await setDoc(doc(db, "eventTeamMeetingRequests", "req_1"), { participantUids: GROUP, status: "accepted" });
  await setDoc(doc(db, "matches", "m1"), { userIds: [A, B], status: "active", chatRoomId: ROOM });
}

test.after(async () => {
  const env = await getTestEnv();
  await env.cleanup();
});

test("MEET-B-R2: the schedule-change state of a promise is server-only — no party can add, change or remove it, or create a promise that carries it", async () => {
  await withClearedDb(seed);
  for (const uid of [A, B]) {
    const db = await kakaoSession(uid);
    const withChange = doc(db, "chat_rooms", ROOM, "promises", PROMISE);
    const plain = doc(db, "chat_rooms", ROOM, "promises", "promise_plain");
    await assertFails(updateDoc(plain, { scheduleChange: scheduleChange(), updatedAt: new Date() }), `${uid} adds`);
    await assertFails(updateDoc(withChange, { "scheduleChange.status": "accepted", updatedAt: new Date() }), `${uid} accepts by write`);
    await assertFails(updateDoc(withChange, { "scheduleChange.dateTime": future(1), updatedAt: new Date() }), `${uid} changes`);
    await assertFails(updateDoc(withChange, { scheduleChange: deleteField(), updatedAt: new Date() }), `${uid} removes`);
    // Carried along with an otherwise legitimate write (cancel): still refused.
    await assertFails(updateDoc(withChange, { status: "cancelled", cancelledAt: new Date(), scheduleChange: deleteField(), updatedAt: new Date() }));
    await assertFails(setDoc(doc(db, "chat_rooms", ROOM, "promises", `p_new_${uid}`), {
      promiseId: `p_new_${uid}`, messageId: "m_new", requestedBy: uid, requestedTo: uid === A ? B : A,
      dateTime: future(3), place: "신촌", placeCategory: "cafe", status: "requested",
      createdAt: serverTimestamp(), updatedAt: serverTimestamp(), isEdited: false, editedAt: null, acceptedAt: null,
      scheduleChange: scheduleChange(),
    }), `${uid} creates with scheduleChange`);
  }
  // The legitimate create (same shape without the field) is what the rule accepts.
  const a = await kakaoSession(A);
  await assertSucceeds(setDoc(doc(a, "chat_rooms", ROOM, "promises", "p_ok"), {
    promiseId: "p_ok", messageId: "m_new", requestedBy: A, requestedTo: B,
    dateTime: future(3), place: "신촌", placeCategory: "cafe", status: "requested",
    createdAt: serverTimestamp(), updatedAt: serverTimestamp(), isEdited: false, editedAt: null, acceptedAt: null,
  }));
});

test("MEET-B-R2: the schedule_change_request card is server-written — a participant cannot create or update one; participants read it and the promise", async () => {
  await withClearedDb(seed);
  const a = await kakaoSession(A);
  const b = await kakaoSession(B);
  const card = (senderId, extra = {}) => ({
    senderId, type: "schedule_change_request", text: "일정 변경 제안", promiseId: PROMISE,
    dateTime: future(9), place: "홍대", placeCategory: "restaurant", status: "proposed",
    isEdited: false, editedAt: null, createdAt: new Date(), updatedAt: new Date(), ...extra,
  });
  await assertFails(setDoc(doc(a, "chat_rooms", ROOM, "messages", "forged_1"), card(A)));
  await assertFails(setDoc(doc(b, "chat_rooms", ROOM, "messages", "forged_2"), card(B)));
  await assertFails(setDoc(doc(a, "chat_rooms", ROOM, "messages", "forged_3"), card(A, { type: "schedule_change_accepted" })));
  // The control: the promise card of the same shape is the one a client may create.
  await assertSucceeds(setDoc(doc(a, "chat_rooms", ROOM, "messages", "ok_1"), card(A, { type: "promise_request", status: "requested", promiseId: "p_ok" })));
  // The existing server-written card: nothing of it changes through a client.
  for (const [uid, db] of [[A, a], [B, b]]) {
    const ref = doc(db, "chat_rooms", ROOM, "messages", "msg_change");
    await assertFails(updateDoc(ref, { status: "accepted", updatedAt: new Date() }), `${uid} status`);
    await assertFails(updateDoc(ref, { dateTime: future(2), updatedAt: new Date() }), `${uid} dateTime`);
    await assertFails(updateDoc(ref, { place: "강남", updatedAt: new Date() }), `${uid} place`);
    await assertFails(updateDoc(ref, { type: "promise_request", status: "requested", updatedAt: new Date() }), `${uid} retype`);
    await assertFails(deleteDoc(ref), `${uid} delete`);
  }
  // Read: every participant, nobody else.
  for (const uid of GROUP) {
    const db = await kakaoSession(uid);
    const stored = await assertSucceeds(getDoc(doc(db, "chat_rooms", ROOM, "promises", PROMISE)));
    assert.equal(stored.data().scheduleChange.status, "proposed");
    assert.equal((await assertSucceeds(getDoc(doc(db, "chat_rooms", ROOM, "messages", "msg_change")))).data().type, "schedule_change_request");
  }
  const outsider = await kakaoSession(OUTSIDER);
  await assertFails(getDoc(doc(outsider, "chat_rooms", ROOM, "promises", PROMISE)));
  await assertFails(getDoc(doc(outsider, "chat_rooms", ROOM, "messages", "msg_change")));
});

test("MEET-B-R3: a season meeting room cannot be left, hidden, closed or deleted by a participant", async () => {
  await withClearedDb(seed);
  for (const uid of [A, "kakao_f"]) {
    const db = await kakaoSession(uid);
    const room = doc(db, "chat_rooms", ROOM);
    await assertFails(deleteDoc(room), `${uid} delete`);
    await assertFails(updateDoc(room, { participantIds: arrayRemove(uid) }), `${uid} leaves`);
    await assertFails(updateDoc(room, { participantIds: GROUP.filter((id) => id !== uid), updatedAt: serverTimestamp() }), `${uid} leaves (list)`);
    await assertFails(updateDoc(room, { [`unreadCounts.${uid}`]: deleteField(), participantIds: arrayRemove(uid) }));
    for (const patch of [
      { status: "closed" }, { status: "archived" }, { writable: false }, { status: "closed", writable: false },
      { hiddenFor: [uid] }, { [`hiddenFor.${uid}`]: true }, { leftUserIds: [uid] }, { leftAt: serverTimestamp() },
      { [`leftAt.${uid}`]: serverTimestamp() }, { hiddenBy: uid }, { deletedFor: [uid] }, { archivedBy: [uid] },
      { roomType: "one_to_one" }, { eventType: null }, { eventThreeVsThreeMatchId: deleteField() }, { threeVsThreeMatchId: "other" },
    ]) {
      await assertFails(updateDoc(room, patch), `${uid} ${JSON.stringify(Object.keys(patch))}`);
      // …also when it rides along with a legitimate metadata write.
      await assertFails(updateDoc(room, { ...patch, lastMessage: "x", lastMessageAt: serverTimestamp(), updatedAt: serverTimestamp() }));
    }
  }
  const stored = await (await getTestEnv()).withSecurityRulesDisabled(async (ctx) => {
    const snapshot = await getDoc(doc(ctx.firestore(), "chat_rooms", ROOM));
    assert.deepEqual(snapshot.data().participantIds, GROUP);
    assert.equal(snapshot.data().status, "active");
    assert.equal(snapshot.data().writable, true);
  });
  assert.equal(stored, undefined);
});

test("MEET-B-R3: what a participant of a season room legitimately does still works (read, own read state, the two promise card shapes)", async () => {
  await withClearedDb(seed);
  const a = await kakaoSession(A);
  assert.equal((await assertSucceeds(getDoc(doc(a, "chat_rooms", ROOM)))).data().roomType, "season_meeting_group");
  await assertSucceeds(updateDoc(doc(a, "chat_rooms", ROOM), { [`unreadCounts.${A}`]: 0, [`lastReadAt.${A}`]: serverTimestamp() }));
  await assertSucceeds(updateDoc(doc(a, "chat_rooms", ROOM), { lastMessage: "약속을 요청했어요", lastMessageAt: serverTimestamp(), updatedAt: serverTimestamp() }));
  await assertSucceeds(setDoc(doc(a, "chat_rooms", ROOM, "messages", "card_request"), {
    senderId: A, text: "약속 요청", type: "promise_request", promiseId: "p_card",
    dateTime: future(3), place: "신촌", placeCategory: "cafe", status: "requested",
    isEdited: false, editedAt: null, createdAt: new Date(), updatedAt: new Date(),
  }));
  // Another member's read state is not the caller's to write.
  await assertFails(updateDoc(doc(a, "chat_rooms", ROOM), { [`unreadCounts.${B}`]: 0, [`lastReadAt.${B}`]: serverTimestamp() }));
  await assertFails(getDoc(doc(await kakaoSession(OUTSIDER), "chat_rooms", ROOM)));
});

test("MEET-B-R3 / R4: the season meeting documents and their server-only subcollections are not client-writable; the subcollections are not readable", async () => {
  await withClearedDb(seed);
  const a = await kakaoSession(A);
  const match = doc(a, "eventThreeVsThreeMatches", MATCH);
  // Participants read the match, including the server-written attendance fields.
  const stored = (await assertSucceeds(getDoc(match))).data();
  assert.equal(stored.attendance[A], "unknown");
  assert.equal(typeof stored.attendanceDueAtMs, "number");
  assert.equal(stored.attendanceSweepSkipped.reason, "record_unreadable");
  for (const patch of [
    { seasonPhase: "cancelled" }, { status: "cancelled" }, { participantUids: GROUP.filter((id) => id !== A) },
    { attendance: { [A]: "attended" } }, { [`attendance.${A}`]: "attended" }, { attendanceDueAtMs: 0 }, { chatRoomId: null },
    { attendanceSweepSkipped: deleteField() }, { "attendanceSweepSkipped.reason": "done" }, { attendanceSweepSkipped: { reason: "forged", at: new Date() } },
  ]) {
    await assertFails(updateDoc(match, patch), JSON.stringify(Object.keys(patch)));
  }
  await assertFails(deleteDoc(match));
  await assertFails(setDoc(doc(a, "eventThreeVsThreeMatches", "forged"), { participantUids: [A], seasonPhase: "confirmed" }));
  for (const [name, id] of [["noShowInputs", "in_1"], ["noShowReports", "ns_1"], ["serverState", "schedule"], ["replacementSeats", "seat_1"]]) {
    for (const uid of [A, OUTSIDER]) {
      const db = await kakaoSession(uid);
      await assertFails(getDoc(doc(db, "eventThreeVsThreeMatches", MATCH, name, id)), `${uid} reads ${name}`);
      await assertFails(setDoc(doc(db, "eventThreeVsThreeMatches", MATCH, name, `forged_${uid}`), { uid, createdAt: new Date() }), `${uid} creates ${name}`);
      await assertFails(updateDoc(doc(db, "eventThreeVsThreeMatches", MATCH, name, id), { uid }), `${uid} updates ${name}`);
      await assertFails(deleteDoc(doc(db, "eventThreeVsThreeMatches", MATCH, name, id)), `${uid} deletes ${name}`);
    }
  }
  const request = doc(a, "eventTeamMeetingRequests", "req_1");
  await assertSucceeds(getDoc(request));
  await assertFails(updateDoc(request, { status: "cancelled" }));
  await assertFails(deleteDoc(request));
  await assertFails(setDoc(doc(a, "eventTeamMeetingRequests", "forged"), { participantUids: [A], status: "accepted" }));
});

// ---------------------------------------------------------------------------
// Blind meeting: the no-show records (AUD-04)
// ---------------------------------------------------------------------------

const MEETING = "bm_noshow";
const TRIO = [A, B, "kakao_c"];

async function seedBlindMeeting(db) {
  for (const uid of [...TRIO, OUTSIDER]) await seedActiveUser(db, uid);
  await setDoc(doc(db, "blindMeetings", MEETING), { participantIds: TRIO, serverStatus: "completed" });
  for (const uid of TRIO) {
    await setDoc(doc(db, "blindMeetings", MEETING, "participants", uid), {
      userId: uid, status: uid === B ? "no_show" : "attended",
      ...(uid === B
        ? { noShowInput: { kind: "reported", reasonCode: "absent", attendanceDeadlineAt: Timestamp.now(), recordedAt: Timestamp.now() } }
        : {}),
    });
  }
  // One document per report: it names the reporter.
  await setDoc(doc(db, "blindMeetings", MEETING, "noShowInputs", "report_1"), {
    reporterUserId: A, seatUserId: B, createdAt: Timestamp.now(),
  });
}

test("MEET-A-R1: blindMeetings/{id}/noShowInputs is server-only — reporter, reported seat, third member, outsider and guest are all refused every operation", async () => {
  await withClearedDb(seedBlindMeeting);
  const sessions = [
    ...(await Promise.all([...TRIO, OUTSIDER].map(async (uid) => [uid, await kakaoSession(uid)]))),
    ["guest", (await getTestEnv()).unauthenticatedContext().firestore()],
  ];
  for (const [who, db] of sessions) {
    const inputs = collection(db, "blindMeetings", MEETING, "noShowInputs");
    await assertFails(getDoc(doc(inputs, "report_1")), `${who} get`);
    await assertFails(getDoc(doc(inputs, "missing")), `${who} get missing`);
    await assertFails(getDocs(inputs), `${who} list`);
    await assertFails(getDocs(query(inputs, where("reporterUserId", "==", who))), `${who} list own`);
    await assertFails(getDocs(query(collectionGroup(db, "noShowInputs"), where("seatUserId", "==", B))), `${who} group`);
    await assertFails(setDoc(doc(inputs, `forged_${who}`), { reporterUserId: who, seatUserId: B, createdAt: new Date() }), `${who} create`);
    await assertFails(updateDoc(doc(inputs, "report_1"), { seatUserId: A }), `${who} update`);
    await assertFails(deleteDoc(doc(inputs, "report_1")), `${who} delete`);
  }
});

test("MEET-A-R2: the seat's noShowInput is server-written — no participant creates, changes or removes it on any seat; members still read the seat", async () => {
  await withClearedDb(seedBlindMeeting);
  for (const uid of TRIO) {
    const db = await kakaoSession(uid);
    for (const seat of TRIO) {
      const ref = doc(db, "blindMeetings", MEETING, "participants", seat);
      await assertFails(updateDoc(ref, { noShowInput: { kind: "reported", reasonCode: "forged" } }), `${uid} sets on ${seat}`);
      await assertFails(updateDoc(ref, { "noShowInput.reasonCode": "forged" }), `${uid} changes on ${seat}`);
      await assertFails(updateDoc(ref, { noShowInput: deleteField() }), `${uid} removes on ${seat}`);
      await assertFails(updateDoc(ref, { status: "attended", noShowInput: deleteField() }), `${uid} clears the no-show of ${seat}`);
      await assertFails(setDoc(ref, { userId: seat, status: "attended" }), `${uid} replaces ${seat}`);
      await assertFails(deleteDoc(ref), `${uid} deletes ${seat}`);
    }
    // Same audience as the seat document: the map carries no reporter.
    const seat = (await assertSucceeds(getDoc(doc(db, "blindMeetings", MEETING, "participants", B)))).data();
    assert.deepEqual(Object.keys(seat.noShowInput).sort(), ["attendanceDeadlineAt", "kind", "reasonCode", "recordedAt"]);
  }
  await assertFails(getDoc(doc(await kakaoSession(OUTSIDER), "blindMeetings", MEETING, "participants", B)));
});
