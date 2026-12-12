/**
 * MOD M5 / M6 — what the safety retention run does with the moderation
 * module's own records, on the real Firestore engine:
 *   - a content-hide job (author uid) and its `items` (document paths) live
 *     exactly as long as the sanction record they enforce; a job from before
 *     the safety store lives one calendar year from its creation; an
 *     unfinished job and a job under a legal hold are kept;
 *   - a used / expired appeal ticket is purged;
 *   - the retention-review console: an extension needs a reason code and a
 *     bounded new review date, an end releases the record to the clock.
 *
 * Console callables are built from the factories index.ts uses (Auth is a
 * recorder). The retention run scans whole collections and resumes from
 * checkpoints, so this suite needs its own emulator session:
 *   npx firebase-tools emulators:exec --only firestore --project demo-mod-retention \
 *     "node --test functions/<outDir>/communityModerationRetention.emulator-test.js"
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import type { Auth } from "firebase-admin/auth";
import { getFirestore, Timestamp, type DocumentReference } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
process.env.SANCTION_IDENTITY_HMAC_KEY = "emulator-only-mod-retention-key-0123456789abcdef";

// index.ts performs initializeApp(); only import here.
import { reportAndBlockUser } from "./index";
import { createCommunityModerationCallables, reportSanctionId } from "./communityModeration";
import { createCommunitySafetyConsoleCallables } from "./communityModerationSafety";
import {
  CONTENT_HIDE_ITEM_COLLECTION,
  CONTENT_HIDE_JOB_COLLECTION,
  contentHideJobId,
} from "./communityContentHideJob";
import { SCHEDULER_CHECKPOINT_COLLECTION } from "./goodbyeAutoCompleteSweep";
import { SAFETY_APPEAL_TICKET_COLLECTION, issueSafetyAppealTicket } from "./safety/appeals";
import {
  SAFETY_IDENTITY_COLLECTION,
  SAFETY_RETENTION_REVIEW_COLLECTION,
  SAFETY_SANCTION_COLLECTION,
} from "./safety/identity";
import { SAFETY_RETENTION_CHECKPOINTS, runSafetyRetention } from "./safety/retentionEngine";
import {
  DELETION_LOCK_SANCTION_FIELD,
  captureSafetyIdentityOnUserMutation,
  confirmSafetySanction,
  resolveSafetyIdentityForUid,
} from "./safety/store";

type Runnable = { run: (request: unknown) => Promise<unknown> };
type Result = Record<string, unknown>;
const db = getFirestore();
const DAY = 24 * 3600_000;
const T0 = Date.now();
let seq = 0;
const fresh = (p: string) => `${p}_modret_${T0.toString(36)}_${++seq}`;
const mailbox = () => `mdr${T0.toString(36)}x${++seq}@yonsei.ac.kr`;

const auth = {
  async updateUser() { return {}; },
  async revokeRefreshTokens() { /* recorder only */ },
} as unknown as Auth;
const callables = {
  ...createCommunityModerationCallables({ firestore: db, auth }),
  ...createCommunitySafetyConsoleCallables({ firestore: db, auth }),
};
type Name = keyof typeof callables;
function call(name: Name, authContext: unknown, data: Record<string, unknown> = {}) {
  return (callables[name] as unknown as Runnable).run({ data, auth: authContext, rawRequest: {} }) as Promise<Result>;
}
const asOperator = (uid: string) => ({ uid, token: { operations: true } });
async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    const e = error as { code?: string; details?: { detail?: string } };
    return { code: String(e.code), detail: e.details?.detail ?? null };
  }
  return { code: "ok", detail: null };
}

async function seedUser(uid: string, email: string | null = mailbox()) {
  await db.collection("users").doc(uid).set({
    kakaoUserId: uid, nickname: uid, status: "active", isActive: true, isStudentVerified: true,
    ...(email ? { studentEmail: email } : {}),
  });
  return email;
}
async function seedOperator() {
  const uid = fresh("op");
  await db.collection("users").doc(uid).set({ nickname: uid, status: "active", isActive: true, accountType: "operations" });
  await db.collection("admin").doc(uid).set({ accountType: "operations", active: true });
  return uid;
}
async function withdraw(uid: string) {
  await captureSafetyIdentityOnUserMutation(db, uid, (transaction, userRef, sanction) => {
    transaction.set(userRef, {
      [DELETION_LOCK_SANCTION_FIELD]: sanction ?? "none", status: "deleting", isWithdrawn: true, loginDisabled: true,
    }, { merge: true });
  }, { stage: "lock" });
  await captureSafetyIdentityOnUserMutation(db, uid, (transaction, userRef) => {
    transaction.delete(userRef);
  }, { stage: "final" });
}
/** A whole retention run from the first document (earlier runs' checkpoints dropped). */
async function run(nowMs: number) {
  for (const name of Object.values(SAFETY_RETENTION_CHECKPOINTS)) {
    await db.collection(SCHEDULER_CHECKPOINT_COLLECTION).doc(name).delete();
  }
  return runSafetyRetention(db, { nowMs });
}
const jobRef = (id: string) => db.collection(CONTENT_HIDE_JOB_COLLECTION).doc(id);
const itemsOf = async (ref: DocumentReference) => (await ref.collection(CONTENT_HIDE_ITEM_COLLECTION).get()).size;
const exists = async (ref: DocumentReference) => (await ref.get()).exists;

/** A finished job as the hide runner leaves it, with two `items`. */
async function seedJob(id: string, data: Record<string, unknown>) {
  const ref = jobRef(id);
  await ref.set({
    userId: fresh("author"), dataPartition: "production", reportId: fresh("rep"),
    status: "done", phase: "done", hiddenPosts: 1, hiddenComments: 1, ...data,
  });
  await ref.collection(CONTENT_HIDE_ITEM_COLLECTION).doc("i1").set({ path: `bamboo_posts/${fresh("p")}`, kind: "post" });
  await ref.collection(CONTENT_HIDE_ITEM_COLLECTION).doc("i2").set({ path: `bamboo_posts/${fresh("p")}/comments/${fresh("k")}`, kind: "comment" });
  return ref;
}

test("M1 [M6] the hide job of a console sanction is kept while its sanction record exists, waits for the content decision when the sanction is overturned, and is then deleted with its items", async () => {
  const op = await seedOperator();
  const reporter = fresh("a");
  const author = fresh("b");
  await seedUser(reporter);
  await seedUser(author);
  // two mapped Bamboo posts and one mapped comment of the author (P0-3 layout)
  const posts = [fresh("post"), fresh("post")];
  for (const id of posts) {
    await db.collection("bamboo_posts").doc(id).set({ content: "post", isDeleted: false, likeCount: 0 });
    await db.collection("bamboo_post_authors").doc(id).set({ ownerUid: author, postId: id });
  }
  const parent = fresh("parent");
  const comment = fresh("comment");
  await db.collection("bamboo_posts").doc(parent).set({ content: "someone else's post", isDeleted: false });
  await db.collection("bamboo_posts").doc(parent).collection("comments").doc(comment).set({ content: "comment", isDeleted: false });
  await db.collection("bamboo_comment_authors").doc(`${parent}_${comment}`).set({ ownerUid: author, postId: parent, commentId: comment });

  const filed = await (reportAndBlockUser as unknown as Runnable).run({
    data: { reportedUserId: author, reason: "harassment", source: "profile" }, auth: { uid: reporter, token: {} }, rawRequest: {},
  }) as Result;
  const reportId = String(filed.reportId);
  const createdMs = ((await db.collection("reports").doc(reportId).get()).get("createdAt") as Timestamp).toMillis();
  // FND-MOD-3: a sanction alone hides nothing. Hiding everything the account
  // wrote is an explicit decision with a recorded safety need.
  const decided = await call("decideCommunityReport", asOperator(op), {
    reportId, decision: "ban", reason: "severe — operator words", contentAction: "hide_all", safetyNeedCode: "ongoing_harassment",
  });
  assert.equal(decided.hiddenPosts, 2);
  assert.equal(decided.hiddenComments, 1);
  assert.equal(decided.contentHideComplete, true);

  // The decision ids are salted with the report's creation time (a later
  // report of the same pair reuses the report id, never the decision ids).
  const sanctionId = reportSanctionId(reportId, createdMs);
  assert.equal(decided.sanctionId, sanctionId);
  const job = jobRef(contentHideJobId(sanctionId));
  const stored = (await job.get()).data() ?? {};
  assert.equal(stored.status, "done");
  assert.equal(stored.userId, author);
  assert.equal(stored.sanctionId, sanctionId);
  assert.equal(stored.scope, "all_content");
  assert.equal(stored.basisKind, "safety_need");
  assert.equal(stored.basisCode, "ongoing_harassment");
  assert.equal((await db.collection("reports").doc(reportId).get()).exists, false, "the report is destroyed at its decision");
  assert.equal("reportId" in stored, false, "the record of the hide does not point at the destroyed report");
  assert.equal(stored.retentionFollowsSanction, true);
  assert.equal(stored.retentionCategory, "confirmed_violation");
  assert.equal(await itemsOf(job), 3, "one item per hidden document");
  assert.ok(await exists(db.collection(SAFETY_SANCTION_COLLECTION).doc(sanctionId)));

  // The clock alone does nothing while the sanction record is kept (a permanent ban has no end date).
  for (const at of [Date.now(), Date.now() + 400 * DAY, Date.now() + 2 * 366 * DAY]) {
    const summary = await run(at);
    assert.equal(summary.hideJobsDeleted, 0);
    assert.ok(await exists(job));
    assert.equal(await itemsOf(job), 3);
  }

  // The ban is overturned: the sanction record is an immediate purge target.
  const lifted = await call("liftCommunitySanction", asOperator(op), {
    sanctionId, disposition: "overturned", includePermanentBan: true, reason: "decision reversed",
  });
  assert.equal(lifted.lifted, true);
  // FND-MOD-4: the content hidden for it is not brought back automatically and
  // not forgotten either — it waits for an operator's decision, and the job
  // (the only record of WHAT was hidden) is kept for exactly that.
  const waiting = await run(Date.now());
  assert.equal(await exists(db.collection(SAFETY_SANCTION_COLLECTION).doc(sanctionId)), false, "an overturned sanction record is not kept");
  assert.equal(waiting.hideJobsDeleted, 0);
  assert.equal((await job.get()).get("contentReview"), "pending");
  assert.equal(await itemsOf(job), 3);
  for (const id of posts) assert.equal((await db.collection("bamboo_posts").doc(id).get()).get("isDeleted"), true, "still hidden");
  const restored = await call("decideCommunityHiddenContent", asOperator(op), {
    hideJobId: job.id, decision: "restore", basisCode: "sanction_overturned", reason: "restored with the reversed decision",
  });
  assert.equal(restored.restored, 3);
  assert.equal(restored.complete, true);
  for (const id of posts) assert.equal((await db.collection("bamboo_posts").doc(id).get()).get("isDeleted"), false, "visible again");
  // Decided: one run later the job goes with the sanction record it followed.
  const summary = await run(Date.now());
  assert.equal(summary.hideJobsDeleted, 1);
  assert.equal(await exists(job), false, "the job (author uid) is deleted");
  assert.equal(await exists(db.collection("moderation_audit_logs").doc(`hc_restore_${job.id}`)), false, "the record of the content decision goes with the job");
  assert.equal(await itemsOf(job), 0, "its items (document paths) are deleted with it");
  assert.equal((await run(Date.now())).hideJobsDeleted, 0, "a second run changes nothing");
  assert.equal((await db.collection(CONTENT_HIDE_JOB_COLLECTION).where("userId", "==", author).get()).size, 0);
});

test("M2 [M6] hide jobs by the calendar: a pre-store job lives one year from its creation; a job whose record is gone goes at once; unfinished and held jobs stay", async () => {
  const created = Date.UTC(2027, 0, 15, 3, 0, 0);
  const plusOneYear = Date.UTC(2028, 0, 15, 3, 0, 0);
  const at = Timestamp.fromMillis(created);
  const legacy = await seedJob(fresh("hide_legacy"), { createdAt: at });
  const legacyNoDate = await seedJob(fresh("hide_nodate"), {});
  const orphan = await seedJob(fresh("hide_orphan"), { createdAt: at, sanctionId: fresh("rs_gone"), retentionFollowsSanction: true });
  const unfinished = await seedJob(fresh("hide_running"), { createdAt: at, status: "running", phase: "posts" });
  const held = await seedJob(fresh("hide_held"), { createdAt: at, legalHold: true });
  const heldOrphan = await seedJob(fresh("hide_heldorphan"), {
    createdAt: at, sanctionId: fresh("rs_gone"), retentionFollowsSanction: true, legalHold: true,
  });
  // a job whose sanction record is still kept
  const keptSanction = fresh("rs_kept");
  await db.collection(SAFETY_SANCTION_COLLECTION).doc(keptSanction).set({ kind: "permanent_ban", identityId: null, subjectUid: fresh("u"), status: "active" });
  const following = await seedJob(fresh("hide_following"), { createdAt: at, sanctionId: keptSanction, retentionFollowsSanction: true });

  const before = await run(plusOneYear - 1);
  assert.equal(await exists(legacy), true, "kept until the last millisecond of the year");
  assert.equal(await exists(orphan), false, "no sanction record: nothing left to enforce");
  assert.equal(await itemsOf(orphan), 0);
  assert.equal(before.hideJobsDeleted, 1);

  await run(plusOneYear);
  assert.equal(await exists(legacy), false, "gone at exactly one calendar year");
  assert.equal(await itemsOf(legacy), 0, "with its items");
  for (const [name, ref] of Object.entries({ legacyNoDate, unfinished, held, heldOrphan, following })) {
    assert.equal(await exists(ref), true, `${name} is kept`);
    assert.equal(await itemsOf(ref), 2, `${name} keeps its items`);
  }
  // far later: still the same answer (a second run changes nothing)
  const later = await run(plusOneYear + 5 * 366 * DAY);
  for (const ref of [legacyNoDate, unfinished, held, heldOrphan]) assert.equal(await exists(ref), true);
  assert.equal(later.hideJobsDeleted, 0);
  // the hold is released: the orphan goes on the next run
  await heldOrphan.update({ legalHold: false });
  await run(plusOneYear + 5 * 366 * DAY);
  assert.equal(await exists(heldOrphan), false);
  assert.equal(await itemsOf(heldOrphan), 0);
});

test("M3 [M5] an appeal ticket is purged when its 30 minutes are over, used or not; a live ticket is kept", async () => {
  const uid = fresh("u_ticket");
  const email = (await seedUser(uid)) as string;
  await confirmSafetySanction(db, { sanctionId: fresh("san"), subject: { uid }, kind: "permanent_ban", categoryCode: "violence" });
  const issuedAt = Date.now();
  const grant = await issueSafetyAppealTicket(db, { mailbox: email }, { nowMs: issuedAt });
  const used = await issueSafetyAppealTicket(db, { mailbox: email }, { nowMs: issuedAt });
  assert.ok(grant && used);
  const refOf = (ticket: string) => db.collection(SAFETY_APPEAL_TICKET_COLLECTION)
    .doc(createHash("sha256").update(`safety_appeal_ticket_v1\u0000${ticket}`, "utf8").digest("hex"));
  const live = refOf(grant.ticket);
  const consumed = refOf(used.ticket);
  await consumed.update({ usedAt: Timestamp.fromMillis(issuedAt + 60_000) });
  const expiresAt = (await live.get()).get("expiresAt") as Timestamp;
  assert.ok(expiresAt instanceof Timestamp);
  assert.equal(expiresAt.toMillis(), grant.expiresAtMs);
  assert.ok(grant.expiresAtMs - issuedAt <= 30 * 60_000);

  const early = await run(grant.expiresAtMs - 1);
  assert.equal(await exists(live), true);
  assert.equal(await exists(consumed), true, "a used ticket carries no text and is purged with the others at expiry");
  assert.equal(early.appealTicketsDeleted, 0);
  const due = await run(Math.max(grant.expiresAtMs, used.expiresAtMs));
  assert.equal(due.appealTicketsDeleted, 2);
  assert.equal(await exists(live), false);
  assert.equal(await exists(consumed), false);
  assert.equal((await run(grant.expiresAtMs + DAY)).appealTicketsDeleted, 0, "a second run changes nothing");
});

test("M4 [M5] retention-review console: an extension needs a reason code and a bounded new date; an end releases the record; every decision is audited once", async () => {
  const op = await seedOperator();
  const plain = fresh("plain");
  await seedUser(plain);
  const ban = async () => {
    const uid = fresh("u_ban");
    await seedUser(uid);
    const sanctionId = fresh("san");
    await confirmSafetySanction(db, { sanctionId, subject: { uid }, kind: "permanent_ban", categoryCode: "violence" });
    const identityId = (await resolveSafetyIdentityForUid(db, uid))?.identityId as string;
    await withdraw(uid);
    return { uid, sanctionId, identityId };
  };
  const first = await ban();
  const second = await ban();
  const identity = (await db.collection(SAFETY_IDENTITY_COLLECTION).doc(first.identityId).get()).data() ?? {};
  const reviewDue = (identity.reviewRequiredAt as Timestamp).toMillis();
  assert.ok(reviewDue > Date.now() + 3 * 365 * DAY - DAY, "the review of a permanent ban is three years away");

  assert.equal((await run(reviewDue - DAY)).reviewsCreated, 0);
  const due = await run(reviewDue + DAY);
  assert.ok(due.reviewsCreated >= 2);
  assert.equal(due.sanctionsDeleted, 0, "a permanent ban is never ended by the clock");

  // console list: operators only, no uid, no identity id
  assert.equal((await failure(call("listCommunityRetentionReviews", { uid: plain, token: {} }, {}))).code, "permission-denied");
  const listed = (await call("listCommunityRetentionReviews", asOperator(op), {})).reviews as Result[];
  const itemOf = (sanctionId: string) => listed.find((entry) => entry.sanctionId === sanctionId) as Result;
  const firstItem = itemOf(first.sanctionId);
  const secondItem = itemOf(second.sanctionId);
  assert.ok(firstItem && secondItem);
  assert.equal(firstItem.kind, "permanent_ban_review");
  assert.deepEqual(Object.keys(firstItem).sort(), ["kind", "reviewId", "reviewRequiredAt", "sanctionId"]);
  const wire = JSON.stringify(listed);
  assert.ok(!wire.includes(first.uid) && !wire.includes(first.identityId), "a review item names neither a uid nor an identity");

  const decide = (data: Record<string, unknown>, caller: unknown = asOperator(op)) =>
    call("decideCommunityRetentionReview", caller, { reviewId: firstItem.reviewId, reason: "owner review — operator words", ...data });
  const reviewRef = db.collection(SAFETY_RETENTION_REVIEW_COLLECTION).doc(String(firstItem.reviewId));
  const next = Date.now() + 400 * DAY;
  assert.equal((await failure(decide({ action: "extend", reasonCode: "continued_risk", newReviewAt: next }, { uid: plain, token: {} }))).code, "permission-denied");
  assert.equal((await failure(decide({ action: "keep_forever", reasonCode: "continued_risk", newReviewAt: next }))).code, "invalid-argument");
  assert.equal((await failure(decide({ action: "extend", reasonCode: "continued_risk" }))).code, "invalid-argument", "never open-ended");
  assert.equal((await failure(decide({ action: "extend", reasonCode: "he is dangerous", newReviewAt: next }))).code, "invalid-argument", "a code, not free text");
  assert.equal((await failure(decide({ action: "extend", reasonCode: "no_longer_necessary", newReviewAt: next }))).code, "invalid-argument", "an end code does not extend");
  assert.equal((await failure(decide({ action: "extend", reasonCode: "continued_risk", newReviewAt: Date.now() - DAY }))).code, "invalid-argument");
  assert.equal((await failure(decide({ action: "extend", reasonCode: "continued_risk", newReviewAt: Date.now() + 4 * 366 * DAY }))).code, "invalid-argument");
  assert.equal((await failure(decide({ action: "extend", reasonCode: "continued_risk", newReviewAt: next, reason: " " }))).code, "invalid-argument");
  assert.equal((await failure(call("decideCommunityRetentionReview", asOperator(op), {
    reviewId: fresh("missing"), action: "end", reasonCode: "no_longer_necessary", reason: "x",
  }))).code, "not-found");
  assert.equal((await reviewRef.get()).get("status"), "open", "a refused decision changes nothing");

  assert.deepEqual(await decide({ action: "extend", reasonCode: "continued_risk", newReviewAt: next }), { ok: true, action: "extend", decided: true });
  assert.deepEqual(await decide({ action: "extend", reasonCode: "continued_risk", newReviewAt: next }), { ok: true, action: "extend", decided: false });
  const extended = (await reviewRef.get()).data() ?? {};
  assert.equal(extended.status, "extended");
  assert.equal(extended.decision.reasonCode, "continued_risk");
  assert.ok(!JSON.stringify(extended).includes("operator words"), "free text is not written to the review item");
  assert.equal(
    ((await db.collection(SAFETY_IDENTITY_COLLECTION).doc(first.identityId).get()).get("reviewRequiredAt") as Timestamp).toMillis(),
    next
  );
  const auditsOf = async (reviewId: unknown) =>
    (await db.collection("moderation_audit_logs").where("reviewId", "==", reviewId).get()).docs.map((doc) => doc.data());
  const firstAudits = await auditsOf(firstItem.reviewId);
  assert.equal(firstAudits.length, 1, "one audit record per decision, none for the replay");
  assert.equal(firstAudits[0].type, "retention_review_extended");
  assert.equal(firstAudits[0].reasonCode, "continued_risk");
  assert.equal(firstAudits[0].reason, "owner review — operator words");
  assert.equal(firstAudits[0].actorId, op);
  assert.ok(!(await call("listCommunityRetentionReviews", asOperator(op), {}) as { reviews: Result[] }).reviews
    .some((entry) => entry.reviewId === firstItem.reviewId), "a decided item leaves the open list");

  // end: the record is released to the clock and goes on the next run
  assert.equal((await failure(call("decideCommunityRetentionReview", asOperator(op), {
    reviewId: secondItem.reviewId, action: "end", reasonCode: "continued_risk", reason: "x",
  }))).code, "invalid-argument", "an extension code does not end");
  assert.deepEqual(await call("decideCommunityRetentionReview", asOperator(op), {
    reviewId: secondItem.reviewId, action: "end", reasonCode: "no_longer_necessary", reason: "risk gone",
  }), { ok: true, action: "end", decided: true });
  const secondAudits = await auditsOf(secondItem.reviewId);
  assert.equal(secondAudits.length, 1);
  assert.equal(secondAudits[0].type, "retention_review_ended");
  await run(reviewDue + 2 * DAY);
  await run(reviewDue + 2 * DAY);
  assert.equal(await exists(db.collection(SAFETY_SANCTION_COLLECTION).doc(second.sanctionId)), false, "ended: the ban record is purged");
  assert.equal(await exists(db.collection(SAFETY_IDENTITY_COLLECTION).doc(second.identityId)), false);
  assert.equal(await exists(db.collection(SAFETY_SANCTION_COLLECTION).doc(first.sanctionId)), true, "extended: the ban record stays");
});
