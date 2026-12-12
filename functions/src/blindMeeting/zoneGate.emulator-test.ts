/**
 * FND-ZONE-4 — a blind-meeting application from an account without a usable
 * campus life zone (Firestore Emulator, real paying transactions).
 *
 * The zone constraint is always enforced by the matcher, so before the gate a
 * zone-less applicant paid 30H and was silently never matched. The refusal is
 * a `failed-precondition` whose message carries "생활권" (the client's zone
 * repair prompt keys on it) and it happens before the charge, at both places
 * that can charge: the DNA start and the final submit. A friend party is
 * refused as a whole when one member has no zone.
 *
 * Run (repo root, JDK 21):
 *   npx tsc -p functions --outDir functions/.p02-lib
 *   firebase emulators:exec --only firestore --project demo-blind-zone \
 *     "node --test functions/.p02-lib/blindMeeting/zoneGate.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  applicationData,
  dateKeyInWindow,
  dnaPayload,
  firestore,
  formParty,
  heartBalanceOf,
  heartTransactionsOf,
  payAndApply,
  seedUser,
  tagGenerator,
} from "./testing/emulatorFixtures";
import {
  createPaidBlindMeetingApplication,
  loadCandidate,
  loadPolicy,
  startPaidBlindMeetingDna,
} from "./store";
import { fillBlindMeetingVacancies, leaveBlindMeeting } from "./automaticReplacement";
import { bestGroup, type Candidate } from "./matching";
import {
  createMeetingFromProposal,
  requestCancellation,
  resolveMutualMatches,
  respondReplacementOffer,
  runMatchingForDate,
} from "./orchestrator";
import { isolate, matchMeeting, meetingData, seedApplicant } from "./testing/emulatorFixtures";
import { FieldValue } from "firebase-admin/firestore";

const tagOf = tagGenerator("zg");

const isZoneRefusal = (error: unknown): boolean => {
  const e = error as { code?: string; message?: string };
  return e.code === "failed-precondition" && /생활권/.test(String(e.message));
};

const submit = (userId: string, dateKeys: string[], party?: { partyId: string; memberIds: string[] }) =>
  createPaidBlindMeetingApplication({
    userId,
    dnaPayload: dnaPayload(userId, dateKeys),
    requestedDateKeys: dateKeys,
    prefersAlcoholFree: false,
    waitlistOptIn: true,
    partyId: party?.partyId ?? null,
    partyMemberIds: party?.memberIds ?? [userId],
  });

async function assertUntouched(uid: string, label: string): Promise<void> {
  assert.equal(await heartBalanceOf(uid), 100, label + ": not charged");
  assert.deepEqual(await heartTransactionsOf(uid), [], label + ": no ledger entry");
  assert.equal((await firestore().collection("blindMeetingApplications").doc(uid).get()).exists, false, label + ": no application");
  assert.equal((await firestore().collection("blindMeetingDnaDrafts").doc(uid).get()).exists, false, label + ": no paid draft");
  assert.equal((await firestore().collection("blindMeetingDna").doc(uid).get()).exists, false, label + ": no DNA");
}

const setZones = (uid: string, zones: string[]) =>
  firestore().collection("users").doc(uid).set({ onboarding: { campusLifeZones: zones } }, { merge: true });

test("zone-less applicant: refused at the DNA start and at the submit, with no charge, no draft and no application", async () => {
  const dateKeys = [dateKeyInWindow(4)];
  for (const [label, zones] of [["missing field", null], ["empty list", []], ["unknown zone", ["mars"]]] as const) {
    const uid = tagOf() + "_u";
    await seedUser(uid, "male", { zones: zones as string[] | null });
    await assert.rejects(startPaidBlindMeetingDna(uid), isZoneRefusal, label + ": DNA start");
    await assert.rejects(submit(uid, dateKeys), isZoneRefusal, label + ": submit");
    await assertUntouched(uid, label);
  }
});

test("applicant with a zone: charged once and accepted", async () => {
  const dateKeys = [dateKeyInWindow(4)];
  const uid = tagOf() + "_u";
  await seedUser(uid, "female", { zones: ["songdo"] });
  await payAndApply(uid, dateKeys);
  const app = await applicationData(uid);
  assert.deepEqual([app.open, app.serverStatus, app.heartChargeCount], [true, "applied", 1]);
  assert.equal(await heartBalanceOf(uid), 70);
  assert.equal((await heartTransactionsOf(uid)).length, 1);
});

test("a zone lost between the paid DNA start and the submit: the submit is refused, the paid draft is kept, and the retry after the repair is not charged again", async () => {
  const dateKeys = [dateKeyInWindow(4)];
  const uid = tagOf() + "_u";
  await seedUser(uid, "male");
  await startPaidBlindMeetingDna(uid);
  assert.equal(await heartBalanceOf(uid), 70);
  await setZones(uid, []);

  await assert.rejects(submit(uid, dateKeys), isZoneRefusal);
  assert.equal((await firestore().collection("blindMeetingApplications").doc(uid).get()).exists, false);
  assert.equal((await firestore().collection("blindMeetingDnaDrafts").doc(uid).get()).data()?.status, "in_progress");

  await setZones(uid, ["sinchon"]);
  await submit(uid, dateKeys);
  assert.equal(await heartBalanceOf(uid), 70, "the draft's charge covers the application");
  assert.equal((await heartTransactionsOf(uid)).length, 1);
  assert.equal((await applicationData(uid)).open, true);
});

test("friend party with one zone-less member: every member is refused before any member is charged; once the zone is repaired the party applies", async () => {
  const dateKeys = [dateKeyInWindow(5)];
  const tag = tagOf();
  const members = [1, 2, 3].map((i) => tag + "_m" + i);
  const partyId = await formParty(members, "male", "locked", dateKeys);
  await setZones(members[2], []);

  for (const uid of members) {
    await assert.rejects(startPaidBlindMeetingDna(uid), isZoneRefusal, uid + ": DNA start");
    await assert.rejects(submit(uid, dateKeys, { partyId, memberIds: members }), isZoneRefusal, uid + ": submit");
  }
  for (const uid of members) await assertUntouched(uid, uid);

  await setZones(members[2], ["sinchon"]);
  for (const uid of members) await payAndApply(uid, dateKeys, { partyId, memberIds: members });
  for (const uid of members) {
    assert.equal(await heartBalanceOf(uid), 70);
    assert.equal((await applicationData(uid)).partyId, partyId);
  }
});

test("friend party whose members share no zone: refused before the charge, without the repair word", async () => {
  const dateKeys = [dateKeyInWindow(6)];
  const tag = tagOf();
  const members = [1, 2].map((i) => tag + "_f" + i);
  await formParty(members, "female", "locked", dateKeys);
  await setZones(members[1], ["songdo"]);

  for (const uid of members) {
    await assert.rejects(startPaidBlindMeetingDna(uid), (error: unknown) => {
      const e = error as { code?: string; message?: string };
      return e.code === "failed-precondition" && !/생활권/.test(String(e.message));
    });
    await assertUntouched(uid, uid);
  }
});

// ---------------------------------------------------------------------------
// Owner decision 2026-12-12: the same campus life zone is re-checked by the
// transaction that seats somebody, on the members' own documents, and nothing
// switches it off.
// ---------------------------------------------------------------------------

/** What the retired rollout flag would have read as "off". It must change nothing. */
const writeDisableRequest = () =>
  firestore().collection("recommendationConfig").doc("current").set({ campusLifeZoneEnforced: false });
const meetingCount = async () => (await firestore().collection("blindMeetings").get()).size;

test("F: the creating transaction re-checks the common zone on the users documents — changed / removed / corrupted after the proposal: no meeting, nothing written; a config document cannot switch it off", async () => {
  await isolate();
  await writeDisableRequest();
  const tag = tagOf();
  const dateKey = dateKeyInWindow(5);
  const males = [1, 2, 3].map((i) => `${tag}_m${i}`);
  const females = [1, 2, 3].map((i) => `${tag}_f${i}`);
  for (const uid of males) await seedApplicant(uid, "male", [dateKey]);
  for (const uid of females) await seedApplicant(uid, "female", [dateKey]);
  const everyone = [...males, ...females];

  // The proposal is made while all six share a zone ...
  const policy = await loadPolicy();
  const candidates = (await Promise.all(everyone.map((uid) => loadCandidate(uid, policy, Date.now(), Date.now()))))
    .filter((candidate): candidate is Candidate => candidate != null);
  assert.equal(candidates.length, 6);
  const proposal = bestGroup(candidates, dateKey, false);
  assert.ok(proposal, "six same-zone applicants make a proposal");
  const before = await meetingCount();
  const users = firestore().collection("users");

  const assertNothingWritten = async (label: string) => {
    assert.equal(await meetingCount(), before, `${label}: no meeting`);
    for (const uid of everyone) {
      const app = await applicationData(uid);
      assert.deepEqual([app.open, app.meetingId ?? null], [true, null], `${label}: ${uid} still waits`);
    }
  };

  // ... and one member's own document changes before the claim.
  for (const [label, zones] of [["another zone", ["songdo"]], ["empty", []], ["not a zone", ["garbage"]]] as const) {
    await setZones(females[0], [...zones]);
    assert.equal(await createMeetingFromProposal(proposal), null, label);
    await assertNothingWritten(label);
  }
  await users.doc(females[0]).update({ "onboarding.campusLifeZones": FieldValue.delete() });
  assert.equal(await createMeetingFromProposal(proposal), null, "field removed");
  await assertNothingWritten("field removed");
  // The matcher as a whole does not match them either.
  assert.deepEqual(await runMatchingForDate(dateKey), []);
  await assertNothingWritten("matcher run");

  // Repaired: the very same proposal commits (the refusals above were the zone, nothing else).
  await setZones(females[0], ["sinchon"]);
  const meetingId = await createMeetingFromProposal(proposal);
  assert.ok(meetingId, "the proposal commits once everybody shares a zone again");
  assert.equal(await meetingCount(), before + 1);
});

test("F: a replacement is seated only when everybody who will hold a seat shares a zone at commit; a config document cannot switch it off", async () => {
  await isolate();
  await writeDisableRequest();
  const dateKey = dateKeyInWindow(6);
  const tag = tagOf();
  const { meetingId, males, females } = await matchMeeting(tag, dateKey);
  await leaveBlindMeeting({ meetingId, userId: males[0] });
  const newcomer = `${tag}_x`;
  await seedApplicant(newcomer, "male", [dateKey]);

  const assertNotSeated = async (label: string) => {
    assert.equal(await fillBlindMeetingVacancies(meetingId), 0, label);
    const meeting = await meetingData(meetingId);
    assert.equal((meeting.participantIds as string[]).includes(newcomer), false, `${label}: not on the roster`);
    assert.equal(meeting.replacementSearchActive, true, `${label}: the search stays open`);
    const app = await applicationData(newcomer);
    assert.deepEqual([app.open, app.meetingId ?? null], [true, null], `${label}: the applicant still waits`);
  };

  await setZones(newcomer, ["songdo"]);
  await assertNotSeated("newcomer of another zone");
  await setZones(newcomer, []);
  await assertNotSeated("newcomer without a zone");
  await setZones(newcomer, ["garbage"]);
  await assertNotSeated("newcomer with a value that is not a zone");
  // A member who stays moved away: nobody is seated next to them.
  await setZones(newcomer, ["sinchon"]);
  await setZones(females[0], ["songdo"]);
  await assertNotSeated("a staying member of another zone");

  await setZones(females[0], ["sinchon"]);
  assert.equal(await fillBlindMeetingVacancies(meetingId), 1, "same zone for all six: seated");
  assert.ok(((await meetingData(meetingId)).participantIds as string[]).includes(newcomer));
});

test("F: an offered replacement joins only when the joiner and everybody who keeps a seat share a zone in the accepting transaction (respondReplacementOffer); a config document cannot switch it off", async () => {
  await isolate();
  await writeDisableRequest();
  const dateKey = dateKeyInWindow(6);
  const tag = tagOf();
  const { meetingId, males, females } = await matchMeeting(tag, dateKey);
  const newcomer = `${tag}_y`;
  await seedApplicant(newcomer, "male", [dateKey]);
  // The offer is made while all seven share the zone.
  await requestCancellation({ meetingId, userId: males[0], reason: "schedule", emergency: false });
  const offers = await firestore()
    .collection("blindMeetingReplacementOffers")
    .where("meetingId", "==", meetingId)
    .where("candidateUid", "==", newcomer)
    .get();
  assert.equal(offers.size, 1, "the newcomer is offered the seat");
  const accept = () => respondReplacementOffer({ offerId: offers.docs[0].id, userId: newcomer, accept: true });

  const assertRefused = async (label: string) => {
    const result = await accept();
    assert.deepEqual([result.ok, result.code], [false, "not_available"], label);
    const meeting = await meetingData(meetingId);
    assert.equal((meeting.participantIds as string[]).includes(newcomer), false, `${label}: not on the roster`);
    assert.equal((meeting.participantIds as string[]).includes(males[0]), true, `${label}: the seat is still the vacated one`);
    assert.equal((await offers.docs[0].ref.get()).data()?.offerStatus, "offered", `${label}: the offer stays open`);
    const app = await applicationData(newcomer);
    assert.deepEqual([app.open, app.meetingId ?? null], [true, null], `${label}: the applicant still waits`);
    assert.equal(
      (await firestore().collection("blindMeetings").doc(meetingId).collection("participants").doc(newcomer).get()).exists,
      false,
      `${label}: no seat document`
    );
  };

  // The zone changed after the offer: the accepting transaction decides, not the offer.
  await setZones(newcomer, ["songdo"]);
  await assertRefused("joiner of another zone");
  await setZones(newcomer, []);
  await assertRefused("joiner without a zone");
  await setZones(newcomer, ["garbage"]);
  await assertRefused("joiner with a value that is not a zone");
  await setZones(newcomer, ["sinchon"]);
  await setZones(females[1], ["songdo"]);
  await assertRefused("a member who keeps a seat moved to another zone");
  await firestore().collection("users").doc(females[1]).delete();
  await assertRefused("a member who keeps a seat has no users document");
  await seedUser(females[1], "female");

  const joined = await accept();
  assert.equal(joined.ok, true, JSON.stringify(joined));
  const roster = (await meetingData(meetingId)).participantIds as string[];
  assert.equal(roster.includes(newcomer), true, "same zone for all six: seated");
  assert.equal(roster.includes(males[0]), false);
});

test("F: a mutual choice after the meeting becomes a match (and a direct room) only when both accounts share a zone in the transaction that records it", async () => {
  const tag = tagOf();
  const [a, b] = [`${tag}_ma`, `${tag}_fb`];
  await seedUser(a, "male");
  await seedUser(b, "female");
  const meetingRef = firestore().collection("blindMeetings").doc(`${tag}_met`);
  await meetingRef.set({ status: "followupOpen", serverStatus: "followup_open", participantIds: [a, b] });
  // b chose a earlier; a's choice is the call below.
  await meetingRef.collection("followUpChoices").doc(b).set({ selectedUids: [a] });
  const roomRef = firestore().collection("chat_rooms").doc(`dm_${[a, b].sort().join("_")}`);

  const assertNoMatch = async (label: string) => {
    assert.deepEqual(await resolveMutualMatches(meetingRef.id, a, [b]), [], label);
    assert.equal((await meetingRef.collection("mutualMatches").get()).size, 0, `${label}: no match document`);
    assert.equal((await roomRef.get()).exists, false, `${label}: no direct room`);
  };

  await setZones(b, ["songdo"]);
  await assertNoMatch("the partner moved to another zone after the meeting");
  await setZones(b, []);
  await assertNoMatch("the partner has no zone");
  await setZones(b, ["garbage"]);
  await assertNoMatch("the partner's value is not a zone");
  await setZones(b, ["sinchon"]);
  await setZones(a, ["songdo"]);
  await assertNoMatch("the chooser moved to another zone");
  await setZones(a, ["sinchon"]);
  await firestore().collection("users").doc(b).delete();
  await assertNoMatch("the partner's account is gone");
  await seedUser(b, "female");

  const rooms = await resolveMutualMatches(meetingRef.id, a, [b]);
  assert.deepEqual(rooms, [roomRef.id], "same zone: matched");
  assert.equal((await meetingRef.collection("mutualMatches").get()).size, 1);
  assert.equal((await roomRef.get()).exists, true);
  // A match recorded while both shared a zone is not undone by a later move (idempotent completion).
  await setZones(b, ["songdo"]);
  assert.deepEqual(await resolveMutualMatches(meetingRef.id, a, [b]), [], "already complete: nothing new");
  assert.equal((await meetingRef.collection("mutualMatches").get()).size, 1);
});
