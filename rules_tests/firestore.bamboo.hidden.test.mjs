/**
 * FND-MOD2-2 — a removed Bamboo document is not client-readable.
 *
 * "Removed" is: hidden by a moderation decision (`isDeleted: true` +
 * `moderationHidden: true`, written by communityContentHideJob), deleted by
 * its author, or scrubbed by the account-deletion pipeline. Before this rule
 * every signed-in user could `get` such a document and list them
 * (`where('moderationHidden', '==', true)`), and the hidden documents of one
 * anonymous author shared the commit time of their hide page — an
 * authorship link.
 *
 *   AUTHOR    the sanctioned author (owner of the hidden content)
 *   READER    an ordinary user
 *   REPORTER  the user whose report led to the decision
 *   REVIEW    the Play Review session (its own collection root)
 *
 * FND-HIDE-2 — the comment thread of a removed post is removed with it. The
 * comment rules used to look at the comment's own flags only, so anyone who
 * held the id of a hidden / deleted post could still list its comments (the
 * hide job flags the sanctioned author's own documents, not what other people
 * wrote underneath). Comment get / list / like are now bound to the parent
 * post being visible; a parent that does not exist is refused, not an error
 * that falls through.
 *
 *   COMMENTER an ordinary user who commented under a post that was later hidden
 *
 * The feed must keep working: every list query below that carries
 * where('isDeleted', '==', false) is a shape a shipped client build sends
 * (lib/data/repositories/firestore_community_repository.dart at 507a7b43,
 * b4f62997, bc17ee7c, 10bf9392 and today).
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  anon,
  appSession,
  assertFails,
  assertSucceeds,
  getTestEnv,
  kakaoSession,
  seedActiveUser,
  withClearedDb,
} from "./helpers.mjs";

import {
  Timestamp,
  collection,
  collectionGroup,
  deleteField,
  doc,
  documentId,
  getDoc,
  getDocs,
  increment,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";

const AUTHOR = "kakao_hidden_author";
const READER = "kakao_reader";
const REPORTER = "kakao_reporter";
const REVIEWER = "play-reviewer-v1";
const COMMENTER = "kakao_commenter";

const at = (ms) => Timestamp.fromMillis(1_760_000_000_000 + ms);
const post = (postId, extra = {}) => ({
  postId, content: `content ${postId}`, category: "고민", tags: [],
  createdAt: at(Number(postId.replace(/\D/g, "") || 0) * 1000), updatedAt: at(0),
  likeCount: 0, commentCount: 0, score7d: 0, isDeleted: false, ...extra,
});
const comment = (commentId, extra = {}) => ({
  commentId, content: `comment ${commentId}`, parentCommentId: null,
  createdAt: at(0), updatedAt: at(0), likeCount: 0, isDeleted: false, ...extra,
});
/** Exactly what communityContentHideJob adds to a document. */
const HIDDEN = { isDeleted: true, moderationHidden: true };
/** What the job wrote before FND-MOD2-2 (documents not yet migrated). */
const LEGACY_HIDDEN = { ...HIDDEN, moderationActionedAt: at(777), updatedAt: at(777) };

const HIDDEN_POSTS = ["hidden1", "hidden2", "legacyHidden3", "legacyHidden4"];
/** parent post id → visible (unflagged) comments stored under it. `ghost` has no post document. */
const REMOVED_PARENT_THREADS = {
  hidden1: ["hcOther", "hcAuthor"],
  legacyHidden3: ["lhc"],
  deleted5: ["dc"],
  ghost: ["gc"],
};

async function reviewSession() {
  const env = await getTestEnv();
  return env
    .authenticatedContext(REVIEWER, { appSession: true, playReviewer: true, dataPartition: "play_review" })
    .firestore();
}

async function seed() {
  await withClearedDb(async (db) => {
    for (const uid of [AUTHOR, READER, REPORTER, COMMENTER]) await seedActiveUser(db, uid);
    await setDoc(doc(db, "bamboo_posts", "visible1"), post("visible1", { score7d: 5 }));
    await setDoc(doc(db, "bamboo_posts", "visible2"), post("visible2", { category: "일상" }));
    await setDoc(doc(db, "bamboo_posts", "hidden1"), post("hidden1", HIDDEN));
    await setDoc(doc(db, "bamboo_posts", "hidden2"), post("hidden2", HIDDEN));
    await setDoc(doc(db, "bamboo_posts", "legacyHidden3"), post("legacyHidden3", LEGACY_HIDDEN));
    await setDoc(doc(db, "bamboo_posts", "legacyHidden4"), post("legacyHidden4", LEGACY_HIDDEN));
    await setDoc(doc(db, "bamboo_posts", "deleted5"), post("deleted5", { isDeleted: true }));
    // A pre-P0-3 import that never had the field: not in any feed, still readable by id.
    const { isDeleted: _omitted, ...withoutFlag } = post("legacyNoFlag6");
    await setDoc(doc(db, "bamboo_posts", "legacyNoFlag6"), withoutFlag);
    for (const id of ["visible1", ...HIDDEN_POSTS]) {
      await setDoc(doc(db, "bamboo_post_authors", id), { postId: id, ownerUid: AUTHOR, createdAt: at(0) });
    }
    await setDoc(doc(db, "bamboo_posts", "visible1", "comments", "cVisible"), comment("cVisible"));
    await setDoc(doc(db, "bamboo_posts", "visible1", "comments", "cHidden"), comment("cHidden", HIDDEN));
    await setDoc(doc(db, "bamboo_posts", "visible1", "comments", "cLegacyHidden"), comment("cLegacyHidden", LEGACY_HIDDEN));
    await setDoc(doc(db, "bamboo_posts", "visible1", "comments", "cDeleted"), comment("cDeleted", { isDeleted: true }));
    await setDoc(doc(db, "bamboo_comment_authors", "visible1__cHidden"), {
      postId: "visible1", commentId: "cHidden", ownerUid: AUTHOR, createdAt: at(0),
    });
    // The author liked their own post before it was hidden.
    await setDoc(doc(db, "bamboo_posts", "hidden1", "likes", AUTHOR), { userId: AUTHOR, createdAt: at(0) });
    await setDoc(doc(db, "bamboo_posts", "hidden1"), { likeCount: 1 }, { merge: true });
    // What the reporter's own report left behind (reportBambooContent).
    await setDoc(doc(db, "users", REPORTER, "bambooHiddenContent", "hidden1"), {
      contentType: "bamboo_post", postId: "hidden1", commentId: null,
    });
    // Review partition.
    await setDoc(doc(db, "playReviewBambooPosts", "rvVisible"), post("rvVisible", { dataPartition: "play_review" }));
    await setDoc(doc(db, "playReviewBambooPosts", "rvHidden"), post("rvHidden", { dataPartition: "play_review", ...HIDDEN }));
    await setDoc(doc(db, "playReviewBambooPosts", "rvVisible", "comments", "rvcHidden"),
      comment("rvcHidden", { dataPartition: "play_review", ...HIDDEN }));
    await setDoc(doc(db, "playReviewBambooPosts", "rvVisible", "comments", "rvcVisible"),
      comment("rvcVisible", { dataPartition: "play_review" }));
    // FND-HIDE-2: threads under removed parents. None of these comments is
    // flagged itself — the hide job and a post delete touch the post only.
    for (const [postId, commentIds] of Object.entries(REMOVED_PARENT_THREADS)) {
      for (const commentId of commentIds) {
        await setDoc(doc(db, "bamboo_posts", postId, "comments", commentId), comment(commentId));
      }
    }
    await setDoc(doc(db, "bamboo_comment_authors", "hidden1__hcOther"), {
      postId: "hidden1", commentId: "hcOther", ownerUid: COMMENTER, createdAt: at(0),
    });
    await setDoc(doc(db, "bamboo_comment_authors", "hidden1__hcAuthor"), {
      postId: "hidden1", commentId: "hcAuthor", ownerUid: AUTHOR, createdAt: at(0),
    });
    // COMMENTER liked their own comment before the post was hidden.
    await setDoc(doc(db, "bamboo_posts", "hidden1", "comments", "hcOther", "likes", COMMENTER), { userId: COMMENTER, createdAt: at(0) });
    await setDoc(doc(db, "bamboo_posts", "hidden1", "comments", "hcOther"), { likeCount: 1 }, { merge: true });
    // A visible legacy parent (no isDeleted field) keeps its thread.
    await setDoc(doc(db, "bamboo_posts", "legacyNoFlag6", "comments", "nfc1"), comment("nfc1"));
    await setDoc(doc(db, "bamboo_posts", "legacyNoFlag6", "comments", "nfc2"), comment("nfc2", { createdAt: at(5000) }));
    await setDoc(doc(db, "playReviewBambooPosts", "rvHidden", "comments", "rvhc"), comment("rvhc", { dataPartition: "play_review" }));
    await setDoc(doc(db, "playReviewBambooPosts", "rvGhost", "comments", "rvgc"), comment("rvgc", { dataPartition: "play_review" }));
  });
}

test.after(async () => {
  const env = await getTestEnv();
  await env.cleanup();
});

test.beforeEach(seed);

const ids = (snapshot) => snapshot.docs.map((d) => d.id).sort();
const feed = (db, root = "bamboo_posts") => collection(db, root);

test("direct get: a hidden, legacy-hidden or deleted post is refused for an ordinary user, the reporter and its own author", async () => {
  for (const session of [await kakaoSession(READER), await appSession(READER), await kakaoSession(REPORTER), await kakaoSession(AUTHOR)]) {
    for (const id of [...HIDDEN_POSTS, "deleted5"]) {
      await assertFails(getDoc(doc(session, "bamboo_posts", id)));
    }
    // Visible content, a legacy document without the flag and a missing id read as before.
    assert.equal((await assertSucceeds(getDoc(doc(session, "bamboo_posts", "visible1")))).exists(), true);
    assert.equal((await assertSucceeds(getDoc(doc(session, "bamboo_posts", "legacyNoFlag6")))).exists(), true);
    assert.equal((await assertSucceeds(getDoc(doc(session, "bamboo_posts", "neverExisted")))).exists(), false);
  }
  await assertFails(getDoc(doc(await anon(), "bamboo_posts", "visible1")));
});

test("direct get: hidden and deleted comments are refused, visible comments are readable", async () => {
  const reader = await kakaoSession(READER);
  for (const id of ["cHidden", "cLegacyHidden", "cDeleted"]) {
    await assertFails(getDoc(doc(reader, "bamboo_posts", "visible1", "comments", id)));
    await assertFails(getDoc(doc(await kakaoSession(AUTHOR), "bamboo_posts", "visible1", "comments", id)));
  }
  await assertSucceeds(getDoc(doc(reader, "bamboo_posts", "visible1", "comments", "cVisible")));
  assert.equal((await assertSucceeds(getDoc(doc(reader, "bamboo_posts", "visible1", "comments", "nope")))).exists(), false);
});

test("the feed queries of every shipped client keep working and return visible content only", async () => {
  const reader = await kakaoSession(READER);
  const visible = where("isDeleted", "==", false);
  // 전체 / 인기 / 카테고리 (current build and every earlier one)
  const all = await assertSucceeds(getDocs(query(feed(reader), visible, orderBy("createdAt", "desc"), limit(5))));
  assert.deepEqual(ids(all), ["visible1", "visible2"]);
  const popular = await assertSucceeds(getDocs(query(feed(reader), visible, orderBy("score7d", "desc"), orderBy("createdAt", "desc"), limit(5))));
  assert.deepEqual(ids(popular), ["visible1", "visible2"]);
  const category = await assertSucceeds(getDocs(query(feed(reader), visible, where("category", "==", "일상"), orderBy("createdAt", "desc"), limit(5))));
  assert.deepEqual(ids(category), ["visible2"]);
  // "내가 쓴 글" of the builds before P0-3: degrades to an empty page, never to an error.
  const legacyMine = await assertSucceeds(getDocs(query(feed(reader), visible, where("authorId", "==", READER), orderBy("createdAt", "desc"), limit(5))));
  assert.equal(legacyMine.size, 0);
  // Comments (every build).
  const comments = await assertSucceeds(getDocs(query(collection(reader, "bamboo_posts", "visible1", "comments"), visible, orderBy("createdAt", "asc"))));
  assert.deepEqual(ids(comments), ["cVisible"]);
  // No document that reaches a client carries a moderation field.
  for (const snapshot of [all, popular, category, comments]) {
    for (const d of snapshot.docs) {
      assert.deepEqual(Object.keys(d.data()).filter((key) => key.startsWith("moderation")), []);
      assert.equal(d.data().isDeleted, false);
    }
  }
});

test("no list, query or probe reaches a hidden or deleted document", async () => {
  for (const session of [await kakaoSession(READER), await kakaoSession(REPORTER), await kakaoSession(AUTHOR)]) {
    const posts = feed(session);
    const comments = collection(session, "bamboo_posts", "visible1", "comments");
    const probes = {
      unfiltered: getDocs(posts),
      "moderationHidden == true": getDocs(query(posts, where("moderationHidden", "==", true))),
      "isDeleted == true": getDocs(query(posts, where("isDeleted", "==", true))),
      "isDeleted in [false, true]": getDocs(query(posts, where("isDeleted", "in", [false, true]))),
      "isDeleted != true": getDocs(query(posts, where("isDeleted", "!=", true))),
      "orderBy isDeleted": getDocs(query(posts, orderBy("isDeleted"))),
      "by hide time": getDocs(query(posts, where("moderationActionedAt", "==", at(777)))),
      "by report id": getDocs(query(posts, where("moderationReportId", "==", "bamboo_0123"))),
      "by id list": getDocs(query(posts, where(documentId(), "in", ["visible1", "hidden1"]))),
      "by id list, hidden only": getDocs(query(posts, where(documentId(), "in", ["hidden1", "hidden2"]))),
      "comments unfiltered": getDocs(comments),
      "comments hidden": getDocs(query(comments, where("moderationHidden", "==", true))),
      "comments deleted": getDocs(query(comments, where("isDeleted", "==", true))),
      "comment group": getDocs(query(collectionGroup(session, "comments"), where("isDeleted", "==", false))),
    };
    for (const [name, probe] of Object.entries(probes)) await assertFails(probe, name);
    // A filter on a moderation field combined with the required one returns nothing.
    const none = await assertSucceeds(getDocs(query(posts, where("isDeleted", "==", false), where("moderationHidden", "==", true))));
    assert.equal(none.size, 0);
  }
});

test("author path: the owner mapping still lists the author's ids, but a hidden post reads like any removed post", async () => {
  const author = await kakaoSession(AUTHOR);
  const mine = await assertSucceeds(getDocs(query(collection(author, "bamboo_post_authors"), where("ownerUid", "==", AUTHOR))));
  assert.deepEqual(ids(mine), ["hidden1", "hidden2", "legacyHidden3", "legacyHidden4", "visible1"]);
  // The app's "내가 쓴 글" reads each mapped post by id and skips the refused ones.
  const results = await Promise.allSettled(ids(mine).map((id) => getDoc(doc(author, "bamboo_posts", id))));
  const readable = results.filter((r) => r.status === "fulfilled" && r.value.exists()).map((r) => r.value.id);
  assert.deepEqual(readable, ["visible1"]);
  for (const r of results.filter((r) => r.status === "rejected")) assert.equal(r.reason.code, "permission-denied");
  // The mapping is still nobody else's to read.
  await assertFails(getDocs(query(collection(await kakaoSession(READER), "bamboo_post_authors"), where("ownerUid", "==", AUTHOR))));
  await assertFails(getDoc(doc(await kakaoSession(READER), "bamboo_post_authors", "hidden1")));
});

test("reporter path: the reporter keeps only their own hide list and cannot trace the decision to other posts", async () => {
  const reporter = await kakaoSession(REPORTER);
  const own = await assertSucceeds(getDocs(collection(reporter, "users", REPORTER, "bambooHiddenContent")));
  assert.deepEqual(ids(own), ["hidden1"]);
  await assertFails(getDocs(collection(await kakaoSession(READER), "users", REPORTER, "bambooHiddenContent")));
  await assertFails(getDoc(doc(reporter, "bamboo_posts", "hidden1")));
  await assertFails(getDoc(doc(reporter, "bamboo_posts", "hidden2")));
  for (const name of ["reports", "moderation_audit_logs", "moderation_content_hide_jobs"]) {
    await assertFails(getDocs(query(collection(reporter, name), where("reporterId", "==", REPORTER))));
  }
});

test("no reaction on removed content: like and unlike of a hidden or deleted document are refused", async () => {
  const reader = await kakaoSession(READER);
  for (const id of ["hidden1", "deleted5"]) {
    const like = writeBatch(reader);
    like.set(doc(reader, "bamboo_posts", id, "likes", READER), { userId: READER, createdAt: new Date() });
    like.update(doc(reader, "bamboo_posts", id), { likeCount: increment(1), score7d: increment(1), updatedAt: new Date() });
    await assertFails(like.commit());
  }
  const author = await kakaoSession(AUTHOR);
  const unlike = writeBatch(author);
  unlike.delete(doc(author, "bamboo_posts", "hidden1", "likes", AUTHOR));
  unlike.update(doc(author, "bamboo_posts", "hidden1"), { likeCount: increment(-1), score7d: increment(-1), updatedAt: new Date() });
  await assertFails(unlike.commit());
  const commentLike = writeBatch(reader);
  commentLike.set(doc(reader, "bamboo_posts", "visible1", "comments", "cHidden", "likes", READER), { userId: READER, createdAt: new Date() });
  commentLike.update(doc(reader, "bamboo_posts", "visible1", "comments", "cHidden"), { likeCount: increment(1), updatedAt: new Date() });
  await assertFails(commentLike.commit());
  // Visible content still takes a like.
  const ok = writeBatch(reader);
  ok.set(doc(reader, "bamboo_posts", "visible1", "likes", READER), { userId: READER, createdAt: new Date() });
  ok.update(doc(reader, "bamboo_posts", "visible1"), { likeCount: increment(1), score7d: increment(1), updatedAt: new Date() });
  await assertSucceeds(ok.commit());
  // Nobody can un-hide or re-flag from a client.
  for (const patch of [{ isDeleted: false }, { moderationHidden: false }, { moderationHidden: deleteField() }]) {
    await assertFails(updateDoc(doc(author, "bamboo_posts", "hidden1"), patch));
  }
  await assertFails(updateDoc(doc(reader, "bamboo_posts", "visible1"), { moderationHidden: true }));
});

test("Play Review partition: the same rule in its own root, and no cross access to hidden content", async () => {
  const review = await reviewSession();
  const reader = await kakaoSession(READER);
  const visible = where("isDeleted", "==", false);
  assert.deepEqual(ids(await assertSucceeds(getDocs(query(feed(review, "playReviewBambooPosts"), visible, orderBy("createdAt", "desc"), limit(5))))), ["rvVisible"]);
  assert.deepEqual(ids(await assertSucceeds(getDocs(query(collection(review, "playReviewBambooPosts", "rvVisible", "comments"), visible)))), ["rvcVisible"]);
  await assertSucceeds(getDoc(doc(review, "playReviewBambooPosts", "rvVisible")));
  await assertFails(getDoc(doc(review, "playReviewBambooPosts", "rvHidden")));
  await assertFails(getDoc(doc(review, "playReviewBambooPosts", "rvVisible", "comments", "rvcHidden")));
  await assertFails(getDocs(feed(review, "playReviewBambooPosts")));
  await assertFails(getDocs(query(feed(review, "playReviewBambooPosts"), where("moderationHidden", "==", true))));
  // Review session ↔ production, in both directions, visible or hidden.
  for (const id of ["visible1", "hidden1"]) await assertFails(getDoc(doc(review, "bamboo_posts", id)));
  await assertFails(getDocs(query(feed(review), visible)));
  for (const id of ["rvVisible", "rvHidden"]) await assertFails(getDoc(doc(reader, "playReviewBambooPosts", id)));
  await assertFails(getDocs(query(feed(reader, "playReviewBambooPosts"), visible)));
});

test("listeners: a feed listener only ever sees the post leave; a document listener never receives the hidden version", async () => {
  const reader = await kakaoSession(READER);
  const env = await getTestEnv();
  const seen = [];
  const feedEvents = [];
  let documentError = null;
  const stopFeed = onSnapshot(
    query(feed(reader), where("isDeleted", "==", false), orderBy("createdAt", "desc"), limit(5)),
    (snapshot) => {
      feedEvents.push(ids(snapshot));
      snapshot.docChanges().forEach((change) => seen.push(change.doc.data()));
    },
  );
  const stopDocument = onSnapshot(
    doc(reader, "bamboo_posts", "visible2"),
    (snapshot) => { if (snapshot.exists()) seen.push(snapshot.data()); },
    (error) => { documentError = error; },
  );
  const until = async (condition) => {
    for (let i = 0; i < 100 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(condition(), "listener did not reach the expected state");
  };
  try {
    await until(() => feedEvents.length > 0 && feedEvents.at(-1).length === 2);
    // The server hides visible2 (Admin SDK).
    await env.withSecurityRulesDisabled((ctx) => updateDoc(doc(ctx.firestore(), "bamboo_posts", "visible2"), HIDDEN));
    await until(() => feedEvents.at(-1).length === 1 && documentError !== null);
    assert.deepEqual(feedEvents.at(-1), ["visible1"]);
    assert.equal(documentError.code, "permission-denied");
    // Nothing that reached the client carries the hidden state.
    for (const data of seen) {
      assert.equal(data.moderationHidden, undefined);
      assert.equal(data.isDeleted, false);
    }
  } finally {
    stopFeed();
    stopDocument();
  }
});

// ---------------------------------------------------------------------------
// FND-HIDE-2 — comments are bound to the visibility of their parent post
// ---------------------------------------------------------------------------
/** The one comment list every released build sends (fetchComments; 507a7b43 … today). */
const releasedCommentList = (db, postId, root = "bamboo_posts") =>
  query(collection(db, root, postId, "comments"), where("isDeleted", "==", false), orderBy("createdAt", "asc"));

const fnd2Sessions = async () => ({
  stranger: await kakaoSession(READER),
  strangerAppSession: await appSession(READER),
  commentAuthor: await kakaoSession(COMMENTER),
  postAuthor: await kakaoSession(AUTHOR),
  reporter: await kakaoSession(REPORTER),
});

test("FND-HIDE-2 list: the comments of a hidden, user-deleted or missing post are refused for a stranger, the comment's author, the post's author and the reporter", async () => {
  for (const [who, session] of Object.entries(await fnd2Sessions())) {
    for (const postId of Object.keys(REMOVED_PARENT_THREADS)) {
      const comments = collection(session, "bamboo_posts", postId, "comments");
      const label = `${who} ${postId}`;
      await assertFails(getDocs(releasedCommentList(session, postId)), label);
      await assertFails(getDocs(query(comments, where("isDeleted", "==", false))), label);
      await assertFails(getDocs(query(comments, where("isDeleted", "==", false), limit(1))), label);
      await assertFails(getDocs(query(comments, where("isDeleted", "==", false), where("commentId", "==", "hcOther"))), label);
      await assertFails(getDocs(comments), label);
    }
  }
  // The private mapping still tells the comment's author which ids are theirs; the documents stay closed.
  const commenter = await kakaoSession(COMMENTER);
  const mine = await assertSucceeds(getDocs(query(collection(commenter, "bamboo_comment_authors"), where("ownerUid", "==", COMMENTER), where("postId", "==", "hidden1"))));
  assert.deepEqual(ids(mine), ["hidden1__hcOther"]);
  await assertFails(getDoc(doc(commenter, "bamboo_posts", "hidden1", "comments", "hcOther")));
});

test("FND-HIDE-2 get: a comment under a removed or missing post is refused by id, with the same answer for an id that does not exist there", async () => {
  for (const [who, session] of Object.entries(await fnd2Sessions())) {
    for (const [postId, commentIds] of Object.entries(REMOVED_PARENT_THREADS)) {
      for (const commentId of [...commentIds, "neverExisted"]) {
        const error = await assertFails(getDoc(doc(session, "bamboo_posts", postId, "comments", commentId)), `${who} ${postId}/${commentId}`);
        assert.equal(error.code, "permission-denied");
      }
    }
  }
  // The read inside the like transaction (toggleCommentLike) is the same get.
  const commenter = await kakaoSession(COMMENTER);
  await assertFails(runTransaction(commenter, (tx) => tx.get(doc(commenter, "bamboo_posts", "hidden1", "comments", "hcOther"))));
  await assertFails(getDoc(doc(await anon(), "bamboo_posts", "visible1", "comments", "cVisible")));
});

test("FND-HIDE-2 collection group: no collection-group query over comments exists, so the parent binding has no side door", async () => {
  for (const [who, session] of Object.entries(await fnd2Sessions())) {
    const group = collectionGroup(session, "comments");
    await assertFails(getDocs(group), who);
    await assertFails(getDocs(query(group, where("isDeleted", "==", false))), who);
    await assertFails(getDocs(query(group, where("isDeleted", "==", false), orderBy("createdAt", "asc"))), who);
    await assertFails(getDocs(query(group, where("isDeleted", "==", false), where("commentId", "==", "hcOther"))), who);
    await assertFails(getDocs(query(group, where("commentId", "==", "cVisible"), limit(1))), who);
  }
});

test("FND-HIDE-2 visible parent: every released comment shape keeps working unchanged", async () => {
  for (const reader of [await kakaoSession(READER), await appSession(READER)]) {
    // fetchComments — identical in 507a7b43, b4f62997, bc17ee7c, 10bf9392 and the current build.
    assert.deepEqual(ids(await assertSucceeds(getDocs(releasedCommentList(reader, "visible1")))), ["cVisible"]);
    // An empty thread and a post id that was never used on a visible parent are an empty page, not an error.
    assert.equal((await assertSucceeds(getDocs(releasedCommentList(reader, "visible2")))).size, 0);
    // A legacy parent without the isDeleted field is visible; order is the query's.
    const legacy = await assertSucceeds(getDocs(releasedCommentList(reader, "legacyNoFlag6")));
    assert.deepEqual(legacy.docs.map((d) => d.id), ["nfc1", "nfc2"]);
    // get by id (the transaction read of toggleCommentLike / the old softDeleteComment).
    assert.equal((await assertSucceeds(getDoc(doc(reader, "bamboo_posts", "visible1", "comments", "cVisible")))).exists(), true);
    assert.equal((await assertSucceeds(getDoc(doc(reader, "bamboo_posts", "visible1", "comments", "neverExisted")))).exists(), false);
    // The comment's own flags still decide under a visible parent.
    await assertFails(getDoc(doc(reader, "bamboo_posts", "visible1", "comments", "cHidden")));
  }
  // toggleCommentLike exactly as shipped: read comment, read own like, write both.
  const reader = await kakaoSession(READER);
  const commentRef = doc(reader, "bamboo_posts", "visible1", "comments", "cVisible");
  const likeRef = doc(commentRef, "likes", READER);
  const toggle = () => runTransaction(reader, async (tx) => {
    const commentSnap = await tx.get(commentRef);
    assert.equal(commentSnap.exists(), true);
    const likeSnap = await tx.get(likeRef);
    if (likeSnap.exists()) {
      tx.delete(likeRef);
      tx.update(commentRef, { likeCount: increment(-1), updatedAt: serverTimestamp() });
    } else {
      tx.set(likeRef, { userId: READER, createdAt: serverTimestamp() });
      tx.update(commentRef, { likeCount: increment(1), updatedAt: serverTimestamp() });
    }
  });
  await assertSucceeds(toggle());
  // hasLikedComment
  assert.equal((await assertSucceeds(getDoc(likeRef))).exists(), true);
  assert.equal((await assertSucceeds(getDoc(commentRef))).data().likeCount, 1);
  await assertSucceeds(toggle());
  assert.equal((await assertSucceeds(getDoc(likeRef))).exists(), false);
  assert.equal((await assertSucceeds(getDoc(commentRef))).data().likeCount, 0);
});

test("FND-HIDE-2 no reaction under a removed post: like and unlike of a comment whose post is hidden, deleted or missing are refused", async () => {
  const reader = await kakaoSession(READER);
  for (const [postId, [commentId]] of Object.entries(REMOVED_PARENT_THREADS)) {
    const like = writeBatch(reader);
    like.set(doc(reader, "bamboo_posts", postId, "comments", commentId, "likes", READER), { userId: READER, createdAt: new Date() });
    like.update(doc(reader, "bamboo_posts", postId, "comments", commentId), { likeCount: increment(1), updatedAt: new Date() });
    await assertFails(like.commit(), postId);
  }
  const commenter = await kakaoSession(COMMENTER);
  const unlike = writeBatch(commenter);
  unlike.delete(doc(commenter, "bamboo_posts", "hidden1", "comments", "hcOther", "likes", COMMENTER));
  unlike.update(doc(commenter, "bamboo_posts", "hidden1", "comments", "hcOther"), { likeCount: increment(-1), updatedAt: new Date() });
  await assertFails(unlike.commit());
});

test("FND-HIDE-2 Play Review partition: the same parent binding in its own root", async () => {
  const review = await reviewSession();
  assert.deepEqual(ids(await assertSucceeds(getDocs(releasedCommentList(review, "rvVisible", "playReviewBambooPosts")))), ["rvcVisible"]);
  await assertSucceeds(getDoc(doc(review, "playReviewBambooPosts", "rvVisible", "comments", "rvcVisible")));
  assert.equal((await assertSucceeds(getDoc(doc(review, "playReviewBambooPosts", "rvVisible", "comments", "neverExisted")))).exists(), false);
  for (const [postId, commentId] of [["rvHidden", "rvhc"], ["rvGhost", "rvgc"]]) {
    await assertFails(getDocs(releasedCommentList(review, postId, "playReviewBambooPosts")), postId);
    await assertFails(getDocs(query(collection(review, "playReviewBambooPosts", postId, "comments"), where("isDeleted", "==", false))), postId);
    await assertFails(getDoc(doc(review, "playReviewBambooPosts", postId, "comments", commentId)), postId);
    await assertFails(getDoc(doc(review, "playReviewBambooPosts", postId, "comments", "neverExisted")), postId);
    const like = writeBatch(review);
    like.set(doc(review, "playReviewBambooPosts", postId, "comments", commentId, "likes", REVIEWER), { userId: REVIEWER, createdAt: new Date(), dataPartition: "play_review" });
    like.update(doc(review, "playReviewBambooPosts", postId, "comments", commentId), { likeCount: increment(1), updatedAt: new Date() });
    await assertFails(like.commit(), postId);
  }
  // A review session cannot use the production parent, nor the reverse.
  await assertFails(getDocs(releasedCommentList(review, "visible1")));
  await assertFails(getDocs(releasedCommentList(await kakaoSession(READER), "rvVisible", "playReviewBambooPosts")));
});

test("FND-HIDE-2 listener: a comment listener cannot be attached under a removed post, and not again once a visible post is hidden", async () => {
  const reader = await kakaoSession(READER);
  const env = await getTestEnv();
  const listen = (postId, session = reader) => {
    const state = { events: [], error: null, stop: null };
    state.stop = onSnapshot(
      releasedCommentList(session, postId),
      (snapshot) => state.events.push(ids(snapshot)),
      (error) => { state.error = error; },
    );
    return state;
  };
  const until = async (condition) => {
    for (let i = 0; i < 100 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(condition(), "listener did not reach the expected state");
  };
  const open = [];
  try {
    // Removed parents: the listener ends with permission-denied and never delivers a snapshot.
    for (const postId of Object.keys(REMOVED_PARENT_THREADS)) {
      const refused = listen(postId);
      open.push(refused);
      await until(() => refused.error !== null);
      assert.equal(refused.error.code, "permission-denied", postId);
      assert.deepEqual(refused.events, [], postId);
    }
    // Visible parent: the listener works.
    const live = listen("visible1");
    open.push(live);
    await until(() => live.events.length > 0);
    assert.deepEqual(live.events.at(-1), ["cVisible"]);
    // The server hides the post (the post document only, as the hide job does for other people's comments).
    await env.withSecurityRulesDisabled((ctx) => updateDoc(doc(ctx.firestore(), "bamboo_posts", "visible1"), HIDDEN));
    // From now on no new listener and no query reaches the thread. (A second
    // listener on the SAME client instance would share the stream that is
    // already open and never ask the server again, so the new listener is
    // attached from another instance — an app that opens the thread now.)
    const late = listen("visible1", await kakaoSession(READER));
    open.push(late);
    await until(() => late.error !== null);
    assert.equal(late.error.code, "permission-denied");
    assert.deepEqual(late.events, []);
    // (asked from an instance without an open stream on this query, for the same reason)
    const fresh = await kakaoSession(READER);
    await assertFails(getDocs(releasedCommentList(fresh, "visible1")));
    await assertFails(getDoc(doc(fresh, "bamboo_posts", "visible1", "comments", "cVisible")));
    await assertFails(getDoc(doc(reader, "bamboo_posts", "visible1", "comments", "cVisible")));
  } finally {
    for (const state of open) state.stop();
  }
});
