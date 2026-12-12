/**
 * RES-24 / RES-12 — console hardening on the real Firestore engine: report
 * counts per partition / kind / status, the resumable content-hide job,
 * restore authority (provenance), the sanction-identity lift wiring and the
 * operator identifier on client-readable documents.
 *
 * Give this file an emulator session of its own (other moderation suites wipe
 * `reports`):
 *   npx firebase-tools emulators:exec --only firestore --project demo-mod \
 *     "node --test functions/<outDir>/communityModerationHardening.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { getApps, initializeApp } from "firebase-admin/app";
import type { Auth } from "firebase-admin/auth";
import { getFirestore, Timestamp, type DocumentReference } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
if (getApps().length === 0) initializeApp();

const HMAC_KEY = "emulator-only-sanction-identity-key-0123456789";
process.env.SANCTION_IDENTITY_HMAC_KEY = HMAC_KEY;

import { createCommunityModerationCallables, reportSanctionId } from "./communityModeration";
import {
  CONTENT_HIDE_JOB_COLLECTION,
  contentHideJobId,
  newContentHideJob,
  resumeCommunityContentHideJobs,
  runCommunityContentHideJob,
} from "./communityContentHideJob";
import {
  SANCTION_IDENTITY_REGISTRY_COLLECTION,
  captureSanctionIdentityOnUserMutation,
  computeSanctionIdentityHmac,
  sanctionIdentityDocId,
} from "./sanctionIdentityRegistry";

const db = getFirestore();
const HOUR = 3600_000;
let seq = 0;
const fresh = (p: string) => `${p}_hard_${Date.now().toString(36)}_${++seq}`;
type Result = Record<string, unknown>;

type AuthCall = { op: string; uid: string; disabled?: boolean };
const authCalls: AuthCall[] = [];
let failNextEnable = 0;
const auth = {
  async updateUser(uid: string, properties: { disabled?: boolean }) {
    if (properties.disabled === false && failNextEnable > 0) {
      failNextEnable -= 1;
      throw new Error("auth backend unavailable");
    }
    authCalls.push({ op: "updateUser", uid, disabled: properties.disabled });
    return {};
  },
  async revokeRefreshTokens(uid: string) {
    authCalls.push({ op: "revoke", uid });
  },
} as unknown as Auth;

const callables = createCommunityModerationCallables({ firestore: db, auth });
type Name = keyof typeof callables;
function call(name: Name, authContext: unknown, data: Record<string, unknown> = {}) {
  return (callables[name] as unknown as { run: (request: unknown) => Promise<Result> })
    .run({ data, auth: authContext, rawRequest: {} });
}
const asOperator = (uid: string) => ({ uid, token: { operations: true } });
const asUser = (uid: string) => ({ uid, token: {} });

async function failure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    const e = error as { code?: string; message?: string };
    return { code: String(e.code), message: String(e.message) };
  }
  return { code: "ok", message: "" };
}

async function seedUser(uid: string, extra: Record<string, unknown> = {}) {
  await db.collection("users").doc(uid).set({ nickname: uid, status: "active", isActive: true, ...extra });
}
async function seedOperator() {
  const uid = fresh("op");
  await seedUser(uid, { accountType: "operations" });
  await db.collection("admin").doc(uid).set({ accountType: "operations", active: true });
  return uid;
}
function accountReport(reportedId: string, extra: Record<string, unknown> = {}) {
  const created = Date.now() - HOUR;
  return {
    reporterId: "reporter_x", reportedId, reason: "spam", details: null, source: "profile", status: "pending",
    reportKind: "profile", contentSnapshot: null, dataPartition: "production", reviewFixture: false,
    createdAt: Timestamp.fromMillis(created), deadlineAt: Timestamp.fromMillis(created + 24 * HOUR), ...extra,
  };
}
function bambooReport(reportedId: string | null, extra: Record<string, unknown> = {}) {
  return {
    ...accountReport(reportedId ?? "", { source: "bamboo_post", contentType: "bamboo_post", contentId: "post_x", reportKind: "community", contentSnapshot: { content: "c" } }),
    reportedId, ...extra,
  };
}
async function seedReport(data: Record<string, unknown>) {
  const ref = db.collection("reports").doc(fresh("rep"));
  await ref.set(data);
  return ref.id;
}
const reportDoc = async (id: string) => (await db.collection("reports").doc(id).get()).data() ?? {};
const userDoc = async (id: string) => (await db.collection("users").doc(id).get()).data() ?? {};
const audits = async (field: string, value: string) =>
  (await db.collection("moderation_audit_logs").where(field, "==", value).get()).docs.map((d) => ({ id: d.id, ...d.data() } as Result));
const jobDoc = async (id: string) => (await db.collection(CONTENT_HIDE_JOB_COLLECTION).doc(id).get()).data() ?? {};

/**
 * Suspends `uid` through a real console decision on an account report.
 * The report is destroyed by its decision (closure contract 2026-12-12); what
 * stays is the sanction, addressed by the id the decision returns.
 */
async function sanction(op: string, uid: string, decision = "suspend") {
  const reportId = await seedReport(accountReport(uid, { dataPartition: (await userDoc(uid)).dataPartition ?? "production" }));
  const decided = await call("decideCommunityReport", asOperator(op), { reportId, decision, reason: "test sanction" });
  return { reportId, sanctionId: String(decided.sanctionId) };
}
async function suspend(op: string, uid: string, decision = "suspend") {
  return (await sanction(op, uid, decision)).reportId;
}
/** What `setCommunityLegalHold` writes on a report: the document stays whole after its decision. */
const legalHeld = () => ({
  legalHold: true,
  caseLegalHold: {
    basisCode: "serious_incident_evidence", ownerRole: "safety_lead",
    reviewAt: Timestamp.fromMillis(Date.now() + 90 * 24 * HOUR), setAt: Timestamp.now(), setBy: "op_seed",
  },
});
const reportGone = async (id: string) => !(await db.collection("reports").doc(id).get()).exists;

async function commitAll(writes: Array<[DocumentReference, Record<string, unknown>]>) {
  for (let i = 0; i < writes.length; i += 400) {
    const batch = db.batch();
    for (const [ref, data] of writes.slice(i, i + 400)) batch.set(ref, data);
    await batch.commit();
  }
}

/** Mapped Bamboo posts / comments of `author` (P0-3 layout). Returns the public refs. */
async function seedContent(author: string, posts: number, comments: number, partition: "production" | "play_review" = "production") {
  const review = partition === "play_review";
  const root = db.collection(review ? "playReviewBambooPosts" : "bamboo_posts");
  const postOwners = db.collection(review ? "playReviewBambooPostAuthors" : "bamboo_post_authors");
  const commentOwners = db.collection(review ? "playReviewBambooCommentAuthors" : "bamboo_comment_authors");
  const tag = fresh("c");
  const writes: Array<[DocumentReference, Record<string, unknown>]> = [];
  const postRefs: DocumentReference[] = [];
  const commentRefs: DocumentReference[] = [];
  for (let i = 0; i < posts; i++) {
    const ref = root.doc(`${tag}_p${String(i).padStart(4, "0")}`);
    postRefs.push(ref);
    writes.push([ref, { content: `post ${i}`, isDeleted: false, likeCount: 0 }]);
    writes.push([postOwners.doc(ref.id), { ownerUid: author, postId: ref.id }]);
  }
  const parent = root.doc(`${tag}_parent`);
  writes.push([parent, { content: "someone else's post", isDeleted: false }]);
  for (let i = 0; i < comments; i++) {
    const ref = parent.collection("comments").doc(`${tag}_k${String(i).padStart(4, "0")}`);
    commentRefs.push(ref);
    writes.push([ref, { content: `comment ${i}`, isDeleted: false }]);
    writes.push([commentOwners.doc(`${parent.id}_${ref.id}`), { ownerUid: author, postId: parent.id, commentId: ref.id }]);
  }
  await commitAll(writes);
  return { postRefs, commentRefs, parent, root, postOwners };
}
async function snapshots(refs: DocumentReference[]) {
  const out = [];
  for (let i = 0; i < refs.length; i += 300) out.push(...await db.getAll(...refs.slice(i, i + 300)));
  return out;
}

test("H1 [RES-24] report counts: per partition, per kind and per status of that account only; the read is bounded", async () => {
  const op = await seedOperator();
  const x = fresh("x"), other = fresh("other");
  await seedUser(x);
  const ids: Record<string, string> = {};
  const seedMany = async (count: number, data: Record<string, unknown>) => {
    let last = "";
    for (let i = 0; i < count; i++) last = await seedReport(data);
    return last;
  };
  ids.productionBamboo = await seedMany(2, bambooReport(x));
  await seedMany(1, bambooReport(x, { status: "actioned" }));
  ids.productionAccount = await seedMany(1, accountReport(x));
  await seedMany(1, accountReport(x, { status: "reviewing" }));
  await seedMany(2, accountReport(x, { status: "dismissed" }));
  // written before reportKind / dataPartition existed: a production account report
  await seedMany(1, { reporterId: "r", reportedId: x, reason: "old", status: "pending", createdAt: Timestamp.now() });
  ids.reviewAccount = await seedMany(1, accountReport(x, { status: "actioned", dataPartition: "play_review" }));
  ids.reviewBamboo = await seedMany(1, bambooReport(x, { status: "dismissed", dataPartition: "play_review" }));
  // not a console report, and another account's reports: never counted
  await seedMany(1, { reporterId: "r", reportedId: x, source: "feed", contentType: "feed_post", contentId: "p", status: "actioned" });
  await seedMany(3, accountReport(other, { status: "actioned" }));
  const counts = async (reportId: string) =>
    ((await call("getCommunityModerationReport", asOperator(op), { reportId })).report as Result).account as Result;
  const productionAccount = await counts(ids.productionAccount);
  assert.deepEqual(productionAccount.reportCounts, { pending: 2, reviewing: 1, actioned: 0, dismissed: 2, closed: 0, total: 5 });
  assert.equal(productionAccount.previousReportCount, 5);
  assert.equal(productionAccount.previousActionCount, 0, "the Bamboo and review-partition actions are not this queue's");
  assert.equal(productionAccount.reportCountsTruncated, false);
  assert.deepEqual((await counts(ids.productionBamboo)).reportCounts, { pending: 2, reviewing: 0, actioned: 1, dismissed: 0, closed: 0, total: 3 });
  assert.deepEqual((await counts(ids.reviewAccount)).reportCounts, { pending: 0, reviewing: 0, actioned: 1, dismissed: 0, closed: 0, total: 1 });
  assert.deepEqual((await counts(ids.reviewBamboo)).reportCounts, { pending: 0, reviewing: 0, actioned: 0, dismissed: 1, closed: 0, total: 1 });
  // the list rows carry the same cells
  const rows = (await call("listCommunityModerationReports", asOperator(op), { scope: "all", queue: "account" })).reports as Result[];
  const row = rows.find((r) => r.reportId === ids.productionAccount) as Result;
  assert.deepEqual((row.account as Result).reportCounts, productionAccount.reportCounts);

  // bounded: 260 reports of one account are not all read
  const y = fresh("y");
  await seedUser(y);
  const writes: Array<[DocumentReference, Record<string, unknown>]> = [];
  for (let i = 0; i < 260; i++) writes.push([db.collection("reports").doc(fresh("many")), accountReport(y, { status: "dismissed" })]);
  await commitAll(writes);
  const bounded = await counts(writes[0][0].id);
  assert.equal(bounded.reportCountsTruncated, true);
  assert.equal((bounded.reportCounts as Result).total, 200, "the read stops at its limit and says so");
});

test("H2 [RES-24] hiding 1,200+ documents: a failure half-way, a retry to completion, no double effect", async () => {
  const author = fresh("author"), bystander = fresh("bystander");
  const mine = await seedContent(author, 1050, 130);
  const theirs = await seedContent(bystander, 5, 5);
  const review = await seedContent(author, 4, 2, "play_review");
  // legacy documents the P0-3 migration has not reached: public authorId, no mapping
  const legacyPosts = Array.from({ length: 30 }, (_, i) => mine.root.doc(`${fresh("legacy")}_${i}`));
  const legacyComments = Array.from({ length: 20 }, (_, i) => mine.parent.collection("comments").doc(`${fresh("legacyc")}_${i}`));
  await commitAll([
    ...legacyPosts.map((ref) => [ref, { content: "legacy", authorId: author, isDeleted: false }] as [DocumentReference, Record<string, unknown>]),
    ...legacyComments.map((ref) => [ref, { content: "legacy", authorId: author, isDeleted: false }] as [DocumentReference, Record<string, unknown>]),
  ]);
  // mappings that outlived their post, and posts an earlier decision already hid
  const orphans = Array.from({ length: 5 }, () => fresh("orphan"));
  await commitAll(orphans.map((id) => [mine.postOwners.doc(id), { ownerUid: author, postId: id }]));
  const earlier = Timestamp.fromMillis(Date.now() - 48 * HOUR);
  const alreadyHidden = [mine.postRefs[3], mine.postRefs[700], mine.postRefs[1049]];
  for (const ref of alreadyHidden) await ref.update({ isDeleted: true, moderationHidden: true, moderationActionedAt: earlier });

  const reportId = await seedReport(accountReport(author, { status: "actioned" }));
  const jobId = contentHideJobId(fresh("sanction"));
  await db.collection(CONTENT_HIDE_JOB_COLLECTION).doc(jobId)
    .create(newContentHideJob({ userId: author, dataPartition: "production", reportId, sanctionId: jobId.slice(5) }));

  // run 1: the sixth page fails before it is applied
  const interrupted = await failure(runCommunityContentHideJob(db, jobId, {
    pageSize: 100,
    beforePage: (page) => { if (page === 5) throw new Error("injected failure"); },
  }));
  assert.equal(interrupted.message, "injected failure");
  let job = await jobDoc(jobId);
  assert.equal(job.status, "running");
  assert.equal(job.phase, "post_owners");
  assert.equal(job.pages, 5);
  assert.ok(typeof job.cursor === "string" && job.cursor.length > 0, "the checkpoint is stored");
  const everything = [...mine.postRefs, ...legacyPosts, ...mine.commentRefs, ...legacyComments];
  const afterFirst = await snapshots(everything);
  const hiddenFirst = afterFirst.filter((s) => s.get("moderationHidden") === true);
  const preHidden = new Set(alreadyHidden.map((ref) => ref.path));
  assert.equal(job.hiddenPosts, hiddenFirst.filter((s) => !preHidden.has(s.ref.path)).length, "the counter is exactly what was hidden");
  assert.ok((job.hiddenPosts as number) >= 490 && (job.hiddenPosts as number) <= 500, `five pages of 100: ${job.hiddenPosts}`);
  assert.equal(job.hiddenComments, 0);
  assert.equal((await reportDoc(reportId)).removedContent, undefined, "not reported as done");
  const firstWrite = new Map(hiddenFirst.map((s) => [s.ref.path, s.updateTime?.toMillis()]));

  // run 2: continues at the checkpoint and finishes
  const finished = await runCommunityContentHideJob(db, jobId, { pageSize: 100 });
  assert.deepEqual(finished, { jobId, complete: true, hiddenPosts: 1050 + 30 - 3, hiddenComments: 130 + 20 });
  job = await jobDoc(jobId);
  assert.equal(job.status, "done");
  assert.equal(job.cursor, null);
  const afterSecond = await snapshots(everything);
  for (const snapshot of afterSecond) {
    assert.equal(snapshot.get("moderationHidden"), true, snapshot.ref.path);
    assert.equal(snapshot.get("isDeleted"), true);
    if (firstWrite.has(snapshot.ref.path)) {
      assert.equal(snapshot.updateTime?.toMillis(), firstWrite.get(snapshot.ref.path), `${snapshot.ref.path} was written twice`);
    }
  }
  for (const snapshot of await snapshots(alreadyHidden)) {
    assert.equal((snapshot.get("moderationActionedAt") as Timestamp).toMillis(), earlier.toMillis(), "an earlier decision's document is left as it was");
  }
  assert.deepEqual((await reportDoc(reportId)).removedContent, { hiddenPosts: 1077, hiddenComments: 150 });
  // no stub for a mapping without a document; nobody else's content; not the other partition
  for (const snapshot of await snapshots(orphans.map((id) => mine.root.doc(id)))) assert.equal(snapshot.exists, false);
  for (const snapshot of await snapshots([...theirs.postRefs, ...theirs.commentRefs, theirs.parent, mine.parent, ...review.postRefs, ...review.commentRefs])) {
    assert.equal(snapshot.get("moderationHidden"), undefined, snapshot.ref.path);
  }

  // run 3 and the schedule: a finished job does nothing
  const pages = job.pages;
  assert.deepEqual(await runCommunityContentHideJob(db, jobId, { pageSize: 100 }), finished);
  await resumeCommunityContentHideJobs(db);
  assert.equal((await jobDoc(jobId)).pages, pages);
  const afterThird = await snapshots(everything.slice(0, 300));
  afterThird.forEach((snapshot, i) => assert.equal(snapshot.updateTime?.toMillis(), afterSecond[i].updateTime?.toMillis()));
});

test("H3 [RES-24] the sanction does not wait for the content: concurrent runners, schedule resume, repeated decision", async () => {
  const op = await seedOperator();
  // three runners with different page sizes on one job: every document once, exact counters
  const author = fresh("author");
  const content = await seedContent(author, 600, 90);
  const jobId = contentHideJobId(fresh("sanction"));
  await db.collection(CONTENT_HIDE_JOB_COLLECTION).doc(jobId)
    .create(newContentHideJob({ userId: author, dataPartition: "production", reportId: fresh("none"), sanctionId: jobId.slice(5) }));
  const views = await Promise.all([
    runCommunityContentHideJob(db, jobId, { pageSize: 50 }),
    runCommunityContentHideJob(db, jobId, { pageSize: 80 }),
    runCommunityContentHideJob(db, jobId, { pageSize: 200 }),
  ]);
  for (const view of views) assert.deepEqual(view, { jobId, complete: true, hiddenPosts: 600, hiddenComments: 90 });
  for (const snapshot of await snapshots([...content.postRefs, ...content.commentRefs])) assert.equal(snapshot.get("moderationHidden"), true);
  assert.equal((await db.collection("reports").doc(String((await jobDoc(jobId)).reportId)).get()).exists, false, "no stub report is created");

  // FND-MOD-3: a sanction alone hides nothing — the same author, the same decision, no content action
  const untouched = fresh("untouched");
  await seedUser(untouched);
  const untouchedContent = await seedContent(untouched, 12, 3);
  const plainReport = accountReport(untouched);
  const plainId = await seedReport(plainReport);
  const plain = await call("decideCommunityReport", asOperator(op), { reportId: plainId, decision: "suspend", reason: "abuse" });
  assert.deepEqual(plain, {
    ok: true, decision: "suspend", targetState: "live", identityBound: false,
    sanctionId: reportSanctionId(plainId, (plainReport.createdAt as Timestamp).toMillis()),
    contentAction: "none", materialDestroyed: true, sanctionRecorded: true,
  });
  assert.equal((await userDoc(untouched)).status, "suspended");
  for (const snapshot of await snapshots([...untouchedContent.postRefs, ...untouchedContent.commentRefs])) {
    assert.equal(snapshot.get("moderationHidden"), undefined, snapshot.ref.path);
  }
  assert.equal(await reportGone(plainId), true, "the report is destroyed at its decision");

  // a real decision on an author with 1,050 posts — everything hidden for a
  // recorded safety need: the sanction is stored, the job belongs to it. The
  // report is under a legal hold, so it outlives its decision and the retry
  // path below can be shown on it.
  const big = fresh("big");
  await seedUser(big);
  const bigContent = await seedContent(big, 1050, 10);
  const bigReport = accountReport(big, legalHeld());
  const reportId = await seedReport(bigReport);
  const bigSanction = reportSanctionId(reportId, (bigReport.createdAt as Timestamp).toMillis());
  const hideAll = { reportId, decision: "suspend", reason: "abuse", contentAction: "hide_all", safetyNeedCode: "spam_flood" };
  const decided = await call("decideCommunityReport", asOperator(op), hideAll);
  assert.deepEqual(decided, {
    ok: true, decision: "suspend", targetState: "live", identityBound: false,
    sanctionId: bigSanction, contentAction: "hide_all", hideJobId: contentHideJobId(bigSanction),
    materialDestroyed: false, heldFor: ["legal_hold"],
    hiddenPosts: 1050, hiddenComments: 10, contentHideComplete: true, sanctionRecorded: true,
  });
  const stored = await reportDoc(reportId);
  assert.equal(stored.sanctionId, bigSanction);
  assert.equal(stored.hideJobId, contentHideJobId(String(stored.sanctionId)));
  assert.deepEqual(stored.removedContent, { hiddenPosts: 1050, hiddenComments: 10 });
  assert.equal((await jobDoc(String(stored.hideJobId))).userId, big);

  // the request died after the sanction: the schedule finishes the job
  const late = fresh("late");
  await seedUser(late);
  const lateContent = await seedContent(late, 230, 0);
  const lateJob = contentHideJobId(fresh("sanction"));
  await db.collection(CONTENT_HIDE_JOB_COLLECTION).doc(lateJob)
    .create(newContentHideJob({ userId: late, dataPartition: "production", reportId: fresh("none"), sanctionId: lateJob.slice(5) }));
  const resumed = await resumeCommunityContentHideJobs(db);
  assert.ok(resumed.finished >= 1);
  assert.equal((await jobDoc(lateJob)).status, "done");
  assert.equal((await jobDoc(lateJob)).hiddenPosts, 230);
  for (const snapshot of await snapshots(lateContent.postRefs)) assert.equal(snapshot.get("moderationHidden"), true);

  // …and so does the same decision repeated by the operator, without a second sanction
  const more = await seedContent(big, 7, 0);
  await db.collection(CONTENT_HIDE_JOB_COLLECTION).doc(String(stored.hideJobId)).update({ status: "running", phase: "post_owners", cursor: null });
  authCalls.length = 0;
  const repeated = await call("decideCommunityReport", asOperator(op), hideAll);
  assert.deepEqual(repeated, { ok: true, decision: "suspend", contentHideResumed: true, hiddenPosts: 1057, hiddenComments: 10, contentHideComplete: true });
  for (const snapshot of await snapshots(more.postRefs)) assert.equal(snapshot.get("moderationHidden"), true);
  assert.deepEqual(authCalls, [], "the sign-in block was already enforced");
  assert.equal((await audits("reportId", reportId)).length, 1, "one sanction record");
  assert.equal((await audits("reportId", reportId))[0].id, bigSanction);
  assert.equal((await failure(call("decideCommunityReport", asOperator(op), hideAll))).code, "failed-precondition");
  // …and on a report that was destroyed at its decision there is nothing to repeat: the schedule is the retry
  const gone = await failure(call("decideCommunityReport", asOperator(op), { reportId: plainId, decision: "suspend", reason: "abuse" }));
  assert.equal(gone.code, "not-found");
  assert.equal(bigContent.postRefs.length, 1050);
});

test("H4 [RES-24] restore lifts only a suspension a moderation decision applied — every other state is refused, writing nothing", async () => {
  const op = await seedOperator();
  const sanctionedElsewhere = fresh("elsewhere");
  await seedUser(sanctionedElsewhere);
  // the sanction's audit record has the sanction's id; it outlives the destroyed report
  const foreignSanction = (await sanction(op, sanctionedElsewhere)).sanctionId;
  assert.equal((await db.collection("moderation_audit_logs").doc(foreignSanction).get()).get("reportedId"), sanctionedElsewhere);
  const now = Timestamp.now();
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["inactive for another reason (review fixture / disabled login)", { status: "active", loginDisabled: true, isActive: false }, "운영 제재로 정지된 계정이 아니에요."],
    ["legacy inactive status", { status: "restricted_rejoin", isActive: false }, "운영 제재로 정지된 계정이 아니에요."],
    ["suspended flag without a moderation decision", { status: "suspended", loginDisabled: true, isActive: false }, "운영 제재로 정지된 계정이 아니에요."],
    ["moderation fields copied by hand, no audit record", { status: "suspended", loginDisabled: true, isActive: false, moderationActionType: "indefinite_suspension", moderationActionedAt: now }, "운영 제재로 정지된 계정이 아니에요."],
    ["pointing at another account's sanction record", { status: "suspended", loginDisabled: true, isActive: false, moderationActionType: "indefinite_suspension", moderationActionedAt: now, moderationSanctionId: foreignSanction }, "운영 제재로 정지된 계정이 아니에요."],
    ["legacy 'blocked' status", { status: "blocked", moderationActionType: "indefinite_suspension" }, "운영 제재로 정지된 계정이 아니에요."],
    ["never sanctioned", { status: "active" }, "정지 상태가 아닌 계정이에요."],
    ["permanent ban", { status: "banned", loginDisabled: true, isActive: false, moderationActionType: "permanent_ban" }, "영구 정지는 별도 운영 절차로 검토해주세요."],
    ["withdrawn", { status: "withdrawn", isActive: false }, "탈퇴한 계정은 정지 해제 대상이 아니에요."],
  ];
  for (const [label, state, message] of cases) {
    const uid = fresh("target");
    await seedUser(uid, state);
    authCalls.length = 0;
    const refused = await failure(call("restoreCommunityAccount", asOperator(op), { userId: uid, reason: "x" }));
    assert.equal(refused.code, "failed-precondition", label);
    assert.equal(refused.message, message, label);
    assert.equal((await userDoc(uid)).status, state.status, label);
    assert.equal((await userDoc(uid)).moderationRestoredAt, undefined, label);
    assert.equal((await audits("userId", uid)).length, 0, label);
    assert.deepEqual(authCalls, [], label);
  }

  // a really sanctioned account…
  // …that started deleting itself afterwards (the lock overwrote the status): refused
  const deleting = fresh("deleting");
  await seedUser(deleting);
  await suspend(op, deleting);
  await db.collection("users").doc(deleting).update({ status: "deleting", isWithdrawn: true, canRejoin: false, deletionLockSanction: "suspension" });
  assert.equal((await failure(call("restoreCommunityAccount", asOperator(op), { userId: deleting, reason: "x" }))).message, "탈퇴한 계정은 정지 해제 대상이 아니에요.");
  assert.equal((await userDoc(deleting)).status, "deleting");
  assert.equal((await audits("userId", deleting)).length, 0);
  // …that was banned by a later decision: refused (existing rule)
  const banned = fresh("banned");
  await seedUser(banned);
  await suspend(op, banned);
  await suspend(op, banned, "ban");
  assert.equal((await failure(call("restoreCommunityAccount", asOperator(op), { userId: banned, reason: "x" }))).message, "영구 정지는 별도 운영 절차로 검토해주세요.");
  assert.equal((await userDoc(banned)).status, "banned");
  // …that carries another restriction the lift would not remove: refused
  for (const other of [{ isSuspended: true }, { accountStatus: "restricted_rejoin" }]) {
    const uid = fresh("double");
    await seedUser(uid);
    await suspend(op, uid);
    await db.collection("users").doc(uid).update(other);
    const refused = await failure(call("restoreCommunityAccount", asOperator(op), { userId: uid, reason: "x" }));
    assert.equal(refused.message, "다른 제재가 남아 있는 계정이에요.", JSON.stringify(other));
    assert.equal((await userDoc(uid)).status, "suspended");
    assert.equal((await audits("userId", uid)).length, 0);
  }

  // the allowed case, then a second restore
  const uid = fresh("ok");
  await seedUser(uid);
  const { reportId, sanctionId } = await sanction(op, uid);
  assert.equal(await reportGone(reportId), true);
  assert.equal((await userDoc(uid)).moderationSanctionId, sanctionId);
  authCalls.length = 0;
  assert.deepEqual(await call("restoreCommunityAccount", asOperator(op), { userId: uid, reason: "appeal accepted" }), { ok: true });
  const restored = await userDoc(uid);
  assert.equal(restored.status, "active");
  assert.equal(restored.loginDisabled, false);
  assert.equal(restored.isActive, true);
  assert.equal(restored.moderationSanctionId, undefined);
  assert.equal(restored.moderationRestorePending, undefined);
  assert.ok(restored.moderationRestoredAt instanceof Timestamp);
  assert.deepEqual(authCalls, [{ op: "updateUser", uid, disabled: false }]);
  const [lift] = await audits("userId", uid);
  assert.equal(lift.type, "suspension_lifted");
  assert.equal(lift.sanctionId, sanctionId, "the lift names the sanction it lifted");
  assert.equal(lift.actorId, op);
  assert.equal(lift.id, restored.moderationRestoreId);
  authCalls.length = 0;
  const second = await failure(call("restoreCommunityAccount", asOperator(op), { userId: uid, reason: "again" }));
  assert.equal(second.code, "failed-precondition");
  assert.equal(second.message, "정지 상태가 아닌 계정이에요.");
  assert.equal((await audits("userId", uid)).length, 1);
  assert.deepEqual(authCalls, []);
  // a restored account that some other system marks suspended again keeps no moderation provenance
  await db.collection("users").doc(uid).update({ status: "suspended", loginDisabled: true, isActive: false });
  assert.equal((await failure(call("restoreCommunityAccount", asOperator(op), { userId: uid, reason: "x" }))).message, "운영 제재로 정지된 계정이 아니에요.");
  assert.equal((await audits("userId", uid)).length, 1);

  // a sanction applied before the provenance field existed: its audit record is the proof
  const legacy = fresh("legacy");
  await seedUser(legacy, {
    status: "suspended", loginDisabled: true, isActive: false, moderationActionType: "indefinite_suspension",
    moderationActionReason: "old", moderationActionedBy: "op_old", moderationActionedAt: now,
  });
  await db.collection("moderation_audit_logs").doc().set({
    type: "indefinite_suspension", reportId: "r_old", reportedId: legacy, dataPartition: "production", reason: "old",
    actorId: "op_old", createdAt: now,
  });
  assert.deepEqual(await call("restoreCommunityAccount", asOperator(op), { userId: legacy, reason: "legacy appeal" }), { ok: true });
  assert.equal((await userDoc(legacy)).status, "active");
  assert.equal((await userDoc(legacy)).moderationActionedBy, undefined, "RES-12: the old operator uid is removed on the way");
  assert.equal((await userDoc(legacy)).moderationActionReason, undefined, "FND-MOD2-5: so is the old free-text reason");
  assert.equal((await audits("userId", legacy)).length, 1);
});

test("H5 [RES-24] concurrent restores and a failed sign-in recovery: one lift record, steps repeatable, then closed", async () => {
  const op = await seedOperator();
  for (let round = 0; round < 6; round++) {
    const uid = fresh("race");
    await seedUser(uid);
    await suspend(op, uid);
    const results = await Promise.allSettled(Array.from({ length: 5 }, (_, i) =>
      call("restoreCommunityAccount", asOperator(op), { userId: uid, reason: `restore ${i}` })));
    const ok = results.filter((r): r is PromiseFulfilledResult<Result> => r.status === "fulfilled").map((r) => r.value);
    assert.equal(ok.filter((r) => r.restoreStepsRetried !== true).length, 1, `round ${round}: exactly one restore`);
    for (const rejected of results.filter((r): r is PromiseRejectedResult => r.status === "rejected")) {
      assert.equal((rejected.reason as { code?: string }).code, "failed-precondition");
    }
    assert.equal((await audits("userId", uid)).length, 1, `round ${round}: one lift record`);
    assert.equal((await userDoc(uid)).status, "active");
  }

  // the transaction committed, Auth failed: the audit record exists, the step can be repeated
  const uid = fresh("authfail");
  await seedUser(uid);
  await suspend(op, uid);
  authCalls.length = 0;
  failNextEnable = 1;
  const failed = await failure(call("restoreCommunityAccount", asOperator(op), { userId: uid, reason: "appeal" }));
  assert.equal(failed.code, "unavailable");
  assert.equal((await userDoc(uid)).status, "active");
  assert.equal((await userDoc(uid)).moderationRestorePending, true);
  assert.equal((await audits("userId", uid)).length, 1, "the lift and its record committed together");
  assert.deepEqual(authCalls, []);
  assert.deepEqual(await call("restoreCommunityAccount", asOperator(op), { userId: uid, reason: "appeal" }), { ok: true, restoreStepsRetried: true });
  assert.deepEqual(authCalls, [{ op: "updateUser", uid, disabled: false }]);
  assert.equal((await userDoc(uid)).moderationRestorePending, undefined);
  assert.equal((await audits("userId", uid)).length, 1);
  assert.equal((await failure(call("restoreCommunityAccount", asOperator(op), { userId: uid, reason: "appeal" }))).code, "failed-precondition");
});

const entryRef = (email: string, partition: "production" | "play_review" = "production") =>
  db.collection(SANCTION_IDENTITY_REGISTRY_COLLECTION).doc(sanctionIdentityDocId(1, computeSanctionIdentityHmac({
    key: HMAC_KEY, partition, normalizedMailbox: email,
  })));

test("H6 [RES-24] sanction-identity wiring: lifted after a restore; appeal after deletion by operators only, no e-mail in the record", async () => {
  const op = await seedOperator();
  // an account whose deletion started while suspended left an entry; the deletion did not go through
  const kept = fresh("kept");
  const keptEmail = `${kept.toLowerCase()}@yonsei.ac.kr`;
  await seedUser(kept, { studentEmail: keptEmail });
  await suspend(op, kept);
  assert.equal(await captureSanctionIdentityOnUserMutation(db, kept, () => undefined), "recorded");
  assert.equal((await entryRef(keptEmail).get()).get("status"), "active");
  assert.deepEqual(await call("restoreCommunityAccount", asOperator(op), { userId: kept, reason: "appeal" }), { ok: true });
  assert.equal((await entryRef(keptEmail).get()).get("status"), "lifted", "the mailbox is no longer refused");

  // deleted while suspended / while banned
  const deleted = async (decision: string) => {
    const uid = fresh("gone");
    const email = `${uid.toLowerCase()}@yonsei.ac.kr`;
    await seedUser(uid, { studentEmail: email });
    await suspend(op, uid, decision);
    assert.equal(await captureSanctionIdentityOnUserMutation(db, uid, (tx, ref) => { tx.delete(ref); }), "recorded");
    assert.equal((await db.collection("users").doc(uid).get()).exists, false);
    return email;
  };
  const suspendedEmail = await deleted("suspend");
  const bannedEmail = await deleted("ban");

  // operators only
  const user = fresh("user");
  await seedUser(user);
  for (const caller of [null, asUser(user), asOperator(user)]) {
    const refused = await failure(call("liftDeletedAccountSanction", caller, { email: suspendedEmail }));
    assert.ok(["unauthenticated", "permission-denied"].includes(refused.code));
  }
  assert.equal((await entryRef(suspendedEmail).get()).get("status"), "active");
  assert.equal((await failure(call("liftDeletedAccountSanction", asOperator(op), { email: "someone@gmail.com" }))).code, "invalid-argument");
  assert.equal((await failure(call("liftDeletedAccountSanction", asOperator(op), {}))).code, "invalid-argument");

  const appealOp = await seedOperator();
  assert.deepEqual(
    await call("liftDeletedAccountSanction", asOperator(appealOp), { email: `  ${suspendedEmail.toUpperCase()} ` }),
    { ok: true, outcome: "lifted", lifted: 1, skippedPermanentBan: 0 },
  );
  assert.equal((await entryRef(suspendedEmail).get()).get("status"), "lifted");
  // a permanent ban needs the explicit flag
  assert.deepEqual(
    await call("liftDeletedAccountSanction", asOperator(appealOp), { email: bannedEmail }),
    { ok: true, outcome: "permanent_ban_not_lifted", lifted: 0, skippedPermanentBan: 1 },
  );
  assert.equal((await entryRef(bannedEmail).get()).get("status"), "active");
  assert.deepEqual(
    await call("liftDeletedAccountSanction", asOperator(appealOp), { email: bannedEmail, includePermanentBan: true }),
    { ok: true, outcome: "lifted", lifted: 1, skippedPermanentBan: 0 },
  );
  assert.equal((await entryRef(bannedEmail).get()).get("status"), "lifted");
  assert.deepEqual(
    await call("liftDeletedAccountSanction", asOperator(appealOp), { email: `${fresh("nobody").toLowerCase()}@yonsei.ac.kr` }),
    { ok: true, outcome: "nothing_to_lift", lifted: 0, skippedPermanentBan: 0 },
  );
  // the registry cannot be reached: retryable, and the attempt is on record as failed
  delete process.env.SANCTION_IDENTITY_HMAC_KEY;
  try {
    assert.equal((await failure(call("liftDeletedAccountSanction", asOperator(appealOp), { email: bannedEmail }))).code, "unavailable");
  } finally {
    process.env.SANCTION_IDENTITY_HMAC_KEY = HMAC_KEY;
  }

  const records = (await audits("actorId", appealOp)).filter((r) => r.type === "sanction_identity_lift");
  assert.deepEqual(
    records.map((r) => `${r.kind}:${r.outcome}`).sort(),
    ["suspension:failed", "suspension:lifted", "suspension:nothing_to_lift", "suspension:permanent_ban_not_lifted", "suspension_or_permanent_ban:lifted"],
  );
  for (const entry of records) {
    assert.deepEqual(Object.keys(entry).sort(), [
      "actorId", "completedAt", "createdAt", "dataPartition", "id", "kind", "lifted", "outcome", "skippedPermanentBan", "type",
    ]);
    const serialized = JSON.stringify(entry).toLowerCase();
    assert.ok(!serialized.includes("@"), "no address in the audit record");
    for (const email of [suspendedEmail, bannedEmail]) assert.ok(!serialized.includes(email.split("@")[0]), "no mailbox name either");
    assert.ok(entry.createdAt instanceof Timestamp);
  }
});

test("H7 [RES-12] a Bamboo decision leaves no operator identifier on any client-readable document", async () => {
  const op = await seedOperator();
  const author = fresh("author");
  // an account sanctioned by the previous build still carries the operator uid
  await seedUser(author, { moderationActionedBy: "op_previous", moderationRestoredBy: "op_previous" });
  const content = await seedContent(author, 3, 2);
  const reportId = await seedReport(bambooReport(author, { contentId: content.postRefs[0].id }));
  await call("setCommunityReportReviewing", asOperator(op), { reportId });
  // while the report is open, the console reads the operator from the server-only records
  const openHistory = (await call("getCommunityModerationReport", asOperator(op), { reportId })).history as Result[];
  assert.deepEqual(openHistory.map((h) => `${h.type}:${h.actorId}`), [`report_reviewing:${op}`]);
  // and an ordinary user cannot ask the console for it
  assert.equal((await failure(call("getCommunityModerationReport", asUser(author), { reportId }))).code, "permission-denied");
  // FND-MOD-3: everything the account wrote is hidden only by an explicit
  // content action (the default of the Bamboo queue hides the reported post alone).
  const decided = await call("decideCommunityReport", asOperator(op), {
    reportId, decision: "suspend", reason: "abuse", contentAction: "hide_all", safetyNeedCode: "ongoing_harassment",
  });
  assert.equal(decided.hiddenPosts, 3);
  assert.equal(decided.hiddenComments, 2);
  const forbiddenKey = /actionedBy|reviewedBy|reviewingBy|dismissedBy|restoredBy|moderator|operator|decidedBy|actorId|reportId/i;
  const publicDocs = await snapshots([...content.postRefs, ...content.commentRefs]);
  for (const snapshot of publicDocs) {
    const data = snapshot.data() ?? {};
    assert.equal(data.moderationHidden, true);
    for (const [key, value] of Object.entries(data)) {
      assert.ok(!forbiddenKey.test(key), `${snapshot.ref.path}.${key}`);
      for (const secret of [op, author, reportId, "op_previous"]) assert.notEqual(value, secret, `${snapshot.ref.path}.${key}`);
    }
  }
  // users/{uid} is readable by its owner
  let account = await userDoc(author);
  assert.equal(account.status, "suspended");
  for (const [key, value] of Object.entries(account)) {
    assert.ok(!/actionedBy|restoredBy|reviewedBy|moderator|operator|decidedBy|actorId/i.test(key), `users.${key}`);
    assert.notEqual(value, op, `users.${key}`);
    assert.notEqual(value, "op_previous", `users.${key}`);
  }
  await call("restoreCommunityAccount", asOperator(op), { userId: author, reason: "appeal" });
  account = await userDoc(author);
  for (const [key, value] of Object.entries(account)) {
    assert.ok(!/actionedBy|restoredBy|moderator|operator|actorId/i.test(key), `users.${key}`);
    assert.notEqual(value, op, `users.${key}`);
    assert.notEqual(value, "op_previous", `users.${key}`);
  }
  // the operator is on the server-only records. The report is destroyed by
  // its decision, and the records that only pointed at it with it; the
  // sanction keeps its own audit record (same id), without the report.
  assert.equal(decided.materialDestroyed, true);
  assert.equal(await reportGone(reportId), true);
  assert.deepEqual(await audits("reportId", reportId), []);
  const sanctionAudit = (await db.collection("moderation_audit_logs").doc(String(decided.sanctionId)).get()).data() ?? {};
  assert.equal(sanctionAudit.type, "indefinite_suspension");
  assert.equal(sanctionAudit.actorId, op);
  assert.equal("reportId" in sanctionAudit, false);
  const [lift] = await audits("userId", author);
  assert.equal(lift.type, "suspension_lifted");
  assert.equal(lift.actorId, op);
  assert.equal(lift.sanctionId, decided.sanctionId);
  assert.equal((await failure(call("getCommunityModerationReport", asOperator(op), { reportId }))).code, "not-found");
  assert.equal((await failure(call("getCommunityModerationReport", asUser(author), { reportId }))).code, "permission-denied");
  // a dismissal leaves no record at all — the report was not substantiated…
  const reviewReport = await seedReport(bambooReport(null, { dataPartition: "play_review", reviewFixture: true }));
  const dismissed = await call("decideCommunityReport", asOperator(op), { reportId: reviewReport, decision: "dismiss", reason: "fine" });
  assert.equal(dismissed.materialDestroyed, true);
  assert.equal(await reportGone(reviewReport), true);
  assert.deepEqual(await audits("reportId", reviewReport), []);
  // …unless the case is held: then the operator's decision is recorded the same way, in its own partition
  const heldReport = await seedReport(bambooReport(null, { dataPartition: "play_review", reviewFixture: true, ...legalHeld() }));
  await call("decideCommunityReport", asOperator(op), { reportId: heldReport, decision: "dismiss", reason: "fine" });
  const [dismissal] = await audits("reportId", heldReport);
  assert.equal(dismissal.type, "report_dismissed");
  assert.equal(dismissal.actorId, op);
  assert.equal(dismissal.dataPartition, "play_review");
  assert.equal(dismissal.reportKind, "bamboo");
});
