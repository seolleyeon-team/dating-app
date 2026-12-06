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
  for (const name of ["chat_rooms", "meetingGroups", "eventTeamSetups", "blindMeetings"]) {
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
  assert.deepEqual(await dump("blindMeetingApplications", "blindMeetingParties", "users"), before, "a dry run writes nothing");

  const applied = (await run("--apply", "--task", "withdrawn-applications")).tasks["withdrawn-applications"];
  assert.deepEqual([applied.closed, applied.changedMeanwhile, applied.failed], [1, 0, 0]);
  const closed = await data(`blindMeetingApplications/${gone}`);
  assert.deepEqual([closed.open, closed.status, closed.serverStatus, closed.closedReason], [false, "cancelled", "cancelled", "applicant_account_missing"]);
  assert.equal(await exists(`users/${gone}`), false, "no users document is created");
  assert.deepEqual(await fx.refundsOf(gone), []);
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
  assert.deepEqual(Object.keys(report.tasks), ["withdrawn-applications", "participant-info", "public-profiles", "group-zones"]);
  assert.equal(report.tasks["participant-info"].staleKeys, 1);
  assert.doesNotMatch(JSON.stringify(report), new RegExp(`${t}|secret-nickname`));
  assert.equal(Object.keys((await data(`chat_rooms/${t}_room`)).participantInfo).length, 2);
});
