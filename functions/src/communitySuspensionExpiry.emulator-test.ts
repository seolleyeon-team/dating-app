/**
 * FND-MOD-2 — the end of a timed suspension is applied on the server clock:
 * the 15-minute sweep (`runEndedSuspensionSweep`) and the user callable
 * `refreshMyAccountState`, against the Firestore emulator.
 *
 * What the security rules read for a direct write is the STORED status
 * (`callerAccountIsActive`), so every assertion here is about the stored
 * document, not about the classifier.
 *
 * The sweep queries every users document with a passed `suspensionEndsAt`:
 * run this suite in a session of its own (repo root, JDK 21):
 *   bash .tmp/lead-tools/bin/emu.sh firestore demo-mod3-expiry \
 *     "node --test functions/.audit-lib-mod3/communitySuspensionExpiry.emulator-test.js"
 */
import assert from "node:assert/strict";
import test from "node:test";

import { getFirestore, Timestamp } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
process.env.SANCTION_IDENTITY_HMAC_KEY = "emulator-only-mod3-expiry-key-0123456789abcdef";

// index.ts performs initializeApp(); only import here.
import { refreshMyAccountState } from "./index";
import { refreshAccountStateOf } from "./accountStateRefresh";
import { classifyAccountState } from "./accountStatePolicy";
import { CALLABLE_ACCOUNT_STATE_POLICY } from "./callableAccountStatePolicy";
import { submitSafetyAppeal } from "./safety/appeals";
import { SAFETY_APPEAL_COLLECTION } from "./safety/identity";
import { confirmSafetySanction, setInvestigationRestriction } from "./safety/store";
import { kstDateKeyCompact } from "./shared/kstDate";
import { normaliseEndedSuspensionOf, runEndedSuspensionSweep } from "./safety/suspensionExpiry";

type Runnable = { run: (request: unknown) => Promise<unknown> };

const db = getFirestore();
const HOUR = 3600_000;
const T0 = Date.now();
let seq = 0;
const fresh = (p: string) => `${p}_mod3ex_${T0.toString(36)}_${++seq}`;
const mailbox = () => `m3e${T0.toString(36)}x${++seq}@yonsei.ac.kr`;

const users = () => db.collection("users");
const userDoc = async (uid: string) => (await users().doc(uid).get()).data() ?? {};

/** An account with a verified mailbox (it gets a safety identity with its first sanction). */
async function seedBound(uid = fresh("u")) {
  await users().doc(uid).set({
    kakaoUserId: uid, nickname: uid, status: "active", isActive: true, isStudentVerified: true, studentEmail: mailbox(),
  });
  return uid;
}

/** An account WITHOUT a mailbox: its sanction lives on the document only. */
async function seedDocBorneSuspension(endsAtMs: number, extra: Record<string, unknown> = {}) {
  const uid = fresh("d");
  await users().doc(uid).set({
    kakaoUserId: uid, nickname: uid, status: "suspended", isActive: false, loginDisabled: true,
    moderationActionType: "temporary_suspension", moderationCategoryCode: "spam_or_fraud",
    moderationActionedAt: Timestamp.fromMillis(T0 - HOUR), moderationAppealChannel: "in_app_appeal",
    suspensionEndsAt: Timestamp.fromMillis(endsAtMs),
    ...extra,
  });
  return uid;
}

const suspend = (uid: string, endsAtMs: number | null, nowMs = T0) =>
  confirmSafetySanction(db, {
    sanctionId: fresh("s"), subject: { uid }, kind: "suspension", categoryCode: "harassment",
    ...(endsAtMs === null ? {} : { endsAtMs }),
  }, { nowMs });

/** What the security rules read: the stored status alone, no clock. */
const storedActive = (data: Record<string, unknown>) => classifyAccountState(data, 0) === "active";

test("E1 sweep: an ended timed suspension is lifted on the stored document; a running one, an indefinite one and a ban are not", async () => {
  const ended = await seedBound();
  const running = await seedBound();
  const indefinite = await seedBound();
  const banned = await seedBound();
  await suspend(ended, T0 + 2 * HOUR);
  await suspend(running, T0 + 48 * HOUR);
  await suspend(indefinite, null);
  await confirmSafetySanction(db, { sanctionId: fresh("s"), subject: { uid: banned }, kind: "permanent_ban", categoryCode: "harassment" }, { nowMs: T0 });
  const docBorne = await seedDocBorneSuspension(T0 + 2 * HOUR);

  // Before the end: nothing is due.
  const early = await runEndedSuspensionSweep(db, { nowMs: T0 + HOUR });
  assert.equal(early.restored, 0);
  assert.equal(storedActive(await userDoc(ended)), false);

  const nowMs = T0 + 3 * HOUR;
  // The classifier already reads the account as active; the stored status the rules read does not.
  assert.equal(classifyAccountState(await userDoc(ended), nowMs), "active");
  assert.equal(storedActive(await userDoc(ended)), false, "BUG shape: direct writes stay refused until something normalises the document");

  const stats = await runEndedSuspensionSweep(db, { nowMs });
  assert.equal(stats.failed, 0);
  assert.ok(stats.restored >= 2, `restored ${stats.restored}`);

  for (const uid of [ended, docBorne]) {
    const data = await userDoc(uid);
    assert.equal(data.status, "active", uid);
    assert.equal(data.isActive, true);
    assert.equal(data.loginDisabled, false);
    assert.equal(storedActive(data), true, "the rules accept direct writes again");
    for (const gone of ["suspensionEndsAt", "moderationSanctionId", "moderationCategoryCode", "moderationAppealChannel"]) {
      assert.equal(gone in data, false, `${gone} is removed with the suspension`);
    }
  }
  const runningData = await userDoc(running);
  assert.equal(runningData.status, "suspended");
  assert.equal((runningData.suspensionEndsAt as Timestamp).toMillis(), T0 + 48 * HOUR);
  assert.equal((await userDoc(indefinite)).status, "suspended", "an indefinite suspension has no end the sweep could reach");
  assert.equal((await userDoc(indefinite)).moderationActionType, "indefinite_suspension");
  assert.equal((await userDoc(banned)).status, "banned");

  // Idempotent: a restored document has left the query.
  const again = await runEndedSuspensionSweep(db, { nowMs });
  assert.equal(again.restored, 0);
  assert.equal(again.failed, 0);
});

test("E2 only the ended suspension is lifted: another sanction in force, an operator restriction and a legacy flag keep the account restricted", async () => {
  const nowMs = T0 + 3 * HOUR;

  // (a) an operator's investigation restriction outlasts the ended suspension.
  const restricted = await seedBound();
  const first = await suspend(restricted, T0 + 2 * HOUR);
  const restrictionId = fresh("ri");
  await setInvestigationRestriction(db, {
    sanctionId: restrictionId, subject: { uid: restricted }, categoryCode: "under_investigation",
    endsAtMs: null, effect: "suspend_account", endConditionCode: "operator_review",
  }, { nowMs: T0 });
  // The document still shows the timed suspension (as if the restriction had
  // not reached it): the sweep must write the restriction, never "active".
  await users().doc(restricted).set({
    status: "suspended", moderationActionType: "temporary_suspension", moderationSanctionId: first.sanctionId,
    moderationCategoryCode: "harassment", suspensionEndsAt: Timestamp.fromMillis(T0 + 2 * HOUR),
  }, { merge: true });
  // (b) a second, longer suspension.
  const twice = await seedBound();
  await suspend(twice, T0 + 2 * HOUR);
  await suspend(twice, T0 + 72 * HOUR);
  // (c) a ban decided while the timed suspension ran; the stale end time is in the query range.
  const banned = await seedBound();
  await suspend(banned, T0 + 2 * HOUR);
  await confirmSafetySanction(db, { sanctionId: fresh("s"), subject: { uid: banned }, kind: "permanent_ban", categoryCode: "harassment" }, { nowMs: T0 });
  await users().doc(banned).set({ suspensionEndsAt: Timestamp.fromMillis(T0 + 2 * HOUR) }, { merge: true });
  // (d) no identity; a legacy flag would survive the end of the suspension.
  const flagged = await seedDocBorneSuspension(T0 + 2 * HOUR, { isBanned: true });
  // (e) no identity; the account is being deleted (the deletion lock owns `status`).
  const deleting = await seedDocBorneSuspension(T0 + 2 * HOUR, { status: "deleting", isWithdrawn: true });

  const stats = await runEndedSuspensionSweep(db, { nowMs });
  assert.equal(stats.failed, 0);

  const a = await userDoc(restricted);
  assert.equal(a.status, "suspended");
  assert.equal(a.moderationActionType, "investigation_restriction", "the restriction that is still in force is what the document carries now");
  assert.equal(a.moderationSanctionId, restrictionId);
  assert.equal("suspensionEndsAt" in a, false);

  const b = await userDoc(twice);
  assert.equal(b.status, "suspended");
  assert.equal((b.suspensionEndsAt as Timestamp).toMillis(), T0 + 72 * HOUR, "the longer suspension keeps its own end");

  assert.equal((await userDoc(banned)).status, "banned");
  assert.equal((await userDoc(banned)).moderationActionType, "permanent_ban");
  assert.equal((await userDoc(flagged)).status, "suspended", "never written as restored while another flag restricts");
  assert.equal((await userDoc(deleting)).status, "deleting");

  // Each of them one by one, and again: nothing changes.
  for (const uid of [restricted, twice, banned, flagged, deleting]) {
    assert.notEqual(await normaliseEndedSuspensionOf(db, uid, { nowMs }), "restored", uid);
    assert.equal(storedActive(await userDoc(uid)), false, uid);
  }
});

test("E3 an account with an identity whose ended suspension is NOT a record of the store is normalised too", async () => {
  // The identity exists (a warning), the suspension was written on the document only.
  const uid = await seedBound();
  await confirmSafetySanction(db, { sanctionId: fresh("w"), subject: { uid }, kind: "warning", categoryCode: "spam_or_fraud" }, { nowMs: T0 });
  await users().doc(uid).set({
    status: "suspended", isActive: false, loginDisabled: true, moderationActionType: "temporary_suspension",
    suspensionEndsAt: Timestamp.fromMillis(T0 + 2 * HOUR),
  }, { merge: true });
  assert.equal(await normaliseEndedSuspensionOf(db, uid, { nowMs: T0 + HOUR }), "unchanged", "not ended yet");
  assert.equal(await normaliseEndedSuspensionOf(db, uid, { nowMs: T0 + 3 * HOUR }), "restored");
  assert.equal(storedActive(await userDoc(uid)), true);
  assert.equal(await normaliseEndedSuspensionOf(db, uid, { nowMs: T0 + 3 * HOUR }), "unchanged", "idempotent");
});

test("E4 race: the lift of an ended suspension against a sanction confirmed at the same moment and against a concurrent client write", async () => {
  const nowMs = T0 + 3 * HOUR;
  // (a) sweep ∥ ban: whichever commits first, the account ends banned.
  for (let round = 0; round < 3; round += 1) {
    const uid = await seedBound();
    await suspend(uid, T0 + 2 * HOUR);
    await Promise.all([
      normaliseEndedSuspensionOf(db, uid, { nowMs }),
      confirmSafetySanction(db, { sanctionId: fresh("s"), subject: { uid }, kind: "permanent_ban", categoryCode: "harassment" }, { nowMs }),
    ]);
    const data = await userDoc(uid);
    assert.equal(data.status, "banned", `round ${round}`);
    assert.equal(data.moderationActionType, "permanent_ban");
    assert.equal(await normaliseEndedSuspensionOf(db, uid, { nowMs }), "unchanged");
    assert.equal((await userDoc(uid)).status, "banned");
  }
  // (b) lift ∥ lift ∥ a write of another field of the same document: one lift, no lost update.
  const uid = await seedBound();
  await suspend(uid, T0 + 2 * HOUR);
  const [first, second] = await Promise.all([
    normaliseEndedSuspensionOf(db, uid, { nowMs }),
    normaliseEndedSuspensionOf(db, uid, { nowMs }),
    users().doc(uid).set({ pushEnabled: false }, { merge: true }),
  ]);
  assert.deepEqual([first, second].sort(), ["restored", "unchanged"]);
  const data = await userDoc(uid);
  assert.equal(data.status, "active");
  assert.equal(data.pushEnabled, false, "the concurrent write of the owner survives");
});

test("E5 refreshMyAccountState: own state only, normalised first; nothing but codes and times; not a way around a sanction", async () => {
  const policy = CALLABLE_ACCOUNT_STATE_POLICY.refreshMyAccountState;
  assert.equal(policy.gate, "exempt", "a suspended account is exactly who calls it");

  const uid = await seedBound();
  const sanction = await suspend(uid, T0 + 2 * HOUR);
  await db.collection("moderation_audit_logs").doc(sanction.sanctionId).set({
    type: "temporary_suspension", reportedId: uid, reason: "operator words that never reach the user", actorId: "operator-uid",
  });

  const during = await refreshAccountStateOf(db, uid, { nowMs: T0 + HOUR });
  assert.equal(during.state, "suspended");
  assert.equal(during.normalised, false);
  assert.equal(during.storedStatusActive, false);
  assert.deepEqual(during.sanction, { actionType: "temporary_suspension", categoryCode: "harassment", endsAtMs: T0 + 2 * HOUR });
  assert.equal(during.appeal, null);
  assert.deepEqual(Object.keys(during).sort(), ["appeal", "normalised", "restriction", "sanction", "serverNow", "state", "storedStatusActive"]);
  assert.equal(JSON.stringify(during).includes("operator"), false);
  assert.equal((await userDoc(uid)).status, "suspended", "a call before the end changes nothing");

  // The caller's own appeal: status and times, never the text.
  const appealText = "I did not write the message that was reported.";
  const user = await userDoc(uid);
  assert.equal(await submitSafetyAppeal(db, {
    proof: "account_session", uid, userData: user, mailbox: String(user.studentEmail), partition: "production", text: appealText,
  }, { nowMs: T0 + HOUR }), "stored");
  const withAppeal = await refreshAccountStateOf(db, uid, { nowMs: T0 + HOUR + 1000 });
  assert.deepEqual(withAppeal.appeal, {
    status: "open", submittedAtMs: T0 + HOUR, decidedAtMs: null,
    // One second later: the same KST day unless the run straddles midnight.
    submittedToday: kstDateKeyCompact(new Date(T0 + HOUR)) === kstDateKeyCompact(new Date(T0 + HOUR + 1000)),
  });
  assert.equal(JSON.stringify(withAppeal).includes(appealText), false);
  const stored = await db.collection(SAFETY_APPEAL_COLLECTION).where("uid", "==", uid).get();
  assert.equal(stored.size, 1);
  await stored.docs[0].ref.update({ status: "rejected", decidedAt: Timestamp.fromMillis(T0 + HOUR + 5000) });
  const decided = await refreshAccountStateOf(db, uid, { nowMs: T0 + 30 * HOUR });
  assert.equal(decided.appeal?.status, "rejected");
  assert.equal(decided.appeal?.decidedAtMs, T0 + HOUR + 5000);
  assert.equal(decided.appeal?.submittedToday, false, "the next KST day another appeal can be stored");
  // (that call ran after the end: it normalised the document)
  assert.equal(decided.normalised, true);
  assert.equal(decided.state, "active");
  assert.equal(decided.storedStatusActive, true);
  assert.equal(decided.sanction, null);
  assert.equal((await userDoc(uid)).status, "active");
  const repeat = await refreshAccountStateOf(db, uid, { nowMs: T0 + 30 * HOUR });
  assert.equal(repeat.normalised, false);
  assert.equal(repeat.state, "active");

  // A ban and an indefinite suspension are reported, never lifted.
  const banned = await seedBound();
  await confirmSafetySanction(db, { sanctionId: fresh("s"), subject: { uid: banned }, kind: "permanent_ban", categoryCode: "safety_risk" }, { nowMs: T0 });
  const bannedState = await refreshAccountStateOf(db, banned, { nowMs: T0 + 1000 * HOUR });
  assert.equal(bannedState.state, "banned");
  assert.equal(bannedState.normalised, false);
  assert.deepEqual(bannedState.sanction, { actionType: "permanent_ban", categoryCode: "safety_risk", endsAtMs: null });
  assert.equal((await userDoc(banned)).status, "banned");
  const indefinite = await seedBound();
  await suspend(indefinite, null);
  const indefiniteState = await refreshAccountStateOf(db, indefinite, { nowMs: T0 + 1000 * HOUR });
  assert.equal(indefiniteState.state, "suspended");
  assert.deepEqual(indefiniteState.sanction, { actionType: "indefinite_suspension", categoryCode: "harassment", endsAtMs: null });
  assert.equal((await userDoc(indefinite)).status, "suspended");

  // No account document: no state to report as writable, no appeal lookup.
  const ghost = await refreshAccountStateOf(db, fresh("ghost"));
  assert.equal(ghost.storedStatusActive, false);
  assert.equal(ghost.sanction, null);
  assert.equal(ghost.appeal, null);
});

test("E6 the callable acts on request.auth.uid alone: no session is refused, a uid in the request body is ignored", async () => {
  const callable = refreshMyAccountState as unknown as Runnable;
  await assert.rejects(
    callable.run({ data: {}, rawRequest: {} }),
    (error: { code?: string }) => error.code === "unauthenticated",
  );
  const caller = await seedBound();
  const other = await seedDocBorneSuspension(T0 - HOUR);
  const result = await callable.run({ data: { uid: other, userId: other }, auth: { uid: caller, token: {} }, rawRequest: {} }) as Record<string, unknown>;
  assert.equal(result.state, "active");
  assert.equal(result.normalised, false);
  assert.equal((await userDoc(other)).status, "suspended", "another account is neither read nor normalised by this call");
  // The suspended account itself is let through (no active-account gate) and gets its own answer.
  const own = await callable.run({ data: {}, auth: { uid: other, token: {} }, rawRequest: {} }) as Record<string, unknown>;
  assert.equal(own.normalised, true);
  assert.equal(own.state, "active");
  assert.equal((await userDoc(other)).status, "active");
});
