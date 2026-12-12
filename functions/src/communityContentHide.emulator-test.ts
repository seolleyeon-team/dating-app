/**
 * FND-MOD-3 / FND-MOD-4 — what a sanction hides and how hidden content comes
 * back, against the Firestore emulator.
 *
 *   - a sanction alone hides nothing; a Bamboo report whose violation is
 *     confirmed hides the ONE reported document; everything an account wrote
 *     is hidden only with a recorded safety need;
 *   - lifting a sanction never un-hides; an OVERTURNED sanction leaves its
 *     hide record for an explicit operator decision (restore / keep hidden);
 *   - a restore gives every document its prior state back, leaves a document
 *     hidden while another record still holds it, and never brings back what
 *     the author had deleted;
 *   - the report is destroyed at closure and nothing here needs it.
 *
 * The retention run scans whole collections: run this suite in a session of
 * its own (repo root, JDK 21):
 *   bash .tmp/lead-tools/bin/emu.sh firestore demo-mod3-hide \
 *     "node --test functions/.audit-lib-mod3/communityContentHide.emulator-test.js"
 */
import assert from "node:assert/strict";
import test from "node:test";

import type { Auth } from "firebase-admin/auth";
import { getFirestore, Timestamp } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
process.env.SANCTION_IDENTITY_HMAC_KEY = "emulator-only-mod3-hide-key-0123456789abcdef";

// index.ts performs initializeApp(); only import here.
import { reportAndBlockUser, reportBambooContent } from "./index";
import { bambooCommentOwnerDocId } from "./bambooOwnership";
import { createCommunityModerationCallables, reportSanctionId } from "./communityModeration";
import { createCommunitySafetyConsoleCallables } from "./communityModerationSafety";
import {
  CONTENT_HIDE_ITEM_COLLECTION,
  CONTENT_HIDE_JOB_COLLECTION,
  contentHideItemId,
  contentHideJobId,
} from "./communityContentHideJob";
import { submitSafetyAppeal } from "./safety/appeals";
import { SAFETY_APPEAL_COLLECTION, SAFETY_SANCTION_COLLECTION } from "./safety/identity";
import { runSafetyRetention } from "./safety/retentionEngine";

type Runnable = { run: (request: unknown) => Promise<unknown> };
type Result = Record<string, unknown>;

const db = getFirestore();
const T0 = Date.now();
let seq = 0;
const fresh = (p: string) => `${p}_mod3hd_${T0.toString(36)}_${++seq}`;
const mailbox = () => `m3h${T0.toString(36)}x${++seq}@yonsei.ac.kr`;

const auth = {
  async updateUser() { return {}; },
  async revokeRefreshTokens() { /* no-op */ },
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

async function seedUser(uid = fresh("u")) {
  const email = mailbox();
  await db.collection("users").doc(uid).set({
    kakaoUserId: uid, nickname: uid, status: "active", isActive: true, isStudentVerified: true, studentEmail: email,
  });
  return { uid, email };
}
async function seedOperator() {
  const uid = fresh("op");
  await db.collection("users").doc(uid).set({ nickname: uid, status: "active", isActive: true, accountType: "operations" });
  await db.collection("admin").doc(uid).set({ accountType: "operations", active: true });
  return uid;
}

const posts = () => db.collection("bamboo_posts");
const POST_FIELDS = ["category", "content", "isDeleted"];
async function seedPost(author: string, extra: Record<string, unknown> = {}) {
  const postId = fresh("post");
  await posts().doc(postId).set({ content: `post ${postId}`, category: "일상", isDeleted: false, ...extra });
  await db.collection("bamboo_post_authors").doc(postId).set({ ownerUid: author, postId });
  return postId;
}
async function seedComment(author: string, postId: string) {
  const commentId = fresh("cm");
  await posts().doc(postId).collection("comments").doc(commentId).set({ content: `comment ${commentId}`, isDeleted: false });
  await db.collection("bamboo_comment_authors").doc(bambooCommentOwnerDocId(postId, commentId)).set({ ownerUid: author, postId, commentId });
  return commentId;
}
const postDoc = async (postId: string) => (await posts().doc(postId).get()).data() ?? {};
const commentDoc = async (postId: string, commentId: string) =>
  (await posts().doc(postId).collection("comments").doc(commentId).get()).data() ?? {};
const visible = (data: Record<string, unknown>) => data.isDeleted === false && !("moderationHidden" in data);
const hidden = (data: Record<string, unknown>) => data.isDeleted === true && data.moderationHidden === true;

async function reportContent(reporter: string, postId: string, commentId: string | null = null) {
  await (reportBambooContent as unknown as Runnable).run({
    data: {
      contentType: commentId ? "bamboo_comment" : "bamboo_post", postId, ...(commentId ? { commentId } : {}),
      reason: "괴롭힘·혐오", details: "reporter words",
    },
    auth: { uid: reporter, token: {} }, rawRequest: {},
  });
  const found = await db.collection("reports").where("reporterId", "==", reporter).where("contentId", "==", commentId ?? postId).get();
  assert.equal(found.size, 1);
  return found.docs[0].id;
}
async function reportAccount(reporter: string, reported: string) {
  const result = await (reportAndBlockUser as unknown as Runnable).run({
    data: { reportedUserId: reported, reason: "harassment", details: "reporter words", source: "profile" },
    auth: { uid: reporter, token: {} }, rawRequest: {},
  }) as Result;
  return String(result.reportId);
}
const createdMs = async (reportId: string) =>
  ((await db.collection("reports").doc(reportId).get()).get("createdAt") as Timestamp).toMillis();
const decide = (op: string, reportId: string, decision: string, extra: Record<string, unknown> = {}) =>
  call("decideCommunityReport", asOperator(op), { reportId, decision, reason: `${decision} — operator words`, ...extra });

const jobRef = (jobId: string) => db.collection(CONTENT_HIDE_JOB_COLLECTION).doc(jobId);
const jobDoc = async (jobId: string) => (await jobRef(jobId).get()).data() ?? null;
const itemDoc = async (jobId: string, path: string) =>
  (await jobRef(jobId).collection(CONTENT_HIDE_ITEM_COLLECTION).doc(contentHideItemId(path)).get()).data() ?? null;
const auditDoc = async (id: string) => (await db.collection("moderation_audit_logs").doc(id).get()).data() ?? null;
const sanctionDoc = async (id: string) => (await db.collection(SAFETY_SANCTION_COLLECTION).doc(id).get()).data() ?? null;
const userDoc = async (uid: string) => (await db.collection("users").doc(uid).get()).data() ?? {};

async function retain(nowMs = Date.now()) {
  let summary = await runSafetyRetention(db, { nowMs });
  for (let i = 0; i < 4 && !(summary.reports.passComplete && summary.sanctions.passComplete &&
    summary.identities.passComplete && summary.hideJobs.passComplete); i += 1) {
    summary = await runSafetyRetention(db, { nowMs });
  }
  return summary;
}

/** A Bamboo post of a fresh author, reported and decided; returns everything the tests address later. */
async function hiddenByReport(op: string, decision: string, extra: Record<string, unknown> = {}) {
  const author = await seedUser();
  const reporter = await seedUser();
  const postId = await seedPost(author.uid);
  const otherPostId = await seedPost(author.uid);
  const reportId = await reportContent(reporter.uid, postId);
  const sanctionId = reportSanctionId(reportId, await createdMs(reportId));
  const decided = await decide(op, reportId, decision, extra);
  return { author, reporter, postId, otherPostId, reportId, sanctionId, jobId: contentHideJobId(sanctionId), decided };
}

// ---------------------------------------------------------------------------

test("H1 FND-MOD-3: a sanction alone hides nothing — an account report with a suspension or a ban leaves every post and comment readable", async () => {
  const op = await seedOperator();
  for (const decision of ["suspend", "ban", "suspend_temporary"]) {
    const author = await seedUser();
    const reporter = await seedUser();
    const postId = await seedPost(author.uid);
    const commentId = await seedComment(author.uid, postId);
    const reportId = await reportAccount(reporter.uid, author.uid);
    const sanctionId = reportSanctionId(reportId, await createdMs(reportId));
    const decided = await decide(op, reportId, decision, decision === "suspend_temporary" ? { durationHours: 24 } : {});
    assert.equal(decided.contentAction, "none", decision);
    assert.equal("hideJobId" in decided, false);
    assert.equal("hiddenPosts" in decided, false);
    assert.equal(visible(await postDoc(postId)), true, `${decision}: the post stays readable`);
    assert.equal(visible(await commentDoc(postId, commentId)), true);
    assert.equal(await jobDoc(contentHideJobId(sanctionId)), null, "no hide record without hidden content");
    assert.notEqual((await userDoc(author.uid)).status, "active", "the account itself is sanctioned");
  }
});

test("H2 the content action is validated before anything is written; hide_all needs a recorded safety need and then hides everything the account wrote", async () => {
  const op = await seedOperator();
  const author = await seedUser();
  const reporter = await seedUser();
  const stranger = await seedUser();
  const ownPosts = [await seedPost(author.uid), await seedPost(author.uid)];
  const deletedByAuthor = await seedPost(author.uid, { isDeleted: true });
  const foreignPost = await seedPost(stranger.uid);
  const ownComment = await seedComment(author.uid, foreignPost);
  const foreignComment = await seedComment(stranger.uid, ownPosts[0]);
  const selfComment = await seedComment(author.uid, ownPosts[0]);
  const reportId = await reportAccount(reporter.uid, author.uid);
  const sanctionId = reportSanctionId(reportId, await createdMs(reportId));

  const refusals: Array<[Record<string, unknown>, string, string | null]> = [
    [{ decision: "ban", contentAction: "hide_all" }, "invalid-argument", "safety_need_required"],
    [{ decision: "ban", contentAction: "hide_all", safetyNeedCode: "because I say so" }, "invalid-argument", "safety_need_required"],
    [{ decision: "ban", contentAction: "hide_reported" }, "invalid-argument", "no_reported_content"],
    [{ decision: "ban", contentAction: "everything" }, "invalid-argument", null],
    [{ decision: "ban", safetyNeedCode: "ongoing_harassment" }, "invalid-argument", null],
    [{ decision: "dismiss", finding: "insufficient_evidence", contentAction: "hide_all", safetyNeedCode: "ongoing_harassment" }, "invalid-argument", null],
  ];
  for (const [input, code, detail] of refusals) {
    const { decision, ...extra } = input;
    assert.deepEqual(await failure(decide(op, reportId, String(decision), extra)), { code, detail }, JSON.stringify(input));
  }
  assert.equal((await db.collection("reports").doc(reportId).get()).get("status"), "pending", "a refused decision leaves the report open");
  assert.equal((await userDoc(author.uid)).status, "active");
  assert.equal(await sanctionDoc(sanctionId), null);

  const decided = await decide(op, reportId, "ban", { contentAction: "hide_all", safetyNeedCode: "ongoing_harassment", categoryCode: "harassment" });
  assert.equal(decided.contentAction, "hide_all");
  assert.equal(decided.hideJobId, contentHideJobId(sanctionId));
  assert.equal(decided.contentHideComplete, true);
  assert.equal(decided.hiddenPosts, 3, "the author-deleted post is marked too (it must not come back visible by another path)");
  assert.equal(decided.hiddenComments, 1);
  assert.equal(decided.materialDestroyed, true, "the report is gone once the hide job has finished");
  for (const postId of ownPosts) {
    const post = await postDoc(postId);
    assert.equal(hidden(post), true);
    assert.deepEqual(Object.keys(post).sort(), [...POST_FIELDS, "moderationHidden"].sort(), "no author, no time, no report, no operator on the public document");
  }
  assert.equal(hidden(await commentDoc(foreignPost, ownComment)), true);
  assert.equal(visible(await postDoc(foreignPost)), true, "another account's post is not touched");
  assert.equal(visible(await commentDoc(ownPosts[0], foreignComment)), true, "another account's comment under a hidden post is not rewritten");
  // FND-MOD-1: the author's comment under the author's own hidden post is not
  // rewritten either — a comment stream that was open before the hide must
  // not see exactly the post author's comments leave the thread. It is
  // unreadable through its post (rules) and recorded on the job.
  assert.equal(visible(await commentDoc(ownPosts[0], selfComment)), true);
  const selfItem = await itemDoc(contentHideJobId(sanctionId), `bamboo_posts/${ownPosts[0]}/comments/${selfComment}`);
  assert.equal(selfItem?.underHeldPost, true);
  assert.equal(selfItem?.restoredAt, null);

  const job = await jobDoc(contentHideJobId(sanctionId));
  assert.ok(job);
  assert.equal(job.scope, "all_content");
  assert.equal(job.basisKind, "safety_need");
  assert.equal(job.basisCode, "ongoing_harassment");
  assert.equal(job.status, "done");
  assert.equal("reportId" in job, false, "the record does not point at the destroyed report");
  assert.equal((await itemDoc(contentHideJobId(sanctionId), `bamboo_posts/${deletedByAuthor}`))?.wasDeleted, true);
  const audit = await auditDoc(sanctionId);
  assert.ok(audit);
  assert.equal(audit.contentAction, "hide_all");
  assert.equal(audit.contentBasisKind, "safety_need");
  assert.equal(audit.contentBasisCode, "ongoing_harassment");
  assert.equal("reportId" in audit, false);
});

test("H3 a confirmed violation in a Bamboo report hides the one reported document — a post or a comment — whatever the sanction", async () => {
  const op = await seedOperator();
  const one = await hiddenByReport(op, "suspend_temporary", { durationHours: 48, categoryCode: "inappropriate_content" });
  assert.equal(one.decided.contentAction, "hide_reported");
  assert.equal(one.decided.hiddenPosts, 1);
  assert.equal(one.decided.hiddenComments, 0);
  assert.equal(hidden(await postDoc(one.postId)), true);
  assert.equal(visible(await postDoc(one.otherPostId)), true, "the author's other post is not hidden by the suspension");
  const job = await jobDoc(one.jobId);
  assert.ok(job);
  assert.equal(job.scope, "reported_content");
  assert.equal(job.basisKind, "content_violation");
  assert.equal(job.basisCode, "inappropriate_content");
  assert.equal(job.targetPath, `bamboo_posts/${one.postId}`);

  // A comment: only that comment; its post and the author's other comments stay.
  const author = await seedUser();
  const reporter = await seedUser();
  const host = await seedUser();
  const postId = await seedPost(host.uid);
  const reported = await seedComment(author.uid, postId);
  const sibling = await seedComment(author.uid, postId);
  const reportId = await reportContent(reporter.uid, postId, reported);
  const decided = await decide(op, reportId, "confirm_violation");
  assert.equal(decided.contentAction, "hide_reported");
  assert.equal(decided.hiddenPosts, 0);
  assert.equal(decided.hiddenComments, 1);
  assert.equal(hidden(await commentDoc(postId, reported)), true);
  assert.equal(visible(await commentDoc(postId, sibling)), true);
  assert.equal(visible(await postDoc(postId)), true);
  assert.equal((await userDoc(author.uid)).status, "active", "a confirmed violation without a restriction");

  // The operator may decide that the content stays: `none`.
  const kept = await hiddenByReport(op, "warn", { contentAction: "none" });
  assert.equal(kept.decided.contentAction, "none");
  assert.equal(visible(await postDoc(kept.postId)), true);
  assert.equal(await jobDoc(kept.jobId), null);
});

test("H4 FND-MOD-4: lifting a sanction never un-hides; clemency leaves the record alone, an overturned sanction opens an explicit review that survives the retention run", async () => {
  const op = await seedOperator();

  const clemency = await hiddenByReport(op, "suspend", { categoryCode: "harassment" });
  const lifted = await call("liftCommunitySanction", asOperator(op), { sanctionId: clemency.sanctionId, disposition: "clemency", reason: "served long enough" });
  assert.equal(lifted.lifted, true);
  assert.equal("hiddenContentReviewPending" in lifted, false);
  assert.equal((await userDoc(clemency.author.uid)).status, "active");
  assert.equal(hidden(await postDoc(clemency.postId)), true, "the content itself violated: it stays hidden");
  assert.equal((await jobDoc(clemency.jobId))?.contentReview ?? null, null);
  assert.deepEqual(
    await failure(call("decideCommunityHiddenContent", asOperator(op), { hideJobId: clemency.jobId, decision: "restore", basisCode: "sanction_overturned", reason: "x" })),
    { code: "failed-precondition", detail: "sanction_not_overturned" },
  );
  assert.deepEqual(
    await failure(call("decideCommunityHiddenContent", asOperator(op), { hideJobId: clemency.jobId, decision: "keep_hidden", basisCode: "content_violates_policy", reason: "x" })),
    { code: "failed-precondition", detail: "sanction_not_overturned" },
  );

  const wrong = await hiddenByReport(op, "suspend", { categoryCode: "harassment" });
  const overturned = await call("liftCommunitySanction", asOperator(op), { sanctionId: wrong.sanctionId, disposition: "overturned", reason: "the wrong account was sanctioned" });
  assert.deepEqual(overturned.hiddenContentReviewPending, [wrong.jobId]);
  assert.equal(hidden(await postDoc(wrong.postId)), true, "nothing is un-hidden by the lift itself");
  assert.equal((await jobDoc(wrong.jobId))?.contentReview, "pending");

  const pending = (await call("listCommunityHiddenContent", asOperator(op), { pendingReview: true })).records as Result[];
  assert.equal(pending.some((item) => item.hideJobId === wrong.jobId), true);
  assert.equal(pending.some((item) => item.hideJobId === clemency.jobId), false);
  const byAuthor = (await call("listCommunityHiddenContent", asOperator(op), { userId: wrong.author.uid })).records as Result[];
  assert.deepEqual(byAuthor.map((item) => item.hideJobId), [wrong.jobId]);
  assert.equal(byAuthor[0].scope, "reported_content");
  assert.equal(byAuthor[0].basisCode, "harassment");
  assert.equal(byAuthor[0].contentReview, "pending");

  // An overturned sanction record is purged by the retention run; the hide
  // record must outlive it until an operator has decided about the content.
  await retain();
  await retain(Date.now() + 3 * 24 * 3600_000);
  assert.equal(await sanctionDoc(wrong.sanctionId), null, "the overturned sanction record is gone");
  assert.ok(await jobDoc(wrong.jobId), "the hide record waits for the decision");
  assert.equal(hidden(await postDoc(wrong.postId)), true);

  const restored = await call("decideCommunityHiddenContent", asOperator(op), {
    hideJobId: wrong.jobId, decision: "restore", basisCode: "sanction_overturned", reason: "the sanction was overturned and the post does not violate",
  });
  assert.equal(restored.restored, 1);
  assert.equal(restored.stillHiddenOnOtherBasis, 0);
  assert.equal(restored.complete, true);
  const post = await postDoc(wrong.postId);
  assert.equal(visible(post), true, "readable again");
  assert.deepEqual(Object.keys(post).sort(), POST_FIELDS, "the public document is exactly as before the hide: no time, no marker");
  const job = await jobDoc(wrong.jobId);
  assert.equal(job?.contentReview, "restored");
  assert.ok(job?.contentRestoredAt instanceof Timestamp);
  const audit = await auditDoc(`hc_restore_${wrong.jobId}`);
  assert.ok(audit, "one audit record per decision");
  assert.equal(audit.type, "hidden_content_restored");
  assert.equal(audit.basisCode, "sanction_overturned");
  assert.equal(audit.actorId, op);
  const detail = await call("listCommunityHiddenContent", asOperator(op), { hideJobId: wrong.jobId });
  assert.equal((detail.items as Result[]).length, 1);
  assert.equal((detail.items as Result[])[0].path, `bamboo_posts/${wrong.postId}`);
  assert.ok((detail.items as Result[])[0].restoredAt);
  assert.deepEqual((detail.history as Result[]).map((entry) => entry.type), ["hidden_content_restored"]);

  // Idempotent: the same decision again changes nothing.
  const again = await call("decideCommunityHiddenContent", asOperator(op), {
    hideJobId: wrong.jobId, decision: "restore", basisCode: "sanction_overturned", reason: "repeat",
  });
  assert.equal(again.restored, 0);
  assert.equal(again.complete, true);
  assert.equal(visible(await postDoc(wrong.postId)), true);
  assert.equal(((await call("listCommunityHiddenContent", asOperator(op), { pendingReview: true })).records as Result[])
    .some((item) => item.hideJobId === wrong.jobId), false);
  assert.deepEqual(
    await failure(call("decideCommunityHiddenContent", asOperator(op), { hideJobId: wrong.jobId, decision: "keep_hidden", basisCode: "content_violates_policy", reason: "too late" })),
    { code: "failed-precondition", detail: "already_restored" },
  );
});

test("H5 an accepted appeal that overturns the sanction opens the same review; the operator may keep the content hidden on a basis of its own, or restore it later", async () => {
  const op = await seedOperator();
  const one = await hiddenByReport(op, "suspend", { categoryCode: "harassment" });
  assert.equal(await submitSafetyAppeal(db, {
    proof: "account_session", uid: one.author.uid, userData: await userDoc(one.author.uid), mailbox: one.author.email,
    partition: "production", text: "This suspension is a mistake, please review the decision.",
  }), "stored");
  const appeals = await db.collection(SAFETY_APPEAL_COLLECTION).where("uid", "==", one.author.uid).get();
  assert.equal(appeals.size, 1);
  const accepted = await call("decideCommunityAppeal", asOperator(op), {
    appealId: appeals.docs[0].id, decision: "accepted", liftDisposition: "overturned", reason: "the suspension was not justified",
  });
  assert.deepEqual(accepted.liftedSanctionIds, [one.sanctionId]);
  assert.deepEqual(accepted.hiddenContentReviewPending, [one.jobId]);
  assert.equal((await userDoc(one.author.uid)).status, "active");
  assert.equal(hidden(await postDoc(one.postId)), true, "the accepted appeal lifts the sanction, not the hide");

  const kept = await call("decideCommunityHiddenContent", asOperator(op), {
    hideJobId: one.jobId, decision: "keep_hidden", basisCode: "content_violates_policy", reason: "the post itself breaks the rules",
  });
  assert.deepEqual(kept, { ok: true, decision: "keep_hidden", hideJobId: one.jobId });
  const job = await jobDoc(one.jobId);
  assert.equal(job?.contentReview, "kept");
  assert.equal(job?.contentReviewBasisCode, "content_violates_policy");
  assert.equal(job?.retentionFollowsSanction, false, "the record no longer follows the overturned sanction");
  assert.equal(hidden(await postDoc(one.postId)), true);
  assert.equal((await auditDoc(`hc_keep_${one.jobId}`))?.basisCode, "content_violates_policy");
  await retain();
  assert.ok(await jobDoc(one.jobId), "kept: the record stays although its sanction record is purged");
  assert.equal(hidden(await postDoc(one.postId)), true);

  // An accepted appeal as clemency does not open a review.
  const two = await hiddenByReport(op, "suspend", { categoryCode: "harassment" });
  assert.equal(await submitSafetyAppeal(db, {
    proof: "account_session", uid: two.author.uid, userData: await userDoc(two.author.uid), mailbox: two.author.email,
    partition: "production", text: "I understand the rule now and ask for the suspension to end.",
  }), "stored");
  const second = await db.collection(SAFETY_APPEAL_COLLECTION).where("uid", "==", two.author.uid).get();
  const clemency = await call("decideCommunityAppeal", asOperator(op), { appealId: second.docs[0].id, decision: "accepted", reason: "clemency" });
  assert.equal("hiddenContentReviewPending" in clemency, false);
  assert.equal(hidden(await postDoc(two.postId)), true);
  // …but a restore on a basis of its own is still an operator's decision.
  const restored = await call("decideCommunityHiddenContent", asOperator(op), {
    hideJobId: two.jobId, decision: "restore", basisCode: "content_not_violating", reason: "second review: the post is within the rules",
  });
  assert.equal(restored.restored, 1);
  assert.equal(visible(await postDoc(two.postId)), true);
});

test("H6 several bases for one document, and what the author deleted: a restore releases only its own hold and never brings back deleted content", async () => {
  const op = await seedOperator();
  const author = await seedUser();
  const [r1, r2] = [await seedUser(), await seedUser()];
  const reportedPost = await seedPost(author.uid);
  const plainPost = await seedPost(author.uid);
  const deletedPost = await seedPost(author.uid, { isDeleted: true });
  const comment = await seedComment(author.uid, plainPost);

  // Basis 1: the reported post itself (warning). Basis 2: a safety need, everything.
  const first = await reportContent(r1.uid, reportedPost);
  const firstSanction = reportSanctionId(first, await createdMs(first));
  await decide(op, first, "warn");
  const second = await reportAccount(r2.uid, author.uid);
  const secondSanction = reportSanctionId(second, await createdMs(second));
  const all = await decide(op, second, "suspend", { contentAction: "hide_all", safetyNeedCode: "coordinated_abuse" });
  assert.equal(all.hiddenPosts, 2, "the post that was already hidden is not counted twice");
  assert.equal(all.hiddenComments, 0, "the comment sits under a post this record hides: not rewritten (FND-MOD-1)");
  const [jobOne, jobAll] = [contentHideJobId(firstSanction), contentHideJobId(secondSanction)];
  assert.equal((await itemDoc(jobAll, `bamboo_posts/${reportedPost}`))?.alreadyHidden, true, "the second record holds the document too");
  assert.equal((await call("listCommunityHiddenContent", asOperator(op), { userId: author.uid })).records instanceof Array, true);
  assert.equal(((await call("listCommunityHiddenContent", asOperator(op), { userId: author.uid })).records as Result[]).length, 2);

  // The safety need ended: restore the "everything" record.
  const released = await call("decideCommunityHiddenContent", asOperator(op), {
    hideJobId: jobAll, decision: "restore", basisCode: "safety_need_ended", reason: "the harassment stopped",
  });
  assert.equal(released.complete, true);
  assert.equal(released.restored, 1, "the plain post (its comment was never rewritten)");
  assert.equal(released.stillHiddenOnOtherBasis, 1);
  assert.equal(visible(await postDoc(plainPost)), true);
  assert.equal(visible(await commentDoc(plainPost, comment)), true);
  assert.equal(hidden(await postDoc(reportedPost)), true, "still hidden: its own violation is another basis");
  const deleted = await postDoc(deletedPost);
  assert.equal(deleted.isDeleted, true, "what the author deleted stays deleted");
  assert.equal("moderationHidden" in deleted, false);
  assert.equal((await userDoc(author.uid)).status, "suspended", "restoring content does not lift the sanction");

  // The first basis is released as well: now the post is readable.
  const last = await call("decideCommunityHiddenContent", asOperator(op), {
    hideJobId: jobOne, decision: "restore", basisCode: "operator_error", reason: "the wrong post was confirmed",
  });
  assert.equal(last.restored, 1);
  assert.equal(visible(await postDoc(reportedPost)), true);

  // The other order: the first record lets go while the second still holds.
  const other = await seedUser();
  const [r3, r4] = [await seedUser(), await seedUser()];
  const post = await seedPost(other.uid);
  const a = await reportContent(r3.uid, post);
  const aSanction = reportSanctionId(a, await createdMs(a));
  await decide(op, a, "warn");
  const b = await reportAccount(r4.uid, other.uid);
  const bSanction = reportSanctionId(b, await createdMs(b));
  await decide(op, b, "suspend", { contentAction: "hide_all", safetyNeedCode: "spam_flood" });
  const firstOut = await call("decideCommunityHiddenContent", asOperator(op), {
    hideJobId: contentHideJobId(aSanction), decision: "restore", basisCode: "content_not_violating", reason: "second review",
  });
  assert.equal(firstOut.restored, 0);
  assert.equal(firstOut.stillHiddenOnOtherBasis, 1);
  assert.equal(hidden(await postDoc(post)), true);
  const secondOut = await call("decideCommunityHiddenContent", asOperator(op), {
    hideJobId: contentHideJobId(bSanction), decision: "restore", basisCode: "safety_need_ended", reason: "ended",
  });
  assert.equal(secondOut.restored, 1, "the record that kept the document knows its prior state");
  assert.equal(visible(await postDoc(post)), true);
});

test("H7 the two callables are operator-only and validate their input; a record that is missing or unfinished is refused", async () => {
  const op = await seedOperator();
  const user = await seedUser();
  for (const name of ["listCommunityHiddenContent", "decideCommunityHiddenContent"] as const) {
    assert.equal((await failure(call(name, { uid: user.uid, token: {} }, { hideJobId: "x", userId: user.uid }))).code, "permission-denied", name);
    assert.equal((await failure(call(name, undefined, {}))).code, "unauthenticated", name);
  }
  const unknown = `hide_${fresh("none")}`;
  assert.equal((await failure(call("listCommunityHiddenContent", asOperator(op), { hideJobId: unknown }))).code, "not-found");
  assert.equal((await failure(call("listCommunityHiddenContent", asOperator(op), {}))).code, "invalid-argument");
  const base = { hideJobId: unknown, decision: "restore", basisCode: "operator_error", reason: "r" };
  assert.equal((await failure(call("decideCommunityHiddenContent", asOperator(op), base))).code, "not-found");
  for (const bad of [{ decision: "delete" }, { basisCode: "because" }, { reason: "" }, { decision: "keep_hidden", basisCode: "operator_error" }, { hideJobId: "a/b" }]) {
    assert.equal((await failure(call("decideCommunityHiddenContent", asOperator(op), { ...base, ...bad }))).code, "invalid-argument", JSON.stringify(bad));
  }
  await jobRef(unknown).set({ userId: user.uid, sanctionId: fresh("s"), status: "running", dataPartition: "production" });
  assert.deepEqual(await failure(call("decideCommunityHiddenContent", asOperator(op), base)), { code: "failed-precondition", detail: "hide_job_not_finished" });
  await jobRef(unknown).delete();
});
