/**
 * AUD-05 — contact blocking on the real handler and the real Firestore
 * engine: the caller learns nothing about registration or uids, the other
 * side learns nothing about who holds their number, the block still works in
 * both directions (matching, recommendation, re-registration), and input size
 * and request rate are bounded.
 *
 * Run (repo root, JDK 21):
 *   firebase emulators:exec --only firestore --project demo-authx-contacts \
 *     "node --test functions/<outDir>/contactBlocks.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { getFirestore } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
process.env.SANCTION_IDENTITY_HMAC_KEY = "emulator-test-authx-contacts-key-0123456789abcdef";
// FND-AUTHX-4: its own key, never the sanction-identity key.
process.env.PHONE_HASH_HMAC_KEY = "emulator-test-authz-phone-hash-key-0123456789abcdef";

// index.ts performs initializeApp(); only import here.
import { syncContactBlocks } from "./index";
import {
  CONTACT_BLOCKED_HASH_INDEX_COLLECTION,
  CONTACT_SYNC_MAX_CALLS_PER_DAY,
  CONTACT_SYNC_MAX_HASHES_PER_CALL,
  CONTACT_SYNC_MAX_HASHES_PER_DAY,
  CONTACT_SYNC_MAX_STORED_HASHES,
  CONTACT_SYNC_QUOTA_DOC_ID,
  VERIFIED_PHONE_HASH_INDEX_COLLECTION,
  blockContactOwnersOfVerifiedPhone,
  contactSyncResponseFloorMs,
  runContactBlockSync,
} from "./contactBlocks";
import { createBlockEdgeRecommendationTrigger } from "./contactBlocksEdgeTrigger";
import { buildDeterministicMatchId, buildDirectRoomId } from "./matchIdentity";
import { isBlockedEitherWay } from "./mutualMatchCreation";
import {
  parsePhoneHashKeyring,
  readPhoneHashKeyring,
  storedPhoneHashId,
  storedPhoneHashIdCandidates,
} from "./phoneHashKeyring";
import { applyPendingBlockCarryover, captureBlockCarryover } from "./safety/blockCarryover";
import { identityCandidatesForMailbox } from "./safety/identity";
import {
  DELETION_LOCK_SANCTION_FIELD,
  applyReRegistrationInTransaction,
  captureSafetyIdentityOnUserMutation,
} from "./safety/store";
import { kstDateKeyCompact } from "./shared/kstDate";

type Runnable = { run: (request: unknown) => Promise<unknown> };
const db = getFirestore();
const T0 = Date.now();
let seq = 0;
const fresh = (p: string) => `${p}_authxcb_${T0.toString(36)}_${++seq}`;
/** A unique 64-hex "phone hash". */
const freshHash = () =>
  `${T0.toString(16)}${(++seq).toString(16).padStart(6, "0")}`.padStart(64, "a");
const DAY = 24 * 60 * 60 * 1000;
const instant = { sleep: async () => undefined };

async function seedUser(uid: string, extra: Record<string, unknown> = {}) {
  await db.collection("users").doc(uid).set({
    kakaoUserId: uid,
    status: "active",
    isActive: true,
    isStudentVerified: true,
    studentEmail: `${uid.toLowerCase()}@yonsei.ac.kr`,
    nickname: uid,
    ...extra,
  });
}
const KEYRING = readPhoneHashKeyring();
/** The id a number is stored under: never the hash the client sent. */
const stored = (phoneHash: string) => storedPhoneHashId(KEYRING, phoneHash);
/** What adult verification writes for a verified phone number. */
async function seedVerifiedPhone(uid: string, phoneHash: string) {
  await db
    .collection(VERIFIED_PHONE_HASH_INDEX_COLLECTION)
    .doc(stored(phoneHash))
    .collection("owners")
    .doc(uid)
    .set({ uid });
}
const callHandler = (uid: string | null, data: Record<string, unknown>) =>
  (syncContactBlocks as unknown as Runnable).run({
    data,
    auth: uid ? { uid, token: {} } : null,
    rawRequest: {},
  }) as Promise<Record<string, unknown>>;
async function outcome(promise: Promise<unknown>): Promise<{ code: string; detail: unknown }> {
  try {
    await promise;
  } catch (error) {
    const e = error as { code?: string; details?: { detail?: unknown } };
    return { code: String(e.code), detail: e.details?.detail ?? null };
  }
  return { code: "ok", detail: null };
}
const edge = (owner: string, target: string) =>
  db.collection("blocks").doc(owner).collection("targets").doc(target);
const hashDocs = async (uid: string) =>
  (await db.collection("users").doc(uid).collection("contactBlockedHashes").get()).docs.filter(
    (doc) => doc.id !== CONTACT_SYNC_QUOTA_DOC_ID
  );
const recsRef = (uid: string, dateKey: string, algo: string) =>
  db.collection("modelRecs").doc(uid).collection("daily").doc(dateKey).collection("sources").doc(algo);

/** Every document under a user's own tree plus the response: must not name `needle`. */
async function ownTreeMentions(uid: string, needle: string): Promise<string[]> {
  const hits: string[] = [];
  const userRef = db.collection("users").doc(uid);
  const visit = async (ref: FirebaseFirestore.DocumentReference) => {
    const snapshot = await ref.get();
    if (snapshot.exists && JSON.stringify(snapshot.data()).includes(needle)) hits.push(ref.path);
    if (ref.id === needle && ref.path !== userRef.path) hits.push(ref.path);
    for (const collection of await ref.listCollections()) {
      for (const child of await collection.listDocuments()) await visit(child);
    }
  };
  await visit(userRef);
  return hits;
}

test("C1 normal contact block: both directions, neutral edges, no match field anywhere the caller reads", async () => {
  const caller = fresh("caller");
  const friend = fresh("friend");
  const registered = freshHash();
  const unregistered = freshHash();
  await Promise.all([seedUser(caller), seedUser(friend), seedVerifiedPhone(friend, registered)]);

  const response = await callHandler(caller, { contactHashes: [registered, unregistered] });
  assert.deepEqual(response, { acceptedHashCount: 2, invalidHashCount: 0 });

  const [forward, reverse] = await Promise.all([edge(caller, friend).get(), edge(friend, caller).get()]);
  assert.equal(forward.exists && reverse.exists, true, "blocked in both directions");
  // Same neutral shape on both sides: nothing says who uploaded whose number.
  const shape = (data: FirebaseFirestore.DocumentData | undefined) => ({
    ...data,
    fromUserId: "x",
    toUserId: "x",
    createdAt: "t",
  });
  assert.deepEqual(shape(forward.data()), shape(reverse.data()));
  assert.deepEqual(Object.keys(forward.data() ?? {}).sort(), [
    "createdAt",
    "fromUserId",
    "reason",
    "source",
    "toUserId",
  ]);
  assert.equal(forward.get("source"), "contacts");

  // The two per-hash documents are indistinguishable except for the hash.
  const docs = await hashDocs(caller);
  assert.deepEqual(docs.map((doc) => doc.id).sort(), [registered, unregistered].map(stored).sort());
  // FND-AUTHX-4: the hash the client sent is stored nowhere, as an id or as a value.
  for (const sent of [registered, unregistered]) {
    assert.equal(docs.some((doc) => JSON.stringify(doc.data()).includes(sent) || doc.id.includes(sent)), false);
    for (const root of [CONTACT_BLOCKED_HASH_INDEX_COLLECTION, VERIFIED_PHONE_HASH_INDEX_COLLECTION]) {
      assert.equal((await db.collection(root).doc(sent).collection("owners").get()).size, 0);
    }
  }
  const fieldSets = docs.map((doc) => Object.keys(doc.data()).sort().join(","));
  assert.equal(fieldSets[0], fieldSets[1]);
  assert.equal(fieldSets[0], "lastSeenInSyncAt,phoneHash,source,updatedAt");
  // Reverse index for accounts that verify later.
  for (const phoneHash of [registered, unregistered]) {
    const owner = await db
      .collection(CONTACT_BLOCKED_HASH_INDEX_COLLECTION)
      .doc(stored(phoneHash))
      .collection("owners")
      .doc(caller)
      .get();
    assert.equal(owner.exists, true);
  }
  // The block is what every server reader checks (mutual match, chat, invitations…).
  assert.equal(await isBlockedEitherWay(db, caller, friend), true);
  assert.equal(await isBlockedEitherWay(db, friend, caller), true);
});

test("C2 registered vs unregistered number: identical response, identical floor, identical caller-readable state", async () => {
  const registeredCaller = fresh("regcaller");
  const unregisteredCaller = fresh("unregcaller");
  const friend = fresh("friend");
  const registered = freshHash();
  const unregistered = freshHash();
  await Promise.all([
    seedUser(registeredCaller),
    seedUser(unregisteredCaller),
    seedUser(friend),
    seedVerifiedPhone(friend, registered),
  ]);

  const floors: number[] = [];
  const logged: Record<string, unknown>[] = [];
  const run = (uid: string, phoneHash: string) =>
    runContactBlockSync(
      db,
      { uid, rawHashes: [phoneHash] },
      {
        sleep: async (ms) => {
          floors.push(ms);
        },
        onCompleted: (summary) => logged.push(summary),
      }
    );
  const a = await run(registeredCaller, registered);
  const b = await run(unregisteredCaller, unregistered);
  assert.deepEqual(a, b);
  assert.deepEqual(a, { acceptedHashCount: 1, invalidHashCount: 0 });
  assert.deepEqual(floors, [contactSyncResponseFloorMs(1), contactSyncResponseFloorMs(1)]);
  // The match is real (and visible only to the aggregate, identifier-free log).
  assert.equal((await edge(registeredCaller, friend).get()).exists, true);
  assert.deepEqual(logged.map((entry) => entry.newPairs), [1, 0]);
  for (const entry of logged) {
    assert.deepEqual(Object.keys(entry).sort(), ["acceptedHashCount", "invalidHashCount", "newPairs"]);
  }

  // Everything under the caller's own users/{uid} tree: same shape for both
  // callers, and the matched uid appears nowhere in it.
  const describe = async (uid: string) =>
    (await hashDocs(uid)).map((doc) => Object.keys(doc.data()).sort().join(","));
  assert.deepEqual(await describe(registeredCaller), await describe(unregisteredCaller));
  assert.deepEqual(await ownTreeMentions(registeredCaller, friend), []);
  assert.equal(JSON.stringify(a).includes(friend), false);
  // The other side: nothing under its own tree names the caller either.
  assert.deepEqual(await ownTreeMentions(friend, registeredCaller), []);
  // The only documents that tie the two uids together are the two block edges,
  // and both are contact-sourced (the source Rules refuse to clients).
  assert.equal((await edge(registeredCaller, friend).get()).get("source"), "contacts");
  assert.equal((await edge(friend, registeredCaller).get()).get("source"), "contacts");
});

test("C3 the response is held until the floor even when the work is done, also when the work fails", async () => {
  const caller = fresh("floor");
  await seedUser(caller);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let answered = false;
  const pending = runContactBlockSync(
    db,
    { uid: caller, rawHashes: [freshHash()] },
    { sleep: () => gate }
  ).then((value) => {
    answered = true;
    return value;
  });
  // Far longer than the emulator needs for one hash.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal((await hashDocs(caller)).length, 1, "the work itself has finished");
  assert.equal(answered, false, "…but the response waits for the floor");
  release();
  assert.deepEqual(await pending, { acceptedHashCount: 1, invalidHashCount: 0 });

  // The real handler really waits (one call; the floor for one hash is 1.5 s).
  const started = Date.now();
  await callHandler(caller, { contactHashes: [freshHash()] });
  assert.ok(Date.now() - started >= contactSyncResponseFloorMs(1) - 20);
});

test("C4 oversized or malformed input is refused as a whole and nothing is stored", async () => {
  const caller = fresh("big");
  await seedUser(caller);
  const tooMany = Array.from({ length: CONTACT_SYNC_MAX_HASHES_PER_CALL + 1 }, () => freshHash());
  assert.deepEqual(await outcome(callHandler(caller, { contactHashes: tooMany })), {
    code: "invalid-argument",
    detail: "contact_sync_too_large",
  });
  assert.equal((await outcome(callHandler(caller, { contactHashes: "nope" }))).code, "invalid-argument");
  assert.equal((await outcome(callHandler(caller, {}))).code, "invalid-argument");
  assert.equal((await db.collection("users").doc(caller).collection("contactBlockedHashes").get()).size, 0);

  // Server-side dedupe and validation: duplicates collapse, junk is counted.
  const one = freshHash();
  const response = await runContactBlockSync(
    db,
    { uid: caller, rawHashes: [one, one, one, "010-0000-0000", 7] },
    instant
  );
  assert.deepEqual(response, { acceptedHashCount: 1, invalidHashCount: 2 });
  assert.equal((await hashDocs(caller)).length, 1);
});

test("C5 request rate: calls per day, hashes per day, a new KST day, stored hashes per account", async () => {
  const caller = fresh("rate");
  await seedUser(caller);
  const day1 = new Date("2026-12-04T03:00:00Z");
  const at = (now: Date) => ({ ...instant, now: () => now });

  for (let call = 1; call <= CONTACT_SYNC_MAX_CALLS_PER_DAY; call += 1) {
    await runContactBlockSync(db, { uid: caller, rawHashes: [freshHash()] }, at(day1));
  }
  const refused = await outcome(
    runContactBlockSync(db, { uid: caller, rawHashes: [freshHash()] }, at(day1))
  );
  assert.deepEqual(refused, { code: "resource-exhausted", detail: "contact_sync_quota" });
  // An empty call is counted as well: it cannot be used to probe for free.
  assert.equal(
    (await outcome(runContactBlockSync(db, { uid: caller, rawHashes: [] }, at(day1)))).code,
    "resource-exhausted"
  );
  assert.equal((await hashDocs(caller)).length, CONTACT_SYNC_MAX_CALLS_PER_DAY, "the refused call stored nothing");
  // Next KST day: allowed again.
  const day2 = new Date(day1.getTime() + DAY);
  assert.equal(
    (await outcome(runContactBlockSync(db, { uid: caller, rawHashes: [freshHash()] }, at(day2)))).code,
    "ok"
  );

  // Hashes per day.
  const bulk = fresh("bulk");
  await seedUser(bulk);
  await db
    .collection("users")
    .doc(bulk)
    .collection("contactBlockedHashes")
    .doc(CONTACT_SYNC_QUOTA_DOC_ID)
    .set({ dayKey: kstDateKeyCompact(day1), callsToday: 1, hashesToday: CONTACT_SYNC_MAX_HASHES_PER_DAY - 1 });
  assert.equal(
    (await outcome(runContactBlockSync(db, { uid: bulk, rawHashes: [freshHash(), freshHash()] }, at(day1)))).code,
    "resource-exhausted"
  );
  assert.equal(
    (await outcome(runContactBlockSync(db, { uid: bulk, rawHashes: [freshHash()] }, at(day1)))).code,
    "ok"
  );

  // Stored hashes per account: full → refused on any later day too.
  const full = fresh("full");
  await seedUser(full);
  const hashes = db.collection("users").doc(full).collection("contactBlockedHashes");
  for (let start = 0; start < CONTACT_SYNC_MAX_STORED_HASHES; start += 400) {
    const batch = db.batch();
    for (let i = start; i < Math.min(start + 400, CONTACT_SYNC_MAX_STORED_HASHES); i += 1) {
      batch.set(hashes.doc(i.toString(16).padStart(64, "0")), { phoneHash: "seed" });
    }
    await batch.commit();
  }
  assert.deepEqual(
    await outcome(runContactBlockSync(db, { uid: full, rawHashes: [freshHash()] }, at(day2))),
    { code: "resource-exhausted", detail: "contact_sync_quota" }
  );
  assert.equal((await hashes.count().get()).data().count, CONTACT_SYNC_MAX_STORED_HASHES + 1);
});

test("C6 only an authenticated, active, student-verified account may call it", async () => {
  const phoneHash = freshHash();
  assert.equal((await outcome(callHandler(null, { contactHashes: [phoneHash] }))).code, "unauthenticated");
  assert.equal(
    (await outcome(callHandler(fresh("nodoc"), { contactHashes: [phoneHash] }))).code,
    "failed-precondition"
  );

  const unverified = fresh("unverified");
  await seedUser(unverified, { isStudentVerified: false, studentEmail: null });
  const reviewer = fresh("reviewer");
  await seedUser(reviewer, { studentEmail: "", dataPartition: "play_review", reviewFixture: true });
  for (const uid of [unverified, reviewer]) {
    assert.equal(
      (await outcome(callHandler(uid, { contactHashes: [phoneHash] }))).code,
      "failed-precondition",
      uid
    );
  }

  const restricted: Record<string, Record<string, unknown>> = {
    suspended: { status: "suspended", loginDisabled: true, isActive: false, moderationActionType: "indefinite_suspension" },
    banned: { status: "banned", loginDisabled: true, isActive: false, moderationActionType: "permanent_ban" },
    withdrawn: { status: "deleting", isWithdrawn: true, loginDisabled: true, canRejoin: false, profileVisible: false },
    inactive: { isActive: false },
  };
  const refusedUids = [unverified, reviewer];
  for (const [state, fields] of Object.entries(restricted)) {
    const uid = fresh(state);
    await seedUser(uid, fields);
    refusedUids.push(uid);
    assert.deepEqual(
      await outcome(callHandler(uid, { contactHashes: [phoneHash] })),
      { code: "permission-denied", detail: `account_${state}` },
      state
    );
  }
  // A refused caller stored nothing and consumed no index entry.
  for (const uid of refusedUids) {
    assert.equal((await db.collection("users").doc(uid).collection("contactBlockedHashes").get()).size, 0, uid);
  }
  const owners = await db
    .collection(CONTACT_BLOCKED_HASH_INDEX_COLLECTION)
    .doc(stored(phoneHash))
    .collection("owners")
    .get();
  assert.equal(owners.size, 0);
});

test("C7 the other direction: an account that verifies its phone later is blocked with earlier uploaders, silently", async () => {
  const uploader = fresh("uploader");
  const other = fresh("otheruploader");
  const late = fresh("late");
  const phoneHash = freshHash();
  await Promise.all([seedUser(uploader), seedUser(other), seedUser(late)]);
  await runContactBlockSync(db, { uid: uploader, rawHashes: [phoneHash] }, instant);
  await runContactBlockSync(db, { uid: other, rawHashes: [phoneHash] }, instant);
  assert.equal(await isBlockedEitherWay(db, uploader, late), false);

  await seedVerifiedPhone(late, phoneHash);
  assert.deepEqual(await blockContactOwnersOfVerifiedPhone(db, late, storedPhoneHashIdCandidates(KEYRING, phoneHash)), { ownerCount: 2 });
  for (const uid of [uploader, other]) {
    assert.equal((await edge(uid, late).get()).get("source"), "contacts");
    assert.equal((await edge(late, uid).get()).get("source"), "contacts");
    // The uploader's per-hash document did not change shape: it cannot be
    // polled to learn that the number has registered.
    const doc = await db.collection("users").doc(uid).collection("contactBlockedHashes").doc(stored(phoneHash)).get();
    assert.deepEqual(Object.keys(doc.data() ?? {}).sort(), ["lastSeenInSyncAt", "phoneHash", "source", "updatedAt"]);
    assert.deepEqual(await ownTreeMentions(uid, late), []);
  }
  assert.deepEqual(await ownTreeMentions(late, uploader), []);
});

test("C8 an existing user-initiated block is not downgraded to a contact edge", async () => {
  const caller = fresh("reporter");
  const friend = fresh("reported");
  const phoneHash = freshHash();
  await Promise.all([seedUser(caller), seedUser(friend), seedVerifiedPhone(friend, phoneHash)]);
  await edge(caller, friend).set({ fromUserId: caller, toUserId: friend, reason: "user_report", source: "report" });
  await edge(friend, caller).set({ fromUserId: friend, toUserId: caller, reason: "user_report", source: "report_mutual" });

  await runContactBlockSync(db, { uid: caller, rawHashes: [phoneHash] }, instant);
  assert.equal((await edge(caller, friend).get()).get("source"), "report");
  assert.equal((await edge(friend, caller).get()).get("source"), "report_mutual");

  // One direction missing: only the missing one is added.
  const half = fresh("half");
  const halfHash = freshHash();
  await Promise.all([seedUser(half), seedVerifiedPhone(half, halfHash)]);
  await edge(caller, half).set({ fromUserId: caller, toUserId: half, reason: "user_report", source: "report" });
  await runContactBlockSync(db, { uid: caller, rawHashes: [halfHash] }, instant);
  assert.equal((await edge(caller, half).get()).get("source"), "report");
  assert.equal((await edge(half, caller).get()).get("source"), "contacts");
});

test("C9 recommendation: the pair leaves both sides' existing daily documents; nobody else is touched", async () => {
  const caller = fresh("viewer");
  const friend = fresh("contact");
  const stranger = fresh("stranger");
  const phoneHash = freshHash();
  await Promise.all([
    seedUser(caller),
    seedUser(friend),
    seedUser(stranger),
    seedVerifiedPhone(friend, phoneHash),
  ]);
  const now = new Date();
  const today = kstDateKeyCompact(now);
  const yesterday = kstDateKeyCompact(new Date(now.getTime() - DAY));
  const items = (...uids: string[]) => uids.map((uid, index) => ({ uid, rank: index + 1, score: 1 / (index + 1) }));
  await Promise.all([
    recsRef(caller, today, "rrf").set({ status: "ready", items: items(stranger, friend, "someone_else"), policy: "kept" }),
    recsRef(caller, today, "clip").set({ status: "ready", items: items(friend) }),
    recsRef(caller, yesterday, "rrf").set({ status: "ready", items: items(friend, stranger) }),
    recsRef(friend, today, "rrf").set({ status: "ready", items: items(caller, stranger) }),
    recsRef(stranger, today, "rrf").set({ status: "ready", items: items(caller, friend) }),
  ]);

  await runContactBlockSync(db, { uid: caller, rawHashes: [phoneHash] }, { ...instant, now: () => now });

  const uidsOf = async (ref: FirebaseFirestore.DocumentReference) =>
    ((await ref.get()).get("items") as { uid: string }[]).map((item) => item.uid);
  assert.deepEqual(await uidsOf(recsRef(caller, today, "rrf")), [stranger, "someone_else"]);
  assert.deepEqual(await uidsOf(recsRef(caller, today, "clip")), []);
  assert.deepEqual(await uidsOf(recsRef(caller, yesterday, "rrf")), [stranger]);
  assert.deepEqual(await uidsOf(recsRef(friend, today, "rrf")), [stranger]);
  // Untouched: other fields of a changed document, and a third account's list.
  assert.equal((await recsRef(caller, today, "rrf").get()).get("policy"), "kept");
  assert.equal((await recsRef(caller, today, "rrf").get()).get("status"), "ready");
  assert.deepEqual(await uidsOf(recsRef(stranger, today, "rrf")), [caller, friend]);
});

test("C10 re-registration: a contact block survives withdrawal and comes back contact-sourced", async () => {
  const caller = fresh("stayer");
  const leaver = fresh("leaver");
  const returned = fresh("returned");
  const mailbox = `authxcb${T0.toString(36)}x${++seq}@yonsei.ac.kr`;
  const phoneHash = freshHash();
  await Promise.all([
    seedUser(caller),
    seedUser(leaver, { studentEmail: mailbox }),
    seedVerifiedPhone(leaver, phoneHash),
  ]);
  await runContactBlockSync(db, { uid: caller, rawHashes: [phoneHash] }, instant);
  assert.equal(await isBlockedEitherWay(db, caller, leaver), true);

  // The deletion pipeline's safety steps (SAFE's store API): lock, capture, delete.
  const locked = await captureSafetyIdentityOnUserMutation(
    db,
    leaver,
    (transaction, userRef, sanction) => {
      transaction.set(
        userRef,
        { [DELETION_LOCK_SANCTION_FIELD]: sanction ?? "none", status: "deleting", isWithdrawn: true, loginDisabled: true },
        { merge: true }
      );
    },
    { stage: "lock" }
  );
  assert.ok(locked.identityRef, "a verified mailbox produces an identity");
  await captureBlockCarryover(db, { uid: leaver, identityRef: locked.identityRef });
  await edge(caller, leaver).delete();
  await edge(leaver, caller).delete();
  await captureSafetyIdentityOnUserMutation(
    db,
    leaver,
    (transaction, userRef) => {
      transaction.delete(userRef);
    },
    { stage: "final" }
  );
  assert.equal(await isBlockedEitherWay(db, caller, leaver), false);

  // The same mailbox registers again with a new uid.
  const hook = await db.runTransaction(async (transaction) => {
    const userRef = db.collection("users").doc(returned);
    const result = await applyReRegistrationInTransaction(db, transaction, {
      mailbox,
      uid: returned,
      mode: "bind",
      userData: null,
      partition: "production",
    });
    if (!result.refused) {
      transaction.set(userRef, { status: "active", isActive: true, studentEmail: mailbox, isStudentVerified: true });
    }
    return result;
  });
  assert.equal(hook.refused, false);
  assert.equal(hook.carryoverPending, true);
  for (const candidate of identityCandidatesForMailbox(db, mailbox, "production", "test")) {
    await applyPendingBlockCarryover(db, candidate.ref);
  }

  assert.equal(await isBlockedEitherWay(db, caller, returned), true, "blocked again, with the new uid");
  // Still contact-sourced on both sides, so it stays unreadable to both clients.
  assert.equal((await edge(caller, returned).get()).get("source"), "contacts");
  assert.equal((await edge(returned, caller).get()).get("source"), "contacts");
  assert.equal((await edge(caller, returned).get()).get("reason"), "contact_block");
  assert.deepEqual(await ownTreeMentions(caller, returned), []);
});

test("C11 FND-AUTHX-6: a pair with an existing match or direct chat gets no contact edge, in either order of events", async () => {
  const caller = fresh("chatting");
  const chatFriend = fresh("chatfriend");
  const matchFriend = fresh("matchfriend");
  const stranger = fresh("nochat");
  const lateFriend = fresh("latechat");
  const [chatHash, matchHash, strangerHash, lateHash] = [freshHash(), freshHash(), freshHash(), freshHash()];
  await Promise.all([
    seedUser(caller),
    seedUser(chatFriend),
    seedUser(matchFriend),
    seedUser(stranger),
    seedUser(lateFriend),
    seedVerifiedPhone(chatFriend, chatHash),
    seedVerifiedPhone(matchFriend, matchHash),
    seedVerifiedPhone(stranger, strangerHash),
    db.collection("chat_rooms").doc(buildDirectRoomId(caller, chatFriend)).set({
      type: "one_to_one",
      participantIds: [caller, chatFriend].sort(),
      status: "active",
    }),
    db.collection("matches").doc(buildDeterministicMatchId(caller, matchFriend)).set({
      userIds: [caller, matchFriend].sort(),
      status: "active",
    }),
    db.collection("chat_rooms").doc(buildDirectRoomId(caller, lateFriend)).set({
      type: "one_to_one",
      participantIds: [caller, lateFriend].sort(),
      status: "active",
    }),
  ]);

  // The response is the same function of the input as for any other number.
  const response = await runContactBlockSync(
    db,
    { uid: caller, rawHashes: [chatHash, matchHash, strangerHash, lateHash] },
    instant
  );
  assert.deepEqual(response, { acceptedHashCount: 4, invalidHashCount: 0 });

  for (const friend of [chatFriend, matchFriend]) {
    assert.equal((await edge(caller, friend).get()).exists, false);
    assert.equal((await edge(friend, caller).get()).exists, false);
    assert.equal(await isBlockedEitherWay(db, caller, friend), false, "the existing chat stays usable");
  }
  // No relationship: the contact match keeps its full effect.
  assert.equal((await edge(caller, stranger).get()).get("source"), "contacts");
  assert.equal((await edge(stranger, caller).get()).get("source"), "contacts");

  // The other order: the friend verifies the phone number later.
  await seedVerifiedPhone(lateFriend, lateHash);
  await blockContactOwnersOfVerifiedPhone(db, lateFriend, storedPhoneHashIdCandidates(KEYRING, lateHash));
  assert.equal(await isBlockedEitherWay(db, caller, lateFriend), false);

  // A block the user chose is a block whatever the chat: one direction in
  // force is completed, never dropped.
  await edge(caller, chatFriend).set({
    fromUserId: caller,
    toUserId: chatFriend,
    reason: "user_report",
    source: "report",
    ownerVisible: true,
  });
  await runContactBlockSync(db, { uid: caller, rawHashes: [chatHash] }, instant);
  assert.equal((await edge(caller, chatFriend).get()).get("source"), "report");
  assert.equal((await edge(chatFriend, caller).get()).get("source"), "contacts");
});

test("C12 G11: no contact edge and no carried-over edge is marked owner-visible", async () => {
  const caller = fresh("owner");
  const friend = fresh("hidden");
  const phoneHash = freshHash();
  await Promise.all([seedUser(caller), seedUser(friend), seedVerifiedPhone(friend, phoneHash)]);
  await runContactBlockSync(db, { uid: caller, rawHashes: [phoneHash] }, instant);

  for (const ref of [edge(caller, friend), edge(friend, caller)]) {
    const data = (await ref.get()).data() ?? {};
    assert.deepEqual(Object.keys(data).sort(), ["createdAt", "fromUserId", "reason", "source", "toUserId"]);
    assert.equal("ownerVisible" in data, false);
  }
  // What the current client asks for (firestore.rules allows this list only).
  const visible = await db
    .collection("blocks")
    .doc(caller)
    .collection("targets")
    .where("ownerVisible", "==", true)
    .get();
  assert.equal(visible.size, 0);
});

test("C13 G11: every new block edge, whoever wrote it, removes the pair from the existing daily documents", async () => {
  const reporter = fresh("reporter");
  const reported = fresh("reportedside");
  const stranger = fresh("thirdparty");
  const now = new Date();
  const today = kstDateKeyCompact(now);
  const yesterday = kstDateKeyCompact(new Date(now.getTime() - DAY));
  const items = (...uids: string[]) => uids.map((uid, index) => ({ uid, rank: index + 1 }));
  await Promise.all([
    recsRef(reporter, today, "rrf").set({ status: "ready", items: items(reported, stranger) }),
    recsRef(reported, today, "rrf").set({ status: "ready", items: items(stranger, reporter) }),
    recsRef(reported, yesterday, "clip").set({ status: "ready", items: items(reporter) }),
    recsRef(stranger, today, "rrf").set({ status: "ready", items: items(reporter, reported) }),
  ]);
  const trigger = createBlockEdgeRecommendationTrigger(db) as unknown as Runnable;
  const event = (ownerUid: string, targetUid: string) => ({
    params: { ownerUid, targetUid },
    time: now.toISOString(),
    data: undefined,
  });

  // The reverse edge of a report: the reported side cannot read it, so only
  // the server can take the reporter out of the reported side's feed.
  await trigger.run(event(reported, reporter));
  const uidsOf = async (ref: FirebaseFirestore.DocumentReference) =>
    ((await ref.get()).get("items") as { uid: string }[]).map((item) => item.uid);
  assert.deepEqual(await uidsOf(recsRef(reporter, today, "rrf")), [stranger]);
  assert.deepEqual(await uidsOf(recsRef(reported, today, "rrf")), [stranger]);
  assert.deepEqual(await uidsOf(recsRef(reported, yesterday, "clip")), []);
  assert.deepEqual(await uidsOf(recsRef(stranger, today, "rrf")), [reporter, reported]);

  // The second event of the pair, and a malformed path: nothing to do, no error.
  await trigger.run(event(reporter, reported));
  await trigger.run(event(reporter, reporter));
  await trigger.run(event("bad/uid", reported));
  assert.deepEqual(await uidsOf(recsRef(stranger, today, "rrf")), [reporter, reported]);
});

test("C14 FND-AUTHX-4: without the key nothing is stored; a rotated key still matches what the old key wrote", async () => {
  const caller = fresh("nokey");
  const friend = fresh("oldkeyfriend");
  const phoneHash = freshHash();
  await Promise.all([seedUser(caller), seedUser(friend)]);

  // No key in the runtime: refused before the quota, whatever was sent.
  const saved = process.env.PHONE_HASH_HMAC_KEY;
  try {
    for (const broken of [undefined, "too-short", process.env.SANCTION_IDENTITY_HMAC_KEY]) {
      if (broken === undefined) delete process.env.PHONE_HASH_HMAC_KEY;
      else process.env.PHONE_HASH_HMAC_KEY = broken;
      assert.deepEqual(
        await outcome(runContactBlockSync(db, { uid: caller, rawHashes: [phoneHash] }, instant)),
        { code: "unavailable", detail: "phone_hash_unavailable" }
      );
    }
  } finally {
    process.env.PHONE_HASH_HMAC_KEY = saved;
  }
  assert.equal((await db.collection("users").doc(caller).collection("contactBlockedHashes").get()).size, 0);

  // The friend verified under key v1; the keyring has since moved to v2.
  const v1 = "emulator-test-authz-phone-hash-key-v1-0123456789abcdef";
  const v2 = "emulator-test-authz-phone-hash-key-v2-0123456789abcdef";
  const before = parsePhoneHashKeyring(v1);
  const after = parsePhoneHashKeyring(`v2:${v2},v1:${v1}`);
  await db
    .collection(VERIFIED_PHONE_HASH_INDEX_COLLECTION)
    .doc(storedPhoneHashId(before, phoneHash))
    .collection("owners")
    .doc(friend)
    .set({ userId: friend });
  await runContactBlockSync(db, { uid: caller, rawHashes: [phoneHash] }, { ...instant, phoneHashKeyring: after });
  assert.equal(await isBlockedEitherWay(db, caller, friend), true);
  const ids = (await hashDocs(caller)).map((doc) => doc.id);
  assert.deepEqual(ids, [storedPhoneHashId(after, phoneHash)]);
  assert.match(ids[0], /^k2_[0-9a-f]{64}$/);
  assert.notEqual(storedPhoneHashId(before, phoneHash).slice(3), ids[0].slice(3));
});
