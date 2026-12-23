/**
 * FND-MEETB-1 / FND-MEETA-1 / T6 — what account deletion does to the meeting
 * evidence records and to the server-only records of the 2026-12-22 round.
 * Emulator only, never production. Ids are unique per run: the file can share
 * an emulator session.
 *
 *   bash .tmp/lead-tools/bin/emu.sh firestore demo-retain-del \
 *     "node --test functions/.audit-lib-retain/accountDeletionResidualRecords.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp, type DocumentReference } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
if (getApps().length === 0) {
  initializeApp({ projectId: process.env.GCLOUD_PROJECT ?? "demo-retain-del" });
}

import {
  emptyResidualRecordCounts,
  purgeResidualRecordsForDeletedUser,
  purgeResidualRecordsForDeletedUserOrThrow,
  ResidualRecordsIncompleteError,
} from "./accountDeletionResidualRecords";

const db = getFirestore();
const RUN = Date.now().toString(36);
let seq = 0;
const fresh = (p: string) => `${p}_rdr_${RUN}_${++seq}`;

const GONE = fresh("gone");
const [A2, A3, B1, B2, B3] = ["a2", "a3", "b1", "b2", "b3"].map(fresh);
const OTHER = fresh("other");

function member(uid: string) {
  return {
    uid,
    displayName: `name-${uid}`,
    photoUrl: `https://example.invalid/${uid}.jpg`,
    universityId: "yonsei",
    universityName: "연세대학교",
    mannerScore: 4.5,
    isVerified: true,
    shortIntro: `intro-${uid}`,
    birthYear: 2003,
    major: "컴퓨터과학",
    campusLifeZones: ["sinchon"],
  };
}

function seasonMatch(id: string) {
  return {
    eventType: "season_meeting",
    seasonPhase: "noshow_review",
    status: "active",
    chatRoomId: `season_${id}`,
    leftTeamId: "tl",
    rightTeamId: "tr",
    leftMemberUids: [GONE, A2, A3],
    rightMemberUids: [B1, B2, B3],
    participantUids: [GONE, A2, A3, B1, B2, B3].sort(),
    leftTeamSnapshot: { groupId: "tl", memberCount: 3, membersSnapshot: [GONE, A2, A3].map(member) },
    rightTeamSnapshot: { groupId: "tr", memberCount: 3, membersSnapshot: [B1, B2, B3].map(member) },
    acceptedByUserId: GONE,
    noShowReportCount: 1,
  };
}

const stampInput = (meetingId: string, subjectUid: string) => ({
  meetingId,
  subjectUid,
  reasonCode: "no_valid_safety_stamp",
  source: "attendance_deadline",
  side: "left",
  accountState: "active",
  status: "recorded",
  recordedAt: Timestamp.now(),
});
const report = (meetingId: string, reporterUid: string, accusedUid: string, status: string) => ({
  meetingId,
  reporterUid,
  accusedUid,
  category: "no_show",
  status,
  meetupStartAtMs: 1_800_000_000_000,
  createdAt: Timestamp.now(),
});
const reportInput = (meetingId: string, reportId: string, reporterUid: string, accusedUid: string) => ({
  meetingId,
  subjectUid: accusedUid,
  reasonCode: "no_show_report",
  source: "participant_report",
  reportId,
  reporterUid,
  status: "recorded",
  recordedAt: Timestamp.now(),
});

const M1 = fresh("m1"); // the account filed a report; a stamp input about it
const M2 = fresh("m2"); // an OPEN report about the account
const M3 = fresh("m3"); // a closed report about the account
const BL1 = fresh("bl1"); // listed seat; the account reported somebody
const BL2 = fresh("bl2"); // an OPEN report about the account's seat
const BL3 = fresh("bl3"); // released seat: found only through an operator review

const matches = db.collection("eventThreeVsThreeMatches");
const blind = db.collection("blindMeetings");
const flags = db.collection("blindMeetingSafetyFlags");
const reviews = db.collection("blindMeetingOpsReviews");

async function dump(refs: DocumentReference[]): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const snap of await db.getAll(...refs)) out[snap.ref.path] = snap.exists ? snap.data() : null;
  return out;
}

const LEDGER_REFS = () => [
  db.collection("heartTransactions").doc(`ht_${GONE}`),
  db.collection("iapTransactions").doc(`iap_${GONE}`),
  db.collection("iapTestTransactions").doc(`iapt_${GONE}`),
  db.collection("iapPurchaseHolds").doc(`hold_${GONE}`),
  db.collection("testHeartTransactions").doc(`tht_${GONE}`),
  db.collection("users").doc(A2),
  db.collection("users").doc(B1),
];

async function seed(): Promise<void> {
  const batch = db.batch();
  for (const id of [M1, M2, M3]) batch.set(matches.doc(id), seasonMatch(id));
  // M1
  batch.set(matches.doc(M1).collection("noShowInputs").doc("st_gone"), stampInput(M1, GONE));
  batch.set(matches.doc(M1).collection("noShowInputs").doc("st_b1"), stampInput(M1, B1));
  batch.set(matches.doc(M1).collection("noShowReports").doc("ns_1"), report(M1, GONE, B1, "pending_review"));
  batch.set(matches.doc(M1).collection("noShowInputs").doc("rp_1"), reportInput(M1, "ns_1", GONE, B1));
  batch.set(matches.doc(M1).collection("noShowReports").doc("ns_other"), report(M1, A2, B2, "pending_review"));
  batch.set(matches.doc(M1).collection("noShowInputs").doc("rp_other"), reportInput(M1, "ns_other", A2, B2));
  // M2
  batch.set(matches.doc(M2).collection("noShowInputs").doc("st_gone"), stampInput(M2, GONE));
  batch.set(matches.doc(M2).collection("noShowReports").doc("ns_2"), report(M2, B2, GONE, "pending_review"));
  batch.set(matches.doc(M2).collection("noShowInputs").doc("rp_2"), reportInput(M2, "ns_2", B2, GONE));
  // M3
  batch.set(matches.doc(M3).collection("noShowInputs").doc("st_gone"), stampInput(M3, GONE));
  batch.set(matches.doc(M3).collection("noShowReports").doc("ns_3"), report(M3, B3, GONE, "closed"));
  batch.set(matches.doc(M3).collection("noShowInputs").doc("rp_3"), reportInput(M3, "ns_3", B3, GONE));

  // Blind meetings
  for (const [id, listed] of [[BL1, true], [BL2, true], [BL3, false]] as const) {
    batch.set(blind.doc(id), { userIds: listed ? [GONE, B1, B2] : [B1, B2], status: "completed" });
    batch.set(blind.doc(id).collection("participants").doc(B1), { serverStatus: "confirmed", noShowInput: { kind: "stamp_missing" } });
  }
  const seat = { serverStatus: "confirmed", noShowInput: { kind: "stamp_missing", reasonCode: "no_valid_safety_stamp" } };
  batch.set(blind.doc(BL1).collection("participants").doc(GONE), seat);
  batch.set(blind.doc(BL2).collection("participants").doc(GONE), seat);
  const blindReport = (meetingId: string, seatUserId: string, reporterUserId: string, status: string) => ({
    kind: "no_show_report", reasonCode: "no_show_report_received", meetingId, seatUserId, reporterUserId, status,
    recordedAt: Timestamp.now(), retentionCategory: "open_case_evidence",
  });
  batch.set(blind.doc(BL1).collection("noShowInputs").doc("x1"), blindReport(BL1, B1, GONE, "open"));
  batch.set(blind.doc(BL1).collection("noShowInputs").doc("x_other"), blindReport(BL1, B2, B1, "open"));
  batch.set(blind.doc(BL2).collection("noShowInputs").doc("x2"), blindReport(BL2, GONE, B1, "open"));
  batch.set(blind.doc(BL3).collection("noShowInputs").doc("x3"), blindReport(BL3, GONE, B1, "closed"));
  const pair = (a: string, b: string) => [a, b].sort().join("|");
  batch.set(flags.doc(BL1), { meetingId: BL1, blockedPairs: [pair(GONE, B1), pair(B1, B2)], restrictedUserIds: [GONE] });
  batch.set(reviews.doc(`${BL1}_${GONE}_no_show_report`), {
    meetingId: BL1, userId: GONE, kind: "no_show_report", status: "open", detail: { by: GONE, note: 3 }, createdAt: Timestamp.now(),
  });
  batch.set(reviews.doc(`${BL3}_${GONE}_refund_reconciliation`), {
    meetingId: BL3, userId: GONE, kind: "refund_reconciliation", status: "resolved", detail: {}, createdAt: Timestamp.now(),
  });
  // Legacy automatic no-show records under the per-account counters.
  batch.set(db.collection("blindMeetingStats").doc(GONE).collection("noShows").doc(BL1), { meetingId: BL1, occurredAt: Timestamp.now() });
  batch.set(db.collection("blindMeetingStats").doc(GONE).collection("noShows").doc(BL3), { meetingId: BL3, occurredAt: Timestamp.now() });
  batch.set(db.collection("blindMeetingStats").doc(B1).collection("noShows").doc(BL1), { meetingId: BL1, occurredAt: Timestamp.now() });
  batch.set(reviews.doc(`${BL1}_${B1}_no_show_report`), {
    meetingId: BL1, userId: B1, kind: "no_show_report", status: "open", detail: {}, createdAt: Timestamp.now(),
  });

  // Server-only records of the round.
  batch.set(db.collection("iapTestPurchaseDesignations").doc(GONE), { role: "developer", active: true });
  batch.set(db.collection("iapTestPurchaseDesignations").doc(OTHER), { role: "developer", active: true });
  const ticket = (uid: string, purpose: string) => ({
    schemaVersion: 1, identityId: `k1_${"a".repeat(8)}${RUN}`, uid, purpose, usedAt: null,
    createdAt: Timestamp.now(), expiresAt: Timestamp.fromMillis(Date.now() + 30 * 60 * 1000),
  });
  for (const purpose of ["consent_read", "consent_change", "account_withdrawal", "appeal_result", "privacy_inquiry"]) {
    batch.set(db.collection("safetyRightsTickets").doc(fresh(`t_${purpose}`)), ticket(GONE, purpose));
  }
  batch.set(db.collection("safetyRightsTickets").doc(`keep_${RUN}`), ticket(OTHER, "consent_read"));
  batch.set(db.collection("safetyAppealTickets").doc(`appeal_${RUN}`), ticket(GONE, "appeal"));

  // Ledgers and other people's accounts: must not move.
  batch.set(db.collection("heartTransactions").doc(`ht_${GONE}`), { uid: GONE, amount: -10, type: "meeting_apply" });
  batch.set(db.collection("iapTransactions").doc(`iap_${GONE}`), { uid: GONE, productId: "hearts_10" });
  batch.set(db.collection("iapTestTransactions").doc(`iapt_${GONE}`), { uid: GONE, status: "granted" });
  batch.set(db.collection("iapPurchaseHolds").doc(`hold_${GONE}`), { uid: GONE, status: "held" });
  batch.set(db.collection("testHeartTransactions").doc(`tht_${GONE}`), { uid: GONE, amount: 5 });
  batch.set(db.collection("users").doc(A2), { status: "active", isActive: true, heartBalance: 30 });
  batch.set(db.collection("users").doc(B1), { status: "active", isActive: true, heartBalance: 12 });
  await batch.commit();
}

async function rightsTickets(uid: string | null) {
  const snap = await db.collection("safetyRightsTickets").where("identityId", "==", `k1_${"a".repeat(8)}${RUN}`).get();
  return snap.docs
    .filter((doc) => doc.get("uid") === uid)
    .map((doc) => String(doc.get("purpose")))
    .sort();
}

test("season 3:3: profile copy scrubbed, the account's own evidence destroyed, its report kept without the reporter; the other five untouched", async () => {
  await seed();
  const before = (await matches.doc(M1).get()).data() ?? {};
  const untouched = [
    matches.doc(M1).collection("noShowInputs").doc("st_b1"),
    matches.doc(M1).collection("noShowReports").doc("ns_other"),
    matches.doc(M1).collection("noShowInputs").doc("rp_other"),
    ...LEDGER_REFS(),
  ];
  const untouchedBefore = await dump(untouched);

  const counts = await purgeResidualRecordsForDeletedUser(db, GONE);
  assert.equal(counts.complete, true);
  assert.equal(counts.seasonMeetings, 3);

  const after = (await matches.doc(M1).get()).data() ?? {};
  // The membership contract is not rewritten (the room keeps the same six ids).
  for (const field of ["leftMemberUids", "rightMemberUids", "participantUids", "chatRoomId", "seasonPhase", "status", "noShowReportCount"]) {
    assert.deepEqual(after[field], before[field], field);
  }
  assert.equal("acceptedByUserId" in after, false);
  // The other side's snapshot and the two team mates are byte-identical.
  assert.deepEqual(after.rightTeamSnapshot, before.rightTeamSnapshot);
  const left = after.leftTeamSnapshot as { groupId: string; memberCount: number; membersSnapshot: Record<string, unknown>[] };
  const leftBefore = before.leftTeamSnapshot as typeof left;
  assert.deepEqual([left.groupId, left.memberCount], ["tl", 3]);
  assert.deepEqual(left.membersSnapshot.slice(1), leftBefore.membersSnapshot.slice(1));
  assert.deepEqual(left.membersSnapshot[0], {
    uid: GONE,
    displayName: "탈퇴한 사용자",
    photoUrl: null,
    universityId: null,
    universityName: null,
    mannerScore: null,
    isVerified: false,
    shortIntro: null,
    birthYear: null,
    major: null,
    campusLifeZones: [],
    accountDeleted: true,
  });
  // Where the uid is left in the match document: the slot, nowhere else.
  const residue = JSON.stringify({ ...after, leftMemberUids: null, participantUids: null });
  assert.equal(residue.split(GONE).length - 1, 1, "only the snapshot slot id");

  // Evidence: the stamp input about the account is gone; its report stays without the reporter.
  assert.equal((await matches.doc(M1).collection("noShowInputs").doc("st_gone").get()).exists, false);
  const kept = (await matches.doc(M1).collection("noShowReports").doc("ns_1").get()).data() ?? {};
  assert.deepEqual(
    [kept.accusedUid, kept.status, kept.reporterAccountDeleted, "reporterUid" in kept],
    [B1, "pending_review", true, false]
  );
  const keptInput = (await matches.doc(M1).collection("noShowInputs").doc("rp_1").get()).data() ?? {};
  assert.deepEqual([keptInput.subjectUid, keptInput.reportId, "reporterUid" in keptInput], [B1, "ns_1", false]);
  const subcollections = [
    ...(await matches.doc(M1).collection("noShowInputs").get()).docs,
    ...(await matches.doc(M1).collection("noShowReports").get()).docs,
  ];
  assert.ok(!JSON.stringify(subcollections.map((doc) => doc.data())).includes(GONE), "no raw id in the evidence records");

  // Nobody else's record, no ledger and no account moved.
  assert.deepEqual(await dump(untouched), untouchedBefore);
  assert.deepEqual(
    [counts.seasonProfileCopiesScrubbed, counts.seasonStampInputsDeleted, counts.seasonReporterRemoved],
    [3, 2, 1]
  );
});

test("season 3:3: an open no-show report ABOUT the account is open-case evidence and stays whole; a closed one is destroyed", async () => {
  // M2: report, its input and the stamp input of the same case are unchanged.
  const report2 = (await matches.doc(M2).collection("noShowReports").doc("ns_2").get()).data() ?? {};
  assert.deepEqual([report2.accusedUid, report2.reporterUid, report2.status], [GONE, B2, "pending_review"]);
  const input2 = (await matches.doc(M2).collection("noShowInputs").doc("rp_2").get()).data() ?? {};
  assert.deepEqual([input2.subjectUid, input2.reporterUid], [GONE, B2]);
  assert.equal((await matches.doc(M2).collection("noShowInputs").doc("st_gone").get()).get("subjectUid"), GONE);

  // M3: nothing about the account is left in the evidence records.
  assert.equal((await matches.doc(M3).collection("noShowReports").doc("ns_3").get()).exists, false);
  assert.equal((await matches.doc(M3).collection("noShowInputs").doc("rp_3").get()).exists, false);
  assert.equal((await matches.doc(M3).collection("noShowInputs").doc("st_gone").get()).exists, false);
});

test("blind meeting: reporter id removed, own stamp input cleared, protection pairs dropped, the operator queue entry moved off the uid", async () => {
  // BL1
  const x1 = (await blind.doc(BL1).collection("noShowInputs").doc("x1").get()).data() ?? {};
  assert.deepEqual([x1.seatUserId, x1.status, x1.reporterAccountDeleted, "reporterUserId" in x1], [B1, "open", true, false]);
  const other = (await blind.doc(BL1).collection("noShowInputs").doc("x_other").get()).data() ?? {};
  assert.deepEqual([other.seatUserId, other.reporterUserId], [B2, B1]);
  const seat = (await blind.doc(BL1).collection("participants").doc(GONE).get()).data() ?? {};
  assert.deepEqual(seat, { serverStatus: "confirmed" });
  assert.deepEqual((await blind.doc(BL1).collection("participants").doc(B1).get()).get("noShowInput"), { kind: "stamp_missing" });
  const flag = (await flags.doc(BL1).get()).data() ?? {};
  assert.deepEqual(flag.blockedPairs, [[B1, B2].sort().join("|")]);
  // An operator's restriction is a safety decision: not removed by this path.
  assert.deepEqual(flag.restrictedUserIds, [GONE]);

  // Operator reviews: the open one exists under an id without the uid; the resolved one is gone.
  assert.equal((await reviews.doc(`${BL1}_${GONE}_no_show_report`).get()).exists, false);
  assert.equal((await reviews.doc(`${BL3}_${GONE}_refund_reconciliation`).get()).exists, false);
  const moved = (await reviews.where("meetingId", "==", BL1).get()).docs.filter((doc) => doc.get("subjectAccountDeleted") === true);
  assert.equal(moved.length, 1);
  assert.match(moved[0].id, new RegExp(`^${BL1}_wd[0-9a-f]{24}_no_show_report$`));
  assert.deepEqual(
    [moved[0].get("kind"), moved[0].get("status"), moved[0].get("userId"), moved[0].get("detail")],
    ["no_show_report", "open", undefined, { by: "[deleted-account]", note: 3 }]
  );
  assert.ok(!JSON.stringify([moved[0].id, moved[0].data()]).includes(GONE));
  assert.equal((await reviews.doc(`${BL1}_${B1}_no_show_report`).get()).get("userId"), B1);

  // BL2: the open case about the account's seat keeps the report and the seat's stamp input.
  const x2 = (await blind.doc(BL2).collection("noShowInputs").doc("x2").get()).data() ?? {};
  assert.deepEqual([x2.seatUserId, x2.reporterUserId, x2.status], [GONE, B1, "open"]);
  assert.notEqual((await blind.doc(BL2).collection("participants").doc(GONE).get()).get("noShowInput"), undefined);

  // The account's legacy no-show records are gone; another account's stay.
  assert.equal((await db.collection("blindMeetingStats").doc(GONE).collection("noShows").get()).size, 0);
  assert.equal((await db.collection("blindMeetingStats").doc(B1).collection("noShows").get()).size, 1);

  // BL3 (seat released, found through the review): the closed report is destroyed.
  assert.equal((await blind.doc(BL3).collection("noShowInputs").doc("x3").get()).exists, false);
});

test("round records: the designation and the consent tickets go, the appeal keeps its identity binding without the uid, purchase records stay", async () => {
  assert.equal((await db.collection("iapTestPurchaseDesignations").doc(GONE).get()).exists, false);
  assert.equal((await db.collection("iapTestPurchaseDesignations").doc(OTHER).get()).exists, true);

  assert.deepEqual(await rightsTickets(GONE), ["account_withdrawal"]);
  assert.deepEqual(await rightsTickets(null), ["appeal_result", "privacy_inquiry"]);
  assert.deepEqual(await rightsTickets(OTHER), ["consent_read"]);
  const appeal = (await db.collection("safetyAppealTickets").doc(`appeal_${RUN}`).get()).data() ?? {};
  assert.deepEqual([appeal.uid, appeal.identityId, appeal.purpose], [null, `k1_${"a".repeat(8)}${RUN}`, "appeal"]);

  // Purchase records are kept exactly like the real ledger.
  for (const ref of LEDGER_REFS().slice(0, 5)) assert.equal((await ref.get()).get("uid"), GONE, ref.path);
});

test("no sanction, refund, compensation, hearts movement or notification is created; a second run changes nothing", async () => {
  for (const collection of ["safetySanctions", "reports", "moderation_alerts"]) {
    for (const field of ["uid", "userId", "targetUid", "reportedUid"]) {
      const snap = await db.collection(collection).where(field, "in", [GONE, A2, A3, B1, B2, B3]).limit(1).get();
      assert.equal(snap.size, 0, `${collection}.${field}`);
    }
  }
  const hearts = await db.collection("heartTransactions").where("uid", "in", [GONE, A2, A3, B1, B2, B3]).get();
  assert.equal(hearts.size, 1, "only the seeded ledger entry");
  for (const uid of [GONE, A2, B1]) {
    assert.equal((await db.collection("users").doc(uid).collection("notifications").limit(1).get()).size, 0);
  }
  assert.deepEqual(
    [(await db.collection("users").doc(A2).get()).get("heartBalance"), (await db.collection("users").doc(B1).get()).get("heartBalance")],
    [30, 12]
  );

  const everything = async () =>
    JSON.stringify([
      await dump([matches.doc(M1), matches.doc(M2), matches.doc(M3), flags.doc(BL1)]),
      (await db.collectionGroup("noShowInputs").get()).docs
        .filter((doc) => doc.ref.path.includes(RUN))
        .map((doc) => [doc.ref.path, doc.data()]),
      (await db.collectionGroup("noShowReports").get()).docs
        .filter((doc) => doc.ref.path.includes(RUN))
        .map((doc) => [doc.ref.path, doc.data()]),
      (await reviews.get()).docs.filter((doc) => doc.id.includes(RUN)).map((doc) => [doc.id, doc.data()]),
    ]);
  const before = await everything();
  const again = await purgeResidualRecordsForDeletedUserOrThrow(db, GONE);
  assert.deepEqual(
    { ...again, seasonMeetings: 0, blindMeetings: 0, seasonOpenCasesKept: 0, blindOpenCasesKept: 0 },
    emptyResidualRecordCounts()
  );
  assert.deepEqual([again.seasonOpenCasesKept, again.blindOpenCasesKept], [1, 1]);
  assert.equal(await everything(), before);
});

test("an account in more meetings than one page: every meeting is reached, not only the first page", async () => {
  const many = fresh("many");
  const ids = [fresh("p1"), fresh("p2"), fresh("p3"), fresh("p4"), fresh("p5")];
  const batch = db.batch();
  for (const id of ids) {
    batch.set(matches.doc(id), {
      leftMemberUids: [many, A2, A3], rightMemberUids: [B1, B2, B3], participantUids: [many, A2, A3, B1, B2, B3].sort(),
      leftTeamSnapshot: { membersSnapshot: [many, A2, A3].map(member) }, rightTeamSnapshot: { membersSnapshot: [B1, B2, B3].map(member) },
    });
    batch.set(blind.doc(id), { userIds: [many, B1], status: "completed" });
    batch.set(blind.doc(id).collection("participants").doc(many), { serverStatus: "confirmed", noShowInput: { kind: "stamp_missing" } });
  }
  await batch.commit();
  // Page size 2 over 5 meetings: three pages per query. The membership slot stays, so a
  // clean-up that re-read "the first page" on every run would never reach meetings 3-5.
  const counts = await purgeResidualRecordsForDeletedUser(db, many, { pageSize: 2 });
  assert.deepEqual(
    [counts.complete, counts.seasonMeetings, counts.seasonProfileCopiesScrubbed, counts.blindMeetings, counts.blindStampInputsCleared],
    [true, 5, 5, 5, 5]
  );
  for (const id of ids) {
    const left = (await matches.doc(id).get()).get("leftTeamSnapshot") as { membersSnapshot: Array<Record<string, unknown>> };
    assert.equal(left.membersSnapshot[0].accountDeleted, true, id);
    assert.equal((await blind.doc(id).collection("participants").doc(many).get()).get("noShowInput"), undefined, id);
  }
});

test("an exhausted time budget is reported and the executor form throws a retryable error", async () => {
  let calls = 0;
  const partial = await purgeResidualRecordsForDeletedUser(db, GONE, {
    budgetMs: 1,
    now: () => (calls++ === 0 ? 0 : 10),
  });
  assert.equal(partial.complete, false);
  assert.equal(new ResidualRecordsIncompleteError().message, "account_deletion_residual_records_incomplete");
  // A malformed uid reads nothing.
  assert.deepEqual(await purgeResidualRecordsForDeletedUser(db, "a/b"), emptyResidualRecordCounts());
});
