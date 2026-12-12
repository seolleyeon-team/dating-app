/**
 * FND-HIDE-1 — account deletion soft-deletes the account's Bamboo posts and
 * comments. Those documents are public and anonymous; the deletion used to
 * stamp one shared `updatedAt` on every one of them (and on the parent post of
 * each comment), so everything one person ever wrote could be joined in the
 * database by that value. The three writes carry no time at all now.
 *
 * Runs the real `applySocialCleanupOperation` (the function the deletion
 * pipeline calls per operation) on the real Firestore engine, plus a source
 * pin on the three write shapes.
 *   npx firebase-tools emulators:exec --only firestore --project demo-mod-linkage \
 *     "node --test functions/<outDir>/communityBambooDeletionLinkage.emulator-test.js"
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp, type DocumentReference } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
if (getApps().length === 0) initializeApp({ projectId: process.env.GCLOUD_PROJECT ?? "demo-mod-linkage" });

import { applySocialCleanupOperation } from "./accountDeletionSocialCleanup";

const db = getFirestore();
const T0 = Date.now();
let seq = 0;
const fresh = (p: string) => `${p}_modlink_${T0.toString(36)}_${++seq}`;
const read = async (ref: DocumentReference) => (await ref.get()).data() ?? {};
/** Every Timestamp stored anywhere on a document, as millis. */
function timesOf(data: Record<string, unknown>): number[] {
  const out: number[] = [];
  const walk = (value: unknown) => {
    if (value instanceof Timestamp) out.push(value.toMillis());
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") Object.values(value as Record<string, unknown>).forEach(walk);
  };
  walk(data);
  return out;
}

test("FND-HIDE-1 account deletion stamps no time on the Bamboo documents it soft-deletes, nor on a comment's parent post", async () => {
  const uid = fresh("leaver");
  const posts = db.collection("bamboo_posts");
  const written = Timestamp.fromMillis(T0 - 40 * 24 * 3600_000);
  const edited = Timestamp.fromMillis(T0 - 39 * 24 * 3600_000);
  // two own posts (one from before P0-3: public authorId and an updatedAt of its own; one without any updatedAt)
  const legacyPost = posts.doc(fresh("post"));
  const plainPost = posts.doc(fresh("post"));
  await legacyPost.set({ content: "legacy words", isDeleted: false, authorId: uid, likeCount: 2, commentCount: 0, createdAt: written, updatedAt: edited });
  await plainPost.set({ content: "plain words", isDeleted: false, likeCount: 0, commentCount: 0, createdAt: written });
  // two own comments under two posts of OTHER people
  const parents = [posts.doc(fresh("parent")), posts.doc(fresh("parent"))];
  const comments: DocumentReference[] = [];
  for (const [i, parent] of parents.entries()) {
    await parent.set({ content: "someone else's post", isDeleted: false, commentCount: 3, createdAt: written, ...(i === 0 ? { updatedAt: edited } : {}) });
    const comment = parent.collection("comments").doc(fresh("comment"));
    await comment.set({ content: "a reply", isDeleted: false, createdAt: written, ...(i === 0 ? { authorId: uid, updatedAt: edited } : {}) });
    comments.push(comment);
  }
  const everything = [legacyPost, plainPost, ...parents, ...comments];
  const timesBefore = new Map<string, number[]>();
  for (const ref of everything) timesBefore.set(ref.path, timesOf(await read(ref)));

  const startedAt = Date.now();
  await applySocialCleanupOperation(db, uid, { kind: "softDeleteBambooPost", id: legacyPost.id });
  await applySocialCleanupOperation(db, uid, { kind: "softDeleteBambooPost", id: plainPost.id });
  for (const [i, comment] of comments.entries()) {
    await applySocialCleanupOperation(db, uid, { kind: "softDeleteBambooComment", postId: parents[i].id, commentId: comment.id });
  }

  // the deletion itself happened
  for (const post of [legacyPost, plainPost]) {
    const data = await read(post);
    assert.equal(data.isDeleted, true);
    assert.equal(data.content, "[삭제된 게시글]");
    assert.equal("authorId" in data, false, "a legacy public author field does not outlive the account");
  }
  for (const [i, comment] of comments.entries()) {
    const data = await read(comment);
    assert.equal(data.isDeleted, true);
    assert.equal(data.content, "[삭제된 댓글]");
    assert.equal("authorId" in data, false);
    assert.equal((await read(parents[i])).commentCount, 2, "the parent's counter follows");
    assert.equal((await read(parents[i])).isDeleted, false, "someone else's post stays");
  }
  // …and left no time behind: every stored time on every touched document is
  // exactly the one it had before (an own `updatedAt` keeps its OLD value; a
  // document that had none has none).
  for (const ref of everything) {
    const data = await read(ref);
    assert.deepEqual(timesOf(data), timesBefore.get(ref.path), `${ref.path}: a time was written`);
    for (const time of timesOf(data)) assert.ok(time < startedAt, `${ref.path}: no time from the deletion run`);
  }
  assert.equal((await read(legacyPost)).updatedAt instanceof Timestamp && ((await read(legacyPost)).updatedAt as Timestamp).toMillis(), edited.toMillis());
  assert.equal("updatedAt" in (await read(plainPost)), false);
  assert.equal("updatedAt" in (await read(comments[1])), false);
  assert.equal("updatedAt" in (await read(parents[1])), false);
  // no value is shared by the deleted documents that their neighbours do not share too:
  // the only fields the deletion wrote are the two placeholders and the flag
  for (const ref of [legacyPost, plainPost]) {
    assert.deepEqual(Object.keys(await read(ref)).sort(), [
      "commentCount", "content", "createdAt", "isDeleted", "likeCount", ...(ref.id === legacyPost.id ? ["updatedAt"] : []),
    ].sort());
  }
  assert.deepEqual(Object.keys(await read(comments[1])).sort(), ["content", "createdAt", "isDeleted"]);

  // a retry of the same operations writes nothing a second time to the comments or their parents
  const versions = new Map<string, number | undefined>();
  for (const ref of [...parents, ...comments]) versions.set(ref.path, (await ref.get()).updateTime?.toMillis());
  for (const [i, comment] of comments.entries()) {
    await applySocialCleanupOperation(db, uid, { kind: "softDeleteBambooComment", postId: parents[i].id, commentId: comment.id });
  }
  for (const ref of [...parents, ...comments]) assert.equal((await ref.get()).updateTime?.toMillis(), versions.get(ref.path), ref.path);
  assert.equal((await read(parents[0])).commentCount, 2, "not decremented twice");
});

test("FND-HIDE-1 source pin: the three Bamboo soft-delete writes name no time field", () => {
  const source = readFileSync(join(__dirname, "..", "src", "accountDeletionSocialCleanup.ts"), "utf8");
  const block = (start: string, end: string) => {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from);
    assert.ok(from > 0 && to > from, `${start} … ${end}`);
    // comments explain the absence; only code counts
    return source.slice(from, to).split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");
  };
  const postWrite = block('case "softDeleteBambooPost":', 'case "deleteBambooOwnershipMapping":');
  const commentWrite = block('case "softDeleteBambooComment":', 'case "scrubFriendInvite":');
  for (const [name, code] of [["post", postWrite], ["comment + parent", commentWrite]] as const) {
    assert.ok(code.includes("isDeleted: true") || code.includes("commentCount"), name);
    assert.ok(!/updatedAt|deletedAt|serverTimestamp|Timestamp\.|\bnow\b/.test(code), `${name}: a time is written`);
  }
});
