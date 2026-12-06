/**
 * FND-MOD2-2 / FND-MOD2-5 migration on the Firestore emulator: dry run writes
 * nothing, apply changes exactly the named fields, a second apply finds
 * nothing, the output carries counts only.
 *
 *   firebase emulators:exec --only firestore --project demo-moderation-migration \
 *     "node --test scripts/moderation_notice_migration.emulator-test.mjs"
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

import { LEGACY_REASON_AUDIT_TYPE, assertRunnable, hiddenContentPatch, main, parseArgs } from "./moderation_notice_migration.mjs";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
const PROJECT = "demo-moderation-migration";
const require = createRequire(import.meta.url);
const admin = require("../functions/node_modules/firebase-admin");
if (admin.apps.length === 0) admin.initializeApp({ projectId: PROJECT });
const db = admin.firestore();
const { Timestamp } = admin.firestore;
const ENV = { FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST };
// File-specific ids: the emulator project is shared with the RES-12 migration test.
const tag = `ntc${Date.now().toString(36)}`;
const id = (name) => `${name}_${tag}`;

async function run(...args) {
  const original = console.log;
  const printed = [];
  console.log = (line) => printed.push(String(line));
  try {
    const output = await main(["--project", PROJECT, ...args], ENV);
    return { output, printed: printed.join("\n") };
  } finally {
    console.log = original;
  }
}
const data = async (path) => (await db.doc(path).get()).data();
const dump = async (paths) => JSON.stringify(await Promise.all(paths.map(data)));

test("arguments: dry run by default, apply needs a task, production needs the explicit flag", () => {
  assert.equal(parseArgs(["--project", "p"]).apply, false);
  assert.throws(() => parseArgs(["--project", "p", "--apply"]), /requires --task/);
  assert.throws(() => parseArgs(["--project", "p", "--task", "everything"]), /--task must be/);
  assert.throws(() => parseArgs(["--project", "p", "--force"]), /Unknown argument/);
  assert.throws(() => assertRunnable(parseArgs(["--project", "other-project"]), {}), /allowlist/);
  assert.throws(() => assertRunnable(parseArgs(["--project", "seolleyeon-final", "--apply", "--task", "all"]), {}), /--allow-production/);
  assert.throws(() => assertRunnable(parseArgs(["--project", PROJECT, "--apply", "--task", "all"]), {}), /emulator/);
  assert.doesNotThrow(() => assertRunnable(parseArgs(["--project", "seolleyeon-final"]), {}));
});

test("hiddenContentPatch: only a hidden document, only the three fields", () => {
  const del = Symbol("delete");
  const t = (ms) => Timestamp.fromMillis(ms);
  assert.equal(hiddenContentPatch({ isDeleted: true, moderationActionedAt: t(1) }, del), null, "not hidden: untouched");
  assert.equal(hiddenContentPatch({ isDeleted: true, moderationHidden: true }, del), null, "already clean");
  assert.equal(hiddenContentPatch({ isDeleted: true, moderationHidden: true, createdAt: t(5), updatedAt: t(5) }, del), null);
  assert.deepEqual(hiddenContentPatch({ moderationHidden: true, moderationActionedAt: t(9), updatedAt: t(9), createdAt: t(5) }, del),
    { moderationActionedAt: del, updatedAt: t(5), isDeleted: true });
  assert.deepEqual(hiddenContentPatch({ isDeleted: true, moderationHidden: true, updatedAt: t(9) }, del), { updatedAt: del });
});

test("hidden-content: dry run writes nothing; apply removes the shared times only; a second apply finds nothing", async () => {
  const hiddenAt = Timestamp.fromMillis(Date.UTC(2026, 10, 20, 3, 4, 5));
  const created = (n) => Timestamp.fromMillis(Date.UTC(2026, 8, n));
  const posts = {
    [`bamboo_posts/${id("p1")}`]: { content: "one", likeCount: 3, isDeleted: true, moderationHidden: true, moderationActionedAt: hiddenAt, updatedAt: hiddenAt, createdAt: created(1) },
    [`bamboo_posts/${id("p2")}`]: { content: "two", isDeleted: true, moderationHidden: true, moderationActionedAt: hiddenAt, updatedAt: hiddenAt, createdAt: created(2) },
    [`bamboo_posts/${id("p3")}`]: { content: "no createdAt, not marked deleted", moderationHidden: true, updatedAt: hiddenAt },
    [`bamboo_posts/${id("visible")}`]: { content: "visible", isDeleted: false, updatedAt: hiddenAt, createdAt: created(3) },
    [`bamboo_posts/${id("userDeleted")}`]: { content: "", isDeleted: true, updatedAt: hiddenAt, createdAt: created(4) },
    [`playReviewBambooPosts/${id("rp1")}`]: { content: "review", isDeleted: true, moderationHidden: true, moderationActionedAt: hiddenAt, updatedAt: hiddenAt, createdAt: created(5) },
    [`bamboo_posts/${id("visible")}/comments/${id("c1")}`]: { content: "c", isDeleted: true, moderationHidden: true, moderationActionedAt: hiddenAt, updatedAt: hiddenAt, createdAt: created(6) },
    [`bamboo_posts/${id("visible")}/comments/${id("c2")}`]: { content: "c visible", isDeleted: false, createdAt: created(7) },
  };
  for (const [path, value] of Object.entries(posts)) await db.doc(path).set(value);
  // the fallback finds comments through the sanctioned author's private mappings
  const author = id("author");
  await db.collection("moderation_audit_logs").doc(id("sanction")).set({ type: "indefinite_suspension", reportedId: author, reason: "r" });
  await db.collection("bamboo_comment_authors").doc(id("m1")).set({ ownerUid: author, postId: id("visible"), commentId: id("c1") });
  await db.collection("bamboo_comment_authors").doc(id("m2")).set({ ownerUid: author, postId: id("visible"), commentId: id("c2") });
  const paths = Object.keys(posts);

  const before = await dump(paths);
  const dry = await run("--task", "hidden-content");
  assert.equal(dry.output.mode, "dry-run");
  assert.equal(await dump(paths), before, "a dry run writes nothing");
  assert.ok(dry.output.hiddenContent.publicPosts.needingChange >= 4);
  assert.equal(dry.output.hiddenContent.publicPosts.changed, 0);
  for (const secret of [tag, author, "one", "review"]) assert.ok(!dry.printed.includes(secret), "the output is counts only");

  for (const walk of [[], ["--comment-walk"]]) {
    const applied = await run("--apply", "--task", "hidden-content", ...walk);
    assert.ok(["collection_group_field", "sanctioned_author_walk"].includes(applied.output.hiddenContent.publicComments.method));
  }
  assert.deepEqual(await data(paths[0]), { content: "one", likeCount: 3, isDeleted: true, moderationHidden: true, updatedAt: created(1), createdAt: created(1) });
  assert.deepEqual(await data(paths[1]), { content: "two", isDeleted: true, moderationHidden: true, updatedAt: created(2), createdAt: created(2) });
  assert.deepEqual(await data(paths[2]), { content: "no createdAt, not marked deleted", moderationHidden: true, isDeleted: true });
  assert.deepEqual(await data(paths[3]), posts[paths[3]], "a visible post is untouched");
  assert.deepEqual(await data(paths[4]), posts[paths[4]], "a post its author deleted is untouched");
  assert.deepEqual(await data(paths[5]), { content: "review", isDeleted: true, moderationHidden: true, updatedAt: created(5), createdAt: created(5) });
  assert.deepEqual(await data(paths[6]), { content: "c", isDeleted: true, moderationHidden: true, updatedAt: created(6), createdAt: created(6) });
  assert.deepEqual(await data(paths[7]), posts[paths[7]]);
  // no stored value is shared between the hidden documents any more
  const times = (await Promise.all(paths.slice(0, 3).concat(paths[5], paths[6]).map(data)))
    .flatMap((doc) => Object.values(doc).filter((v) => v instanceof Timestamp).map((v) => v.toMillis()));
  assert.ok(!times.includes(hiddenAt.toMillis()));

  const again = await run("--apply", "--task", "hidden-content");
  assert.equal(again.output.hiddenContent.publicPosts.needingChange, 0);
  assert.equal(again.output.hiddenContent.publicComments.needingChange, 0);
  // the walk alone finds the comment as well
  await db.doc(paths[6]).update({ moderationActionedAt: hiddenAt });
  const walked = await run("--apply", "--task", "hidden-content", "--comment-walk");
  assert.equal(walked.output.hiddenContent.publicComments.method, "sanctioned_author_walk");
  assert.equal(walked.output.hiddenContent.publicComments.changed, 1);
  assert.equal((await data(paths[6])).moderationActionedAt, undefined);
});

test("user-reason: the free text moves to the audit log, the account keeps a fixed code; restored and clean accounts keep no notice", async () => {
  const sanctioned = id("sanctioned"), restored = id("restored"), noRecord = id("norecord"), clean = id("clean");
  const base = { nickname: "n", isStudentVerified: true };
  await db.doc(`users/${sanctioned}`).set({
    ...base, status: "suspended", loginDisabled: true, isActive: false, moderationActionType: "indefinite_suspension",
    moderationSanctionId: id("audit1"), moderationActionReason: "reporter said X — confirmed by screenshots",
  });
  await db.doc(`moderation_audit_logs/${id("audit1")}`).set({ type: "indefinite_suspension", reportedId: sanctioned, reason: "reporter said X — confirmed by screenshots", actorId: "op" });
  await db.doc(`users/${restored}`).set({
    ...base, status: "active", isActive: true, loginDisabled: false, moderationActionType: null,
    moderationRestoreReason: "appeal accepted after call", moderationActionReason: "older words nobody logged",
  });
  await db.doc(`moderation_audit_logs/${id("audit2")}`).set({ type: "suspension_lifted", userId: restored, reason: "appeal accepted after call", actorId: "op" });
  await db.doc(`users/${noRecord}`).set({
    ...base, status: "banned", loginDisabled: true, isActive: false, moderationActionType: "permanent_ban",
    moderationActionReason: "ban words with no audit record", moderationCategoryCode: "harassment",
  });
  await db.doc(`users/${clean}`).set({ ...base, status: "active", isActive: true });
  const users = [sanctioned, restored, noRecord, clean].map((uid) => `users/${uid}`);
  const auditCount = async () => (await db.collection("moderation_audit_logs").where("type", "==", LEGACY_REASON_AUDIT_TYPE).get()).size;

  const before = await dump(users);
  const audits = await auditCount();
  const dry = await run("--task", "user-reason");
  assert.equal(await dump(users), before, "a dry run writes nothing");
  assert.equal(await auditCount(), audits);
  assert.ok(dry.output.userReason.usersWithFreeText >= 3);
  assert.ok(dry.output.userReason.auditRecordsToCreate >= 2);
  assert.equal(dry.output.userReason.usersCleaned, 0);
  for (const secret of [tag, "words", "screenshots", "appeal accepted"]) assert.ok(!dry.printed.includes(secret), "counts only: no uid, no text");

  const applied = await run("--apply", "--task", "user-reason");
  assert.ok(applied.output.userReason.usersCleaned >= 3);
  for (const secret of [tag, "words", "screenshots", "appeal accepted"]) assert.ok(!applied.printed.includes(secret));
  // nothing of the operator's text is left on any users document
  assert.ok(!/words|screenshots|appeal accepted/.test(await dump(users)));
  assert.deepEqual(await data(users[0]), {
    ...base, status: "suspended", loginDisabled: true, isActive: false, moderationActionType: "indefinite_suspension",
    moderationSanctionId: id("audit1"), moderationCategoryCode: "policy_violation", moderationAppealChannel: "in_app_appeal",
  });
  assert.deepEqual(await data(users[1]), { ...base, status: "active", isActive: true, loginDisabled: false, moderationActionType: null }, "a restored account gets no notice");
  assert.deepEqual(await data(users[2]), {
    ...base, status: "banned", loginDisabled: true, isActive: false, moderationActionType: "permanent_ban",
    moderationCategoryCode: "harassment", moderationAppealChannel: "in_app_appeal",
  }, "an existing code is kept");
  assert.deepEqual(await data(users[3]), { ...base, status: "active", isActive: true });
  // every text is on a server-only record: the two the audit log already had were not duplicated
  const migrated = async (uid) => (await db.collection("moderation_audit_logs").where("userId", "==", uid).get()).docs
    .filter((doc) => doc.get("type") === LEGACY_REASON_AUDIT_TYPE).map((doc) => doc.data());
  assert.equal((await migrated(sanctioned)).length, 0);
  const fromRestored = await migrated(restored);
  assert.equal(fromRestored.length, 1);
  assert.equal(fromRestored[0].reason, "older words nobody logged");
  assert.equal(fromRestored[0].sourceField, "moderationActionReason");
  const fromBanned = await migrated(noRecord);
  assert.equal(fromBanned.length, 1);
  assert.equal(fromBanned[0].reason, "ban words with no audit record");
  assert.ok(fromBanned[0].createdAt instanceof Timestamp);

  const total = await auditCount();
  const again = await run("--apply", "--task", "user-reason");
  assert.equal(again.output.userReason.usersWithFreeText, 0);
  assert.equal(await auditCount(), total, "a second run creates nothing");
});
