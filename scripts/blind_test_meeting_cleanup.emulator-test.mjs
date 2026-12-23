/**
 * blind_test_meeting_cleanup on the Firestore emulator: a dry run writes
 * nothing; apply deletes the named meeting and exactly the documents that
 * belong only to it; a neighbouring real meeting, the Play review meeting,
 * the user documents and the heart ledger are untouched; everything shared or
 * ambiguous refuses the whole run; a second apply finds nothing to do.
 *
 *   firebase emulators:exec --only firestore --project demo-blind-test-cleanup \
 *     "node --test scripts/blind_test_meeting_cleanup.emulator-test.mjs"
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { beforeEach } from "node:test";

import { UsageError, assertRunnable, main, parseArgs, run as runCleanup } from "./blind_test_meeting_cleanup.mjs";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
const PROJECT = "demo-blind-test-cleanup";
const require = createRequire(import.meta.url);
const admin = require("../functions/node_modules/firebase-admin");
if (admin.apps.length === 0) admin.initializeApp({ projectId: PROJECT });
const db = admin.firestore();
const ENV = { FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST };

const TOP_LEVEL = [
  "blindMeetings", "blindMeetingApplications", "chat_rooms", "blindMeetingDeposits",
  "blindMeetingReplacementOffers", "blindMeetingOpsReviews", "blindMeetingSlotLocks",
  "blindMeetingSafetyFlags", "notificationDispatchLog", "users", "blindMeetingHistory",
  "heartTransactions", "blindMeetingDna", "blindMeetingDnaDrafts", "blindMeetingStats",
  "blindMeetingRestrictions", "blindMeetingParties", "blindMeetingPartyMemberships",
];

async function run(...args) {
  const original = console.log;
  console.log = () => {};
  try {
    return await main(["--project", PROJECT, ...args], ENV);
  } finally {
    console.log = original;
  }
}
let seq = 0;
const tag = (p) => `${p}tmc${Date.now().toString(36)}${++seq}`;

/** Every document of the database, serialised: "nothing else changed" checks. */
async function dump() {
  const out = {};
  const visit = async (collection) => {
    for (const ref of await collection.listDocuments()) {
      const snap = await ref.get();
      if (snap.exists) out[ref.path] = JSON.stringify(snap.data());
      for (const sub of await ref.listCollections()) await visit(sub);
    }
  };
  for (const name of TOP_LEVEL) await visit(db.collection(name));
  return out;
}

beforeEach(async () => {
  for (const name of TOP_LEVEL) await db.recursiveDelete(db.collection(name));
});

/**
 * A meeting with everything that can hang on one. `shape`:
 *  - "legacy_test": the 2026-08 shape — acceptance stage, flagged for repair,
 *    legacy deposit fields on the seats, sandbox deposit records, no room;
 *  - "real": a running meeting of today's shape with its room and messages;
 *  - "review": the Play review fixture.
 */
async function seedMeeting(shape, overrides = {}) {
  const meetingId = tag(shape === "review" ? "rv" : shape === "real" ? "re" : "lg");
  const uids = overrides.uids ?? [1, 2, 3, 4, 5, 6].map((i) => `${meetingId}_u${i}`);
  const review = shape === "review" ? { reviewFixture: true, dataPartition: "play_review" } : {};
  const legacy = shape === "legacy_test";
  const batch = db.batch();
  const meetingRef = db.collection("blindMeetings").doc(meetingId);
  batch.set(meetingRef, {
    ...review,
    serverStatus: legacy ? "awaiting_acceptance" : "chat_open",
    status: legacy ? "awaitingAcceptance" : "chatOpen",
    participantIds: uids,
    teamAUserIds: uids.slice(0, 3),
    teamBUserIds: uids.slice(3),
    matchedDateKey: "2026-08-31",
    ...(legacy ? { legacyRepairRequired: true, depositsOpenedAt: new Date("2026-08-31T03:00:00Z") } : { groupChatId: `blind_${meetingId}` }),
    ...(overrides.meeting ?? {}),
  });
  for (const uid of uids) {
    batch.set(meetingRef.collection("participants").doc(uid), {
      userId: uid,
      serverStatus: legacy ? "invited" : "confirmed",
      ...(legacy ? { depositStatus: "paid", depositIntentId: `intent_${uid}`, paymentProvider: "sandbox" } : {}),
    });
    batch.set(meetingRef.collection("publicProfiles").doc(uid), { nickname: `nick_${uid}` });
    if (!(overrides.skipUsers ?? false)) {
      batch.set(db.collection("users").doc(uid), { status: "active", isActive: true, nickname: uid, heartBalance: 70 }, { merge: true });
    }
    batch.set(db.collection("blindMeetingApplications").doc(uid), {
      ...review,
      userId: uid,
      meetingId,
      open: false,
      serverStatus: legacy ? "invited" : "confirmed",
      ...(overrides.application ?? {}),
    });
    batch.set(db.collection("blindMeetingDna").doc(uid), { userId: uid, meetingPurpose: "both" });
    batch.set(db.collection("users").doc(uid).collection("notifications").doc(`n_${meetingId}`), { type: "blind_meeting", meetingId, isRead: false });
    // An older notification: the meeting only as its link target.
    batch.set(db.collection("users").doc(uid).collection("notifications").doc(`n_link_${meetingId}`), { type: "blind_meeting", deeplinkType: "blind_meeting", deeplinkId: meetingId, isRead: true });
    batch.set(db.collection("users").doc(uid).collection("notifications").doc("n_other"), { type: "bamboo_comment", postId: "p1", isRead: false });
    // A link with the same target that names ANOTHER meeting is not this meeting's.
    batch.set(db.collection("users").doc(uid).collection("notifications").doc(`n_foreign_${meetingId}`), { type: "blind_meeting", deeplinkId: meetingId, meetingId: "an_older_meeting", isRead: true });
    batch.set(db.collection("heartTransactions").doc(`h_${uid}`), { uid, feature: "store_purchase", amount: 100 });
    batch.set(db.collection("blindMeetingStats").doc(uid), { completedCount: 2 });
    const other = uids[(uids.indexOf(uid) + 1) % uids.length];
    batch.set(db.collection("blindMeetingHistory").doc(uid).collection("metUsers").doc(other), { meetingId, metAt: new Date() });
    batch.set(db.collection("blindMeetingHistory").doc(uid).collection("metUsers").doc("someone_else"), { meetingId: "an_older_meeting", metAt: new Date() });
    if (legacy) {
      batch.set(db.collection("blindMeetingDeposits").doc(`${meetingId}_${uid}`), {
        meetingId, userId: uid, amount: 10000, status: "paid", provider: "sandbox", sandbox: true,
        ...(overrides.deposit ?? {}),
      });
    }
  }
  batch.set(meetingRef.collection("matchingResult").doc("result"), { score: 0.7 });
  batch.set(db.collection("blindMeetingOpsReviews").doc(`${meetingId}_review`), { ...review, meetingId, kind: "legacy_repair", status: "open" });
  batch.set(db.collection("blindMeetingReplacementOffers").doc(`${meetingId}_offer`), { ...review, meetingId, offerStatus: "expired" });
  batch.set(db.collection("blindMeetingSlotLocks").doc(`${meetingId}_slot`), { ...review, meetingId });
  batch.set(db.collection("blindMeetingSafetyFlags").doc(meetingId), { meetingId, blockedPairs: [] });
  batch.set(db.collection("notificationDispatchLog").doc(`${meetingId}_d1`), { ...review, meetingId, type: "blind_meeting_matched", recipientCount: 6 });
  batch.set(db.collection("notificationDispatchLog").doc(`${meetingId}_d2`), { ...review, meetingId, type: "blind_meeting_reminder", recipientCount: 6 });
  if (!legacy || overrides.withRoom) {
    const roomRef = db.collection("chat_rooms").doc(`blind_${meetingId}`);
    batch.set(roomRef, { ...review, roomType: "blind_meeting_group", meetingId: overrides.roomMeetingId ?? meetingId, participantIds: uids, status: "active" });
    for (const i of [1, 2, 3]) batch.set(roomRef.collection("messages").doc(`m${i}`), { senderId: uids[0], text: `hello ${i}` });
    batch.set(roomRef.collection("promises").doc("p1"), { placeName: "cafe" });
  }
  await batch.commit();
  return { meetingId, uids };
}

/** The document paths that belong only to that meeting. */
function ownPaths(all, { meetingId, uids }) {
  return Object.keys(all).filter((path) =>
    path.startsWith(`blindMeetings/${meetingId}`) ||
    path.startsWith(`chat_rooms/blind_${meetingId}`) ||
    path.startsWith(`blindMeetingDeposits/${meetingId}_`) ||
    path === `blindMeetingOpsReviews/${meetingId}_review` ||
    path === `blindMeetingReplacementOffers/${meetingId}_offer` ||
    path === `blindMeetingSlotLocks/${meetingId}_slot` ||
    path === `blindMeetingSafetyFlags/${meetingId}` ||
    path.startsWith(`notificationDispatchLog/${meetingId}_`) ||
    uids.some((uid) =>
      path === `blindMeetingApplications/${uid}` ||
      path === `users/${uid}/notifications/n_${meetingId}` ||
      path === `users/${uid}/notifications/n_link_${meetingId}` ||
      (path.startsWith(`blindMeetingHistory/${uid}/metUsers/`) && !path.endsWith("/someone_else"))
    )
  );
}

const without = (all, paths) => Object.fromEntries(Object.entries(all).filter(([path]) => !paths.includes(path)));

test("arguments: the meeting is always named explicitly; apply needs --expect-meetings 1 and, outside the emulator, --allow-production", () => {
  assert.throws(() => parseArgs(["--project", PROJECT]), UsageError, "no meeting id");
  for (const bad of ["a/b", "blindMeetings/x", "..", "a b", "x".repeat(129)]) {
    assert.throws(() => parseArgs(["--project", PROJECT, "--meeting-id", bad]), UsageError, bad);
  }
  assert.throws(() => parseArgs(["--project", PROJECT, "--meeting-id", "m1", "--apply"]), UsageError, "apply without the expected count");
  assert.throws(() => parseArgs(["--project", PROJECT, "--meeting-id", "m1", "--apply", "--expect-meetings", "2"]), UsageError);
  assert.throws(() => parseArgs(["--project", PROJECT, "--meeting-id", "m1", "--all"]), UsageError, "no selector other than the id");
  const dry = parseArgs(["--project", PROJECT, "--meeting-id", "m1"]);
  assert.equal(dry.apply, false, "dry run by default");

  const apply = (project, extra = []) => parseArgs(["--project", project, "--meeting-id", "m1", "--apply", "--expect-meetings", "1", ...extra]);
  assert.throws(() => assertRunnable(apply("seolleyeon-final"), {}), UsageError, "production without --allow-production");
  assert.doesNotThrow(() => assertRunnable(apply("seolleyeon-final", ["--allow-production"]), {}));
  assert.throws(() => assertRunnable(apply(PROJECT), {}), UsageError, "a demo project outside the emulator");
  assert.throws(() => assertRunnable(parseArgs(["--project", "some-other-project", "--meeting-id", "m1"]), {}), UsageError, "allowlist");
});

test("dry run lists what belongs to the meeting by collection and count, names nobody, and writes nothing", async () => {
  const target = await seedMeeting("legacy_test");
  const neighbour = await seedMeeting("real");
  const review = await seedMeeting("review");
  const before = await dump();

  const report = await run("--meeting-id", target.meetingId);

  assert.deepEqual([report.mode, report.status, report.meetingsFound], ["dry-run", "would_delete", 1]);
  assert.deepEqual(report.refusals, {});
  assert.deepEqual(report.documents, {
    "blindMeetings": 1,
    "blindMeetings/*/participants": 6,
    "blindMeetings/*/publicProfiles": 6,
    "blindMeetings/*/matchingResult": 1,
    "blindMeetingApplications": 6,
    "blindMeetingDeposits": 6,
    "blindMeetingOpsReviews": 1,
    "blindMeetingReplacementOffers": 1,
    "blindMeetingSlotLocks": 1,
    "blindMeetingSafetyFlags": 1,
    "notificationDispatchLog": 2,
    "users/*/notifications": 12,
    "blindMeetingHistory/*/metUsers": 6,
  });
  assert.equal(report.documentCount, ownPaths(before, target).length, "exactly the documents of that meeting");
  assert.deepEqual(report.kept, {
    "users": 6,
    "heartTransactions": 6,
    "blindMeetingDna": 6,
    "blindMeetingStats": 6,
    "blindMeetings (Play review fixtures)": 1,
  });
  const text = JSON.stringify(report);
  for (const secret of [target.meetingId, ...target.uids, neighbour.meetingId, review.meetingId]) {
    assert.equal(text.includes(secret), false, "the output names no meeting and no member");
  }
  assert.deepEqual(await dump(), before, "a dry run writes nothing");
});

test("apply deletes the meeting and only its own documents; the neighbouring real meeting, the review meeting, users and hearts are untouched; a second run has nothing to do", async () => {
  const target = await seedMeeting("legacy_test", { withRoom: true });
  const neighbour = await seedMeeting("real");
  const review = await seedMeeting("review");
  // One roster member has since applied again: that application is no longer
  // tied to the test meeting and stays.
  const reapplied = target.uids[5];
  await db.collection("blindMeetingApplications").doc(reapplied).set({ userId: reapplied, meetingId: null, open: true, serverStatus: "applied", heartChargeCount: 1, heartCost: 30 });
  const before = await dump();
  const own = ownPaths(before, target).filter((path) => path !== `blindMeetingApplications/${reapplied}`);

  const report = await run("--meeting-id", target.meetingId, "--expect-meetings", "1", "--apply");

  assert.deepEqual([report.mode, report.status, report.meetingsFound], ["apply", "deleted", 1]);
  assert.equal(report.documentCount, own.length);
  assert.equal(report.documents["chat_rooms"], 1);
  assert.equal(report.documents["chat_rooms/*/messages"], 3);
  assert.equal(report.documents["chat_rooms/*/promises"], 1);
  assert.equal(report.documents["blindMeetingApplications"], 5);
  assert.equal(report.kept["blindMeetingApplications (not tied to this meeting)"], 1);
  const after = await dump();
  assert.deepEqual(after, without(before, own), "every document of the meeting is gone and nothing else changed");
  for (const kept of [neighbour, review]) {
    assert.ok(after[`blindMeetings/${kept.meetingId}`], "the other meeting is still there");
    assert.ok(after[`chat_rooms/blind_${kept.meetingId}/messages/m1`]);
    for (const uid of kept.uids) assert.ok(after[`blindMeetingApplications/${uid}`]);
  }
  for (const uid of target.uids) {
    assert.ok(after[`users/${uid}`], "user documents stay");
    assert.ok(after[`users/${uid}/notifications/n_other`], "other notifications stay");
    assert.ok(after[`users/${uid}/notifications/n_foreign_${target.meetingId}`], "a notification that names another meeting stays");
    assert.ok(after[`heartTransactions/h_${uid}`], "the heart ledger stays");
    assert.ok(after[`blindMeetingDna/${uid}`]);
    assert.ok(after[`blindMeetingHistory/${uid}/metUsers/someone_else`], "history of other meetings stays");
  }

  const again = await run("--meeting-id", target.meetingId, "--expect-meetings", "1", "--apply");
  assert.deepEqual([again.status, again.meetingsFound, again.documentCount], ["nothing_to_do", 0, 0]);
  assert.deepEqual(await dump(), after, "the second run writes nothing");
  const dryAgain = await run("--meeting-id", target.meetingId);
  assert.equal(dryAgain.status, "nothing_to_do");
});

test("a meeting id that does not exist: nothing to do, nothing written", async () => {
  const neighbour = await seedMeeting("real");
  const before = await dump();
  const report = await run("--meeting-id", "no_such_meeting", "--expect-meetings", "1", "--apply");
  assert.deepEqual([report.status, report.meetingsFound], ["nothing_to_do", 0]);
  assert.deepEqual(await dump(), before);
  assert.ok(before[`blindMeetings/${neighbour.meetingId}`]);
});

const REFUSALS = [
  ["the Play review meeting itself", "review_fixture", () => seedMeeting("review")],
  ["a roster member sits in another meeting that is not over", "participant_in_other_live_meeting", async () => {
    const target = await seedMeeting("legacy_test");
    const other = tag("live");
    await db.collection("blindMeetings").doc(other).set({ serverStatus: "schedule_confirmed", participantIds: [target.uids[2], "x1", "x2", "x3", "x4", "x5"] });
    return target;
  }],
  ["a roster member sits in another meeting whose state is unknown", "participant_in_other_live_meeting", async () => {
    const target = await seedMeeting("legacy_test");
    await db.collection("blindMeetings").doc(tag("odd")).set({ serverStatus: "something_new", participantIds: [target.uids[0]] });
    return target;
  }],
  ["an application tied to the meeting carries a heart charge", "application_heart_charge", () => seedMeeting("legacy_test", { application: { heartChargeCount: 1, heartCost: 30 } })],
  ["an application tied to the meeting belongs to a friend party", "party_bound", () => seedMeeting("legacy_test", { application: { partyId: "party_1" } })],
  ["a friend party is matched to the meeting", "party_bound", async () => {
    const target = await seedMeeting("legacy_test");
    await db.collection("blindMeetingParties").doc(tag("party")).set({ status: "matched", meetingId: target.meetingId });
    return target;
  }],
  ["a deposit record of the meeting is not a test record", "deposit_record_not_test", () => seedMeeting("legacy_test", { deposit: { provider: "toss", sandbox: false } })],
  ["the chat room names another meeting", "room_of_another_meeting", () => seedMeeting("legacy_test", { withRoom: true, roomMeetingId: "another_meeting" })],
  ["another meeting points at the chat room", "room_of_another_meeting", async () => {
    const target = await seedMeeting("legacy_test", { withRoom: true });
    await db.collection("blindMeetings").doc(tag("shared")).set({ serverStatus: "cancelled", participantIds: [], groupChatId: `blind_${target.meetingId}` });
    return target;
  }],
];

for (const [label, reason, seed] of REFUSALS) {
  test(`refused as a whole, nothing written: ${label}`, async () => {
    const target = await seed();
    await seedMeeting("real");
    const before = await dump();
    for (const args of [[], ["--expect-meetings", "1", "--apply"]]) {
      const report = await run("--meeting-id", target.meetingId, ...args);
      assert.equal(report.status, "refused");
      assert.ok(report.refusals[reason] > 0, `reason ${reason}: ${JSON.stringify(report.refusals)}`);
      assert.deepEqual(await dump(), before, "a refused run writes nothing");
    }
  });
}

test("a roster member whose other meeting is over does not block the clean-up, and that meeting is untouched", async () => {
  const target = await seedMeeting("legacy_test");
  const finished = tag("done");
  await db.collection("blindMeetings").doc(finished).set({ serverStatus: "archived", participantIds: [target.uids[1], "y1", "y2", "y3", "y4", "y5"] });
  const before = await dump();

  const report = await run("--meeting-id", target.meetingId, "--expect-meetings", "1", "--apply");

  assert.equal(report.status, "deleted");
  assert.equal(report.kept["blindMeetings (other meetings of roster members, over)"], 1);
  const after = await dump();
  assert.deepEqual(after, without(before, ownPaths(before, target)));
  assert.ok(after[`blindMeetings/${finished}`]);
});

test("a run that stopped half-way (dependants gone, meeting still there) is finished by running it again", async () => {
  const target = await seedMeeting("legacy_test");
  await seedMeeting("real");
  const before = await dump();
  // What an interrupted apply leaves: some dependants are deleted, the
  // meeting document (the last write) is not.
  await db.recursiveDelete(db.collection("blindMeetingDeposits"));
  await db.collection("blindMeetingApplications").doc(target.uids[0]).delete();

  const report = await run("--meeting-id", target.meetingId, "--expect-meetings", "1", "--apply");

  assert.equal(report.status, "deleted");
  assert.deepEqual(await dump(), without(before, ownPaths(before, target)));
});

test("a failure in the middle of the apply: the meeting document and the other meetings are intact, nothing is re-created, and the next run finishes the job", async () => {
  const target = await seedMeeting("legacy_test", { withRoom: true });
  const neighbour = await seedMeeting("real");
  const review = await seedMeeting("review");
  const before = await dump();
  const own = ownPaths(before, target);

  // A database whose write dies half-way: the first half of the planned
  // deletes is committed, then the commit throws (a lost connection, a killed
  // process). Reads go to the real emulator.
  let committed = 0;
  const failing = new Proxy(db, {
    get(real, prop) {
      if (prop === "batch") {
        return () => {
          const refs = [];
          return {
            delete(ref) { refs.push(ref); },
            async commit() {
              const half = refs.slice(0, Math.floor(refs.length / 2));
              const part = real.batch();
              for (const ref of half) part.delete(ref);
              await part.commit();
              committed += half.length;
              throw Object.assign(new Error("injected failure"), { code: "unavailable" });
            },
          };
        };
      }
      const value = real[prop];
      return typeof value === "function" ? value.bind(real) : value;
    },
  });
  const options = parseArgs(["--project", PROJECT, "--meeting-id", target.meetingId, "--expect-meetings", "1", "--apply"]);
  await assert.rejects(() => runCleanup(options, failing), /injected failure/);

  const middle = await dump();
  assert.ok(committed > 0 && committed < own.length, "the failure really happened half-way");
  assert.equal(Object.keys(before).length - Object.keys(middle).length, committed, "only the committed deletes are gone");
  assert.ok(middle[`blindMeetings/${target.meetingId}`], "the meeting document is the last write: still there");
  for (const [path, value] of Object.entries(middle)) {
    assert.equal(value, before[path], "a document that is still there was not rewritten");
  }
  assert.deepEqual(without(middle, own), without(before, own), "no document outside the meeting changed");

  const report = await run("--meeting-id", target.meetingId, "--expect-meetings", "1", "--apply");

  assert.equal(report.status, "deleted");
  assert.equal(report.documentCount, own.length - committed, "the second run deletes what was left");
  const after = await dump();
  assert.deepEqual(after, without(before, own), "the result is the same as an uninterrupted run");
  for (const kept of [neighbour, review]) {
    for (const path of ownPaths(before, kept)) assert.equal(after[path], before[path], "the other meeting is byte-identical");
  }
});
