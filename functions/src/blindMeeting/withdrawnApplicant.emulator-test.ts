/**
 * FND-ZONE-10 — an open blind-meeting application whose applicant has no
 * `users` document is closed by the matching tick (Firestore Emulator).
 *
 * Before the fix nothing closed it: the matcher drops an applicant it cannot
 * hydrate and leaves the application `open: true`. The first test drives only
 * the tick body, so it also runs against a build from before the fix (and
 * fails there).
 *
 * The suite closes every other open application between tests and the tick
 * reads the whole open pool: give it an emulator session of its own.
 *
 * Run (repo root, JDK 21):
 *   npx tsc -p functions --outDir functions/.p02-lib
 *   firebase emulators:exec --only firestore --project demo-blindx-withdrawn \
 *     "node --test functions/.p02-lib/blindMeeting/withdrawnApplicant.emulator-test.js"
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import {
  applicationData,
  dateKeyInWindow,
  firestore,
  formParty,
  heartBalanceOf,
  heartTransactionsOf,
  isolate,
  partyData,
  payAndApply,
  refundsOf,
  seedApplicant,
  seedUser,
  tagGenerator,
} from "./testing/emulatorFixtures";
import * as scheduled from "./scheduled";

// Loaded dynamically so the file still loads against a build without it.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const withdrawn = (() => { try { return require("./withdrawnApplicant"); } catch { return null; } })();

const tagOf = tagGenerator("wa");
const userSnap = (uid: string) => firestore().collection("users").doc(uid).get();
const removeUser = (uid: string) => firestore().collection("users").doc(uid).delete();

beforeEach(async () => {
  await isolate();
  await firestore().recursiveDelete(firestore().collection("blindMeetingTickState"));
});

test("the tick closes a solo open application whose applicant has no users document; a present applicant's application stays open", async () => {
  const tag = tagOf();
  const gone = `${tag}_gone`;
  const present = `${tag}_here`;
  // The production row: applied long ago, its only date is past.
  await seedApplicant(gone, "male", ["2026-09-02"]);
  await seedApplicant(present, "female", [dateKeyInWindow(5)]);
  await removeUser(gone);

  const report = await scheduled.runBlindMeetingMatchingTick();
  assert.ok(report.ran.includes("matching"));

  const closed = await applicationData(gone);
  assert.equal(closed.open, false, "the withdrawn applicant's application is closed");
  assert.deepEqual([closed.status, closed.serverStatus, closed.stage], ["cancelled", "cancelled", "cancelled"]);
  assert.deepEqual(closed.requestedDateKeys, []);
  assert.equal(closed.accountDeleted, true);
  assert.equal(closed.closedReason, "applicant_account_missing");
  assert.equal((await userSnap(gone)).exists, false, "no users document is created for the withdrawn account");
  assert.deepEqual(await heartTransactionsOf(gone), [], "no ledger entry is written");

  const kept = await applicationData(present);
  assert.deepEqual([kept.open, kept.serverStatus], [true, "applied"], "an applicant with an account is untouched");
});

test("a paid application of a withdrawn applicant is closed without a refund (no ledger entry, no balance, no users document)", async () => {
  assert.ok(withdrawn, "withdrawnApplicant module");
  const uid = `${tagOf()}_paid`;
  await seedUser(uid, "male");
  await payAndApply(uid, [dateKeyInWindow(6)]);
  const spends = (await heartTransactionsOf(uid)).length;
  assert.ok(spends >= 1, "the application was paid for");
  await removeUser(uid);

  assert.equal(await withdrawn.closeOpenApplicationOfWithdrawnApplicant(uid), "closed");

  const application = await applicationData(uid);
  assert.equal(application.open, false);
  assert.equal(application.heartRefundedAmount, undefined, "no refund is recorded");
  assert.equal((await heartTransactionsOf(uid)).length, spends, "the ledger is unchanged");
  assert.deepEqual(await refundsOf(uid), []);
  assert.equal((await userSnap(uid)).exists, false);
  // Idempotent.
  assert.equal(await withdrawn.closeOpenApplicationOfWithdrawnApplicant(uid), "not_open");
});

test("preconditions are re-checked per document: an existing account, a closed application and a meeting-bound one are left alone", async () => {
  assert.ok(withdrawn, "withdrawnApplicant module");
  const tag = tagOf();
  const here = `${tag}_here`;
  await seedApplicant(here, "female", [dateKeyInWindow(4)]);
  assert.equal(await withdrawn.closeOpenApplicationOfWithdrawnApplicant(here), "applicant_exists");
  assert.equal((await applicationData(here)).open, true);

  assert.equal(await withdrawn.closeOpenApplicationOfWithdrawnApplicant(`${tag}_nobody`), "not_open");
  assert.equal(await withdrawn.closeOpenApplicationOfWithdrawnApplicant("../x"), "not_open");

  // Open but bound to a meeting: not a state the individual cancel accepts.
  const bound = `${tag}_bound`;
  await seedApplicant(bound, "male", [dateKeyInWindow(4)]);
  await firestore().collection("blindMeetingApplications").doc(bound).set({ meetingId: `${tag}_meeting` }, { merge: true });
  await removeUser(bound);
  assert.equal(await withdrawn.closeOpenApplicationOfWithdrawnApplicant(bound), "not_cancellable");
  const untouched = await applicationData(bound);
  assert.deepEqual([untouched.open, untouched.serverStatus, untouched.meetingId], [true, "applied", `${tag}_meeting`]);
});

test("a friend party that lost a member outside the deletion cleanup is dissolved by the tick; the remaining members are refunded exactly once", async () => {
  const tag = tagOf();
  const members = [`${tag}_a`, `${tag}_b`, `${tag}_c`];
  const partyId = await formParty(members, "male", "ready", [dateKeyInWindow(7)]);
  const [gone, ...remaining] = members;
  const balances = await Promise.all(remaining.map((uid) => heartBalanceOf(uid)));
  await removeUser(gone);

  await scheduled.runBlindMeetingMatchingTick();

  assert.equal((await partyData(partyId)).status, "cancelled");
  assert.equal((await applicationData(gone)).open, false);
  assert.deepEqual(await refundsOf(gone), [], "the withdrawn member is not refunded");
  assert.equal((await userSnap(gone)).exists, false);
  for (const [i, uid] of remaining.entries()) {
    assert.equal((await applicationData(uid)).open, false);
    assert.equal((await refundsOf(uid)).length, 1, `${uid}: one refund`);
    assert.ok((await heartBalanceOf(uid)) > balances[i], `${uid}: hearts returned`);
  }
  const after = await Promise.all(remaining.map((uid) => heartBalanceOf(uid)));

  // A second and a concurrent run change nothing.
  await Promise.all([scheduled.runBlindMeetingMatchingTick(), scheduled.runBlindMeetingMatchingTick()]);
  for (const [i, uid] of remaining.entries()) {
    assert.equal((await refundsOf(uid)).length, 1, `${uid}: still one refund`);
    assert.equal(await heartBalanceOf(uid), after[i]);
  }
});

test("bounded and resumable: one run handles at most its cap and the next run continues behind the cursor", async () => {
  assert.ok(withdrawn, "withdrawnApplicant module");
  const tag = tagOf();
  const ids = [1, 2, 3, 4, 5].map((i) => `${tag}_g${i}`);
  for (const uid of ids) {
    await seedApplicant(uid, "male", ["2026-09-02"]);
    await removeUser(uid);
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { TickCheckpoints, createTickBudget } = require("./tickRuntime");
  const checkpoints = TickCheckpoints.inMemory();
  const openCount = async () =>
    (await firestore().collection("blindMeetingApplications").where("open", "==", true).get()).size;

  const first = await withdrawn.closeWithdrawnApplicantApplications({
    budget: createTickBudget(60_000), checkpoints, pageSize: 2, maxApplications: 2,
  });
  assert.deepEqual([first.handled, first.closed, first.stoppedBy], [2, 2, "cap"]);
  assert.equal(await openCount(), 3);
  const second = await withdrawn.closeWithdrawnApplicantApplications({
    budget: createTickBudget(60_000), checkpoints, pageSize: 2, maxApplications: 10,
  });
  assert.deepEqual([second.closed, second.stoppedBy], [3, "end"]);
  assert.equal(await openCount(), 0, "nobody is waiting any more: the matcher's one-read short cut applies again");
});

test("G13: the questionnaire goes with the closed application of a missing account (solo and party) — never that of an account that exists, nor of an application left open", async () => {
  assert.ok(withdrawn, "withdrawnApplicant module");
  const db = firestore();
  const tag = tagOf();
  const dna = async (uid: string) => [
    (await db.collection("blindMeetingDna").doc(uid).get()).exists,
    (await db.collection("blindMeetingDnaDrafts").doc(uid).get()).exists,
  ];
  const seedQuestionnaire = async (uid: string) => {
    await db.collection("blindMeetingDna").doc(uid).set({ availableDateKeys: [dateKeyInWindow(5)] }, { merge: true });
    await db.collection("blindMeetingDnaDrafts").doc(uid).set({ step: 2 });
  };

  // Solo: closed -> both documents deleted in the same transaction.
  const solo = `${tag}_solo`;
  const here = `${tag}_here`;
  const bound = `${tag}_bound`;
  for (const uid of [solo, here, bound]) {
    await seedApplicant(uid, "male", [dateKeyInWindow(5)]);
    await seedQuestionnaire(uid);
  }
  await db.collection("blindMeetingApplications").doc(bound).set({ meetingId: `${tag}_meeting` }, { merge: true });
  await removeUser(solo);
  await removeUser(bound);
  assert.equal(await withdrawn.closeOpenApplicationOfWithdrawnApplicant(solo), "closed");
  assert.deepEqual(await dna(solo), [false, false]);
  assert.equal(await withdrawn.closeOpenApplicationOfWithdrawnApplicant(here), "applicant_exists");
  assert.deepEqual(await dna(here), [true, true], "an account that exists keeps its questionnaire");
  assert.equal(await withdrawn.closeOpenApplicationOfWithdrawnApplicant(bound), "not_cancellable");
  assert.deepEqual(await dna(bound), [true, true], "an application that is not closed here is not touched at all");
  // The helper itself re-reads the account.
  assert.equal(await withdrawn.deleteQuestionnaireOfMissingAccount(db, here), false);
  assert.deepEqual(await dna(here), [true, true]);
  assert.equal(await withdrawn.deleteQuestionnaireOfMissingAccount(db, "../x"), false);

  // Party: dissolved by the lifecycle -> the missing member's questionnaire goes, the others' stay.
  const members = [`${tag}_pa`, `${tag}_pb`, `${tag}_pc`];
  await formParty(members, "female", "ready", [dateKeyInWindow(7)]);
  for (const uid of members) await seedQuestionnaire(uid);
  await removeUser(members[0]);
  assert.equal(await withdrawn.closeOpenApplicationOfWithdrawnApplicant(members[0]), "party_dissolved");
  assert.deepEqual(await dna(members[0]), [false, false]);
  for (const uid of members.slice(1)) assert.deepEqual(await dna(uid), [true, true], `${uid}: a member who exists keeps the questionnaire`);

  // Idempotent.
  assert.equal(await withdrawn.closeOpenApplicationOfWithdrawnApplicant(solo), "not_open");
  assert.deepEqual(await dna(solo), [false, false]);
});

// ---------------------------------------------------------------------------
// G13 — the first run of the matching tick on data shaped like production
// (inventory 2026-12-04: 7 applications of which 1 open orphan, a legacy
// `awaiting_acceptance` meeting naming two accounts that no longer exist, a
// `chat_open` meeting, 3 dispatch records of the old shape, 5 team groups
// without zones). The run may write the orphan application, delete that
// applicant's own questionnaire, and write the tick's own state — nothing
// else.
// ---------------------------------------------------------------------------

/** Every document of the database: path -> JSON of its data. */
async function snapshotDatabase(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (collection: FirebaseFirestore.CollectionReference): Promise<void> => {
    for (const ref of await collection.listDocuments()) {
      const snap = await ref.get();
      if (snap.exists) out.set(ref.path, JSON.stringify(snap.data()));
      for (const sub of await ref.listCollections()) await walk(sub);
    }
  };
  for (const root of await firestore().listCollections()) await walk(root);
  return out;
}

test("G13: the first matching tick on production-shaped data closes the orphan application, deletes that applicant's questionnaire and writes its own state — no legacy row, no meeting, no room, no ledger, no notification", async () => {
  const db = firestore();
  const tag = tagOf();
  const long_ago = new Date(Date.now() - 94 * 86_400_000);
  const uid = (name: string) => `${tag}_${name}`;
  const seat = (status: string) => ({ status, serverStatus: status, updatedAt: long_ago });

  // -- the orphan: open, solo, no users document, no charge field ------------
  const orphan = uid("orphan");
  await db.collection("blindMeetingApplications").doc(orphan).set({
    userId: orphan, open: true, status: "applied", serverStatus: "applied", stage: "searchingCandidates",
    requestedDateKeys: ["2026-09-02"], meetingId: null, appliedAt: long_ago,
  });
  await db.collection("blindMeetingDna").doc(orphan).set({ availableDateKeys: ["2026-09-02"] });
  await db.collection("blindMeetingDnaDrafts").doc(orphan).set({ step: 3 });

  // -- a normal waiting applicant (account exists, future date, nobody to match with)
  const waiting = uid("waiting");
  await seedApplicant(waiting, "female", [dateKeyInWindow(5)]);

  // -- the legacy awaiting_acceptance meeting: 4 accounts + 2 that are gone ---
  const legacyMeeting = db.collection("blindMeetings").doc(`${tag}legacy`.padEnd(20, "0").slice(0, 20));
  const legacyLive = ["l1", "l2", "l3", "l4"].map(uid);
  const legacyGoneAccepted = uid("lgone1");
  const legacyGoneCancelled = uid("lgone2");
  for (const [i, member] of legacyLive.entries()) await seedUser(member, i < 2 ? "male" : "female");
  const legacyRoster = [...legacyLive, legacyGoneAccepted, legacyGoneCancelled];
  await legacyMeeting.set({
    meetingId: legacyMeeting.id, status: "awaitingAcceptance", serverStatus: "awaiting_acceptance",
    participantIds: legacyRoster, teamAUserIds: [legacyLive[0], legacyLive[1], legacyGoneAccepted],
    teamBUserIds: [legacyLive[2], legacyLive[3], legacyGoneCancelled], matchedDateKey: "2026-09-02", createdAt: long_ago,
  });
  for (const member of legacyRoster) {
    await legacyMeeting.collection("participants").doc(member).set({ userId: member, ...seat(member === legacyGoneCancelled ? "cancelled" : "accepted") });
    await legacyMeeting.collection("publicProfiles").doc(member).set({ userId: member, nickname: `nick ${member}`, intro: "legacy snapshot" });
    await db.collection("blindMeetingApplications").doc(member).set({
      userId: member, open: false, status: "accepted", serverStatus: "accepted", meetingId: legacyMeeting.id,
      requestedDateKeys: ["2026-09-02"], appliedAt: long_ago,
    });
  }

  // -- the chat_open meeting with its room ------------------------------------
  const openMeeting = db.collection("blindMeetings").doc(`${tag}open`.padEnd(20, "0").slice(0, 20));
  const openRoster = ["o1", "o2", "o3", "o4", "o5", "o6"].map(uid);
  for (const [i, member] of openRoster.entries()) await seedUser(member, i < 3 ? "male" : "female");
  await openMeeting.set({
    meetingId: openMeeting.id, status: "chatOpen", serverStatus: "chat_open", participantIds: openRoster,
    teamAUserIds: openRoster.slice(0, 3), teamBUserIds: openRoster.slice(3), groupChatId: `blind_${openMeeting.id}`,
    matchedDateKey: "2026-09-10", createdAt: long_ago,
  });
  for (const member of openRoster) {
    await openMeeting.collection("participants").doc(member).set({ userId: member, ...seat("confirmed") });
    await openMeeting.collection("publicProfiles").doc(member).set({ userId: member, nickname: `nick ${member}` });
  }
  await db.collection("chat_rooms").doc(`blind_${openMeeting.id}`).set({
    roomType: "blind_meeting_group", participantIds: openRoster, writable: true, status: "active",
  });

  // -- 3 dispatch records of the old shape, 5 team groups without zones -------
  for (const kind of ["matched", "acceptance_request", "cancelled"]) {
    const id = `blind_meeting_push_${kind}_${legacyMeeting.id}_${legacyRoster.slice().sort().join("-")}`;
    await db.collection("notificationDispatchLog").doc(id).set({ key: id, type: `blind_meeting_${kind}`, userIds: legacyRoster, createdAt: long_ago });
  }
  for (let i = 0; i < 5; i += 1) {
    const members = i < 3 ? [uid(`g${i}a`)] : [uid(`g${i}a`), uid(`g${i}b`), uid(`g${i}c`)];
    await db.collection("meetingGroups").doc(`${tag}_group${i}`).set({
      memberUids: members, membersSnapshot: members.map((member) => ({ uid: member })), status: i < 3 ? "draft" : "open", isActive: i >= 3,
    });
    await db.collection("eventTeamSetups").doc(`${tag}_group${i}`).set({ acceptedUserIds: members, leaderUserId: members[0], pendingInviteeIds: [] });
  }

  const before = await snapshotDatabase();
  const report = await scheduled.runBlindMeetingMatchingTick();
  assert.ok(report.ran.includes("matching"));
  const after = await snapshotDatabase();

  const changed = [...new Set([...before.keys(), ...after.keys()])]
    .filter((path) => before.get(path) !== after.get(path))
    .sort();
  const outsideTickState = changed.filter((path) => !path.startsWith("blindMeetingTickState/"));
  assert.deepEqual(
    outsideTickState,
    [`blindMeetingApplications/${orphan}`, `blindMeetingDna/${orphan}`, `blindMeetingDnaDrafts/${orphan}`],
    "the only documents touched outside the tick's own state: the orphan application and that applicant's questionnaire"
  );
  assert.deepEqual(
    changed.filter((path) => !after.has(path)).sort(),
    [`blindMeetingDna/${orphan}`, `blindMeetingDnaDrafts/${orphan}`],
    "nothing but the questionnaire of the account that is gone is deleted"
  );
  // The questionnaire of an applicant who exists stays.
  assert.ok(after.has(`blindMeetingDna/${waiting}`), "a present applicant keeps the questionnaire");

  const closed = await applicationData(orphan);
  assert.deepEqual([closed.open, closed.serverStatus, closed.closedReason, closed.accountDeleted], [false, "cancelled", "applicant_account_missing", true]);
  assert.equal((await userSnap(orphan)).exists, false, "no users document is created");
  assert.equal((await db.collection("heartTransactions").get()).docs.filter((doc) => JSON.stringify(doc.data()).includes(tag)).length, 0, "no ledger entry");
  assert.equal((await db.collection("blindMeetings").get()).size, [...before.keys()].filter((path) => /^blindMeetings\/[^/]+$/.test(path)).length, "no meeting is created");

  // A second run changes nothing but the tick's own state.
  const again = await (async () => { await scheduled.runBlindMeetingMatchingTick(); return snapshotDatabase(); })();
  assert.deepEqual(
    [...again.keys()].filter((path) => again.get(path) !== after.get(path) && !path.startsWith("blindMeetingTickState/")),
    []
  );
});

