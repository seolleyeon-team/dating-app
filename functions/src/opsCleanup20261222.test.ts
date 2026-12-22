/**
 * Unit tests of the clean-up tools of 2026-12-22: argument and project
 * guards, list parsers and every pure decision (no emulator).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  ACCOUNT_CLEANUP_ALLOWED_OPERATIONS,
  firstDisallowedOperation,
  isBlindMeetingOver,
  isPurchaseHeartEntry,
  isReviewFixedId,
  isReviewPartitionData,
  kindMismatchReason,
  parseAccountTargetList,
} from "./opsCleanup20261222Accounts";
import { mainFollowUp, mainOrphanPhotos, mainTestAccounts } from "./opsCleanup20261222Cli";
import {
  OpsUsageError,
  assertExpectedCount,
  assertOpsRunnable,
  opsErrorCode,
  parseOpsArgs,
  parseOpsInstant,
  readOpsListFile,
} from "./opsCleanup20261222Common";
import { firstPurgeRunAtOrAfter } from "./opsCleanup20261222FollowUp";
import {
  decideOrphanPhoto,
  onboardingPhotoOwner,
  parseOrphanPhotoList,
  type OrphanPhotoFacts,
} from "./opsCleanup20261222Photos";
import { planAvatarCleanup, accountDeletionDocsFromParts, type CleanupOperation } from "./avatarCleanup";
import { DELETED_ACCOUNT_PURGE_REASON } from "./accountDeletionAvatarMediaPurge";
import { emptyMeetingDocs } from "./accountDeletionMeetingCleanup";
import { emptySocialDocs } from "./accountDeletionSocialCleanup";

const EMU = {
  FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080",
  FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099",
  FIREBASE_STORAGE_EMULATOR_HOST: "127.0.0.1:9199",
};
const ALL = ["firestore", "auth", "storage"] as const;
const usage = (fn: () => unknown, pattern: RegExp) =>
  assert.throws(fn, (error: unknown) => error instanceof OpsUsageError && pattern.test(error.message));

// ---------------------------------------------------------------------------
// Arguments and the project guard
// ---------------------------------------------------------------------------

test("arguments: dry run is the default; unknown arguments and missing values are refused", () => {
  const parsed = parseOpsArgs(["--project", "demo-x", "--targets", "f.json"], { bucket: "value", "reach-scan": "flag" });
  assert.equal(parsed.apply, false);
  assert.equal(parsed.allowProduction, false);
  assert.equal(parsed.expect, null);
  const full = parseOpsArgs(
    ["--project", "demo-x", "--targets", "f.json", "--expect", "3", "--apply", "--bucket", "b", "--reach-scan"],
    { bucket: "value", "reach-scan": "flag" },
  );
  assert.deepEqual(
    { apply: full.apply, expect: full.expect, extra: full.extra },
    { apply: true, expect: 3, extra: { bucket: "b", "reach-scan": true } },
  );
  assert.equal(parseOpsArgs(["--apply", "--dry-run"]).apply, false, "the last of --apply / --dry-run wins");
  usage(() => parseOpsArgs(["--aply"]), /unknown argument/);
  usage(() => parseOpsArgs(["--bucket", "b"]), /unknown argument/);
  usage(() => parseOpsArgs(["--project"]), /requires a value/);
  usage(() => parseOpsArgs(["--project", "--apply"]), /requires a value/);
  usage(() => parseOpsArgs(["--expect", "-1"]), /integer/);
  usage(() => parseOpsArgs(["--expect", "1.5"]), /integer/);
});

test("an unknown argument is never echoed (it could be a pasted id)", () => {
  try {
    parseOpsArgs(["--uid=secret-user-id"]);
    assert.fail("must throw");
  } catch (error) {
    assert.equal((error as Error).message.includes("secret-user-id"), false);
  }
});

test("project guard: production needs --allow-production to write and is refused on the emulators", () => {
  const prod = { projectId: "seolleyeon-final", apply: true, allowProduction: false };
  usage(() => assertOpsRunnable(prod, ALL, {}), /--allow-production/);
  assert.deepEqual(assertOpsRunnable({ ...prod, allowProduction: true }, ALL, {}), { emulated: false });
  assert.deepEqual(assertOpsRunnable({ ...prod, apply: false }, ALL, {}), { emulated: false });
  usage(() => assertOpsRunnable({ ...prod, allowProduction: true }, ALL, EMU), /demo- project/);
});

test("project guard: a demo- project runs only with every emulator host set; anything else is refused", () => {
  const demo = { projectId: "demo-data-ops", apply: true, allowProduction: false };
  assert.deepEqual(assertOpsRunnable(demo, ALL, EMU), { emulated: true });
  usage(() => assertOpsRunnable(demo, ALL, {}), /only on the emulators/);
  usage(() => assertOpsRunnable({ ...demo, apply: false }, ALL, {}), /only on the emulators/);
  usage(() => assertOpsRunnable({ ...demo, projectId: "seolleyeon-staging" }, ALL, EMU), /production project or a demo-/);
  usage(() => assertOpsRunnable({ ...demo, projectId: "" }, ALL, EMU), /--project is required/);
  // --allow-production never opens another real project.
  usage(
    () => assertOpsRunnable({ projectId: "some-other-project", apply: true, allowProduction: true }, ALL, {}),
    /production project or a demo-/,
  );
});

test("project guard: a half-emulated process is refused in both directions and in dry run", () => {
  for (const missing of Object.keys(EMU) as Array<keyof typeof EMU>) {
    const env = { ...EMU, [missing]: "" };
    for (const projectId of ["demo-data-ops", "seolleyeon-final"]) {
      for (const apply of [false, true]) {
        usage(
          () => assertOpsRunnable({ projectId, apply, allowProduction: true }, ALL, env),
          /half-emulated/,
        );
      }
    }
  }
  // Only the services the tool uses count.
  assert.deepEqual(
    assertOpsRunnable(
      { projectId: "demo-data-ops", apply: false, allowProduction: false },
      ["firestore"],
      { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" },
    ),
    { emulated: true },
  );
});

test("--expect: required for a write and must equal the number of listed entries", () => {
  usage(() => assertExpectedCount({ apply: true, expect: null }, 3), /requires --expect/);
  usage(() => assertExpectedCount({ apply: true, expect: 2 }, 3), /does not match/);
  usage(() => assertExpectedCount({ apply: false, expect: 4 }, 3), /does not match/);
  assertExpectedCount({ apply: true, expect: 3 }, 3);
  assertExpectedCount({ apply: false, expect: null }, 3);
});

test("instants need an explicit offset", () => {
  assert.equal(parseOpsInstant("2026-12-22T17:00:00+09:00"), Date.parse("2026-12-22T08:00:00Z"));
  assert.equal(parseOpsInstant("2026-12-22T08:00:00.000Z"), Date.parse("2026-12-22T08:00:00Z"));
  for (const bad of ["2026-12-22", "2026-12-22T17:00:00", "yesterday", "", 5, null]) {
    assert.equal(parseOpsInstant(bad), null, String(bad));
  }
});

test("error codes never carry the message of the error", () => {
  const leaky = Object.assign(new Error("users/real-uid-123 not found for a@yonsei.ac.kr"), { code: 5 });
  assert.equal(opsErrorCode(leaky), "code_5");
  assert.equal(opsErrorCode(Object.assign(new Error("x"), { code: "auth/user-not-found" })), "auth/user-not-found");
  assert.equal(opsErrorCode(Object.assign(new Error("x"), { code: "users/real uid with spaces" })), "Error");
  assert.equal(opsErrorCode(new TypeError("users/real-uid-123")), "TypeError");
  assert.equal(opsErrorCode("users/real-uid-123"), "error");
  assert.equal(opsErrorCode(new OpsUsageError("m")), "usage");
});

test("list file: BOM accepted; unreadable or invalid files are reported without their content", () => {
  const dir = mkdtempSync(join(tmpdir(), "ops-cleanup-unit-"));
  try {
    const good = join(dir, "good.json");
    writeFileSync(good, "\uFEFF" + JSON.stringify({ targets: [] }), "utf8");
    assert.deepEqual(readOpsListFile(good), { targets: [] });
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{ secret-user-id", "utf8");
    try {
      readOpsListFile(bad);
      assert.fail("must throw");
    } catch (error) {
      assert.ok(error instanceof OpsUsageError);
      assert.equal(error.message.includes("secret-user-id"), false);
    }
    usage(() => readOpsListFile(join(dir, "missing.json")), /cannot be read/);
    usage(() => readOpsListFile(""), /--targets/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// D1 — list and pure predicates
// ---------------------------------------------------------------------------

test("account list: the lead's shape is accepted as it is; extra keys are ignored", () => {
  const list = parseAccountTargetList({
    decidedAt: "2026-12-22",
    targets: [
      { uid: "a1", kind: "auth_only", group: "staging_test_domain" },
      { uid: "fixture_user_2", kind: "doc_only_fixture", group: "fixture_document" },
      { uid: "c3", kind: "account", confirmedBinding: true },
    ],
    protect: [{ uid: "p1", why: "review_partition" }, "p2"],
  });
  assert.deepEqual(list.targets, [
    { uid: "a1", kind: "auth_only", confirmedBinding: false },
    { uid: "fixture_user_2", kind: "doc_only_fixture", confirmedBinding: false },
    { uid: "c3", kind: "account", confirmedBinding: true },
  ]);
  assert.deepEqual([...list.protect].sort(), ["p1", "p2"]);
  assert.equal(list.inventoryAtMs, null);
  assert.equal(
    parseAccountTargetList({ targets: [], inventoryAt: "2026-12-22T17:00:00+09:00" }).inventoryAtMs,
    Date.parse("2026-12-22T08:00:00Z"),
  );
});

test("account list: a malformed entry stops the run and the message names the position, not the value", () => {
  const cases: Array<[unknown, RegExp]> = [
    [[], /JSON object/],
    [{}, /`targets` array/],
    [{ targets: ["a1"] }, /targets\[0\] is not an object/],
    [{ targets: [{ uid: "a/b", kind: "auth_only" }] }, /targets\[0\]\.uid/],
    [{ targets: [{ uid: "", kind: "auth_only" }] }, /targets\[0\]\.uid/],
    [{ targets: [{ uid: "a1", kind: "auth_only" }, { uid: "a1", kind: "auth_only" }] }, /targets\[1\]\.uid is listed twice/],
    [{ targets: [{ uid: "a1", kind: "user" }] }, /targets\[0\]\.kind/],
    [{ targets: [{ uid: "a1" }] }, /targets\[0\]\.kind/],
    [{ targets: [{ uid: "a1", kind: "account", confirmedBinding: "yes" }] }, /confirmedBinding/],
    [{ targets: [], protect: "p1" }, /`protect` must be an array/],
    [{ targets: [], protect: [{ id: "p1" }] }, /protect\[0\]/],
    [{ targets: [], inventoryAt: "2026-12-22" }, /inventoryAt/],
  ];
  for (const [raw, pattern] of cases) usage(() => parseAccountTargetList(raw), pattern);
  try {
    parseAccountTargetList({ targets: [{ uid: "secret/user", kind: "auth_only" }] });
    assert.fail("must throw");
  } catch (error) {
    assert.equal((error as Error).message.includes("secret"), false);
  }
});

test("kind check: a shape that differs from the list is a skip; a missing record counts only after this tool started", () => {
  const check = (kind: "auth_only" | "doc_only_fixture" | "account", authExists: boolean, userDocExists: boolean, started: boolean) =>
    kindMismatchReason({ kind, authExists, userDocExists, started });
  // auth_only
  assert.equal(check("auth_only", true, false, false), null);
  assert.equal(check("auth_only", true, true, false), "KIND_MISMATCH_USER_DOC_PRESENT");
  assert.equal(check("auth_only", false, true, true), "KIND_MISMATCH_USER_DOC_PRESENT");
  assert.equal(check("auth_only", false, false, false), "KIND_MISMATCH_AUTH_RECORD_MISSING");
  assert.equal(check("auth_only", false, false, true), null, "resumed after the Auth record was deleted");
  // doc_only_fixture
  assert.equal(check("doc_only_fixture", false, true, false), null);
  assert.equal(check("doc_only_fixture", true, true, false), "KIND_MISMATCH_AUTH_RECORD_PRESENT");
  assert.equal(check("doc_only_fixture", true, false, true), "KIND_MISMATCH_AUTH_RECORD_PRESENT");
  assert.equal(check("doc_only_fixture", false, false, false), "KIND_MISMATCH_USER_DOC_MISSING");
  assert.equal(check("doc_only_fixture", false, false, true), null);
  // account
  assert.equal(check("account", true, true, false), null);
  assert.equal(check("account", false, true, false), "KIND_MISMATCH_AUTH_RECORD_MISSING");
  assert.equal(check("account", true, false, false), "KIND_MISMATCH_USER_DOC_MISSING");
  assert.equal(check("account", true, false, true), null);
  assert.equal(check("account", false, false, true), null);
});

test("review identities and partition: every written shape is protected; an ordinary document is not", () => {
  for (const uid of ["play-reviewer-v1", "play-fixture-a-02", "play-fixture-b-06", "play-fixture-z-99", "play-reviewer-v2"]) {
    assert.equal(isReviewFixedId(uid), true, uid);
  }
  for (const uid of ["fake_user_1", "playfixture", "staging-user-a", "x-play-fixture-a-02"]) {
    assert.equal(isReviewFixedId(uid), false, uid);
  }
  for (const data of [
    { accountType: "google_play_review", dataPartition: "play_review", reviewAccess: true, reviewProfileReady: true },
    { accountType: "google_play_fixture", dataPartition: "play_review", reviewFixtureEnabled: true },
    { dataPartition: "play_review" },
    { dataPartition: "something_else" },
    { accountType: "google_play_review" },
    { accountType: "google_play_fixture" },
    { reviewAccess: true },
    { reviewFixtureEnabled: true },
    { reviewFixture: true },
  ]) {
    assert.equal(isReviewPartitionData(data), true, JSON.stringify(data));
  }
  for (const data of [null, undefined, {}, { dataPartition: "production" }, { accountType: "operations" }, { reviewAccess: false }]) {
    assert.equal(isReviewPartitionData(data), false, JSON.stringify(data));
  }
});

test("meeting state: only a settled status is over; unknown or missing counts as running", () => {
  for (const serverStatus of ["completed", "followup_open", "read_only", "archived", "cancelled"]) {
    assert.equal(isBlindMeetingOver({ serverStatus }), true, serverStatus);
  }
  for (const status of ["completed", "followupOpen", "readOnly", "archived", "cancelled"]) {
    assert.equal(isBlindMeetingOver({ status }), true, status);
  }
  for (const raw of [
    undefined,
    {},
    { serverStatus: "chat_open" },
    { serverStatus: "awaiting_acceptance" },
    { status: "awaitingAcceptance" },
    { status: "chatOpen" },
    // serverStatus is the authority when both are present.
    { serverStatus: "chat_open", status: "completed" },
    { serverStatus: 5 },
  ]) {
    assert.equal(isBlindMeetingOver(raw as Record<string, unknown> | undefined), false, JSON.stringify(raw));
  }
});

test("hearts ledger: a purchase or store-refund entry is recognised; a spend or a free grant is not", () => {
  for (const entry of [
    { transactionKey: "apple:1000000123" },
    { feature: "iap_refund_recovery", type: "store_refund" },
    { type: "store_refund_reversed" },
    { feature: "heart_purchase" },
    { type: "IAP" },
    { source: "in_app_purchase" },
  ]) {
    assert.equal(isPurchaseHeartEntry(entry), true, JSON.stringify(entry));
  }
  for (const entry of [
    undefined,
    {},
    { feature: "direct_chat_unlock", type: "spend", amount: -30 },
    { feature: "blind_meeting_application", type: "spend" },
    { feature: "signup_bonus", type: "grant" },
    { feature: "meeting_cancel_refund", type: "refund" },
    { transactionKey: "  " },
  ]) {
    assert.equal(isPurchaseHeartEntry(entry), false, JSON.stringify(entry));
  }
});

test("pipeline allow-list: seat release, party dissolution, team removal and unknown kinds are never run", () => {
  const op = (kind: string, extra: Record<string, unknown> = {}) => ({ kind, ...extra }) as unknown as CleanupOperation;
  assert.equal(firstDisallowedOperation([op("markPending"), op("deleteAuthUser"), op("markCompleted")]), null);
  assert.equal(firstDisallowedOperation([op("closeBlindMeetingApplication")]), null);
  assert.equal(firstDisallowedOperation([op("closeBlindMeetingApplication", { seatMeetingIds: [] })]), null);
  assert.equal(
    firstDisallowedOperation([op("markPending"), op("closeBlindMeetingApplication", { seatMeetingIds: ["m1"] })]),
    "closeBlindMeetingApplication(seat)",
  );
  for (const kind of [
    "scrubBlindMeetingPartyMember",
    "deleteBlindMeetingPartyMembership",
    "removeEventTeamMember",
    "someOperationAddedLater",
  ]) {
    assert.equal(firstDisallowedOperation([op("markPending"), op(kind)]), kind, kind);
    assert.equal(ACCOUNT_CLEANUP_ALLOWED_OPERATIONS.has(kind), false, kind);
  }
});

test("pipeline allow-list covers every operation the plan of an account without meetings or teams contains", () => {
  // The real planner, with every list of the deletion documents populated
  // except the three the tool refuses: a kind that is planned here but is
  // missing from the allow-list would make every target a skip.
  const social = emptySocialDocs();
  for (const key of Object.keys(social) as Array<keyof typeof social>) {
    if (key === "eventTeamSetupIds") continue;
    const value = social[key] as unknown;
    if (!Array.isArray(value)) continue;
    (social as Record<string, unknown>)[key] =
      key === "bambooComments" ? [{ postId: "p1", commentId: "c1" }] : ["x1"];
  }
  const meeting = { ...emptyMeetingDocs(), hasDna: true, hasDnaDraft: true, hasApplication: true, hasStats: true, publicProfileMeetingIds: ["m1"] };
  const plan = planAvatarCleanup({
    uid: "u1",
    requestId: "r1",
    reason: DELETED_ACCOUNT_PURGE_REASON,
    docs: {
      userData: {},
      privateMediaData: {},
      candidateDocs: [{ id: "c1", data: {} }],
      jobDocs: [{ id: "j1", data: { status: "queued" } }],
      existingRequest: null,
      accountDeletionDocs: accountDeletionDocsFromParts({
        phoneHash: "h1",
        verifiedPhoneHash: "h2",
        deviceTokenIds: ["t1"],
        notificationIds: ["n1"],
        bambooHiddenContentIds: ["b1"],
        contactBlockedHashIds: ["k1"],
        blockTargetIds: ["o1"],
        reverseBlockViewerUids: ["o1"],
        recommendationExclusionTargetIds: ["o2"],
        reverseRecommendationExclusionViewerUids: ["o2"],
        kakaoFriendPairIds: ["pair1"],
        studentEmailBindingIds: ["e1"],
        kakaoIdentityHashIds: ["i1"],
        social,
        meeting,
      }),
    },
  });
  const kinds = [...new Set(plan.operations.map((operation) => operation.kind))];
  assert.ok(kinds.length >= 40, `expected the full plan, saw ${kinds.length} kinds`);
  assert.deepEqual(
    kinds.filter((kind) => !ACCOUNT_CLEANUP_ALLOWED_OPERATIONS.has(kind)),
    [],
  );
  assert.equal(firstDisallowedOperation(plan.operations), null);
  // And the refused part of the plan is really refused.
  const withTeam = planAvatarCleanup({
    uid: "u1",
    requestId: "r1",
    reason: DELETED_ACCOUNT_PURGE_REASON,
    docs: {
      userData: {},
      privateMediaData: {},
      candidateDocs: [],
      jobDocs: [],
      existingRequest: null,
      accountDeletionDocs: accountDeletionDocsFromParts({
        social: { ...emptySocialDocs(), eventTeamSetupIds: ["team1"] },
        meeting: { ...emptyMeetingDocs(), partyIds: ["party1"], hasPartyMembership: true },
      }),
    },
  });
  assert.equal(firstDisallowedOperation(withTeam.operations), "removeEventTeamMember");
});

// ---------------------------------------------------------------------------
// D2 — list and decision
// ---------------------------------------------------------------------------

test("photo list: `objects`, the lead's `orphanPhotos` and a bare array are accepted; generations are kept as text", () => {
  const entry = { name: "users/u1/onboarding/photos/1_0_a.jpg", generation: "1756800000000001", created: "x", size: "5" };
  for (const raw of [{ objects: [entry] }, { orphanPhotos: [entry], other: 1 }, [entry]]) {
    assert.deepEqual(parseOrphanPhotoList(raw).objects, [{ name: entry.name, generation: "1756800000000001" }]);
  }
  assert.deepEqual(parseOrphanPhotoList({ objects: [{ name: "n", generation: 17 }] }).objects, [{ name: "n", generation: "17" }]);
  assert.deepEqual([...parseOrphanPhotoList({ objects: [], protect: ["p1", { uid: "p2" }] }).protect].sort(), ["p1", "p2"]);
  const cases: Array<[unknown, RegExp]> = [
    ["x", /JSON object or array/],
    [{}, /exactly one of/],
    [{ objects: [], orphanPhotos: [] }, /exactly one of/],
    [{ objects: "x" }, /must be an array/],
    [{ objects: ["x"] }, /objects\[0\] is not an object/],
    [{ objects: [{ generation: "1" }] }, /objects\[0\]\.name/],
    [{ objects: [{ name: "n" }] }, /objects\[0\]\.generation/],
    [{ objects: [{ name: "n", generation: "0" }] }, /generation/],
    [{ objects: [{ name: "n", generation: "12a" }] }, /generation/],
    [{ objects: [{ name: "n", generation: 1.5 }] }, /generation/],
    [{ objects: [{ name: "n", generation: "1" }, { name: "n", generation: "2" }] }, /objects\[1\]\.name is listed twice/],
    [{ objects: [], protect: [{}] }, /protect\[0\]/],
  ];
  for (const [raw, pattern] of cases) usage(() => parseOrphanPhotoList(raw), pattern);
});

test("photo name: only users/{uid}/onboarding/photos/{file} has an owner", () => {
  assert.equal(onboardingPhotoOwner("users/u-1_A/onboarding/photos/1_0_a.jpg"), "u-1_A");
  for (const name of [
    "users/u1/onboarding/photos/",
    "users/u1/onboarding/photos/a/b.jpg",
    "users/u1/onboarding/photo/a.jpg",
    "users/u1/source/a.jpg",
    "users/u1/avatar/a.jpg",
    "users//onboarding/photos/a.jpg",
    "users/u 1/onboarding/photos/a.jpg",
    "users/../onboarding/photos/a.jpg",
    "users/u1/onboarding/photos/..",
    "Users/u1/onboarding/photos/a.jpg",
    "x/users/u1/onboarding/photos/a.jpg",
    "",
  ]) {
    assert.equal(onboardingPhotoOwner(name), null, name);
  }
});

test("photo decision: every precondition is a skip with its own reason; only an unchanged orphan is deleted", () => {
  const now = Date.parse("2026-12-23T00:00:00Z");
  const base: OrphanPhotoFacts = {
    listedGeneration: "1756800000000001",
    ownerUid: "u1",
    ownerProtected: false,
    ownerAuthExists: false,
    ownerUserDocExists: false,
    object: { generation: "1756800000000001", temporaryHold: false, eventBasedHold: false, retentionExpiresAtMs: null },
    nowMs: now,
  };
  const object = base.object as NonNullable<OrphanPhotoFacts["object"]>;
  assert.deepEqual(decideOrphanPhoto(base), { action: "delete" });
  assert.deepEqual(decideOrphanPhoto({ ...base, object: null }), { action: "gone" });
  assert.deepEqual(
    decideOrphanPhoto({ ...base, object: { ...object, retentionExpiresAtMs: now - 1 } }),
    { action: "delete" },
    "an expired retention does not hold the object",
  );
  const skips: Array<[Partial<OrphanPhotoFacts>, string]> = [
    [{ ownerUid: null }, "NAME_NOT_ONBOARDING_PHOTO"],
    [{ ownerProtected: true }, "LIST_PROTECTED"],
    [{ ownerUid: "play-fixture-a-02" }, "REVIEW_FIXED_ID"],
    [{ ownerAuthExists: true }, "OWNER_AUTH_RECORD_EXISTS"],
    [{ ownerUserDocExists: true }, "OWNER_USER_DOC_EXISTS"],
    [{ object: { ...object, temporaryHold: true } }, "OBJECT_HOLD"],
    [{ object: { ...object, eventBasedHold: true } }, "OBJECT_HOLD"],
    [{ object: { ...object, retentionExpiresAtMs: now + 1 } }, "OBJECT_RETENTION_NOT_EXPIRED"],
    [{ object: { ...object, generation: "" } }, "GENERATION_UNAVAILABLE"],
    [{ object: { ...object, generation: "1756800000000002" } }, "GENERATION_CHANGED"],
    // Text comparison: no rounding of a 16-digit generation.
    [{ listedGeneration: "9007199254740993", object: { ...object, generation: "9007199254740992" } }, "GENERATION_CHANGED"],
  ];
  for (const [patch, reason] of skips) {
    assert.deepEqual(decideOrphanPhoto({ ...base, ...patch }), { action: "skip", reason }, reason);
  }
  // An owner that exists is a skip even when the object is already gone or held.
  assert.deepEqual(
    decideOrphanPhoto({ ...base, ownerAuthExists: true, object: null }),
    { action: "skip", reason: "OWNER_AUTH_RECORD_EXISTS" },
  );
});

// ---------------------------------------------------------------------------
// D3 and the command lines
// ---------------------------------------------------------------------------

test("first purge run: 04:30 Asia/Seoul on the same day when not yet passed, else the next day", () => {
  const at = (iso: string) => new Date(firstPurgeRunAtOrAfter(Date.parse(iso))).toISOString();
  // purgeAfter 2027-01-11T21:29Z = 2027-01-12 06:29 KST -> the run of 2027-01-13 04:30 KST.
  assert.equal(at("2027-01-11T21:29:00Z"), "2027-01-12T19:30:00.000Z");
  // 2027-01-12 03:00 KST -> the run of the same day.
  assert.equal(at("2027-01-11T18:00:00Z"), "2027-01-11T19:30:00.000Z");
  // Exactly at the run.
  assert.equal(at("2027-01-11T19:30:00Z"), "2027-01-11T19:30:00.000Z");
  assert.equal(at("2027-01-11T19:30:00.001Z"), "2027-01-12T19:30:00.000Z");
});

test("command lines: refused before any client is created when the project, the hosts or the options are wrong", async () => {
  const rejects = async (run: () => Promise<unknown>, pattern: RegExp) =>
    assert.rejects(run, (error: unknown) => error instanceof OpsUsageError && pattern.test(error.message));
  const half = { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" };
  await rejects(() => mainTestAccounts(["--project", "demo-x", "--targets", "t.json", "--bucket", "b-1"], half), /half-emulated/);
  await rejects(() => mainOrphanPhotos(["--project", "demo-x", "--targets", "t.json", "--bucket", "b-1"], half), /half-emulated/);
  await rejects(() => mainTestAccounts(["--project", "demo-x", "--targets", "t.json", "--bucket", "b-1"], {}), /only on the emulators/);
  await rejects(
    () => mainTestAccounts(["--project", "seolleyeon-final", "--targets", "t.json", "--bucket", "b-1", "--apply", "--expect", "1"], {}),
    /--allow-production/,
  );
  await rejects(() => mainTestAccounts(["--project", "demo-x", "--targets", "t.json"], EMU), /--bucket/);
  await rejects(
    () => mainTestAccounts(["--project", "demo-x", "--bucket", "b-1", "--targets", "t.json", "--inventory-at", "2026-12-22"], EMU),
    /--inventory-at/,
  );
  await rejects(() => mainOrphanPhotos(["--project", "demo-x", "--bucket", "b-1"], EMU), /--targets/);
  await rejects(() => mainFollowUp(["--project", "demo-x", "--apply"], half), /read-only/);
  await rejects(() => mainFollowUp(["--project", "demo-x", "--targets", "t.json"], half), /read-only/);
  await rejects(() => mainFollowUp(["--project", "seolleyeon-final"], half), /demo- project/);
  assert.equal(await mainTestAccounts(["--help"], {}), null);
  assert.equal(await mainOrphanPhotos(["-h"], {}), null);
  assert.equal(await mainFollowUp(["--help"], {}), null);
});
