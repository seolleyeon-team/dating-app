/**
 * FND-MEETB-1 / FND-MEETA-1 / T6 — the pure parts of the residual-record
 * clean-up, and source pins for what the module must never do. No Firestore.
 * The behaviour is in accountDeletionResidualRecords.emulator-test.ts.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  emptyResidualRecordCounts,
  ResidualRecordsIncompleteError,
  scrubTeamSnapshotMember,
  withoutUidValues,
} from "./accountDeletionResidualRecords";

const source = readFileSync(join(__dirname, "..", "src", "accountDeletionResidualRecords.ts"), "utf8");
/** The module without its comments. */
const code = source
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .split("\n")
  .filter((line) => !/^\s*\/\//.test(line))
  .join("\n");

const member = (uid: string) => ({
  uid, displayName: `n-${uid}`, photoUrl: "https://example.invalid/p.jpg", universityId: "u", universityName: "U",
  mannerScore: 4, isVerified: true, shortIntro: "hi", birthYear: 2002, major: "m", campusLifeZones: ["z"],
  somethingNew: "a field a later version adds",
});

test("scrubTeamSnapshotMember: only the account's entry changes; every profile field — known or new — is dropped; idempotent", () => {
  const snapshot = { groupId: "g", memberCount: 3, membersSnapshot: [member("a"), member("gone"), member("c")] };
  const scrubbed = scrubTeamSnapshotMember(snapshot, "gone");
  assert.ok(scrubbed);
  const members = scrubbed.membersSnapshot as Array<Record<string, unknown>>;
  assert.deepEqual(members[0], member("a"));
  assert.deepEqual(members[2], member("c"));
  assert.deepEqual(members[1], {
    uid: "gone", displayName: "탈퇴한 사용자", photoUrl: null, universityId: null, universityName: null, mannerScore: null,
    isVerified: false, shortIntro: null, birthYear: null, major: null, campusLifeZones: [], accountDeleted: true,
  });
  assert.equal("somethingNew" in members[1], false, "an entry is rebuilt, not patched: an unknown field cannot survive");
  assert.deepEqual([scrubbed.groupId, scrubbed.memberCount], ["g", 3]);
  // The input is not mutated, and a second pass has nothing to do.
  assert.deepEqual(snapshot.membersSnapshot[1], member("gone"));
  assert.equal(scrubTeamSnapshotMember(scrubbed, "gone"), null);
  // Not a member / not a snapshot: no change.
  assert.equal(scrubTeamSnapshotMember(snapshot, "nobody"), null);
  for (const bad of [null, undefined, "x", [], {}, { membersSnapshot: "x" }]) {
    assert.equal(scrubTeamSnapshotMember(bad, "gone"), null);
  }
});

test("withoutUidValues: the id is replaced wherever it is a whole value or a key; other values are untouched", () => {
  const detail = { by: "gone", pair: ["gone", "other"], nested: { gone: 1, note: "gone went", n: 3, ok: true, none: null } };
  assert.deepEqual(withoutUidValues(detail, "gone"), {
    by: "[deleted-account]",
    pair: ["[deleted-account]", "other"],
    nested: { "[deleted-account]": 1, note: "gone went", n: 3, ok: true, none: null },
  });
  assert.equal(withoutUidValues("other", "gone"), "other");
  assert.equal(withoutUidValues(7, "gone"), 7);
});

test("counts start at zero and complete; the incomplete error has a fixed, id-free message", () => {
  const counts = emptyResidualRecordCounts();
  const { complete, ...numbers } = counts;
  assert.equal(complete, true);
  assert.ok(Object.values(numbers).every((value) => value === 0));
  const error = new ResidualRecordsIncompleteError();
  assert.deepEqual([error.name, error.message], ["ResidualRecordsIncompleteError", "account_deletion_residual_records_incomplete"]);
});

test("source pin: the module never logs, never notifies, and never moves hearts, a sanction, a refund or a compensation", () => {
  assert.doesNotMatch(code, /logger|console\./);
  assert.doesNotMatch(code, /sendPush|notif|dispatch/i);
  assert.doesNotMatch(code, /heart|refund|compensat|deposit|balance|FieldValue\.increment/i);
  assert.doesNotMatch(code, /sanction|restriction|restrictedUserIds|penalt|suspend|ban\b/i);
  // It never touches an account document, a chat room, a purchase record or the membership of a meeting.
  assert.doesNotMatch(code, /collection\("(users|chat_rooms|userPrivate\w*|iapTransactions|iapTestTransactions|iapPurchaseHolds|testHeartTransactions)"\)/);
  assert.doesNotMatch(code, /(leftMemberUids|rightMemberUids|participantUids|userIds)["']?\s*:/, "membership arrays are read (queried), never written");
  assert.doesNotMatch(code, /arrayRemove|arrayUnion/);
});

test("source pin: the collections the module names are exactly the ones its header documents", () => {
  const constants = [...code.matchAll(/^const [A-Z_]+ = "([A-Za-z_]+)";$/gm)].map((match) => match[1]).sort();
  assert.deepEqual(constants, [
    "account_withdrawal",
    "blindMeetingOpsReviews",
    "blindMeetingSafetyFlags",
    "blindMeetingStats",
    "blindMeetings",
    "eventThreeVsThreeMatches",
    "iapTestPurchaseDesignations",
    "noShowInputs",
    "noShowInputs",
    "noShowReports",
    "noShows",
    "participants",
    "safetyAppealTickets",
    "safetyRightsTickets",
  ]);
  // No literal collection name outside those constants.
  assert.deepEqual(code.match(/\.collection\("[^"]+"\)/g) ?? [], []);
  // No query inside a transaction: every `.where(` / `.limit(` belongs to a plain read.
  for (const block of code.split("runTransaction(").slice(1)) {
    const body = block.slice(0, block.indexOf("\n  });"));
    assert.doesNotMatch(body, /\.where\(|\.limit\(|\.collection\(/);
  }
  // The names agree with the modules that own the collections.
  for (const [file, pattern] of [
    ["seasonMeetingAuthority.ts", /SEASON_NO_SHOW_INPUTS = "noShowInputs"/],
    ["seasonMeetingAuthority.ts", /SEASON_NO_SHOW_REPORTS = "noShowReports"/],
    ["blindMeeting/types.ts", /safetyFlags: "blindMeetingSafetyFlags"/],
    ["blindMeeting/types.ts", /opsReviews: "blindMeetingOpsReviews"/],
    ["blindMeeting/types.ts", /stats: "blindMeetingStats"/],
    ["iapTestPurchase.ts", /"iapTestPurchaseDesignations"/],
    ["safety/appeals.ts", /"safetyRightsTickets"/],
    ["safety/appeals.ts", /"safetyAppealTickets"/],
  ] as const) {
    assert.match(readFileSync(join(__dirname, "..", "src", file), "utf8"), pattern, file);
  }
});

test("wiring pin: the executor calls the module once, next to the dispatch-log step (skipped until the lead adds the call)", { skip: !/purgeResidualRecordsForDeletedUserOrThrow/.test(readFileSync(join(__dirname, "..", "src", "avatarCleanup.ts"), "utf8")) && "not wired yet: the call in avatarCleanup.ts is the lead's (see FINAL_REPORT)" }, () => {
  const executor = readFileSync(join(__dirname, "..", "src", "avatarCleanup.ts"), "utf8");
  assert.equal((executor.match(/await purgeResidualRecordsForDeletedUserOrThrow\(firestore, uid\);/g) ?? []).length, 1);
  const at = executor.indexOf("await purgeResidualRecordsForDeletedUserOrThrow(firestore, uid);");
  const dispatch = executor.indexOf("neutraliseNotificationDispatchLogOrThrow(firestore, uid)");
  assert.ok(dispatch > 0 && Math.abs(at - dispatch) < 1500, "in the same executor case as the dispatch-log neutralisation");
});
