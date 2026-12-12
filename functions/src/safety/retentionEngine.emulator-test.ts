/**
 * Safety retention / purge engine (09 §2.3) against the Firestore emulator:
 * every period at its exact boundary with an injected clock, one obligation
 * ending while another keeps the identity, an open case, a report accepted
 * after the withdrawal, legal hold, the permanent-ban review item (once,
 * extend / end), dependents (block edges, appeals, review items), orphans,
 * the budget + checkpoint resume and a double run.
 *
 * The periods are the owner's policy (30 days / 1 year / 1 year after the end
 * / review at 3 years); this suite proves the engine applies them, not that
 * they are lawful.
 *
 * These tests clear and read whole collections: run them in an emulator
 * session of their own (repo root, JDK 21):
 *   firebase emulators:exec --only firestore --project demo-safe-retention "node --test functions/.audit-lib/safety/retentionEngine.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec --only firestore`.");
}
const HMAC_KEY = "emulator-test-safety-retention-key-0123456789abcdef";
process.env.SANCTION_IDENTITY_HMAC_KEY = HMAC_KEY;
if (getApps().length === 0) {
  initializeApp({ projectId: process.env.GCLOUD_PROJECT ?? "demo-safe-retention" });
}

import { classifyAccountState } from "../accountStatePolicy";
import { SCHEDULER_CHECKPOINT_COLLECTION } from "../goodbyeAutoCompleteSweep";
import { readIdScanCheckpoint } from "../shared/scanCheckpoint";
import { listSafetyAppealsOfIdentity, submitSafetyAppeal } from "./appeals";
import { captureBlockCarryover } from "./blockCarryover";
import {
  SAFETY_APPEAL_COLLECTION,
  SAFETY_BLOCK_CARRYOVER_COLLECTION,
  SAFETY_IDENTITY_COLLECTION,
  SAFETY_RETENTION_REVIEW_COLLECTION,
  SAFETY_SANCTION_COLLECTION,
  computeSafetyIdentityHmac,
  safetyIdentityDocId,
} from "./identity";
import {
  SAFETY_RETENTION_CHECKPOINTS,
  decideRetentionReview,
  legalHoldReviewId,
  listOpenRetentionReviews,
  permanentBanReviewId,
  runSafetyRetention,
} from "./retentionEngine";
import {
  DELETION_LOCK_SANCTION_FIELD,
  applyReRegistrationInTransaction,
  captureSafetyIdentityOnUserMutation,
  confirmSafetySanction,
  liftSafetySanction,
  recordSafetyWarning,
  setIdentityLegalHold,
} from "./store";

const db = getFirestore();
const DAY = 24 * 60 * 60 * 1000;
// A fixed clock: every boundary below is written out as a calendar date.
const T0 = Date.UTC(2027, 0, 15, 3, 0, 0);
const PLUS_1Y = Date.UTC(2028, 0, 15, 3, 0, 0);
const PLUS_3Y = Date.UTC(2030, 0, 15, 3, 0, 0);
let seq = 0;
const fresh = (p: string) => `${p}_saferet_${Date.now().toString(36)}_${++seq}`;
const mailbox = (p: string) => `mbr${p}${Date.now().toString(36)}x${++seq}@yonsei.ac.kr`;

const idOf = (email: string) =>
  safetyIdentityDocId(
    1,
    computeSafetyIdentityHmac({ key: HMAC_KEY, partition: "production", normalizedMailbox: email })
  );
const identityRef = (email: string) => db.collection(SAFETY_IDENTITY_COLLECTION).doc(idOf(email));
const identityDoc = async (email: string) => {
  const snap = await identityRef(email).get();
  return snap.exists ? ((snap.data() ?? {}) as Record<string, unknown>) : null;
};
const userDoc = async (uid: string) =>
  ((await db.collection("users").doc(uid).get()).data() ?? null) as Record<string, unknown> | null;
const sanctionExists = async (id: string) =>
  (await db.collection(SAFETY_SANCTION_COLLECTION).doc(id).get()).exists;
const edgesOf = (email: string) =>
  db.collection(SAFETY_BLOCK_CARRYOVER_COLLECTION).doc(idOf(email)).collection("edges");

async function clearAll() {
  for (const name of [
    SAFETY_IDENTITY_COLLECTION,
    SAFETY_SANCTION_COLLECTION,
    SAFETY_APPEAL_COLLECTION,
    SAFETY_RETENTION_REVIEW_COLLECTION,
  ]) {
    for (;;) {
      const page = await db.collection(name).limit(300).get();
      if (page.empty) break;
      const batch = db.batch();
      for (const doc of page.docs) batch.delete(doc.ref);
      await batch.commit();
    }
  }
  const edges = await db.collectionGroup("edges").get();
  for (const doc of edges.docs) await doc.ref.delete();
  for (const name of Object.values(SAFETY_RETENTION_CHECKPOINTS)) {
    await db.collection(SCHEDULER_CHECKPOINT_COLLECTION).doc(name).delete();
  }
}

async function seedAccount(uid: string, email: string | null) {
  await db.collection("users").doc(uid).set({
    nickname: `nick-${uid}`, status: "active", isActive: true,
    ...(email ? { studentEmail: email, isStudentVerified: true } : {}),
  });
}

/** The deletion pipeline's safety steps: lock, block capture, block deletion, final delete. */
async function withdraw(uid: string, nowMs: number) {
  const locked = await captureSafetyIdentityOnUserMutation(
    db,
    uid,
    (transaction, userRef, sanction) => {
      transaction.set(
        userRef,
        { [DELETION_LOCK_SANCTION_FIELD]: sanction ?? "none", status: "deleting", isWithdrawn: true, loginDisabled: true },
        { merge: true }
      );
    },
    { stage: "lock", nowMs }
  );
  if (locked.identityRef) {
    await captureBlockCarryover(db, { uid, identityRef: locked.identityRef, nowMs });
  }
  const own = await db.collection("blocks").doc(uid).collection("targets").get();
  for (const doc of own.docs) {
    await db.collection("blocks").doc(doc.id).collection("targets").doc(uid).delete();
    await doc.ref.delete();
  }
  await captureSafetyIdentityOnUserMutation(
    db,
    uid,
    (transaction, userRef) => {
      transaction.delete(userRef);
    },
    { stage: "final", nowMs }
  );
}

/** The registration transaction only (the carry-over is left to whoever runs next). */
function register(email: string, uid: string, nowMs: number) {
  return db.runTransaction(async (transaction) => {
    const userRef = db.collection("users").doc(uid);
    const snapshot = await transaction.get(userRef);
    const hook = await applyReRegistrationInTransaction(db, transaction, {
      mailbox: email, uid, mode: "bind", nowMs,
      userData: snapshot.exists ? ((snapshot.data() ?? {}) as Record<string, unknown>) : null,
    });
    if (!hook.refused) {
      transaction.set(userRef, { nickname: `nick-${uid}`, studentEmail: email, isStudentVerified: true }, { merge: true });
    }
    return hook;
  });
}

async function block(from: string, to: string) {
  const doc = (a: string, b: string, source: string) =>
    db.collection("blocks").doc(a).collection("targets").doc(b).set({
      fromUserId: a, toUserId: b, reason: "user_report", source,
      dataPartition: "production", reviewFixture: false, createdAt: Timestamp.fromMillis(T0 - DAY),
    });
  await Promise.all([doc(from, to, "report"), doc(to, from, "report_mutual")]);
}

const run = (nowMs: number, options: { pageSize?: number; budgetMs?: number; clock?: () => number } = {}) =>
  runSafetyRetention(db, { nowMs, ...options });

// ---- tests ------------------------------------------------------------------

test("ordinary withdrawal: kept until the last millisecond of day 30, gone at exactly 30 days; a second run changes nothing", async () => {
  await clearAll();
  const uid = fresh("u_ord");
  const email = mailbox("ord");
  await seedAccount(uid, email);
  await withdraw(uid, T0);
  assert.equal((await identityDoc(email))?.retentionCategory, "ordinary_withdrawal_identity");

  const early = await run(T0 + 30 * DAY - 1);
  assert.equal(early.identitiesDeleted, 0);
  assert.deepEqual(early.identities, { scanned: 1, failed: 0, passComplete: true });
  assert.equal((await identityDoc(email))?.purgeStatus, "retained");

  const due = await run(T0 + 30 * DAY);
  assert.equal(due.identitiesDeleted, 1);
  assert.equal(await identityDoc(email), null);

  const again = await run(T0 + 30 * DAY);
  assert.equal(again.identitiesDeleted, 0);
  assert.equal(again.identities.scanned, 0);
  assert.equal(again.identities.failed, 0);
});

test("ordinary withdrawal then re-registration: the 30-day marker of a live account goes too, the account is untouched, and a later sanction starts a new identity", async () => {
  await clearAll();
  const uid = fresh("u_back");
  const email = mailbox("back");
  await seedAccount(uid, email);
  await withdraw(uid, T0);
  const newUid = fresh("u_back2");
  assert.equal((await register(email, newUid, T0 + DAY)).refused, false);
  const before = await userDoc(newUid);

  assert.equal((await run(T0 + 30 * DAY - 1)).identitiesDeleted, 0);
  assert.equal((await run(T0 + 30 * DAY)).identitiesDeleted, 1);
  assert.deepEqual(await userDoc(newUid), before, "the purge never touches the live account");
  assert.equal(await identityDoc(email), null, "after 30 days nothing links the two accounts");

  const sanctionId = fresh("san");
  const confirmed = await confirmSafetySanction(db, { sanctionId, subject: { uid: newUid }, kind: "warning", categoryCode: "rude_language" }, { nowMs: T0 + 40 * DAY });
  assert.equal(confirmed.identityId, idOf(email));
  assert.deepEqual((await identityDoc(email))?.priorUids, [], "the purged prior uid is not known any more");
});

test("warning / confirmed violation: 1 calendar year from the confirmation; the identity outlives the 30 days because of it and goes with it", async () => {
  await clearAll();
  const uid = fresh("u_warn");
  const email = mailbox("warn");
  await seedAccount(uid, email);
  const warningId = fresh("san");
  await recordSafetyWarning(db, { sanctionId: warningId, subject: { uid }, categoryCode: "rude_language" }, { nowMs: T0 });
  await withdraw(uid, T0 + 5 * DAY);
  // A live account that never withdrew, with a confirmed violation.
  const live = fresh("u_live");
  const liveEmail = mailbox("livewarn");
  await seedAccount(live, liveEmail);
  const violationId = fresh("san");
  await confirmSafetySanction(db, { sanctionId: violationId, subject: { uid: live }, kind: "confirmed_violation", categoryCode: "no_show" }, { nowMs: T0 });

  const afterThirtyDays = await run(T0 + 5 * DAY + 30 * DAY);
  assert.equal(afterThirtyDays.identitiesDeleted, 0, "the ordinary obligation ended, the violation still holds the identity");
  assert.equal((await identityDoc(email))?.retentionCategory, "confirmed_violation");
  assert.equal(((await identityDoc(email))?.expiresAt as Timestamp).toMillis(), PLUS_1Y);

  const justBefore = await run(PLUS_1Y - 1);
  assert.equal(justBefore.sanctionsDeleted, 0);
  assert.equal(await sanctionExists(warningId), true);
  assert.equal(await sanctionExists(violationId), true);

  const atOneYear = await run(PLUS_1Y);
  assert.equal(atOneYear.sanctionsDeleted, 2);
  assert.equal(atOneYear.identitiesDeleted, 2);
  assert.equal(await sanctionExists(warningId), false);
  assert.equal(await sanctionExists(violationId), false);
  assert.equal(await identityDoc(email), null);
  assert.equal(await identityDoc(liveEmail), null);
  assert.equal(classifyAccountState(await userDoc(live), PLUS_1Y), "active");
});

test("suspension record: 1 year after the suspension ENDS (its end time, or an earlier lift); an indefinite suspension in force has no date", async () => {
  await clearAll();
  const timedUid = fresh("u_timed");
  const timedEmail = mailbox("timed");
  const liftedUid = fresh("u_lifted");
  const liftedEmail = mailbox("lifted");
  const openUid = fresh("u_indef");
  const openEmail = mailbox("indef");
  const timedId = fresh("san");
  const liftedId = fresh("san");
  const openId = fresh("san");
  for (const [uid, email] of [[timedUid, timedEmail], [liftedUid, liftedEmail], [openUid, openEmail]]) {
    await seedAccount(uid, email);
  }
  const endsAtMs = T0 + 10 * DAY;
  await confirmSafetySanction(db, { sanctionId: timedId, subject: { uid: timedUid }, kind: "suspension", categoryCode: "harassment", endsAtMs }, { nowMs: T0 });
  await confirmSafetySanction(db, { sanctionId: liftedId, subject: { uid: liftedUid }, kind: "suspension", categoryCode: "harassment", endsAtMs }, { nowMs: T0 });
  await confirmSafetySanction(db, { sanctionId: openId, subject: { uid: openUid }, kind: "suspension", categoryCode: "harassment" }, { nowMs: T0 });
  await liftSafetySanction(db, { sanctionId: liftedId, disposition: "clemency" }, { nowMs: T0 + 3 * DAY });
  for (const uid of [timedUid, liftedUid, openUid]) await withdraw(uid, T0 + 4 * DAY);

  const liftedBoundary = Date.UTC(2028, 0, 18, 3, 0, 0); // lifted on 18 Jan 2027
  const endBoundary = Date.UTC(2028, 0, 25, 3, 0, 0); // ended on 25 Jan 2027
  assert.equal(((await identityDoc(timedEmail))?.expiresAt as Timestamp).toMillis(), endBoundary);
  assert.equal(((await identityDoc(liftedEmail))?.expiresAt as Timestamp).toMillis(), liftedBoundary);
  assert.equal((await identityDoc(openEmail))?.expiresAt, null);

  assert.equal((await run(liftedBoundary - 1)).sanctionsDeleted, 0);
  const first = await run(liftedBoundary);
  assert.equal(first.sanctionsDeleted, 1);
  assert.equal(await sanctionExists(liftedId), false);
  assert.equal(await sanctionExists(timedId), true, "one year after ITS end, not after the confirmation");
  assert.equal((await run(endBoundary - 1)).sanctionsDeleted, 0);
  const second = await run(endBoundary);
  assert.equal(second.sanctionsDeleted, 1);
  assert.equal(second.identitiesDeleted, 1);
  assert.equal(await identityDoc(timedEmail), null);

  const farFuture = await run(T0 + 5 * 366 * DAY);
  assert.equal(farFuture.sanctionsDeleted, 0);
  assert.equal(await sanctionExists(openId), true, "an indefinite suspension that was never lifted is not removed by the clock");
  assert.equal((await register(openEmail, fresh("u_new"), T0 + 5 * 366 * DAY)).restriction.state, "suspended");
});

test("permanent ban: never lifted by the clock; exactly one review item at 3 years; extend needs a bounded new date; end releases the guard", async () => {
  await clearAll();
  const uid = fresh("u_ban");
  const email = mailbox("ban");
  await seedAccount(uid, email);
  const banId = fresh("san");
  await confirmSafetySanction(db, { sanctionId: banId, subject: { uid }, kind: "permanent_ban", categoryCode: "violence" }, { nowMs: T0 });
  await withdraw(uid, T0 + DAY);
  const identity = await identityDoc(email);
  assert.equal(identity?.expiresAt, null);
  assert.equal((identity?.reviewRequiredAt as Timestamp).toMillis(), PLUS_3Y);

  const before = await run(PLUS_3Y - 1);
  assert.equal(before.reviewsCreated, 0);
  assert.equal(before.sanctionsDeleted, 0);
  const due = await run(PLUS_3Y);
  assert.equal(due.reviewsCreated, 1);
  assert.equal(due.sanctionsDeleted, 0);
  assert.equal(due.identitiesDeleted, 0);
  const reviewId = permanentBanReviewId(banId, PLUS_3Y);
  const review = (await db.collection(SAFETY_RETENTION_REVIEW_COLLECTION).doc(reviewId).get()).data();
  assert.equal(review?.kind, "permanent_ban_review");
  assert.equal(review?.status, "open");
  assert.equal(review?.identityId, idOf(email));
  assert.equal(review?.sanctionId, banId);
  assert.equal(JSON.stringify(review).includes(uid), false, "a review item names no uid");
  assert.equal((await identityDoc(email))?.purgeStatus, "review_required");
  assert.equal((await db.collection(SAFETY_SANCTION_COLLECTION).doc(banId).get()).get("reviewStatus"), "pending");
  assert.equal((await register(email, fresh("u_new"), PLUS_3Y + DAY)).refused, true, "the ban is not lifted by the review date");

  // The next runs do not create a second item.
  assert.equal((await run(PLUS_3Y + DAY)).reviewsCreated, 0);
  assert.equal((await run(PLUS_3Y + 2 * DAY)).reviewsCreated, 0);
  assert.equal((await db.collection(SAFETY_RETENTION_REVIEW_COLLECTION).where("identityId", "==", idOf(email)).get()).size, 1);
  assert.deepEqual((await listOpenRetentionReviews(db)).map((entry) => entry.reviewId), [reviewId]);

  // An extension is never open-ended.
  const now = PLUS_3Y + 3 * DAY;
  const extend = (newReviewAtMs: number, reasonCode = "risk_persists") =>
    decideRetentionReview(db, { reviewId, operatorId: "owner_1", decision: { action: "extend", reasonCode, newReviewAtMs } }, { nowMs: now });
  await assert.rejects(extend(now));
  await assert.rejects(extend(now - DAY));
  await assert.rejects(extend(Date.UTC(2033, 0, 19, 3, 0, 0)), "more than one review period away");
  await assert.rejects(extend(now + 30 * DAY, "He is dangerous, keep forever"), "a reason is a code, not free text");
  const nextReview = Date.UTC(2031, 0, 15, 3, 0, 0);
  assert.deepEqual(await extend(nextReview), { decided: true, action: "extend" });
  assert.deepEqual(await extend(nextReview), { decided: false, action: null }, "idempotent");
  const extended = (await db.collection(SAFETY_RETENTION_REVIEW_COLLECTION).doc(reviewId).get()).data();
  assert.equal(extended?.status, "extended");
  assert.equal(extended?.decision.reasonCode, "risk_persists");
  assert.equal((extended?.decision.newReviewAt as Timestamp).toMillis(), nextReview);
  assert.equal(((await identityDoc(email))?.reviewRequiredAt as Timestamp).toMillis(), nextReview);
  assert.equal((await run(nextReview - 1)).reviewsCreated, 0);
  assert.equal((await register(email, fresh("u_new"), nextReview - 1)).refused, true);

  // The new date arrives: a new item; this time retention ends.
  assert.equal((await run(nextReview)).reviewsCreated, 1);
  const secondReviewId = permanentBanReviewId(banId, nextReview);
  assert.notEqual(secondReviewId, reviewId);
  assert.deepEqual(
    await decideRetentionReview(db, { reviewId: secondReviewId, operatorId: "owner_1", decision: { action: "end", reasonCode: "risk_gone" } }, { nowMs: nextReview + DAY }),
    { decided: true, action: "end" }
  );
  const ended = await run(nextReview + DAY);
  assert.equal(ended.sanctionsDeleted, 1);
  assert.equal(ended.identitiesDeleted, 1);
  assert.equal(await sanctionExists(banId), false);
  assert.equal(await identityDoc(email), null);
  assert.equal((await db.collection(SAFETY_RETENTION_REVIEW_COLLECTION).where("identityId", "==", idOf(email)).get()).size, 0, "its review items went with it");
  assert.equal((await register(email, fresh("u_free"), nextReview + 2 * DAY)).refused, false);
});

test("retention reached while a case is open: nothing is purged by the clock; the closure releases it; a report accepted after the withdrawal is found before the purge", async () => {
  await clearAll();
  const uid = fresh("u_case");
  const email = mailbox("case");
  await seedAccount(uid, email);
  const reportRef = db.collection("reports").doc(fresh("rep"));
  await reportRef.set({ reporterId: fresh("r"), reportedId: uid, status: "pending", createdAt: Timestamp.fromMillis(T0 - DAY) });
  await withdraw(uid, T0);
  // No report at the withdrawal; one arrives on day 10 and nobody links it.
  const lateUid = fresh("u_late");
  const lateEmail = mailbox("late");
  await seedAccount(lateUid, lateEmail);
  await withdraw(lateUid, T0);
  const lateReport = db.collection("reports").doc(fresh("rep"));
  await lateReport.set({ reporterId: fresh("r"), reportedId: lateUid, status: "reviewing", createdAt: Timestamp.fromMillis(T0 + 10 * DAY) });
  assert.deepEqual((await identityDoc(lateEmail))?.openCaseIds, []);

  const atThirty = await run(T0 + 30 * DAY);
  assert.equal(atThirty.identitiesDeleted, 0);
  assert.equal(atThirty.keptForOpenCase, 2);
  assert.deepEqual((await identityDoc(lateEmail))?.openCaseIds, [lateReport.id], "the late report was found and linked");
  assert.equal((await identityDoc(lateEmail))?.retentionCategory, "open_case_evidence");
  const longAfter = await run(T0 + 400 * DAY);
  assert.equal(longAfter.identitiesDeleted, 0);
  assert.equal(longAfter.keptForOpenCase, 2);
  assert.equal((await identityDoc(email))?.expiresAt, null);

  // Closed as unsubstantiated: released, and with nothing else to keep it the identity goes in the same run.
  await reportRef.set({ status: "dismissed" }, { merge: true });
  // A closed report of someone else that a legal hold keeps (2026-12-12 closure contract, below).
  const heldReport = db.collection("reports").doc(fresh("rep"));
  await heldReport.set({
    reporterId: fresh("r"), reportedId: fresh("u_other"), status: "dismissed", details: "kept words",
    createdAt: Timestamp.fromMillis(T0 - DAY), legalHold: true,
    caseLegalHold: {
      basisCode: "serious_incident_evidence", ownerRole: "safety_lead",
      reviewAt: Timestamp.fromMillis(T0 + 800 * DAY), setAt: Timestamp.fromMillis(T0), setBy: "op_seed",
    },
  });
  const afterClosure = await run(T0 + 401 * DAY);
  assert.equal(afterClosure.casesReleased, 1);
  assert.equal(afterClosure.identitiesDeleted, 1);
  assert.equal(afterClosure.keptForOpenCase, 1);
  assert.equal(await identityDoc(email), null);
  assert.ok(await identityDoc(lateEmail));
  // Report-closure contract of 2026-12-12: the daily run settles every CLOSED report it finds. A dismissed
  // report that nothing holds is destroyed by the run that released its case…
  assert.equal((await reportRef.get()).exists, false, "a closed report that nothing holds is destroyed by the daily run");
  // …while "the report itself is not this engine's to delete" still holds for a report that is open
  // and for a closed one under a legal hold (kept whole).
  assert.equal((await lateReport.get()).exists, true, "an open report is not this engine's to delete");
  assert.equal((await lateReport.get()).get("status"), "reviewing");
  assert.equal((await heldReport.get()).exists, true, "a closed report under a legal hold is not this engine's to delete");
  assert.equal((await heldReport.get()).get("details"), "kept words");
  assert.equal((await heldReport.get()).get("status"), "dismissed");

  // The other case ends with a confirmed sanction: the identity is kept for the sanction instead.
  await lateReport.set({ status: "resolved" }, { merge: true });
  const banId = fresh("san");
  await confirmSafetySanction(db, { sanctionId: banId, subject: { uid: lateUid }, kind: "permanent_ban", categoryCode: "violence", sourceReportId: lateReport.id }, { nowMs: T0 + 402 * DAY });
  const afterSanction = await run(T0 + 403 * DAY);
  assert.equal(afterSanction.casesReleased, 1);
  assert.equal(afterSanction.identitiesDeleted, 0);
  assert.equal((await identityDoc(lateEmail))?.retentionCategory, "permanent_ban_guard");
});

test("legal hold: blocks every purge whatever the dates say; its review date creates one item; ending the hold lets the other periods decide", async () => {
  await clearAll();
  const uid = fresh("u_hold");
  const email = mailbox("hold");
  await seedAccount(uid, email);
  const warningId = fresh("san");
  await recordSafetyWarning(db, { sanctionId: warningId, subject: { uid }, categoryCode: "rude_language" }, { nowMs: T0 });
  await withdraw(uid, T0 + DAY);
  const holdReviewAt = T0 + 60 * DAY;
  await setIdentityLegalHold(db, { identityId: idOf(email), basisCode: "police_request", ownerId: "owner_1", reviewAtMs: holdReviewAt }, { nowMs: T0 + 2 * DAY });

  const muchLater = await run(T0 + 2 * 366 * DAY);
  assert.equal(muchLater.identitiesDeleted, 0);
  assert.equal(muchLater.sanctionsDeleted, 0, "the expired warning is evidence under the hold");
  assert.equal(muchLater.heldByLegalHold, 1);
  assert.equal(muchLater.reviewsCreated, 1);
  assert.equal(await sanctionExists(warningId), true);
  assert.equal((await identityDoc(email))?.purgeStatus, "blocked_legal_hold");
  const reviewId = legalHoldReviewId(idOf(email), holdReviewAt);
  assert.equal((await db.collection(SAFETY_RETENTION_REVIEW_COLLECTION).doc(reviewId).get()).get("kind"), "legal_hold_review");
  assert.equal((await run(T0 + 2 * 366 * DAY + DAY)).reviewsCreated, 0, "one item per review date");

  assert.deepEqual(
    await decideRetentionReview(db, { reviewId, operatorId: "owner_1", decision: { action: "end", reasonCode: "request_withdrawn" } }, { nowMs: T0 + 2 * 366 * DAY + 2 * DAY }),
    { decided: true, action: "end" }
  );
  assert.equal((await identityDoc(email))?.legalHold, false);
  const released = await run(T0 + 2 * 366 * DAY + 2 * DAY);
  assert.equal(released.sanctionsDeleted, 1);
  assert.equal(released.identitiesDeleted, 1);
  assert.equal(await identityDoc(email), null);
  assert.equal((await db.collection(SAFETY_RETENTION_REVIEW_COLLECTION).doc(reviewId).get()).exists, false);
});

test("dependents: block carry-over edges (and their mirrors), appeals and review items go with the identity; another identity's data is untouched", async () => {
  await clearAll();
  const a = fresh("u_depA");
  const b = fresh("u_depB");
  const c = fresh("u_depC");
  const emailA = mailbox("depa");
  const emailB = mailbox("depb");
  await seedAccount(a, emailA);
  await seedAccount(b, emailB);
  await seedAccount(c, mailbox("depc"));
  await block(a, b);
  await block(a, c);
  const suspensionId = fresh("san");
  await confirmSafetySanction(db, { sanctionId: suspensionId, subject: { uid: a }, kind: "suspension", categoryCode: "harassment", endsAtMs: T0 + 10 * DAY }, { nowMs: T0 });
  assert.equal(
    await submitSafetyAppeal(db, { proof: "account_session", uid: a, userData: await userDoc(a), mailbox: emailA, partition: "production", text: "이의를 신청합니다. 확인해 주세요." }, { nowMs: T0 + DAY }),
    "stored"
  );
  await withdraw(a, T0 + 2 * DAY);
  await withdraw(b, T0 + 2 * DAY);
  assert.deepEqual((await edgesOf(emailA).get()).docs.map((d) => d.id).sort(), [`i_${idOf(emailB)}`, `u_${c}`].sort());
  assert.deepEqual((await edgesOf(emailB).get()).docs.map((d) => d.id), [`i_${idOf(emailA)}`]);

  // B is an ordinary withdrawal: gone at 30 days with its edge AND the mirror A held for it.
  const first = await run(T0 + 2 * DAY + 30 * DAY);
  assert.equal(first.identitiesDeleted, 1);
  assert.equal(await identityDoc(emailB), null);
  assert.equal((await edgesOf(emailB).get()).size, 0);
  assert.deepEqual((await edgesOf(emailA).get()).docs.map((d) => d.id), [`u_${c}`], "A keeps only the edge to the live blocker");
  assert.equal((await listSafetyAppealsOfIdentity(db, idOf(emailA))).length, 1, "A's appeal is kept with A");

  // A goes one year after its suspension ended, with everything that hangs on it.
  const boundary = Date.UTC(2028, 0, 25, 3, 0, 0);
  assert.equal((await run(boundary - 1)).identitiesDeleted, 0);
  const second = await run(boundary);
  assert.equal(second.identitiesDeleted, 1);
  assert.equal(second.sanctionsDeleted, 1);
  assert.equal(await identityDoc(emailA), null);
  assert.equal((await edgesOf(emailA).get()).size, 0);
  assert.equal((await listSafetyAppealsOfIdentity(db, idOf(emailA))).length, 0);
  assert.equal(await sanctionExists(suspensionId), false);
  assert.ok(await userDoc(c), "the live counterpart is untouched");
});

test("orphans: records whose identity is gone are swept when their own period ended; an appeal of an account that then withdrew follows its identity", async () => {
  await clearAll();
  const ghost = safetyIdentityDocId(1, "a".repeat(64));
  const sanctions = db.collection(SAFETY_SANCTION_COLLECTION);
  const expired = fresh("san");
  const notYet = fresh("san");
  const held = fresh("san");
  const base = { schemaVersion: 1, identityId: ghost, kind: "warning", subjectUid: null };
  await sanctions.doc(expired).set({ ...base, expiresAt: Timestamp.fromMillis(T0 - 1), legalHold: false });
  await sanctions.doc(notYet).set({ ...base, expiresAt: Timestamp.fromMillis(T0 + DAY), legalHold: false });
  await sanctions.doc(held).set({ ...base, expiresAt: Timestamp.fromMillis(T0 - 1), legalHold: true });
  const appeals = db.collection(SAFETY_APPEAL_COLLECTION);
  await appeals.doc("ap_orphan").set({ identityId: ghost, uid: null, status: "open" });
  await db.collection(SAFETY_RETENTION_REVIEW_COLLECTION).doc("pb_orphan").set({ identityId: ghost, status: "open" });

  // A live suspended account without a safety identity appeals, then withdraws.
  const uid = fresh("u_orph");
  const email = mailbox("orph");
  await db.collection("users").doc(uid).set({
    studentEmail: email, isStudentVerified: true, status: "suspended", loginDisabled: true, isActive: false,
    moderationActionType: "indefinite_suspension", moderationActionedAt: Timestamp.fromMillis(T0 - DAY),
  });
  assert.equal(
    await submitSafetyAppeal(db, { proof: "account_session", uid, userData: await userDoc(uid), mailbox: email, partition: "production", text: "정지 조치에 이의를 신청합니다." }, { nowMs: T0 }),
    "stored"
  );
  const appealRef = (await appeals.where("uid", "==", uid).get()).docs[0].ref;
  assert.equal((await appealRef.get()).get("identityId"), null);
  const live = await run(T0);
  assert.equal(live.orphanSanctionsDeleted, 1);
  assert.equal(live.orphanAppealsDeleted, 1);
  assert.equal(live.orphanReviewsDeleted, 1);
  assert.equal((await sanctions.doc(expired).get()).exists, false);
  assert.equal((await sanctions.doc(notYet).get()).exists, true);
  assert.equal((await sanctions.doc(held).get()).exists, true, "a held record is never swept");
  assert.equal((await appealRef.get()).exists, true, "the account exists: its appeal stays");

  await withdraw(uid, T0 + DAY);
  const after = await run(T0 + 2 * DAY);
  assert.equal(after.orphanAppealsDeleted, 0);
  assert.equal((await appealRef.get()).get("identityId"), idOf(email), "the open appeal now follows the identity");
  assert.equal((await listSafetyAppealsOfIdentity(db, idOf(email))).length, 1);
});

test("budget and checkpoint: a run that stops early resumes after the last identity it handled; nothing is handled twice and nothing is skipped", async () => {
  await clearAll();
  const emails: string[] = [];
  for (let i = 0; i < 23; i += 1) {
    const uid = fresh("u_bulk");
    const email = mailbox(`bulk${i}`);
    emails.push(email);
    await seedAccount(uid, email);
    await withdraw(uid, T0);
  }
  const kept = mailbox("bulkkeep");
  const keptUid = fresh("u_bulkkeep");
  await seedAccount(keptUid, kept);
  await confirmSafetySanction(db, { sanctionId: fresh("san"), subject: { uid: keptUid }, kind: "permanent_ban", categoryCode: "violence" }, { nowMs: T0 });
  await withdraw(keptUid, T0);

  // A clock that advances one unit per look: the budget is a number of looks.
  const due = T0 + 30 * DAY;
  let deleted = 0;
  let runs = 0;
  let sawPartial = false;
  for (;;) {
    let ticks = 0;
    const summary = await run(due, { pageSize: 5, budgetMs: 9, clock: () => ticks++ });
    runs += 1;
    deleted += summary.identitiesDeleted;
    assert.equal(summary.identities.failed, 0);
    if (!summary.identities.passComplete) {
      sawPartial = true;
      assert.ok(summary.identities.scanned > 0, "every budgeted run makes progress");
      const checkpoint = await readIdScanCheckpoint(db, SAFETY_RETENTION_CHECKPOINTS.identities);
      assert.ok(checkpoint.cursor, "the position is stored for the next run");
    } else {
      break;
    }
    assert.ok(runs < 20, "the scan terminates");
  }
  assert.equal(sawPartial, true, "the budget really interrupted the scan");
  assert.ok(runs >= 3);
  assert.equal(deleted, 23, "each due identity was deleted exactly once across the runs");
  for (const email of emails) assert.equal(await identityDoc(email), null);
  assert.ok(await identityDoc(kept), "the one that is not due was passed over, not deleted");
  assert.equal((await readIdScanCheckpoint(db, SAFETY_RETENTION_CHECKPOINTS.identities)).cursor, null, "a complete pass starts over next time");

  const full = await run(due);
  assert.equal(full.identitiesDeleted, 0);
  assert.deepEqual(full.identities, { scanned: 1, failed: 0, passComplete: true });
  assert.equal(full.sanctions.passComplete, true);
  assert.equal(full.appeals.passComplete, true);
  assert.equal(full.reviews.passComplete, true);
});

test("the daily run also finishes what a sign-in would: an ended timed suspension is normalised, a pending block carry-over is applied", async () => {
  await clearAll();
  const uid = fresh("u_norm");
  const email = mailbox("norm");
  await seedAccount(uid, email);
  const endsAtMs = T0 + 3 * DAY;
  await confirmSafetySanction(db, { sanctionId: fresh("san"), subject: { uid }, kind: "suspension", categoryCode: "spam", endsAtMs }, { nowMs: T0 });

  const blocked = fresh("u_carry");
  const blocker = fresh("u_carryblocker");
  const blockedEmail = mailbox("carry");
  await seedAccount(blocked, blockedEmail);
  await seedAccount(blocker, mailbox("carryblocker"));
  await block(blocker, blocked);
  await withdraw(blocked, T0);
  const returned = fresh("u_carry2");
  const hook = await register(blockedEmail, returned, T0 + DAY);
  assert.equal(hook.carryoverPending, true);
  assert.equal((await identityDoc(blockedEmail))?.blockCarryoverPendingUid, returned);
  assert.equal((await db.collection("blocks").doc(blocker).collection("targets").doc(returned).get()).exists, false);

  const early = await run(endsAtMs - 1);
  assert.equal(early.suspensionsNormalised, 0);
  assert.equal(early.carryoversApplied, 1);
  assert.equal((await db.collection("blocks").doc(blocker).collection("targets").doc(returned).get()).get("source"), "report");
  assert.equal((await db.collection("blocks").doc(returned).collection("targets").doc(blocker).get()).get("source"), "report_mutual");
  assert.equal((await identityDoc(blockedEmail))?.blockCarryoverPendingUid, null);
  assert.equal((await userDoc(uid))?.status, "suspended");

  const atEnd = await run(endsAtMs);
  assert.equal(atEnd.suspensionsNormalised, 1);
  assert.equal(atEnd.carryoversApplied, 0);
  const normalised = await userDoc(uid);
  assert.equal(normalised?.status, "active");
  assert.equal(normalised?.loginDisabled, false);
  assert.equal(normalised?.isActive, true);
  assert.equal(normalised?.suspensionEndsAt, undefined);
  assert.equal((await run(endsAtMs + DAY)).suspensionsNormalised, 0, "idempotent");
});
