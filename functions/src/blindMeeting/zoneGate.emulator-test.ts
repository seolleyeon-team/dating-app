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
  startPaidBlindMeetingDna,
} from "./store";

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
