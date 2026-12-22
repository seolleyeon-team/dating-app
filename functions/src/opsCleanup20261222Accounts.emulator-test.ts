/**
 * D1 on the real engines (Firestore, Auth, Storage emulators): the three
 * target kinds, one fixture per protection predicate, an ordinary complete
 * account that shares a room with a target, rooms of every kind, a second
 * run, and a failure injected in the middle of a target.
 *
 * "Unchanged" is checked on the whole emulator: every document, Auth record
 * and object written by this file is captured before a run and compared
 * after it, write time included (a no-op write would show).
 *
 * Run (repo root, JDK 21):
 *   cd functions && npx tsc -p . --outDir .audit-lib-data
 *   firebase emulators:exec --only firestore,auth,storage --project demo-data-ops \
 *     "node --test --test-concurrency=1 functions/.audit-lib-data/opsCleanup20261222Accounts.emulator-test.js"
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { Timestamp, getFirestore, type CollectionReference } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";

if (
  !process.env.FIRESTORE_EMULATOR_HOST ||
  !process.env.FIREBASE_AUTH_EMULATOR_HOST ||
  !process.env.FIREBASE_STORAGE_EMULATOR_HOST
) {
  throw new Error("Run via `firebase emulators:exec --only firestore,auth,storage` (emulator hosts are not set).");
}
const PROJECT = process.env.GCLOUD_PROJECT ?? "demo-data-ops";
if (!PROJECT.startsWith("demo-")) throw new Error("this suite writes: it runs on a demo- project only");
const BUCKET = `${PROJECT}.appspot.com`;
const SOURCE = `${PROJECT}-source`;
const TEMP = `${PROJECT}-temp`;
const APPROVED = `${PROJECT}-approved`;
const CHAT = `${PROJECT}-chat`;
process.env.ONBOARDING_PHOTO_BUCKET = BUCKET;
process.env.SOURCE_PHOTO_BUCKET = SOURCE;
process.env.AVATAR_TEMP_BUCKET = TEMP;
process.env.APPROVED_AVATAR_BUCKET = APPROVED;
process.env.CHAT_PROFILE_PHOTO_BUCKET = CHAT;
process.env.SANCTION_IDENTITY_HMAC_KEY = "emulator-test-data-ops-key-0123456789abcdef";
initializeApp({ projectId: PROJECT, storageBucket: BUCKET });

import { createDeletedAccountAvatarPurgeDeps } from "./accountDeletionAvatarMediaPurge";
import { DELETED_USER_DISPLAY_NAME } from "./accountDeletionConstants";
import {
  accountCleanupRequestRef,
  parseAccountTargetList,
  runTestAccountCleanup,
  type AccountCleanupReport,
  type AccountTargetKind,
} from "./opsCleanup20261222Accounts";
import { mainTestAccounts } from "./opsCleanup20261222Cli";
import { OpsUsageError } from "./opsCleanup20261222Common";
import { SAFETY_RIGHTS_TICKET_COLLECTION } from "./safety/appeals";
import { studentEmailBindingId } from "./studentEmailBinding";

const db = getFirestore();
const auth = getAuth();
const RUN = `dops${Date.now().toString(36)}`;
let seq = 0;
const fresh = (prefix: string) => `${prefix}_${RUN}_${++seq}`;
const ALL_BUCKETS = [BUCKET, SOURCE, TEMP, APPROVED, CHAT];
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
/** Later than every fixture write of this file. */
const INVENTORY_AT = () => Date.now() + 60_000;

// ---------------------------------------------------------------------------
// Whole-emulator snapshot (only what this file wrote: every id carries RUN)
// ---------------------------------------------------------------------------

function canon(value: unknown): unknown {
  if (value instanceof Timestamp) return { __ts: [value.seconds, value.nanoseconds] };
  if (Array.isArray(value)) return value.map(canon);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof (record as { path?: unknown }).path === "string" && typeof (record as { firestore?: unknown }).firestore === "object") {
      return { __ref: (record as { path: string }).path };
    }
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, canon(record[key])]));
  }
  return value;
}

type World = Map<string, string>;

async function snapshotWorld(authUids: readonly string[]): Promise<World> {
  const world: World = new Map();
  const walk = async (collections: CollectionReference[]): Promise<void> => {
    for (const collection of collections) {
      for (const ref of await collection.listDocuments()) {
        const snap = await ref.get();
        if (snap.exists) {
          const body = JSON.stringify(canon(snap.data()));
          if (`${ref.path} ${body}`.includes(RUN)) {
            world.set(`doc:${ref.path}`, `${body} @${snap.updateTime?.seconds}.${snap.updateTime?.nanoseconds}`);
          }
        }
        await walk(await ref.listCollections());
      }
    }
  };
  await walk(await db.listCollections());
  for (const uid of authUids) {
    try {
      world.set(`auth:${uid}`, JSON.stringify(canon((await auth.getUser(uid)).toJSON())));
    } catch (error) {
      if ((error as { code?: string }).code !== "auth/user-not-found") throw error;
    }
  }
  for (const bucket of ALL_BUCKETS) {
    const [files] = await getStorage().bucket(bucket).getFiles({ prefix: "users/" });
    for (const file of files) {
      if (!file.name.includes(RUN)) continue;
      world.set(`obj:${bucket}/${file.name}`, `${file.metadata.generation}:${file.metadata.md5Hash}:${file.metadata.size}`);
    }
  }
  return world;
}

/** Keys that were added, removed or changed between two snapshots. */
function diffWorld(before: World, after: World): string[] {
  const changed: string[] = [];
  for (const [key, value] of before) if (after.get(key) !== value) changed.push(key);
  for (const key of after.keys()) if (!before.has(key)) changed.push(key);
  return changed.sort();
}

const mentions = (key: string, world: World, uid: string) => key.includes(uid) || (world.get(key) ?? "").includes(uid);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

async function putObject(bucket: string, path: string): Promise<void> {
  await getStorage().bucket(bucket).file(path).save(JPEG, { resumable: false, metadata: { contentType: "image/jpeg" } });
}
const objectExists = async (bucket: string, path: string) => (await getStorage().bucket(bucket).file(path).exists())[0];

async function authRecord(uid: string, options: { email?: string; claims?: Record<string, unknown> } = {}): Promise<void> {
  await auth.createUser({ uid, ...(options.email ? { email: options.email, emailVerified: true } : {}) });
  if (options.claims) await auth.setCustomUserClaims(uid, options.claims);
}

const authExists = async (uid: string) => {
  try {
    await auth.getUser(uid);
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === "auth/user-not-found") return false;
    throw error;
  }
};

const LEDGER = { paidCandidateReservations: 4, providerCalls: [{ n: 1, cost: "0.04" }, { n: 2, cost: "0.04" }] };

/** The avatar residue an Auth-only record carries in production (by shape). */
async function avatarResidue(uid: string): Promise<{ activeJob: string; paidJob: string; candidates: string[] }> {
  const activeJob = fresh("job");
  const paidJob = fresh("job");
  const candidates = [fresh("cand"), fresh("cand"), fresh("cand")];
  await putObject(SOURCE, `users/${uid}/source/p1.jpg`);
  for (const id of candidates) await putObject(TEMP, `users/${uid}/candidates/${id}.png`);
  await Promise.all([
    db.collection("userPrivateMedia").doc(uid).set({
      sourcePhotos: [{ photoId: "p1", storageBucket: SOURCE, storagePath: `users/${uid}/source/p1.jpg` }],
      photoConsent: { avatarGeneration: true, sourcePhotoRetention: true },
      currentAvatarJobId: paidJob,
    }),
    db.collection("avatarJobs").doc(activeJob).set({ uid, status: "queued", sourcePhotoIds: ["p1"], sourcePhotoRefs: [`gs://${SOURCE}/users/${uid}/source/p1.jpg`] }),
    db.collection("avatarJobs").doc(paidJob).set({ uid, status: "completed", generationCostLedger: LEDGER }),
    ...candidates.map((id) =>
      db.collection("avatarCandidates").doc(id).set({
        uid,
        jobId: paidJob,
        status: "preview_ready",
        imageRef: `gs://${TEMP}/users/${uid}/candidates/${id}.png`,
        previewUrl: "https://example.test/preview.png",
      }),
    ),
    db.collection("clipEmbeddings").doc(uid).set({ uid, dims: 3, vector: [0.1, 0.2, 0.3] }),
  ]);
  return { activeJob, paidJob, candidates };
}

async function userDoc(uid: string, extra: Record<string, unknown> = {}): Promise<void> {
  await db.collection("users").doc(uid).set({ status: "active", isActive: true, nickname: `닉_${uid.slice(0, 4)}`, ...extra });
}

async function room(id: string, participants: string[], messages: Array<[string, string]> = []): Promise<void> {
  await db.collection("chat_rooms").doc(id).set({
    type: participants.length > 2 ? "group" : "one_to_one",
    status: "active",
    participantIds: participants,
    participantInfo: Object.fromEntries(participants.map((p) => [p, { nickname: `이름_${p.slice(0, 6)}`, avatarUrl: `https://example.test/${p}.png` }])),
  });
  let n = 0;
  for (const [senderId, text] of messages) {
    n += 1;
    await db.collection("chat_rooms").doc(id).collection("messages").doc(`m${n}`).set({ senderId, text, createdAt: Timestamp.fromMillis(1_760_000_000_000 + n) });
  }
}

type Listed = { uid: string; kind: AccountTargetKind; confirmedBinding?: boolean };

async function runOn(
  targets: Listed[],
  protect: string[],
  options: Partial<Parameters<typeof runTestAccountCleanup>[2]> & { apply: boolean },
): Promise<AccountCleanupReport> {
  return runTestAccountCleanup(db, parseAccountTargetList({ targets, protect: protect.map((uid) => ({ uid, why: "test" })) }), {
    expect: targets.length,
    inventoryAtMs: INVENTORY_AT(),
    ...options,
  });
}

// ---------------------------------------------------------------------------
// The main scenario
// ---------------------------------------------------------------------------

test("three kinds are removed through the pipeline; every protected neighbour and the ordinary account stay byte-identical; a second run does nothing", async () => {
  // --- targets that must be removed --------------------------------------
  const t1 = fresh("authonly"); // Auth-only record with the full avatar residue
  const t2 = fresh("canarya");
  const t3 = fresh("canaryb");
  const t4 = fresh("fixture"); // document-only fixture
  const t5 = fresh("account"); // Auth + users document, no mailbox
  const t6 = fresh("mailacct"); // Auth + users document + verified mailbox
  const ghost = fresh("ghost"); // exists nowhere
  const mail6 = `t6.${RUN}@yonsei.ac.kr`;

  await authRecord(t1, { email: `staging-${RUN}@seolleyeon-final.local` });
  const residue1 = await avatarResidue(t1);
  await putObject(BUCKET, `users/${t1}/onboarding/photos/1_0_a.jpg`);
  await putObject(TEMP, `users/${t1}/jobs/${residue1.paidJob}/work.png`); // referenced by no document
  const retentionState = fresh("srs");
  await Promise.all([
    db.collection("avatarSourceRetentionStates").doc(retentionState).set({ uid: t1, photoId: "p1", status: "deferred" }),
    db.collection("modelRecs").doc(t1).collection("daily").doc("20261220").collection("sources").doc("rrf").set({ items: [] }),
    db.collection("modelRecs").doc(t1).collection("daily").doc("20261221").collection("sources").doc("rrf").set({ items: [] }),
    db.collection("dailyRecs").doc(t1).collection("days").doc("20261221").set({ items: [] }),
    db.collection("users").doc(t1).collection("deviceTokens").doc(`tok-${RUN}`).set({ platform: "android" }),
    db.collection("users").doc(t1).collection("consentReceipts").doc("c1").set({ kind: "photo" }), // unknown to the pipeline
  ]);

  await authRecord(t2, { email: `staging-a.${RUN}@yonsei.ac.kr` });
  await authRecord(t3, { email: `canary-b.${RUN}@yonsei.ac.kr` });
  await avatarResidue(t2);
  const roomEmpty = fresh("room23");
  const roomTalk = fresh("room23b");
  await room(roomEmpty, [t2, t3]);
  await room(roomTalk, [t2, t3], [[t2, "a"], [t3, "b"]]);
  await db.collection("chat_rooms").doc(roomTalk).collection("promises").doc("p1").set({ createdBy: t2 });

  await userDoc(t4, { gender: "F", birthYear: 2001, department: "CS", mbti: "ENFP" });
  const residue4 = await avatarResidue(t4);
  await db.collection("publicProfiles").doc(t4).set({ nickname: "fixture", department: "CS" });

  await authRecord(t5);
  await userDoc(t5);
  await db.collection("publicProfiles").doc(t5).set({ nickname: "t5" });
  await authRecord(t6, { email: mail6 });
  await userDoc(t6, { studentEmail: mail6, isStudentVerified: true });
  await db.collection("studentEmailBindings").doc(studentEmailBindingId(mail6)).set({ appUserId: t6, status: "confirmed" });

  // --- an ordinary complete account that shares rooms with a target -------
  const ordinary = fresh("ordinary");
  const mailN = `n.${RUN}@yonsei.ac.kr`;
  await authRecord(ordinary, { email: mailN });
  await userDoc(ordinary, { studentEmail: mailN, isStudentVerified: true, heartBalance: 50, campusLifeZones: ["sinchon"], friendsCount: 0 });
  await Promise.all([
    db.collection("users").doc(ordinary).collection("deviceTokens").doc(`tokn-${RUN}`).set({ platform: "ios" }),
    db.collection("users").doc(ordinary).collection("notifications").doc("n1").set({ title: "hi" }),
    db.collection("publicProfiles").doc(ordinary).set({ nickname: "엔" }),
    db.collection("studentEmailBindings").doc(studentEmailBindingId(mailN)).set({ appUserId: ordinary, status: "confirmed" }),
    db.collection("modelRecs").doc(ordinary).collection("daily").doc("20261221").collection("sources").doc("rrf").set({ items: [] }),
    db.collection("heartTransactions").doc(fresh("ht")).set({ uid: ordinary, feature: "direct_chat_unlock", amount: -30 }),
  ]);
  await avatarResidue(ordinary);
  await putObject(BUCKET, `users/${ordinary}/onboarding/photos/1_0_n.jpg`);
  const roomShared = fresh("room5n");
  await room(roomShared, [t5, ordinary], [[t5, "t5 says"], [ordinary, "n says"], [t5, "t5 again"], [ordinary, "n again"]]);
  const roomGhost = fresh("room5g");
  await room(roomGhost, [t5, ghost], [[ghost, "left long ago"]]);
  const roomGroup = fresh("roomgrp");
  await room(roomGroup, [t5, ordinary, fresh("m"), fresh("m")], [[ordinary, "group hi"]]);

  // --- one fixture per protection predicate ------------------------------
  const protectedSet: Array<{ name: string; uid: string; kind: AccountTargetKind; reasons: string[] }> = [];
  const add = (name: string, kind: AccountTargetKind, reasons: string[]) => {
    const uid = fresh(name);
    protectedSet.push({ name, uid, kind, reasons });
    return uid;
  };
  const account = async (uid: string, extra: Record<string, unknown> = {}) => {
    await authRecord(uid);
    await userDoc(uid, extra);
  };

  const pList = add("plist", "auth_only", ["LIST_PROTECTED"]);
  await authRecord(pList, { email: `kept.${RUN}@seolleyeon-final.local` });
  await avatarResidue(pList);
  await db.collection("modelRecs").doc(pList).collection("daily").doc("20261221").collection("sources").doc("rrf").set({ items: [] });

  const pReview = add("previewfx", "doc_only_fixture", ["REVIEW_PARTITION"]);
  await userDoc(pReview, { accountType: "google_play_fixture", dataPartition: "play_review", reviewFixtureEnabled: true, loginDisabled: true });
  await db.collection("publicProfiles").doc(pReview).set({ nickname: "fx", dataPartition: "play_review" });

  const pOps = add("pops", "auth_only", ["OPERATIONS_ACCOUNT"]);
  await authRecord(pOps, { claims: { operations: true } });
  await avatarResidue(pOps);

  const pClaim = add("pclaim", "auth_only", ["CUSTOM_CLAIM"]);
  await authRecord(pClaim, { claims: { betaTester: true } });
  const roomProtected = fresh("room3p");
  await room(roomProtected, [t3, pClaim], [[t3, "from the target"], [pClaim, "from the kept account"]]);

  const pDesignation = add("pdesig", "account", ["DEVELOPER_DESIGNATION"]);
  await account(pDesignation);
  await db.collection("iapTestPurchaseDesignations").doc(pDesignation).set({ uid: pDesignation, role: "developer", status: "revoked" });

  const pIap = add("piap", "account", ["REAL_PURCHASE"]);
  await account(pIap);
  await db.collection("iapTransactions").doc(fresh("iap")).set({ uid: pIap, heartAmount: 100, platform: "android" });

  const pHeart = add("pheart", "account", ["REAL_PURCHASE"]);
  await account(pHeart);
  await db.collection("heartTransactions").doc(fresh("ht")).set({ uid: pHeart, feature: "heart_purchase", amount: 100 });

  const pDebt = add("pdebt", "account", ["REAL_PURCHASE"]);
  await account(pDebt);
  await db.collection("users").doc(pDebt).collection("iapRefundDebts").doc("k1").set({ status: "open", outstandingAmount: 10 });

  const pTestPay = add("ptestpay", "account", ["TEST_PURCHASE_RECORD"]);
  await account(pTestPay);
  await db.collection("iapTestTransactions").doc(fresh("iapt")).set({ uid: pTestPay, status: "granted", wallet: "test" });

  const pReported = add("preported", "account", ["SAFETY_OPEN_REPORT"]);
  await account(pReported);
  await db.collection("reports").doc(fresh("rep")).set({ reportedId: pReported, reporterId: fresh("someone"), status: "pending" });

  const pReporter = add("preporter", "account", ["SAFETY_OPEN_REPORT"]);
  await account(pReporter);
  await db.collection("reports").doc(fresh("rep")).set({ reportedId: fresh("someone"), reporterId: pReporter, status: "reviewing" });

  const pSanction = add("psanction", "account", ["SAFETY_SANCTION_RECORD"]);
  await account(pSanction);
  await db.collection("safetySanctions").doc(fresh("sanc")).set({ subjectUid: pSanction, kind: "warning" });

  const pRestriction = add("prestrict", "account", ["SAFETY_SANCTION_RECORD"]);
  await account(pRestriction);
  await db.collection("blindMeetingRestrictions").doc(pRestriction).set({ noShowCount: 1 });

  const pIdentity = add("pidentity", "auth_only", ["SAFETY_IDENTITY_RECORD"]);
  await authRecord(pIdentity);
  await db.collection("safetyIdentities").doc(fresh("ident")).set({ priorUids: [pIdentity], currentUid: null, legalHold: true });

  const pHold = add("phold", "account", ["LEGAL_HOLD"]);
  await account(pHold, { legalHold: true });

  const pAppeal = add("pappeal", "account", ["SAFETY_APPEAL_OR_RIGHTS_TICKET"]);
  await account(pAppeal);
  await db.collection("safetyAppeals").doc(fresh("appeal")).set({ uid: pAppeal, status: "open" });

  const pMeeting = add("pmeeting", "account", ["LIVE_MEETING_MEMBER"]);
  await account(pMeeting);
  const liveMeeting = fresh("meeting");
  await db.collection("blindMeetings").doc(liveMeeting).set({ participantIds: [pMeeting, fresh("s"), fresh("s")], serverStatus: "chat_open" });
  await db.collection("blindMeetingApplications").doc(pMeeting).set({ meetingId: liveMeeting, status: "confirmed", open: false });

  const pSeat = add("pseat", "account", ["LIVE_MEETING_MEMBER", "MEETING_SEAT_CONFIRMED", "PIPELINE_OPERATION_NOT_ALLOWED"]);
  await account(pSeat);
  const legacyMeeting = fresh("meeting");
  await db.collection("blindMeetings").doc(legacyMeeting).set({ participantIds: [pSeat], status: "awaitingAcceptance" });
  await db.collection("blindMeetings").doc(legacyMeeting).collection("participants").doc(pSeat).set({ serverStatus: "confirmed" });

  const pParty = add("pparty", "account", ["FRIEND_PARTY_MEMBER", "PIPELINE_OPERATION_NOT_ALLOWED"]);
  await account(pParty);
  await db.collection("blindMeetingPartyMemberships").doc(pParty).set({ partyId: fresh("party") });

  const pTeam = add("pteam", "account", ["EVENT_TEAM_MEMBER", "PIPELINE_OPERATION_NOT_ALLOWED"]);
  await account(pTeam);
  await db.collection("eventTeamSetups").doc(fresh("team")).set({ leaderUserId: pTeam, acceptedUserIds: [pTeam], pendingInviteeIds: [], status: "forming" });

  const pBinding = add("pbinding", "auth_only", ["MAILBOX_BINDING_MISMATCH"]);
  const mailB = `bound.${RUN}@yonsei.ac.kr`;
  await authRecord(pBinding, { email: mailB });
  await db.collection("studentEmailBindings").doc(studentEmailBindingId(mailB)).set({ appUserId: pBinding, status: "confirmed" });

  // The Auth record of an address that a live account (another id) owns.
  const pSharedMail = add("pshared", "auth_only", ["MAILBOX_BOUND_TO_OTHER_ACCOUNT", "MAILBOX_IN_USE_BY_OTHER_ACCOUNT"]);
  const holder = fresh("holder");
  const mailS = `shared.${RUN}@yonsei.ac.kr`;
  await authRecord(pSharedMail, { email: mailS });
  await userDoc(holder, { studentEmail: mailS, isStudentVerified: true });
  await db.collection("studentEmailBindings").doc(studentEmailBindingId(mailS)).set({ appUserId: holder, status: "confirmed" });

  const pKindDoc = add("pkinddoc", "auth_only", ["KIND_MISMATCH_USER_DOC_PRESENT"]);
  await account(pKindDoc); // listed as Auth-only, but a users document exists (a sign-up finished since)

  const pKindAuth = add("pkindauth", "doc_only_fixture", ["KIND_MISMATCH_AUTH_RECORD_PRESENT"]);
  await account(pKindAuth);

  const pKindGone = add("pkindgone", "auth_only", ["KIND_MISMATCH_AUTH_RECORD_MISSING"]);
  await db.collection("userPrivateMedia").doc(pKindGone).set({ sourcePhotos: [] }); // somebody else removed the record

  const pMailboxLost = add("pmailboxlost", "account", ["MAILBOX_BINDING_MISMATCH"]);
  await account(pMailboxLost); // the list says "has a binding", none exists

  const pTicket = add("pticket", "account", ["SAFETY_APPEAL_OR_RIGHTS_TICKET"]);
  await account(pTicket);
  await db.collection(SAFETY_RIGHTS_TICKET_COLLECTION).doc(fresh("ticket")).set({ uid: pTicket, status: "open" });

  const pKindHalf = add("pkindhalf", "account", ["KIND_MISMATCH_USER_DOC_MISSING"]);
  await authRecord(pKindHalf); // listed as a complete account, only the Auth record exists

  // A clean-up request of another kind (the user's own withdrawal, half done).
  const pOtherRequest = add("potherreq", "auth_only", ["CLEANUP_REQUEST_CONFLICT"]);
  await authRecord(pOtherRequest);
  await accountCleanupRequestRef(db, pOtherRequest).set({ uid: pOtherRequest, status: "pending", reason: "user_request" });

  // The purge completed for this id, and an account with the same id exists again.
  const pReborn = add("preborn", "auth_only", ["CLEANUP_REQUEST_COMPLETED_ACCOUNT_PRESENT"]);
  await authRecord(pReborn);
  await accountCleanupRequestRef(db, pReborn).set({ uid: pReborn, status: "completed", reason: "account_deletion" });

  // --- the list -----------------------------------------------------------
  const deletable: Listed[] = [
    { uid: t1, kind: "auth_only" },
    { uid: t2, kind: "auth_only" },
    { uid: t3, kind: "auth_only" },
    { uid: t4, kind: "doc_only_fixture" },
    { uid: t5, kind: "account" },
    { uid: t6, kind: "account", confirmedBinding: true },
  ];
  const targets: Listed[] = [
    ...deletable,
    ...protectedSet.map(({ uid, kind }) => ({ uid, kind, ...(uid === pMailboxLost ? { confirmedBinding: true } : {}) })),
  ];
  const protect = [pList, fresh("neverlisted")];
  const deletableUids = deletable.map((target) => target.uid);
  const keptUids = [...protectedSet.map((p) => p.uid), ordinary, holder];
  const authUids = [...deletableUids, ...keptUids];
  const expectedSkipReasons: Record<string, number> = {};
  for (const { reasons } of protectedSet) for (const reason of reasons) expectedSkipReasons[reason] = (expectedSkipReasons[reason] ?? 0) + 1;

  // --- guards that stop before the first read ------------------------------
  const world0 = await snapshotWorld(authUids);
  await assert.rejects(
    () => runOn(targets, protect, { apply: true, expect: targets.length - 1 }),
    (error: unknown) => error instanceof OpsUsageError && /does not match/.test(error.message),
  );
  await assert.rejects(
    () => runOn(targets, protect, { apply: true, expect: null }),
    (error: unknown) => error instanceof OpsUsageError && /requires --expect/.test(error.message),
  );
  await assert.rejects(
    () => runOn(targets, protect, { apply: true, inventoryAtMs: null }),
    (error: unknown) => error instanceof OpsUsageError && /--inventory-at/.test(error.message),
  );

  // --- dry run: full report, nothing written -------------------------------
  const dry = await runOn(targets, protect, { apply: false });
  assert.deepEqual(diffWorld(world0, await snapshotWorld(authUids)), [], "the dry run and the refused runs wrote nothing");
  assert.equal(dry.mode, "dry-run");
  assert.equal(dry.status, "would_delete");
  assert.equal(dry.listed, targets.length);
  assert.deepEqual(dry.outcome, { deleted: 0, wouldDelete: 6, alreadyComplete: 0, skipped: protectedSet.length, failed: 0 });
  assert.deepEqual(dry.skipReasons, expectedSkipReasons);
  assert.deepEqual(dry.failures, {});
  assert.equal(dry.rooms.deleted, 3, "a room of two targets is counted once");
  assert.equal(dry.rooms.documentsBelowDeleted, 4);
  assert.equal(dry.rooms.sharedLeftToPipeline, 2, "t5 + ordinary, t3 + the kept account");
  assert.equal(dry.rooms.groupLeftToPipeline, 1);
  assert.equal(dry.pipelineOperations.deleteAuthUser, 6);
  assert.equal(dry.pipelineOperations.markCompleted, 6);

  // --- apply ---------------------------------------------------------------
  const applied = await runOn(targets, protect, { apply: true });
  const world1 = await snapshotWorld(authUids);
  assert.equal(applied.mode, "apply");
  assert.equal(applied.status, "deleted");
  assert.deepEqual(applied.outcome, { deleted: 6, wouldDelete: 0, alreadyComplete: 0, skipped: protectedSet.length, failed: 0 });
  assert.deepEqual(applied.skipReasons, expectedSkipReasons);
  assert.deepEqual(applied.failures, {});
  assert.deepEqual(applied.rooms, {
    deleted: 3, // the two rooms of t2 + t3 and the room of t5 with an account that no longer exists
    documentsBelowDeleted: 4, // 2 messages + 1 promise, 1 message
    sharedLeftToPipeline: 2,
    groupLeftToPipeline: 1,
  });
  assert.deepEqual(applied.ownTree, {
    "dailyRecs/{uid}/**": 1,
    "modelRecs/{uid}/**": 2,
    "users/{uid}/consentReceipts/**": 1,
  });
  assert.deepEqual(applied.storage, { underUidPrefixesNow: 0, unreferencedDeleted: 0, unreferencedLeft: 1 });
  assert.equal(applied.pipelineOperations.markPending, 6);
  assert.equal(applied.pipelineOperations.markCompleted, 6);
  assert.equal(applied.pipelineOperations.deleteAuthUser, 6);
  assert.equal(applied.pipelineOperations.cancelJob, 3, "one active job each for t1, t2, t4");
  assert.equal(applied.pipelineOperations.sanitizeCandidate, 9);
  assert.equal(applied.pipelineOperations.deleteDeviceToken, 1);
  assert.equal(applied.pipelineOperations.deleteStudentEmailBinding, 1);
  assert.equal(applied.pipelineOperations.closeChatRoom, 2);
  assert.equal(applied.pipelineOperations.detachGroupChatMember, 1);

  // Every removed target: no Auth record, no users document, no public profile.
  for (const uid of deletableUids) {
    assert.equal(await authExists(uid), false, "Auth record");
    assert.equal((await db.collection("users").doc(uid).get()).exists, false, "users document");
    assert.equal((await db.collection("publicProfiles").doc(uid).get()).exists, false, "public profile");
    assert.equal((await db.collection("users").doc(uid).listCollections()).length, 0, "nothing below users/{uid}");
    const request = await accountCleanupRequestRef(db, uid).get();
    assert.equal(request.get("status"), "completed");
    assert.equal(request.get("reason"), "account_deletion");
  }
  // The request id is the daily purge's: the purge sees these owners as handled.
  const purge = createDeletedAccountAvatarPurgeDeps(db);
  for (const uid of deletableUids) assert.equal(await purge.cleanupAlreadyCompleted(uid), true);

  // Avatar records exactly as the pipeline leaves them; the cost ledger untouched.
  for (const [uid, residue] of [[t1, residue1], [t4, residue4]] as const) {
    const media = (await db.collection("userPrivateMedia").doc(uid).get()).data() ?? {};
    assert.deepEqual(media.sourcePhotos, []);
    assert.equal(media.cleanupReason, "account_deletion");
    assert.equal((await db.collection("avatarJobs").doc(residue.activeJob).get()).get("status"), "cancelled");
    const paid = (await db.collection("avatarJobs").doc(residue.paidJob).get()).data() ?? {};
    assert.equal(paid.status, "completed");
    assert.deepEqual(paid.generationCostLedger, LEDGER, "the paid-generation ledger is not touched");
    for (const id of residue.candidates) {
      const candidate = (await db.collection("avatarCandidates").doc(id).get()).data() ?? {};
      assert.equal(candidate.status, "deleted");
      assert.equal("imageRef" in candidate, false);
      assert.equal(await objectExists(TEMP, `users/${uid}/candidates/${id}.png`), false);
    }
    assert.equal(await objectExists(SOURCE, `users/${uid}/source/p1.jpg`), false);
    assert.equal((await db.collection("clipEmbeddings").doc(uid).get()).exists, false);
  }
  assert.equal(await objectExists(BUCKET, `users/${t1}/onboarding/photos/1_0_a.jpg`), false);
  assert.equal(await objectExists(TEMP, `users/${t1}/jobs/${residue1.paidJob}/work.png`), true, "unreferenced object: left without the sweep");
  assert.equal((await db.collection("avatarSourceRetentionStates").doc(retentionState).get()).exists, true, "left to its own pipeline");
  assert.equal((await db.collection("modelRecs").doc(t1).collection("daily").doc("20261220").collection("sources").doc("rrf").get()).exists, false);
  assert.equal((await db.collection("dailyRecs").doc(t1).collection("days").doc("20261221").get()).exists, false);
  assert.equal((await db.collection("studentEmailBindings").doc(studentEmailBindingId(mail6)).get()).exists, false);

  // Rooms: deleted whole when nobody is left, otherwise the pipeline's rule.
  for (const id of [roomEmpty, roomTalk, roomGhost]) {
    assert.equal((await db.collection("chat_rooms").doc(id).get()).exists, false);
    assert.equal((await db.collection("chat_rooms").doc(id).listCollections()).length, 0, "no orphan below a deleted room");
  }
  const shared = (await db.collection("chat_rooms").doc(roomShared).get()).data() ?? {};
  assert.equal(shared.status, "closed");
  assert.deepEqual(shared.participantIds, [t5, ordinary]);
  assert.equal(shared.participantInfo[t5].nickname, DELETED_USER_DISPLAY_NAME);
  assert.deepEqual(shared.participantInfo[ordinary], { nickname: `이름_${ordinary.slice(0, 6)}`, avatarUrl: `https://example.test/${ordinary}.png` });
  const sharedMessages = await db.collection("chat_rooms").doc(roomShared).collection("messages").get();
  assert.equal(sharedMessages.size, 4, "no message of a shared room is destroyed");
  for (const message of sharedMessages.docs) {
    assert.equal(message.get("authorDeleted") === true, message.id === "m1" || message.id === "m3", message.id);
  }
  const kept = (await db.collection("chat_rooms").doc(roomProtected).get()).data() ?? {};
  assert.equal(kept.status, "closed");
  assert.equal(kept.participantInfo[t3].nickname, DELETED_USER_DISPLAY_NAME);
  assert.equal(kept.participantInfo[pClaim].nickname, `이름_${pClaim.slice(0, 6)}`);
  const group = (await db.collection("chat_rooms").doc(roomGroup).get()).data() ?? {};
  assert.equal(group.status, "active", "a group room is not closed");
  assert.equal(group.participantIds.length, 4);
  assert.equal(group.participantInfo[t5].nickname, DELETED_USER_DISPLAY_NAME);

  // --- nothing of an account that stays was written ------------------------
  const changed = diffWorld(world0, world1);
  for (const uid of keptUids) {
    const touched = changed.filter(
      (key) =>
        (mentions(key, world0, uid) || mentions(key, world1, uid)) &&
        !deletableUids.some((target) => mentions(key, world0, target) || mentions(key, world1, target)),
    );
    assert.deepEqual(touched, [], `documents, Auth record and objects of a kept account are byte-identical (${uid.split("_")[0]})`);
    assert.equal(world1.get(`auth:${uid}`), world0.get(`auth:${uid}`), "Auth record");
    assert.equal(world1.get(`doc:users/${uid}`), world0.get(`doc:users/${uid}`), "users document, write time included");
  }
  // Every change of this run names a removed target (or is one of its own records).
  const foreign = changed.filter((key) => !deletableUids.some((target) => mentions(key, world0, target) || mentions(key, world1, target)));
  assert.deepEqual(
    foreign.filter((key) => !key.startsWith(`doc:chat_rooms/${roomTalk}/`) && !key.startsWith(`doc:chat_rooms/${roomGhost}/`)),
    [],
    "no document outside the removed targets and their deleted rooms changed",
  );
  // The messages of a kept account in a shared room did not change.
  for (const id of ["m2", "m4"]) {
    assert.equal(world1.get(`doc:chat_rooms/${roomShared}/messages/${id}`), world0.get(`doc:chat_rooms/${roomShared}/messages/${id}`));
  }
  assert.equal(world1.get(`doc:chat_rooms/${roomProtected}/messages/m2`), world0.get(`doc:chat_rooms/${roomProtected}/messages/m2`));

  // --- second run: nothing to do, nothing written --------------------------
  const again = await runOn(targets, protect, { apply: true, reachScan: true });
  assert.deepEqual(diffWorld(world1, await snapshotWorld(authUids)), [], "the second run wrote nothing");
  assert.equal(again.status, "nothing_to_do");
  assert.deepEqual(again.outcome, { deleted: 0, wouldDelete: 0, alreadyComplete: 6, skipped: protectedSet.length, failed: 0 });
  assert.deepEqual(again.skipReasons, expectedSkipReasons);
  assert.deepEqual(again.pipelineOperations, {});
  assert.deepEqual(again.ownTree, {});
  assert.equal(again.rooms.deleted, 0);
  // What is left of the six removed accounts, by collection (the pipeline's design).
  const reach = again.reach ?? {};
  assert.deepEqual(
    Object.fromEntries(Object.entries(reach).filter(([key]) => !key.startsWith("safety"))),
    {
      "avatarCandidates.uid": 9,
      "avatarJobs.uid": 6,
      "avatarMediaCleanupRequests.uid": 6,
      "avatarSourceRetentionStates.uid": 1,
      "chat_rooms.participantIds[]": 3,
      "userPrivateMedia/{uid}": 6,
    },
  );
  // The verified mailbox of t6 left its safety identity (30-day record), as every withdrawal does.
  assert.ok(Object.keys(reach).some((key) => key.startsWith("safetyIdentities.")), "safety identity of the verified mailbox");

  const dryAgain = await runOn(targets, protect, { apply: false });
  assert.equal(dryAgain.status, "nothing_to_do");
  assert.equal(dryAgain.outcome.alreadyComplete, 6);
  assert.deepEqual(dryAgain.storage, { underUidPrefixesNow: 1, unreferencedDeleted: 0, unreferencedLeft: 1 });
  const drySweep = await runOn(targets, protect, { apply: false, sweepUnreferencedObjects: true });
  assert.equal(drySweep.status, "would_delete");
  assert.deepEqual(drySweep.outcome, { deleted: 0, wouldDelete: 1, alreadyComplete: 5, skipped: protectedSet.length, failed: 0 });
  assert.deepEqual(diffWorld(world1, await snapshotWorld(authUids)), [], "the dry runs wrote nothing");

  // --- the sweep of unreferenced objects is opt-in --------------------------
  const swept = await runOn(targets, protect, { apply: true, sweepUnreferencedObjects: true });
  assert.deepEqual(swept.outcome, { deleted: 1, wouldDelete: 0, alreadyComplete: 5, skipped: protectedSet.length, failed: 0 });
  assert.deepEqual(swept.storage, { underUidPrefixesNow: 0, unreferencedDeleted: 1, unreferencedLeft: 0 });
  assert.equal(await objectExists(TEMP, `users/${t1}/jobs/${residue1.paidJob}/work.png`), false);
  const world3 = await snapshotWorld(authUids);
  assert.deepEqual(
    diffWorld(world1, world3),
    [`obj:${TEMP}/users/${t1}/jobs/${residue1.paidJob}/work.png`],
    "the sweep removed exactly the one unreferenced object of a removed target",
  );
});

// ---------------------------------------------------------------------------
// Changed since the inventory
// ---------------------------------------------------------------------------

test("an account with a verified mailbox is skipped while the safety-identity key is not configured", async () => {
  const uid = fresh("nokey");
  const mail = `nokey.${RUN}@yonsei.ac.kr`;
  await authRecord(uid, { email: mail });
  await userDoc(uid, { studentEmail: mail, isStudentVerified: true });
  await db.collection("studentEmailBindings").doc(studentEmailBindingId(mail)).set({ appUserId: uid, status: "confirmed" });
  const targets: Listed[] = [{ uid, kind: "account", confirmedBinding: true }];
  const before = await snapshotWorld([uid]);
  const key = process.env.SANCTION_IDENTITY_HMAC_KEY;
  delete process.env.SANCTION_IDENTITY_HMAC_KEY;
  try {
    const report = await runOn(targets, [], { apply: true });
    assert.deepEqual(report.outcome, { deleted: 0, wouldDelete: 0, alreadyComplete: 0, skipped: 1, failed: 0 });
    assert.deepEqual(report.skipReasons, { SAFETY_IDENTITY_KEY_MISSING: 1 });
  } finally {
    process.env.SANCTION_IDENTITY_HMAC_KEY = key;
  }
  assert.deepEqual(diffWorld(before, await snapshotWorld([uid])), []);
  // With the key the same account is removed.
  const report = await runOn(targets, [], { apply: true });
  assert.deepEqual(report.outcome, { deleted: 1, wouldDelete: 0, alreadyComplete: 0, skipped: 0, failed: 0 });
  assert.equal(await authExists(uid), false);
});

test("an account that was active or rewritten after the inventory is skipped", async () => {
  const signedIn = fresh("lateauth");
  const rewritten = fresh("latedoc");
  await authRecord(signedIn);
  await userDoc(rewritten);
  const targets: Listed[] = [
    { uid: signedIn, kind: "auth_only" },
    { uid: rewritten, kind: "doc_only_fixture" },
  ];
  const before = await snapshotWorld([signedIn, rewritten]);
  const report = await runOn(targets, [], { apply: true, inventoryAtMs: Date.now() - 3_600_000 });
  assert.deepEqual(report.outcome, { deleted: 0, wouldDelete: 0, alreadyComplete: 0, skipped: 2, failed: 0 });
  assert.deepEqual(report.skipReasons, { AUTH_ACTIVITY_AFTER_INVENTORY: 1, USER_DOC_CHANGED_AFTER_INVENTORY: 1 });
  assert.deepEqual(diffWorld(before, await snapshotWorld([signedIn, rewritten])), []);
});

// ---------------------------------------------------------------------------
// Failure in the middle
// ---------------------------------------------------------------------------

test("a failure injected in the middle of a target is completed by the next run; the other targets are not affected", async () => {
  const broken = fresh("broken");
  const fine = fresh("fine");
  const neighbour = fresh("neighbour");
  await authRecord(broken);
  await authRecord(fine);
  const residue = await avatarResidue(broken);
  await avatarResidue(fine);
  await db.collection("modelRecs").doc(broken).collection("daily").doc("20261221").collection("sources").doc("rrf").set({ items: [] });
  await authRecord(neighbour);
  await userDoc(neighbour);
  await avatarResidue(neighbour);
  const targets: Listed[] = [
    { uid: broken, kind: "auth_only" },
    { uid: fine, kind: "auth_only" },
  ];
  const everyone = [broken, fine, neighbour];
  const world0 = await snapshotWorld(everyone);

  // 1. The pipeline dies after the objects were deleted and before the
  //    private-media document is cleaned (first target only).
  let thrown = 0;
  const first = await runOn(targets, [], {
    apply: true,
    faultInjector: (stage) => {
      if (stage === "pipeline:sanitizePrivateMedia" && thrown === 0) {
        thrown += 1;
        throw Object.assign(new Error(`boom users/${broken}`), { code: "unavailable" });
      }
    },
  });
  assert.equal(thrown, 1);
  assert.equal(first.status, "failed");
  assert.deepEqual(first.outcome, { deleted: 1, wouldDelete: 0, alreadyComplete: 0, skipped: 0, failed: 1 });
  assert.deepEqual(first.failures, { "pipeline:sanitizePrivateMedia:unavailable": 1 });
  assert.equal(JSON.stringify(first).includes(broken), false, "the report never carries an id");
  // Half-way state: request pending, Auth record still there, objects gone.
  assert.equal((await accountCleanupRequestRef(db, broken).get()).get("status"), "pending");
  assert.equal(await authExists(broken), true);
  assert.equal(await objectExists(SOURCE, `users/${broken}/source/p1.jpg`), false);
  assert.equal(((await db.collection("userPrivateMedia").doc(broken).get()).data()?.sourcePhotos ?? []).length, 1);
  assert.equal(await authExists(fine), false, "the other target was completed in the same run");

  // 2. The next run completes it; then it dies again after the pipeline, in
  //    the tool's own step.
  thrown = 0;
  const second = await runOn(targets, [], {
    apply: true,
    faultInjector: (stage) => {
      if (stage.startsWith("ownTree:") && thrown === 0) {
        thrown += 1;
        throw new Error("boom");
      }
    },
  });
  assert.equal(thrown, 1);
  assert.deepEqual(second.outcome, { deleted: 0, wouldDelete: 0, alreadyComplete: 1, skipped: 0, failed: 1 });
  assert.deepEqual(second.failures, { "ownTree:Error": 1 });
  assert.equal((await accountCleanupRequestRef(db, broken).get()).get("status"), "completed");
  assert.equal(await authExists(broken), false);
  assert.deepEqual((await db.collection("userPrivateMedia").doc(broken).get()).data()?.sourcePhotos, []);
  assert.equal((await db.collection("avatarJobs").doc(residue.activeJob).get()).get("status"), "cancelled");
  assert.deepEqual((await db.collection("avatarJobs").doc(residue.paidJob).get()).get("generationCostLedger"), LEDGER);
  assert.equal((await db.collection("modelRecs").doc(broken).collection("daily").doc("20261221").collection("sources").doc("rrf").get()).exists, true);

  // 3. The third run finishes the tool's own step; the fourth has nothing to do.
  const third = await runOn(targets, [], { apply: true });
  assert.deepEqual(third.outcome, { deleted: 1, wouldDelete: 0, alreadyComplete: 1, skipped: 0, failed: 0 });
  assert.deepEqual(third.ownTree, { "modelRecs/{uid}/**": 1 });
  assert.deepEqual(third.pipelineOperations, {});
  assert.equal((await db.collection("modelRecs").doc(broken).collection("daily").doc("20261221").collection("sources").doc("rrf").get()).exists, false);
  const world3 = await snapshotWorld(everyone);
  const fourth = await runOn(targets, [], { apply: true });
  assert.equal(fourth.status, "nothing_to_do");
  assert.deepEqual(fourth.outcome, { deleted: 0, wouldDelete: 0, alreadyComplete: 2, skipped: 0, failed: 0 });
  assert.deepEqual(diffWorld(world3, await snapshotWorld(everyone)), []);

  // The account that was never listed is byte-identical through all four runs.
  const touched = diffWorld(world0, world3).filter((key) => mentions(key, world0, neighbour) || mentions(key, world3, neighbour));
  assert.deepEqual(touched, []);
});

// ---------------------------------------------------------------------------
// The command line
// ---------------------------------------------------------------------------

test("command line: list file in, counts out; the list's own protect array and --expect are honoured", async () => {
  const target = fresh("clitarget");
  const kept = fresh("clikept");
  await authRecord(target);
  await authRecord(kept);
  await avatarResidue(target);
  const dir = mkdtempSync(join(tmpdir(), "ops-cleanup-d1-"));
  try {
    const file = join(dir, "targets.json");
    // The lead's file shape, with a BOM.
    writeFileSync(
      file,
      "\uFEFF" +
        JSON.stringify({
          decidedAt: "2026-12-22",
          targets: [
            { uid: target, kind: "auth_only", group: "staging_test_domain" },
            { uid: kept, kind: "auth_only", group: "staging_test_domain" },
          ],
          protect: [{ uid: kept, why: "owner_kept" }],
        }),
      "utf8",
    );
    const base = ["--project", PROJECT, "--bucket", BUCKET, "--targets", file];
    const inventoryAt = new Date(INVENTORY_AT()).toISOString();
    const dry = await mainTestAccounts(base);
    assert.equal(dry?.mode, "dry-run");
    assert.equal(dry?.inventoryChecked, false);
    assert.deepEqual(dry?.outcome, { deleted: 0, wouldDelete: 1, alreadyComplete: 0, skipped: 1, failed: 0 });
    assert.equal(await authExists(target), true);
    await assert.rejects(() => mainTestAccounts([...base, "--apply", "--expect", "2"]), /--inventory-at/);
    await assert.rejects(() => mainTestAccounts([...base, "--apply", "--expect", "1", "--inventory-at", inventoryAt]), /does not match/);
    await assert.rejects(() => mainTestAccounts([...base, "--apply", "--inventory-at", inventoryAt]), /requires --expect/);
    assert.equal(await authExists(target), true, "the refused runs deleted nothing");
    const applied = await mainTestAccounts([...base, "--apply", "--expect", "2", "--inventory-at", inventoryAt]);
    assert.deepEqual(applied?.outcome, { deleted: 1, wouldDelete: 0, alreadyComplete: 0, skipped: 1, failed: 0 });
    assert.deepEqual(applied?.skipReasons, { LIST_PROTECTED: 1 });
    assert.equal(await authExists(target), false);
    assert.equal(await authExists(kept), true);
    const text = JSON.stringify(applied);
    for (const secret of [target, kept, RUN]) assert.equal(text.includes(secret), false, "counts and reason codes only");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
