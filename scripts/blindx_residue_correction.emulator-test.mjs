/**
 * blindx_residue_correction on the Firestore emulator: a dry run writes
 * nothing, apply corrects exactly the rows its task names (re-checking each
 * document), everything ambiguous is reported and left alone, and a second
 * apply finds nothing.
 *
 *   npx tsc -p functions --outDir functions/.ci-emulator-lib
 *   firebase emulators:exec --only firestore --project demo-blindx-corrections \
 *     "node --test scripts/blindx_residue_correction.emulator-test.mjs"
 * (BLINDX_FUNCTIONS_LIB overrides the compiled functions directory.)
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import test, { beforeEach } from "node:test";
import { fileURLToPath } from "node:url";

import {
  assertRunnable,
  blindDispatchRecordIssue,
  isAccountDeletionPlaceholder,
  main,
  parseArgs,
  staleParticipantInfoKeys,
} from "./blindx_residue_correction.mjs";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
const PROJECT = "demo-blindx-corrections";
const LIB = process.env.BLINDX_FUNCTIONS_LIB ?? "functions/.ci-emulator-lib";
const require = createRequire(import.meta.url);
const admin = require("../functions/node_modules/firebase-admin");
if (admin.apps.length === 0) admin.initializeApp({ projectId: PROJECT });
const db = admin.firestore();
const ENV = { FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST };
const fx = require(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", LIB, "blindMeeting/testing/emulatorFixtures.js"));

async function run(...args) {
  const original = console.log;
  console.log = () => {};
  try {
    return await main(["--project", PROJECT, "--lib", LIB, ...args], ENV);
  } finally {
    console.log = original;
  }
}
let seq = 0;
const tag = (p) => `${p}brc${Date.now().toString(36)}${++seq}`;
const data = async (docPath) => (await db.doc(docPath).get()).data();
const exists = async (docPath) => (await db.doc(docPath).get()).exists;
/** Every document below the given collections, serialised: "nothing changed" checks. */
async function dump(...collections) {
  const out = {};
  const visit = async (collection) => {
    for (const doc of (await collection.get()).docs) {
      out[doc.ref.path] = JSON.stringify(doc.data());
      for (const sub of await doc.ref.listCollections()) await visit(sub);
    }
  };
  for (const name of collections) await visit(db.collection(name));
  return out;
}

beforeEach(async () => {
  await fx.isolate();
  for (const name of [
    "chat_rooms", "meetingGroups", "eventTeamSetups", "eventTeamInvites", "blindMeetings",
    "blindMeetingDna", "blindMeetingDnaDrafts", "notificationDispatchLog", "blindMeetingTickState",
    "blindMeetingOpsReviews", "blindMeetingReplacementOffers",
  ]) {
    await db.recursiveDelete(db.collection(name));
  }
});

test("arguments and guards: dry run by default, apply needs a task, production needs the explicit flag", () => {
  assert.equal(parseArgs(["--project", "p"]).apply, false);
  assert.throws(() => parseArgs(["--project", "p", "--apply"]), /requires --task/);
  assert.throws(() => parseArgs(["--project", "p", "--task", "everything"]), /--task must be/);
  assert.throws(() => assertRunnable(parseArgs(["--project", "other-project"]), {}), /allowlist/);
  assert.throws(() => assertRunnable(parseArgs(["--project", "seolleyeon-final", "--apply", "--task", "all"]), {}), /--allow-production/);
  assert.throws(() => assertRunnable(parseArgs(["--project", PROJECT, "--apply", "--task", "all"]), {}), /only be written through the emulator/);
  assert.doesNotThrow(() => assertRunnable(parseArgs(["--project", "seolleyeon-final"]), {}));
});

test("--lib is required and must be a current build: no default directory, a directory without the compiled functions is refused with the build command", async () => {
  const quiet = async (argv) => {
    const original = console.log;
    console.log = () => {};
    try { return await main(argv, ENV); } finally { console.log = original; }
  };
  await assert.rejects(quiet(["--project", PROJECT]), /--lib <compiled functions dir> is required: .*npx tsc -p \. --outDir/);
  await assert.rejects(quiet(["--project", PROJECT, "--lib", "scripts"]), /compiled functions not found \(blindMeeting\/store\.js\).*--lib functions\//);
  const report = await quiet(["--project", PROJECT, "--lib", LIB, "--task", "participant-info"]);
  assert.equal(report.mode, "dry-run");
});

test("withdrawn-applications: the solo application of a missing account is closed without a refund; party and meeting-bound ones are only counted", async () => {
  const t = tag("wa");
  const gone = `${t}_gone`, here = `${t}_here`, bound = `${t}_bound`;
  const day = fx.dateKeyInWindow(6);
  await fx.seedApplicant(gone, "male", ["2026-09-02"]);
  await fx.seedApplicant(here, "female", [day]);
  await fx.seedApplicant(bound, "male", [day]);
  await db.doc(`blindMeetingApplications/${bound}`).set({ meetingId: `${t}_meeting` }, { merge: true });
  const members = [`${t}_pa`, `${t}_pb`, `${t}_pc`];
  const partyId = await fx.formParty(members, "male", "ready", [day]);
  for (const uid of [gone, bound, members[0]]) await db.doc(`users/${uid}`).delete();
  const balances = await Promise.all(members.slice(1).map((uid) => fx.heartBalanceOf(uid)));

  const before = await dump("blindMeetingApplications", "blindMeetingParties", "users");
  const dry = (await run("--task", "withdrawn-applications")).tasks["withdrawn-applications"];
  assert.deepEqual(
    [dry.openScanned, dry.applicantExists, dry.withoutUsersDocument, dry.partyApplicationsLeftToLifecycle, dry.meetingBoundLeftAlone, dry.wouldClose, dry.closed],
    [6, 3, 3, 1, 1, 1, 0]
  );
  assert.equal(dry.questionnaireDocsOfClosable, 1, "the questionnaire the close will delete is counted");
  assert.deepEqual(await dump("blindMeetingApplications", "blindMeetingParties", "users"), before, "a dry run writes nothing");

  const applied = (await run("--apply", "--task", "withdrawn-applications")).tasks["withdrawn-applications"];
  assert.deepEqual([applied.closed, applied.changedMeanwhile, applied.failed], [1, 0, 0]);
  const closed = await data(`blindMeetingApplications/${gone}`);
  assert.deepEqual([closed.open, closed.status, closed.serverStatus, closed.closedReason], [false, "cancelled", "cancelled", "applicant_account_missing"]);
  assert.equal(await exists(`users/${gone}`), false, "no users document is created");
  assert.deepEqual(await fx.refundsOf(gone), []);
  // G13: the questionnaire of the closed application went with it; nobody else's did.
  assert.equal(await exists(`blindMeetingDna/${gone}`), false);
  for (const uid of [here, bound, ...members]) assert.equal(await exists(`blindMeetingDna/${uid}`), true, uid);
  // Left alone: the present applicant, the meeting-bound one, the whole party (no refund by the script).
  assert.equal((await data(`blindMeetingApplications/${here}`)).open, true);
  assert.deepEqual([(await data(`blindMeetingApplications/${bound}`)).open, (await data(`blindMeetingApplications/${bound}`)).meetingId], [true, `${t}_meeting`]);
  assert.notEqual((await fx.partyData(partyId)).status, "cancelled");
  for (const [i, uid] of members.slice(1).entries()) {
    assert.equal((await data(`blindMeetingApplications/${uid}`)).open, true);
    assert.equal(await fx.heartBalanceOf(uid), balances[i], "no heart moved");
    assert.deepEqual(await fx.refundsOf(uid), []);
  }

  const again = (await run("--apply", "--task", "withdrawn-applications")).tasks["withdrawn-applications"];
  assert.deepEqual([again.closed, again.wouldClose, again.withoutUsersDocument], [0, 0, 2]);
});

test("participant-info: only the profile copy of somebody outside participantIds is removed; the deletion placeholder, members and messages stay", async () => {
  assert.equal(isAccountDeletionPlaceholder({ nickname: "x", avatarUrl: null, accountDeleted: true }), true);
  assert.equal(isAccountDeletionPlaceholder({ nickname: "x", avatarUrl: "https://a/b.png", accountDeleted: true }), false);
  assert.equal(isAccountDeletionPlaceholder({ nickname: "x", avatarUrl: null, accountDeleted: true, major: "cs" }), false);
  assert.equal(staleParticipantInfoKeys({ participantInfo: { a: {} } }), null, "no participantIds: never guessed");

  const t = tag("pi");
  const stale = `chat_rooms/${t}_stale`, healthy = `chat_rooms/${t}_healthy`, odd = `chat_rooms/${t}_odd`;
  const entry = (name) => ({ nickname: name, avatarUrl: `https://example.invalid/${name}.png`, major: "m" });
  await db.doc(stale).set({
    roomType: "blind_meeting_group",
    participantIds: ["a", "b"],
    participantInfo: { a: entry("a"), b: entry("b"), left: entry("left"), deleted: { nickname: "탈퇴한 사용자", avatarUrl: null, accountDeleted: true } },
    lastMessage: "hello",
  });
  await db.doc(`${stale}/messages/m1`).set({ senderId: "left", text: "an old message" });
  await db.doc(healthy).set({ participantIds: ["a", "b"], participantInfo: { a: entry("a"), b: entry("b") } });
  await db.doc(odd).set({ participantInfo: { x: entry("x") } });

  const before = await dump("chat_rooms");
  const dry = (await run("--task", "participant-info")).tasks["participant-info"];
  assert.deepEqual(
    [dry.roomsScanned, dry.roomsWithoutParticipantIds, dry.roomsWithStaleKeys, dry.staleKeys, dry.placeholderKeysKept, dry.byRoomType, dry.roomsWouldFix, dry.keysRemoved],
    [3, 1, 1, 1, 1, { blind_meeting_group: 1 }, 1, 0]
  );
  assert.deepEqual(await dump("chat_rooms"), before, "a dry run writes nothing");

  const applied = (await run("--apply", "--task", "participant-info")).tasks["participant-info"];
  assert.deepEqual([applied.roomsFixed, applied.keysRemoved, applied.failed], [1, 1, 0]);
  const after = await dump("chat_rooms");
  const room = JSON.parse(after[stale]);
  assert.deepEqual(Object.keys(room.participantInfo).sort(), ["a", "b", "deleted"]);
  assert.deepEqual(room.participantInfo.a, entry("a"));
  assert.deepEqual([room.participantIds, room.lastMessage, room.roomType], [["a", "b"], "hello", "blind_meeting_group"]);
  for (const docPath of [`${stale}/messages/m1`, healthy, odd]) assert.equal(after[docPath], before[docPath], docPath);

  const again = (await run("--apply", "--task", "participant-info")).tasks["participant-info"];
  assert.deepEqual([again.roomsWithStaleKeys, again.roomsFixed, again.keysRemoved, again.placeholderKeysKept], [0, 0, 0, 1]);
});

test("public-profiles: the profile of a vacated seat is deleted; current participants' profiles and a profile without a seat stay", async () => {
  const t = tag("pp");
  const { meetingId, males, females } = await fx.matchMeeting(t, fx.dateKeyInWindow(5));
  const meeting = `blindMeetings/${meetingId}`;
  const all = [...males, ...females];
  for (const uid of all) await db.doc(`${meeting}/publicProfiles/${uid}`).set({ nickname: `nick_${uid}`, intro: "profile content" });
  // The state the old code left behind: the seat is vacated, the profile is still there.
  const [cancelled, replaced] = [males[0], females[0]];
  await db.doc(`${meeting}/participants/${cancelled}`).set({ status: "cancelled", serverStatus: "cancelled" }, { merge: true });
  await db.doc(`${meeting}/participants/${replaced}`).set({ status: "replaced", serverStatus: "replaced" }, { merge: true });
  await db.doc(`${meeting}/publicProfiles/${t}_ghost`).set({ nickname: "no seat" });

  const before = await dump("blindMeetings");
  const dry = (await run("--task", "public-profiles")).tasks["public-profiles"];
  assert.deepEqual(
    [dry.meetingsScanned, dry.profiles, dry.profilesOfVacatedSeats, dry.profilesWithoutSeat, dry.wouldDelete, dry.deleted],
    [1, 7, 2, 1, 2, 0]
  );
  assert.deepEqual(await dump("blindMeetings"), before, "a dry run writes nothing");

  const applied = (await run("--apply", "--task", "public-profiles")).tasks["public-profiles"];
  assert.deepEqual([applied.deleted, applied.changedMeanwhile, applied.failed], [2, 0, 0]);
  const after = await dump("blindMeetings");
  const gone = [cancelled, replaced].map((uid) => `${meeting}/publicProfiles/${uid}`);
  assert.deepEqual(Object.keys(before).filter((docPath) => !(docPath in after)).sort(), gone.sort(), "exactly the two profiles are gone");
  for (const docPath of Object.keys(after)) assert.equal(after[docPath], before[docPath], docPath);

  const again = (await run("--apply", "--task", "public-profiles")).tasks["public-profiles"];
  assert.deepEqual([again.profiles, again.profilesOfVacatedSeats, again.deleted], [5, 0, 0]);
});

test("group-zones: filled only from the members' own documents when unambiguous; every other group is reported by reason and left alone", async () => {
  const t = tag("gz");
  const user = async (name, zones, extra = {}) => {
    const uid = `${t}_${name}`;
    await fx.seedUser(uid, "male", { zones });
    if (Object.keys(extra).length > 0) await db.doc(`users/${uid}`).set(extra, { merge: true });
    return uid;
  };
  const sin1 = await user("sin1", ["sinchon"]);
  const sin2 = await user("sin2", ["sinchon"]);
  const both = await user("both", ["songdo", "sinchon"]);
  const song = await user("song", ["songdo"]);
  const noZone = await user("nozone", null);
  const leaving = await user("leaving", ["sinchon"], { status: "deleting", isWithdrawn: true });
  const missing = `${t}_missing`;
  const group = async (name, memberUids, { stored = {}, setup = memberUids, status = "open" } = {}) => {
    const id = `${t}_${name}`;
    await db.doc(`meetingGroups/${id}`).set({
      groupId: id, sourceCollection: "eventTeamSetups", sourceSetupId: id, memberUids, status,
      membersSnapshot: memberUids.map((uid) => ({ uid, displayName: `name_${uid}`, ...(stored.member ? { campusLifeZones: stored.member } : {}) })),
      ...(stored.shared ? { sharedCampusLifeZones: stored.shared } : {}),
      syncSource: "event_team_setup",
    });
    if (setup) await db.doc(`eventTeamSetups/${id}`).set({ leaderUserId: setup[0], acceptedUserIds: setup, pendingInviteeIds: [] });
    return `meetingGroups/${id}`;
  };
  const resolvable = await group("resolvable", [sin1, both, sin2]);
  const wrong = await group("wrong", [sin1, sin2], { stored: { member: ["songdo"], shared: ["songdo"] }, status: "draft" });
  await group("uptodate", [sin1], { stored: { member: ["sinchon"], shared: ["sinchon"] } });
  await group("nouser", [sin1, missing]);
  await group("nozone", [sin1, noZone]);
  await group("nocommon", [sin1, song]);
  await group("restricted", [sin1, leaving]);
  await group("roster", [sin1, sin2], { setup: [sin1] });
  await group("nosource", [sin1], { setup: null });
  await db.doc(`meetingGroups/${t}_empty`).set({ memberUids: [], membersSnapshot: [], status: "closed" });

  const before = await dump("meetingGroups", "eventTeamSetups");
  const dry = (await run("--task", "group-zones")).tasks["group-zones"];
  assert.deepEqual(
    [dry.groupsScanned, dry.groupsWithMembers, dry.withoutAnyZoneField, dry.upToDate, dry.wouldFill, dry.filled, dry.byStatus],
    [10, 9, 7, 1, 2, 0, { open: 1, draft: 1 }]
  );
  assert.deepEqual(dry.notResolvable, {
    memberWithoutUsersDocument: 1, memberWithoutZone: 1, noCommonZone: 1, memberRestricted: 1, rosterMismatch: 1, sourceTeamMissing: 1,
  });
  assert.deepEqual(await dump("meetingGroups", "eventTeamSetups"), before, "a dry run writes nothing");

  const applied = (await run("--apply", "--task", "group-zones")).tasks["group-zones"];
  assert.deepEqual([applied.filled, applied.changedMeanwhile, applied.failed], [2, 0, 0]);
  const after = await dump("meetingGroups", "eventTeamSetups");
  const filled = JSON.parse(after[resolvable]);
  assert.deepEqual(filled.sharedCampusLifeZones, ["sinchon"]);
  assert.deepEqual(
    filled.membersSnapshot,
    [sin1, both, sin2].map((uid) => ({ uid, displayName: `name_${uid}`, campusLifeZones: uid === both ? ["sinchon", "songdo"] : ["sinchon"] }))
  );
  // Only the two zone fields changed.
  const strip = (json) => { const { sharedCampusLifeZones, membersSnapshot, ...rest } = JSON.parse(json); return rest; };
  assert.deepEqual(strip(after[resolvable]), strip(before[resolvable]));
  const corrected = JSON.parse(after[wrong]);
  assert.deepEqual([corrected.sharedCampusLifeZones, corrected.membersSnapshot.map((m) => m.campusLifeZones)], [["sinchon"], [["sinchon"], ["sinchon"]]]);
  for (const docPath of Object.keys(before)) {
    if (docPath === resolvable || docPath === wrong) continue;
    assert.equal(after[docPath], before[docPath], docPath);
  }

  const again = (await run("--apply", "--task", "group-zones")).tasks["group-zones"];
  assert.deepEqual([again.upToDate, again.wouldFill, again.filled], [3, 0, 0]);
  assert.deepEqual(again.notResolvable, dry.notResolvable);
});

test("without --task a dry run reports every task; the output carries counts only", async () => {
  const t = tag("all");
  await db.doc(`chat_rooms/${t}_room`).set({ participantIds: ["a"], participantInfo: { a: { nickname: "a" }, [`${t}_left`]: { nickname: "secret-nickname" } } });
  const report = await run();
  assert.equal(report.mode, "dry-run");
  assert.deepEqual(Object.keys(report.tasks), [
    "withdrawn-applications", "participant-info", "public-profiles", "group-zones",
    "cancelled-profiles", "orphan-questionnaires", "dispatch-recipients", "ghost-team-members",
  ]);
  assert.equal(report.tasks["participant-info"].staleKeys, 1);
  assert.doesNotMatch(JSON.stringify(report), new RegExp(`${t}|secret-nickname`));
  assert.equal(Object.keys((await data(`chat_rooms/${t}_room`)).participantInfo).length, 2);
});

test("cancelled-profiles: every profile snapshot of a cancelled meeting is deleted; a meeting that takes place keeps all of them", async () => {
  const t = tag("cp");
  const live = await fx.matchMeeting(`${t}a`, fx.dateKeyInWindow(5));
  const dead = await fx.matchMeeting(`${t}b`, fx.dateKeyInWindow(6));
  for (const m of [live, dead]) {
    for (const uid of [...m.males, ...m.females]) {
      await db.doc(`blindMeetings/${m.meetingId}/publicProfiles/${uid}`).set({ nickname: `nick_${uid}`, intro: "profile content" });
    }
  }
  // What a cancellation of the previous build left: the meeting is cancelled, the snapshots are still there.
  await db.doc(`blindMeetings/${dead.meetingId}`).set({ status: "cancelled", serverStatus: "cancelled" }, { merge: true });

  const before = await dump("blindMeetings");
  const dry = (await run("--task", "cancelled-profiles")).tasks["cancelled-profiles"];
  assert.deepEqual(
    [dry.meetingsScanned, dry.cancelledMeetings, dry.cancelledMeetingsWithProfiles, dry.profiles, dry.wouldDelete, dry.deleted],
    [2, 1, 1, 6, 6, 0]
  );
  assert.deepEqual(await dump("blindMeetings"), before, "a dry run writes nothing");

  const applied = (await run("--apply", "--task", "cancelled-profiles")).tasks["cancelled-profiles"];
  assert.deepEqual([applied.deleted, applied.changedMeanwhile, applied.failed], [6, 0, 0]);
  const after = await dump("blindMeetings");
  const gone = Object.keys(before).filter((docPath) => !(docPath in after));
  assert.deepEqual(gone.sort(), [...dead.males, ...dead.females].map((uid) => `blindMeetings/${dead.meetingId}/publicProfiles/${uid}`).sort());
  for (const docPath of Object.keys(after)) assert.equal(after[docPath], before[docPath], docPath);

  const again = (await run("--apply", "--task", "cancelled-profiles")).tasks["cancelled-profiles"];
  assert.deepEqual([again.cancelledMeetings, again.cancelledMeetingsWithProfiles, again.deleted], [1, 0, 0]);
});

test("orphan-questionnaires: the questionnaire of an account without a users document is deleted; an existing account keeps both documents", async () => {
  const t = tag("oq");
  const [goneBoth, goneDraft, here] = [`${t}_both`, `${t}_draft`, `${t}_here`];
  for (const uid of [goneBoth, goneDraft, here]) {
    await fx.seedApplicant(uid, "female", [fx.dateKeyInWindow(5)]);
    await db.doc(`blindMeetingDnaDrafts/${uid}`).set({ step: 2 });
  }
  await db.doc(`blindMeetingDna/${goneDraft}`).delete();
  for (const uid of [goneBoth, goneDraft]) await db.doc(`users/${uid}`).delete();

  const collections = ["blindMeetingDna", "blindMeetingDnaDrafts", "blindMeetingApplications", "users"];
  const before = await dump(...collections);
  const dry = (await run("--task", "orphan-questionnaires")).tasks["orphan-questionnaires"];
  assert.deepEqual(
    [dry.dnaScanned, dry.dnaDraftsScanned, dry.accountExists, dry.documentsOfMissingAccounts, dry.wouldDelete, dry.accountsCleared],
    [2, 3, 2, 3, 3, 0]
  );
  assert.deepEqual(await dump(...collections), before, "a dry run writes nothing");

  const applied = (await run("--apply", "--task", "orphan-questionnaires")).tasks["orphan-questionnaires"];
  assert.deepEqual([applied.accountsCleared, applied.changedMeanwhile, applied.failed], [2, 0, 0]);
  const after = await dump(...collections);
  assert.deepEqual(
    Object.keys(before).filter((docPath) => !(docPath in after)).sort(),
    [`blindMeetingDna/${goneBoth}`, `blindMeetingDnaDrafts/${goneBoth}`, `blindMeetingDnaDrafts/${goneDraft}`].sort()
  );
  for (const docPath of Object.keys(after)) assert.equal(after[docPath], before[docPath], docPath);
  assert.equal(await exists(`users/${goneBoth}`), false, "no users document is created");

  const again = (await run("--apply", "--task", "orphan-questionnaires")).tasks["orphan-questionnaires"];
  assert.deepEqual([again.documentsOfMissingAccounts, again.accountsCleared, again.accountExists], [0, 0, 2]);
});

test("dispatch-recipients: a blind-meeting record whose id lists the recipients moves to the uid-free id the server honours; every blind record loses its uids; other push types are untouched", async () => {
  const t = tag("dr");
  const notify = require(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", LIB, "shared/notify.js"));
  const blind = require(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", LIB, "blindMeeting/notifications.js"));
  const log = (id) => `notificationDispatchLog/${id}`;
  const meetingId = `${t}meeting`;
  const roster = [1, 2, 3, 4, 5, 6].map((i) => `${t}_u${i}`);
  const longAgo = new Date(Date.now() - 94 * 86_400_000);
  // The three production rows: {createdAt, key, type, userIds}, id = the key of the previous build.
  const legacyKey = (kind, suffix) =>
    notify.buildNotificationIdempotencyKey(["blind_meeting_push", kind, meetingId, roster.slice().sort().join("-"), suffix]);
  const legacy = [legacyKey("matched"), legacyKey("acceptance_request"), legacyKey("cancelled", roster[5])];
  for (const [i, id] of legacy.entries()) {
    await db.doc(log(id)).set({ key: id, type: `blind_meeting_${["matched", "acceptance_request", "cancelled"][i]}`, userIds: roster, createdAt: longAgo });
  }
  // A record the account deletion already moved (recipients remain), a record of the current build, two other push types.
  const movedEarlier = `rd_${"a".repeat(64)}`;
  await db.doc(log(movedEarlier)).set({ key: movedEarlier, type: "blind_meeting_confirmed", userIds: roster.slice(0, 5), relatedUserIds: [roster[5]], meetingId, createdAt: longAgo });
  const current = blind.blindMeetingPushDispatch({ scope: "blind_meeting_push", kind: "checkin", id: meetingId, userIds: roster });
  await db.doc(log(current.key)).set({ key: current.key, type: "blind_meeting_checkin", userIds: [], recipientCount: 6, meetingId, createdAt: longAgo });
  const chat = `chat_${roster[0]}_${roster[1]}_m1`;
  await db.doc(log(chat)).set({ key: chat, type: "chat", userIds: [roster[1]], relatedUserIds: [roster[0]], createdAt: longAgo });
  const like = `profile_like_${roster[0]}_${roster[1]}`;
  await db.doc(log(like)).set({ key: like, type: "profile_like", userIds: [roster[1]], createdAt: longAgo });

  assert.deepEqual(
    [blindDispatchRecordIssue(legacy[0], { type: "blind_meeting_matched", userIds: roster }), blindDispatchRecordIssue(current.key, { type: "blind_meeting_checkin", userIds: [] }),
      blindDispatchRecordIssue(movedEarlier, { type: "blind_meeting_confirmed", userIds: ["x"] }), blindDispatchRecordIssue(chat, { type: "chat", userIds: ["x"] })],
    ["move", null, "strip", null]
  );

  const before = await dump("notificationDispatchLog");
  const dry = (await run("--task", "dispatch-recipients")).tasks["dispatch-recipients"];
  assert.deepEqual(
    [dry.recordsScanned, dry.blindRecords, dry.idNamesRecipients, dry.fieldsNameRecipients, dry.recipientEntries, dry.wouldMove, dry.wouldStrip, dry.moved, dry.stripped],
    [7, 5, 3, 1, 23, 3, 1, 0, 0]
  );
  assert.deepEqual(await dump("notificationDispatchLog"), before, "a dry run writes nothing");

  const applied = (await run("--apply", "--task", "dispatch-recipients")).tasks["dispatch-recipients"];
  assert.deepEqual([applied.moved, applied.stripped, applied.changedMeanwhile, applied.failed], [3, 1, 0, 0]);
  const after = await dump("notificationDispatchLog");
  assert.equal(Object.keys(after).length, 7, "nothing is dropped");
  for (const [i, id] of legacy.entries()) {
    assert.equal(await exists(log(id)), false, "the uid-bearing id is gone");
    const target = notify.redactedDispatchLogId(id);
    const moved = await data(log(target));
    assert.deepEqual(
      [moved.key, moved.type, moved.userIds, moved.recipientCount, moved.createdAt.toMillis(), "relatedUserIds" in moved, "expireAt" in moved],
      [target, `blind_meeting_${["matched", "acceptance_request", "cancelled"][i]}`, [], 6, longAgo.getTime(), false, false]
    );
  }
  const stripped = await data(log(movedEarlier));
  assert.deepEqual([stripped.userIds, stripped.recipientCount, "relatedUserIds" in stripped, stripped.meetingId, stripped.type], [[], 5, false, meetingId, "blind_meeting_confirmed"]);
  for (const id of [current.key, chat, like]) assert.equal(after[log(id)], before[log(id)], "not a record this task corrects");
  // No blind record names anybody any more, in its id or in a field.
  for (const [docPath, json] of Object.entries(after)) {
    if (docPath === log(chat) || docPath === log(like)) continue;
    for (const uid of roster) assert.equal(`${docPath}${json}`.includes(uid), false, "a blind dispatch record names nobody");
  }
  // De-duplication is unchanged: the server looks the moved id up for the very same dispatch.
  const resend = blind.blindMeetingPushDispatch({ scope: "blind_meeting_push", kind: "matched", id: meetingId, userIds: roster });
  assert.ok(resend.options.legacyKeys.includes(notify.redactedDispatchLogId(legacy[0])));
  const payload = { title: "t", body: "b", data: { type: "blind_meeting_matched" } };
  assert.equal(await notify.sendPushOnce(roster, payload, resend.key, { ...resend.options, meetingId }), false, "the moved record still suppresses the duplicate");
  assert.equal(await exists(log(resend.key)), false, "and no second record is written");

  const again = (await run("--apply", "--task", "dispatch-recipients")).tasks["dispatch-recipients"];
  assert.deepEqual([again.idNamesRecipients, again.fieldsNameRecipients, again.moved, again.stripped, again.blindRecords], [0, 0, 0, 0, 5]);
});

test("ghost-team-members: an account without a users document is removed from a team by the account deletion's own function; live members stay; an emptied team waits for the retention purge; the mirror is only counted", async () => {
  const t = tag("gt");
  const live = [1, 2, 3, 4].map((i) => `${t}_live${i}`);
  for (const uid of live) await fx.seedUser(uid, "male");
  const ghost = [1, 2, 3, 4].map((i) => `${t}_ghost${i}`);
  const team = (name) => `eventTeamSetups/${t}_${name}`;
  const row = (uid) => ({ uid, displayName: `name_${uid}`, photoUrl: `https://example.invalid/${uid}.jpg` });
  // 1-member draft team of an account that is gone; an active team with two ghosts and one live member;
  // a team with a ghost only as pending invitee; a fully live team.
  await db.doc(team("solo")).set({ leaderUserId: ghost[0], acceptedUserIds: [ghost[0]], pendingInviteeIds: [], status: "forming", membersSnapshot: [row(ghost[0])] });
  await db.doc(team("mixed")).set({ leaderUserId: ghost[1], acceptedUserIds: [ghost[1], live[0], ghost[2]], pendingInviteeIds: [], status: "active", membersSnapshot: [row(ghost[1]), row(live[0]), row(ghost[2])] });
  await db.doc(team("invite")).set({ leaderUserId: live[1], acceptedUserIds: [live[1]], pendingInviteeIds: [ghost[3]], status: "forming", membersSnapshot: [row(live[1])] });
  await db.doc(`eventTeamInvites/${t}_inv`).set({ teamSetupId: `${t}_invite`, inviterUserId: live[1], inviteeUserId: ghost[3], status: "pending" });
  await db.doc(team("ok")).set({ leaderUserId: live[2], acceptedUserIds: [live[2], live[3]], pendingInviteeIds: [], status: "forming", membersSnapshot: [row(live[2]), row(live[3])] });
  // Mirrors: one with its source, two without (one of them with a live member).
  await db.doc(`meetingGroups/${t}_mixed`).set({ sourceSetupId: `${t}_mixed`, memberUids: [ghost[1], live[0], ghost[2]], status: "open" });
  await db.doc(`meetingGroups/${t}_lost`).set({ sourceSetupId: `${t}_lost`, memberUids: [ghost[0]], status: "draft" });
  await db.doc(`meetingGroups/${t}_lostlive`).set({ sourceSetupId: `${t}_lostlive`, memberUids: [ghost[0], live[0]], status: "open" });

  const collections = ["eventTeamSetups", "eventTeamInvites", "meetingGroups", "users"];
  const before = await dump(...collections);
  const dry = (await run("--task", "ghost-team-members")).tasks["ghost-team-members"];
  assert.deepEqual(
    [dry.teamsScanned, dry.teamsWithGhostMembers, dry.ghostEntries, dry.byTeamStatus, dry.teamsThatWouldBeEmptied, dry.wouldRemove, dry.removed],
    [4, 3, 4, { forming: 2, active: 1 }, 1, 4, 0]
  );
  assert.deepEqual([dry.mirrorGroupsScanned, dry.mirrorGroupsWithoutSourceTeam, dry.mirrorGroupsWithoutSourceTeamAndLiveMember], [3, 2, 1]);
  assert.deepEqual(await dump(...collections), before, "a dry run writes nothing");

  const applied = (await run("--apply", "--task", "ghost-team-members")).tasks["ghost-team-members"];
  assert.deepEqual([applied.removed, applied.teamsEmptied, applied.changedMeanwhile, applied.failed], [4, 1, 0, 0]);
  const after = await dump(...collections);

  const solo = await data(team("solo"));
  assert.deepEqual([solo.acceptedUserIds, solo.leaderUserId, solo.status, solo.lifecycleStatus, solo.membersSnapshot], [[], "", "purge_pending", "purge_pending", []]);
  const purgeInDays = (solo.purgeAfter.toMillis() - Date.now()) / 86_400_000;
  assert.ok(purgeInDays > 29.9 && purgeInDays <= 30, "the existing 30-day retention of an emptied team");
  const mixed = await data(team("mixed"));
  assert.deepEqual([mixed.acceptedUserIds, mixed.leaderUserId, mixed.status, mixed.membersSnapshot], [[live[0]], live[0], "forming", [row(live[0])]]);
  assert.equal("purgeAfter" in mixed, false);
  const invite = await data(team("invite"));
  assert.deepEqual([invite.acceptedUserIds, invite.pendingInviteeIds, invite.leaderUserId], [[live[1]], [], live[1]]);
  assert.deepEqual([(await data(`eventTeamInvites/${t}_inv`)).status, (await data(`eventTeamInvites/${t}_inv`)).cancelledReason], ["cancelled", "account_deletion"]);
  // Untouched: the live team, every mirror document (the deployed trigger derives it), every users document.
  for (const docPath of Object.keys(before)) {
    if ([team("solo"), team("mixed"), team("invite"), `eventTeamInvites/${t}_inv`].includes(docPath)) continue;
    assert.equal(after[docPath], before[docPath], docPath);
  }
  for (const uid of ghost) {
    assert.equal(await exists(`users/${uid}`), false, "no users document is created");
    assert.equal(JSON.stringify([solo, mixed, invite]).includes(uid), false, "no team names the account any more");
  }

  const again = (await run("--apply", "--task", "ghost-team-members")).tasks["ghost-team-members"];
  assert.deepEqual([again.teamsWithGhostMembers, again.ghostEntries, again.removed, again.teamsEmptied], [0, 0, 0, 0]);
  assert.equal((await data(team("solo"))).purgeAfter.toMillis(), solo.purgeAfter.toMillis(), "FND-BLINDX-9: a re-run does not restart the 30 days");
});

test("G13 end to end on production-shaped data: dry run -> apply closes the one orphan application and deletes its questionnaire -> the first matching tick afterwards neither matches nor fails on it and writes nothing but its own state", async () => {
  const t = tag("g13");
  const scheduled = require(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", LIB, "blindMeeting/scheduled.js"));
  const longAgo = new Date(Date.now() - 94 * 86_400_000);
  // The production row: open, solo, applied 94 days ago for a date long past, no charge field, no users document.
  const orphan = `${t}_orphan`;
  await db.doc(`blindMeetingApplications/${orphan}`).set({
    userId: orphan, open: true, status: "applied", serverStatus: "applied", stage: "searchingCandidates",
    requestedDateKeys: ["2026-09-02"], meetingId: null, appliedAt: longAgo,
  });
  await db.doc(`blindMeetingDna/${orphan}`).set({ availableDateKeys: ["2026-09-02"] });
  await db.doc(`blindMeetingDnaDrafts/${orphan}`).set({ step: 4 });
  // Somebody who really waits (an account, a future date, nobody to be matched with).
  const waiting = `${t}_waiting`;
  await fx.seedApplicant(waiting, "female", [fx.dateKeyInWindow(5)]);

  const everything = ["blindMeetingApplications", "blindMeetingDna", "blindMeetingDnaDrafts", "blindMeetings", "chat_rooms", "users", "heartTransactions", "notificationDispatchLog", "notifications", "blindMeetingParties"];
  const before = await dump(...everything);
  const dry = (await run("--task", "withdrawn-applications")).tasks["withdrawn-applications"];
  assert.deepEqual(
    [dry.openScanned, dry.applicantExists, dry.withoutUsersDocument, dry.partyApplicationsLeftToLifecycle, dry.meetingBoundLeftAlone, dry.wouldClose, dry.questionnaireDocsOfClosable],
    [2, 1, 1, 0, 0, 1, 2]
  );
  assert.deepEqual(await dump(...everything), before, "a dry run writes nothing");

  const applied = (await run("--apply", "--task", "withdrawn-applications")).tasks["withdrawn-applications"];
  assert.deepEqual([applied.closed, applied.changedMeanwhile, applied.failed], [1, 0, 0]);
  const cleaned = await dump(...everything);
  assert.deepEqual(
    Object.keys(before).filter((docPath) => cleaned[docPath] !== before[docPath]).sort(),
    [`blindMeetingApplications/${orphan}`, `blindMeetingDna/${orphan}`, `blindMeetingDnaDrafts/${orphan}`],
    "exactly the orphan application and its questionnaire changed"
  );
  assert.deepEqual(Object.keys(cleaned).filter((docPath) => !(docPath in before)), [], "nothing is created: no users document, no ledger entry, no refund");
  const closed = await data(`blindMeetingApplications/${orphan}`);
  assert.deepEqual([closed.open, closed.serverStatus, closed.closedReason, closed.accountDeleted, closed.requestedDateKeys], [false, "cancelled", "applicant_account_missing", true, []]);
  assert.deepEqual([await exists(`blindMeetingDna/${orphan}`), await exists(`blindMeetingDnaDrafts/${orphan}`)], [false, false]);

  // The first run of the matching tick after the clean-up.
  const report = await scheduled.runBlindMeetingMatchingTick();
  assert.ok(report.ran.includes("matching"), "the tick ran to its matching step");
  const afterTick = await dump(...everything);
  assert.deepEqual(afterTick, cleaned, "the tick changes no application, questionnaire, meeting, room, account, ledger or notification document");
  assert.equal((await data(`blindMeetingApplications/${waiting}`)).open, true, "the real applicant still waits");
  assert.equal(Object.keys(afterTick).filter((docPath) => /^blindMeetings\/[^/]+$/.test(docPath)).length, 0, "no meeting");

  const again = (await run("--apply", "--task", "withdrawn-applications")).tasks["withdrawn-applications"];
  assert.deepEqual([again.openScanned, again.withoutUsersDocument, again.closed], [1, 0, 0]);
});

// --- the Play review fixture ----------------------------------------------------

const EVERYTHING = [
  "blindMeetings", "blindMeetingApplications", "blindMeetingDna", "blindMeetingDnaDrafts", "blindMeetingOpsReviews",
  "chat_rooms", "users", "heartTransactions", "notificationDispatchLog", "notifications", "blindMeetingParties",
  "blindMeetingStats", "blindMeetingReplacementOffers",
];
/** The store-review fixture meeting (playReviewAccess.ts): chat_open, six confirmed fixture seats, a room. */
async function seedReviewFixtureMeeting(t, meetingOverrides = {}) {
  const teamA = [1, 2, 3].map((i) => `${t}_ra${i}`), teamB = [1, 2, 3].map((i) => `${t}_rb${i}`);
  const all = [...teamA, ...teamB];
  const meetingId = `${t}_review`, roomId = `${t}_review_room`;
  const mark = { dataPartition: "play_review", reviewFixture: true };
  for (const uid of all) {
    await db.doc(`users/${uid}`).set({ status: "active", isActive: true, loginDisabled: true, reviewFixtureEnabled: true, nickname: uid, ...mark });
    await db.doc(`blindMeetings/${meetingId}/participants/${uid}`).set({ userId: uid, team: teamA.includes(uid) ? "teamA" : "teamB", status: "confirmed", checkedIn: false, ...mark });
    await db.doc(`blindMeetings/${meetingId}/publicProfiles/${uid}`).set({ userId: uid, nickname: `review_${uid}`, ...mark });
    await db.doc(`blindMeetingApplications/${uid}`).set({ userId: uid, open: false, status: "confirmed", serverStatus: "confirmed", stage: "matched", meetingId, heartCost: 0, heartChargeCount: 0, ...mark });
  }
  await db.doc(`blindMeetings/${meetingId}`).set({
    meetingType: "blindTasteMeeting", schemaVersion: 2, algorithmVersion: "play_review_v1", status: "chat_open", serverStatus: "chat_open",
    teamAUserIds: teamA, teamBUserIds: teamB, participantIds: all, waitlistIds: [], groupChatId: roomId, ...mark, ...meetingOverrides,
  });
  await db.doc(`chat_rooms/${roomId}`).set({
    roomId, roomType: "blind_meeting_group", type: "group", status: "active", writable: true, meetingId, participantIds: all,
    participantInfo: Object.fromEntries(all.map((uid) => [uid, { nickname: `review_${uid}`, avatarUrl: "" }])), ...mark,
  });
  await db.doc(`chat_rooms/${roomId}/messages/review_welcome`).set({ senderId: "system", type: "system", text: "review room", dataPartition: "play_review" });
  return { meetingId, roomId, all };
}

const fixturePaths = (dumped, fixture) => Object.fromEntries(Object.entries(dumped).filter(([docPath]) =>
  docPath.startsWith(`blindMeetings/${fixture.meetingId}`) || docPath.startsWith(`chat_rooms/${fixture.roomId}`) ||
  fixture.all.some((uid) => docPath.endsWith(`/${uid}`))));

test("the Play review fixture is never written by any task: `--apply --task all` leaves the fixture meeting, its seats, snapshots, room, applications and accounts byte-identical — even when the fixture carries what each task looks for", async () => {
  const t = tag("rf");
  const fixture = await seedReviewFixtureMeeting(t);
  // A second fixture meeting that would qualify for every meeting task if it were not a fixture.
  const bait = await seedReviewFixtureMeeting(`${t}b`, { status: "awaitingAcceptance", serverStatus: "awaiting_acceptance", legacyRepairRequired: true, groupChatId: null });
  const [vacated, missing, open] = bait.all;
  await db.doc(`blindMeetings/${bait.meetingId}/participants/${vacated}`).set({ status: "cancelled", serverStatus: "cancelled" }, { merge: true });
  await db.doc(`users/${missing}`).delete();
  await db.doc(`blindMeetingApplications/${open}`).set({ open: true, status: "applied", serverStatus: "applied", meetingId: null }, { merge: true });
  await db.doc(`users/${open}`).delete();
  await db.doc(`chat_rooms/${fixture.roomId}`).set({ participantInfo: { [`${t}_left`]: { nickname: "stale" } } }, { merge: true });
  const cancelledFixture = await seedReviewFixtureMeeting(`${t}c`, { status: "cancelled", serverStatus: "cancelled" });
  const everyFixture = { meetingId: `${t}`, roomId: `${t}`, all: [...fixture.all, ...bait.all, ...cancelledFixture.all] };
  const before = await dump(...EVERYTHING);
  assert.ok(Object.keys(fixturePaths(before, everyFixture)).length >= 3 * (1 + 6 + 6 + 6 + 2) - 2, "the fixture documents are in the comparison");

  const dry = (await run()).tasks;
  assert.deepEqual(await dump(...EVERYTHING), before, "a dry run writes nothing");
  const applied = (await run("--apply", "--task", "all")).tasks;
  assert.deepEqual(await dump(...EVERYTHING), before, "apply of every task writes nothing to a fixture document");
  for (const tasks of [dry, applied]) {
    assert.deepEqual(
      [tasks["public-profiles"].reviewFixtureMeetingsSkipped, tasks["public-profiles"].profilesOfVacatedSeats,
        tasks["cancelled-profiles"].reviewFixtureMeetingsSkipped, tasks["cancelled-profiles"].cancelledMeetings,
        tasks["participant-info"].reviewFixtureRoomsSkipped, tasks["participant-info"].staleKeys,
        tasks["withdrawn-applications"].reviewFixtureApplicationsSkipped, tasks["withdrawn-applications"].withoutUsersDocument],
      [3, 0, 3, 0, 3, 0, 1, 0]
    );
  }
});
