/**
 * T01 — a bulk hide of Bamboo content must not tell anybody who wrote it.
 *
 * P0-3: a public Bamboo document names no author; the owner is in a private
 * mapping. This file asks the next question: when ONE sanction hides several
 * documents of ONE author, do those documents carry anything in common that
 * a document hidden for another author, by another decision, does not carry
 * as well? If they did, the hide itself would be a grouping key.
 *
 *   A1 every hidden public document — whoever wrote it, whichever decision
 *      hid it, post or comment, one-document hide or bulk hide — gets exactly
 *      the same two values and nothing else: no time, no job / sanction /
 *      report / operator id, no basis, no counter;
 *   A2 nothing a participant can read changes besides: the post a hidden
 *      comment sits under, the comments of other people, counters, the
 *      author's account document, anybody's notifications, the dispatch log;
 *   A3 hide -> restore gives every document its exact former content back
 *      and leaves no trace on it; what the author had deleted stays deleted;
 *   A4 the operator's record view still lists the bulk hide with its items —
 *      and it is the only place that names the author.
 *
 * Structural limit that no stored value can remove (stated in the report):
 * the documents of one bulk hide stop being readable at the same moment.
 * This file pins what IS controllable — that the stored documents are
 * indistinguishable — and that the write time of two hides is not copied
 * into any field.
 *
 * Own emulator session (repo root, JDK 21):
 *   bash .tmp/lead-tools/bin/emu.sh firestore demo-retain-hide \
 *     "node --test functions/.audit-lib-retain/communityContentHideAuthorInference.emulator-test.js"
 */
import assert from "node:assert/strict";
import test from "node:test";

import type { Auth } from "firebase-admin/auth";
import { getFirestore, Timestamp, type DocumentReference } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
process.env.SANCTION_IDENTITY_HMAC_KEY = "emulator-only-retain-hide-key-0123456789abcdef";

// index.ts performs initializeApp(); only import here.
import { reportAndBlockUser, reportBambooContent } from "./index";
import { bambooCommentOwnerDocId } from "./bambooOwnership";
import { createCommunityModerationCallables, reportSanctionId } from "./communityModeration";
import { createCommunitySafetyConsoleCallables } from "./communityModerationSafety";
import { CONTENT_HIDE_JOB_COLLECTION, contentHideJobId } from "./communityContentHideJob";

type Runnable = { run: (request: unknown) => Promise<unknown> };
type Result = Record<string, unknown>;
type Data = Record<string, unknown>;

const db = getFirestore();
const T0 = Date.now();
const RUN = T0.toString(36);
let seq = 0;
const fresh = (p: string) => `${p}_hideinf_${RUN}_${++seq}`;
const mailbox = () => `hinf${RUN}x${++seq}@yonsei.ac.kr`;

const auth = {
  async updateUser() { return {}; },
  async revokeRefreshTokens() { /* no-op */ },
} as unknown as Auth;
const callables = {
  ...createCommunityModerationCallables({ firestore: db, auth }),
  ...createCommunitySafetyConsoleCallables({ firestore: db, auth }),
};
type Name = keyof typeof callables;
function call(name: Name, authContext: unknown, data: Data = {}) {
  return (callables[name] as unknown as Runnable).run({ data, auth: authContext, rawRequest: {} }) as Promise<Result>;
}
const asOperator = (uid: string) => ({ uid, token: { operations: true } });

async function seedUser() {
  const uid = fresh("u");
  await db.collection("users").doc(uid).set({
    kakaoUserId: uid, nickname: uid, status: "active", isActive: true, isStudentVerified: true, studentEmail: mailbox(),
  });
  return uid;
}
async function seedOperator() {
  const uid = fresh("op");
  await db.collection("users").doc(uid).set({ nickname: uid, status: "active", isActive: true, accountType: "operations" });
  await db.collection("admin").doc(uid).set({ accountType: "operations", active: true });
  return uid;
}

const posts = () => db.collection("bamboo_posts");
/** A post as the product writes it: content, counters, a creation time — and no author. */
async function seedPost(author: string, createdAtMs: number, extra: Data = {}): Promise<DocumentReference> {
  const ref = posts().doc(fresh("post"));
  await ref.set({
    content: `post ${ref.id}`, category: "일상", isDeleted: false, likeCount: 2, commentCount: 1,
    createdAt: Timestamp.fromMillis(createdAtMs), updatedAt: Timestamp.fromMillis(createdAtMs), ...extra,
  });
  await db.collection("bamboo_post_authors").doc(ref.id).set({ ownerUid: author, postId: ref.id });
  return ref;
}
async function seedComment(author: string, post: DocumentReference, createdAtMs: number): Promise<DocumentReference> {
  const ref = post.collection("comments").doc(fresh("cm"));
  await ref.set({ content: `comment ${ref.id}`, isDeleted: false, likeCount: 0, createdAt: Timestamp.fromMillis(createdAtMs) });
  await db.collection("bamboo_comment_authors").doc(bambooCommentOwnerDocId(post.id, ref.id))
    .set({ ownerUid: author, postId: post.id, commentId: ref.id });
  return ref;
}
const read = async (ref: DocumentReference): Promise<Data> => (await ref.get()).data() ?? {};

async function reportAccount(reporter: string, reported: string) {
  const result = await (reportAndBlockUser as unknown as Runnable).run({
    data: { reportedUserId: reported, reason: "harassment", details: "reporter words", source: "profile" },
    auth: { uid: reporter, token: {} }, rawRequest: {},
  }) as Result;
  return String(result.reportId);
}
async function reportPost(reporter: string, post: DocumentReference) {
  await (reportBambooContent as unknown as Runnable).run({
    data: { contentType: "bamboo_post", postId: post.id, reason: "괴롭힘·혐오", details: "reporter words" },
    auth: { uid: reporter, token: {} }, rawRequest: {},
  });
  const found = await db.collection("reports").where("reporterId", "==", reporter).where("contentId", "==", post.id).get();
  assert.equal(found.size, 1);
  return found.docs[0].id;
}
const createdMs = async (reportId: string) =>
  ((await db.collection("reports").doc(reportId).get()).get("createdAt") as Timestamp).toMillis();
const decide = (op: string, reportId: string, decision: string, extra: Data = {}) =>
  call("decideCommunityReport", asOperator(op), { reportId, decision, reason: `${decision} — operator words`, ...extra });

/** What a hide added to / changed on a document: `{ field: [before, after] }`. */
function delta(before: Data, after: Data): Record<string, [unknown, unknown]> {
  const out: Record<string, [unknown, unknown]> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = JSON.stringify(before[key]);
    const b = JSON.stringify(after[key]);
    if (a !== b) out[key] = [before[key], after[key]];
  }
  return out;
}

/** Every string anywhere in `value` (keys and values). */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) value.forEach((item) => strings(item, out));
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value as Data)) {
      out.push(key);
      strings(item, out);
    }
  }
  return out;
}

async function sideEffects(uids: string[]) {
  const notifications: string[] = [];
  for (const uid of uids) {
    const snap = await db.collection("users").doc(uid).collection("notifications").get();
    notifications.push(...snap.docs.map((doc) => `${uid}/${doc.id}`));
  }
  const dispatch = (await db.collection("notificationDispatchLog").get()).docs
    .filter((doc) => JSON.stringify([doc.id, doc.data()]).includes(RUN))
    .map((doc) => doc.id);
  return { notifications, dispatch };
}

// Shared by the tests below (they run in order).
const world: {
  op: string; authorA: string; authorB: string; stranger: string; reporterA: string; reporterB: string;
  a1: DocumentReference; a2: DocumentReference; aDeleted: DocumentReference; aComment: DocumentReference;
  b1: DocumentReference; b2: DocumentReference; s1: DocumentReference; sComment: DocumentReference;
  before: Map<string, Data>; jobA: string; jobB: string; sanctionA: string;
  effectsBefore: { notifications: string[]; dispatch: string[] };
} = {} as never;

const DAY = 24 * 60 * 60 * 1000;

test("A1 two posts and a comment of one author hidden by one sanction carry nothing that a post hidden for another author does not carry too", async () => {
  const w = world;
  w.op = await seedOperator();
  [w.authorA, w.authorB, w.stranger, w.reporterA, w.reporterB] = await Promise.all([
    seedUser(), seedUser(), seedUser(), seedUser(), seedUser(),
  ]);
  // Posts written on different days, so that nothing in the originals groups them.
  w.a1 = await seedPost(w.authorA, T0 - 40 * DAY);
  w.a2 = await seedPost(w.authorA, T0 - 3 * DAY, { category: "연애", likeCount: 9 });
  w.aDeleted = await seedPost(w.authorA, T0 - 20 * DAY, { isDeleted: true });
  w.s1 = await seedPost(w.stranger, T0 - 10 * DAY, { commentCount: 2 });
  w.aComment = await seedComment(w.authorA, w.s1, T0 - 9 * DAY);
  w.sComment = await seedComment(w.stranger, w.s1, T0 - 8 * DAY);
  w.b1 = await seedPost(w.authorB, T0 - 30 * DAY);
  w.b2 = await seedPost(w.authorB, T0 - 2 * DAY);

  const all = [w.a1, w.a2, w.aDeleted, w.aComment, w.b1, w.b2, w.s1, w.sComment];
  w.before = new Map(await Promise.all(all.map(async (ref) => [ref.path, await read(ref)] as [string, Data])));
  w.effectsBefore = await sideEffects([w.authorA, w.authorB, w.stranger, w.reporterA, w.reporterB]);

  // Decision 1: everything author A wrote (a sanction with a recorded safety need).
  const reportA = await reportAccount(w.reporterA, w.authorA);
  w.sanctionA = reportSanctionId(reportA, await createdMs(reportA));
  w.jobA = contentHideJobId(w.sanctionA);
  const bulk = await decide(w.op, reportA, "ban", {
    contentAction: "hide_all", safetyNeedCode: "ongoing_harassment", categoryCode: "harassment",
  });
  assert.equal(bulk.contentHideComplete, true);
  assert.deepEqual([bulk.hiddenPosts, bulk.hiddenComments], [3, 1]);

  // Decision 2, a different operator decision about a different author: one reported post.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const reportB = await reportPost(w.reporterB, w.b1);
  w.jobB = contentHideJobId(reportSanctionId(reportB, await createdMs(reportB)));
  const single = await decide(w.op, reportB, "confirm_violation");
  assert.deepEqual([single.contentAction, single.hiddenPosts, single.hiddenComments], ["hide_reported", 1, 0]);

  const hiddenRefs = [w.a1, w.a2, w.aComment, w.b1];
  const deltas = await Promise.all(hiddenRefs.map(async (ref) => delta(w.before.get(ref.path) ?? {}, await read(ref))));
  // The whole change of every hidden document, identical for all four:
  const expected = { isDeleted: [false, true], moderationHidden: [undefined, true] };
  for (const [index, change] of deltas.entries()) {
    assert.deepEqual(change, expected, hiddenRefs[index].path);
  }
  // What the author had already deleted gets the marker and nothing else.
  assert.deepEqual(delta(w.before.get(w.aDeleted.path) ?? {}, await read(w.aDeleted)), { moderationHidden: [undefined, true] });

  // No value that the hide wrote is shared by A's documents and absent from B's:
  // the set of (field, value) pairs added to each document is the same set.
  const added = (change: Record<string, [unknown, unknown]>) =>
    Object.entries(change).map(([key, [, after]]) => `${key}=${JSON.stringify(after)}`).sort().join("&");
  assert.equal(new Set(deltas.map(added)).size, 1);

  // Nothing of the decision is on any public document: no id of the job, the
  // sanction, the report, the operator, the author or the reporter; no basis.
  const forbidden = [w.jobA, w.jobB, w.sanctionA, reportA, reportB, w.op, w.authorA, w.authorB, w.reporterA, w.reporterB,
    "ongoing_harassment", "harassment", "hide_all", "all_content", "reported_content"];
  for (const ref of [...hiddenRefs, w.aDeleted]) {
    const found = strings(await read(ref));
    for (const value of forbidden) assert.ok(!found.some((item) => item.includes(value)), `${ref.path} carries ${value.slice(0, 6)}…`);
    // No field at all that could hold a hide time, an actor or a batch.
    assert.deepEqual(
      Object.keys(await read(ref)).filter((key) => /hidden|hide|batch|job|sanction|moderat|operator|report|reason|basis/i.test(key)),
      ["moderationHidden"]
    );
  }
  // The documents keep their own, different, creation and edit times: the hide stamped none.
  for (const ref of hiddenRefs) {
    const after = await read(ref);
    assert.deepEqual(after.createdAt, (w.before.get(ref.path) ?? {}).createdAt, ref.path);
    assert.deepEqual(after.updatedAt, (w.before.get(ref.path) ?? {}).updatedAt, ref.path);
  }
  assert.notDeepEqual((await read(w.a1)).createdAt, (await read(w.a2)).createdAt);
});

test("A2 nothing else a participant can read moves: other people's documents, counters, the author's account document, notifications", async () => {
  const w = world;
  // The post the hidden comment sits under, and the other comment in the thread: byte-identical.
  assert.deepEqual(await read(w.s1), w.before.get(w.s1.path), "the parent post (and its commentCount) is not rewritten");
  assert.deepEqual(await read(w.sComment), w.before.get(w.sComment.path));
  // Author B's other post is untouched by the one-document hide.
  assert.deepEqual(await read(w.b2), w.before.get(w.b2.path));
  // Counters of the hidden documents themselves did not move either (A1 pinned the full delta).

  // The mapping documents (server-only) still exist: a restore needs them; they are not readable by a client.
  assert.equal((await db.collection("bamboo_post_authors").doc(w.a1.id).get()).get("ownerUid"), w.authorA);

  // No notification and no dispatch record for anybody — the author included.
  assert.deepEqual(
    await sideEffects([w.authorA, w.authorB, w.stranger, w.reporterA, w.reporterB]),
    w.effectsBefore
  );

  // The author's own account document says that the ACCOUNT is restricted; it
  // says nothing about content (no hide job id, no count of hidden documents).
  const account = await read(db.collection("users").doc(w.authorA));
  for (const value of strings(account)) {
    assert.ok(!value.includes(w.jobA) && !/hiddenPosts|hiddenComments|hideJob|contentAction/.test(value), value.slice(0, 20));
  }
  // The two job records and their items are the only documents that tie the
  // hidden paths together; they live in a server-only collection.
  for (const jobId of [w.jobA, w.jobB]) {
    assert.equal((await db.collection(CONTENT_HIDE_JOB_COLLECTION).doc(jobId).get()).exists, true);
  }
});

test("A4 the operator's record view lists the bulk hide and its items; it is the only reader that sees the author", async () => {
  const w = world;
  const byAuthor = (await call("listCommunityHiddenContent", asOperator(w.op), { userId: w.authorA })).records as Result[];
  assert.deepEqual(byAuthor.map((item) => item.hideJobId), [w.jobA]);
  assert.deepEqual(
    [byAuthor[0].authorId, byAuthor[0].scope, byAuthor[0].basisKind, byAuthor[0].status, byAuthor[0].hiddenPosts, byAuthor[0].hiddenComments],
    [w.authorA, "all_content", "safety_need", "done", 3, 1]
  );
  const detail = await call("listCommunityHiddenContent", asOperator(w.op), { hideJobId: w.jobA });
  const items = detail.items as Array<Record<string, unknown>>;
  assert.deepEqual(
    items.map((item) => item.path).sort(),
    [w.a1.path, w.a2.path, w.aDeleted.path, w.aComment.path].sort()
  );
  assert.ok(items.every((item) => item.restoredAt === null));

  // A signed-in member — the author included — and an anonymous caller are refused.
  for (const caller of [{ uid: w.authorA, token: {} }, { uid: w.stranger, token: {} }, undefined]) {
    await assert.rejects(
      call("listCommunityHiddenContent", caller, { hideJobId: w.jobA }),
      (error: unknown) => ["permission-denied", "unauthenticated"].includes(String((error as { code?: string }).code))
    );
  }
});

test("A3 hide -> restore: every document gets its exact former content back, the author-deleted post stays deleted, and the restore leaves no trace", async () => {
  const w = world;
  const restored = await call("decideCommunityHiddenContent", asOperator(w.op), {
    hideJobId: w.jobA, decision: "restore", basisCode: "operator_error", reason: "the wrong account was chosen",
  });
  assert.deepEqual(
    [restored.decision, restored.complete, restored.restored, restored.stillHiddenOnOtherBasis],
    // three documents become readable again; the author-deleted post is released but stays deleted
    ["restore", true, 3, 0]
  );

  for (const ref of [w.a1, w.a2, w.aComment, w.aDeleted, w.s1, w.sComment, w.b2]) {
    assert.deepEqual(await read(ref), w.before.get(ref.path), `${ref.path} is exactly what it was before the hide`);
  }
  assert.equal((await read(w.aDeleted)).isDeleted, true, "what the author deleted does not come back");
  // The other decision's document is still hidden: a restore releases only its own record.
  assert.deepEqual(delta(w.before.get(w.b1.path) ?? {}, await read(w.b1)), {
    isDeleted: [false, true], moderationHidden: [undefined, true],
  });
  // No notification for the restore either.
  assert.deepEqual(
    await sideEffects([w.authorA, w.authorB, w.stranger, w.reporterA, w.reporterB]),
    w.effectsBefore
  );

  // The operator still sees the record, now as restored.
  const detail = await call("listCommunityHiddenContent", asOperator(w.op), { hideJobId: w.jobA });
  assert.notEqual((detail.record as Result).contentRestoredAt, null);
  const items = detail.items as Array<Record<string, unknown>>;
  assert.ok(items.length === 4 && items.every((item) => item.restoredAt !== null));
});
