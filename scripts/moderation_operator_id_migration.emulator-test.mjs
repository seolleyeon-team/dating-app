/**
 * RES-12 / RES-03 migration on the Firestore emulator: dry run writes nothing,
 * apply strips exactly the named fields, a second apply finds nothing.
 *
 *   firebase emulators:exec --only firestore --project demo-moderation-migration \
 *     "node --test scripts/moderation_operator_id_migration.emulator-test.mjs"
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

import { assertRunnable, main, parseArgs } from "./moderation_operator_id_migration.mjs";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
const PROJECT = "demo-moderation-migration";
const require = createRequire(import.meta.url);
const admin = require("../functions/node_modules/firebase-admin");
if (admin.apps.length === 0) admin.initializeApp({ projectId: PROJECT });
const db = admin.firestore();
const ENV = { FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST };

async function run(...args) {
  const original = console.log;
  console.log = () => {};
  try {
    return await main(["--project", PROJECT, ...args], ENV);
  } finally {
    console.log = original;
  }
}
const data = async (path) => (await db.doc(path).get()).data();

test("arguments: dry run by default, apply needs a task, production needs the explicit flag", () => {
  assert.equal(parseArgs(["--project", "p"]).apply, false);
  assert.throws(() => parseArgs(["--project", "p", "--apply"]), /requires --task/);
  assert.throws(() => parseArgs(["--project", "p", "--task", "everything"]), /--task must be/);
  assert.throws(() => assertRunnable(parseArgs(["--project", "other-project"]), {}), /allowlist/);
  assert.throws(() => assertRunnable(parseArgs(["--project", "seolleyeon-final", "--apply", "--task", "all"]), {}), /--allow-production/);
  assert.throws(() => assertRunnable(parseArgs(["--project", PROJECT, "--apply", "--task", "all"]), {}), /emulator/);
  assert.doesNotThrow(() => assertRunnable(parseArgs(["--project", "seolleyeon-final"]), {}));
});

test("dry run counts and writes nothing; apply strips only the named fields; a second apply finds nothing", async () => {
  const hidden = { isDeleted: true, moderationHidden: true, moderationReportId: "bamboo_abc", moderationActionedBy: "op_1", content: "words", likeCount: 3 };
  await db.doc("bamboo_posts/p1").set(hidden);
  await db.doc("bamboo_posts/p2").set({ content: "untouched", isDeleted: false });
  await db.doc("bamboo_posts/p3").set({ content: "report id only", moderationHidden: true, moderationReportId: "account_abc" });
  await db.doc("playReviewBambooPosts/rp1").set({ ...hidden, dataPartition: "play_review" });
  // comments of a sanctioned author: one through the private mapping, one legacy
  await db.doc("bamboo_posts/p2/comments/c1").set({ content: "reply", moderationHidden: true, moderationActionedBy: "op_1", moderationReportId: "bamboo_abc" });
  await db.doc("bamboo_comment_authors/p2_c1").set({ ownerUid: "author_1", postId: "p2", commentId: "c1" });
  await db.doc("bamboo_posts/p2/comments/c2").set({ content: "legacy", authorId: "author_1", moderationHidden: true, moderationActionedBy: "op_1" });
  await db.doc("bamboo_posts/p2/comments/c3").set({ content: "someone else", isDeleted: false });
  await db.doc("moderation_audit_logs/a1").set({ type: "indefinite_suspension", reportedId: "author_1", actorId: "op_1" });
  await db.doc("users/author_1").set({ status: "active", nickname: "n", moderationActionedBy: "op_1", moderationRestoredBy: "op_2", moderationActionType: "indefinite_suspension" });
  await db.doc("users/other").set({ status: "active", nickname: "m" });
  // reports
  await db.doc("reports/legacy_account").set({ reporterId: "a", reportedId: "b", reason: "x", status: "pending" });
  await db.doc("reports/new_account").set({ reporterId: "a", reportedId: "b", reason: "x", status: "pending", reportKind: "profile", source: "profile", contentSnapshot: null });
  await db.doc("reports/legacy_bamboo").set({ reporterId: "a", reportedId: "b", source: "bamboo_post", contentType: "bamboo_post", contentId: "p1", status: "pending" });
  await db.doc("reports/legacy_content").set({ reporterId: "a", reportedId: "b", source: "feed", contentId: "x", status: "pending" });

  const dry = await run();
  assert.equal(dry.mode, "dry-run");
  assert.deepEqual(dry.strip.publicPosts, { withField: 3, stripped: 0, perField: { moderationActionedBy: 2, moderationReportId: 3 } });
  assert.equal(dry.strip.publicComments.withField, 2);
  assert.equal(dry.strip.publicComments.stripped, 0);
  assert.equal(dry.strip.publicComments.method, "collection_group_field");
  // production has no collection-group index on these fields: the walk finds the same comments
  const walked = await run("--comment-walk");
  assert.equal(walked.strip.publicComments.method, "sanctioned_author_walk");
  assert.equal(walked.strip.publicComments.sanctionedAuthors, 1);
  assert.equal(walked.strip.publicComments.withField, 2);
  assert.deepEqual(dry.strip.users, { withField: 1, stripped: 0, perField: { moderationActionedBy: 1, moderationRestoredBy: 1 } });
  assert.deepEqual(dry.reportKind, { scanned: 4, withoutKind: 3, accountReportsWithoutKind: 1, backfilled: 0, truncated: false });
  assert.ok(!/op_1|op_2|author_1|bamboo_abc/.test(JSON.stringify(dry)), "counts only");
  assert.deepEqual(await data("bamboo_posts/p1"), hidden, "a dry run writes nothing");
  assert.equal((await data("reports/legacy_account")).reportKind, undefined);

  const applied = await run("--apply", "--task", "all");
  assert.equal(applied.strip.publicPosts.stripped, 3);
  assert.equal(applied.strip.publicComments.stripped, 2);
  assert.equal(applied.strip.users.stripped, 1);
  assert.equal(applied.reportKind.backfilled, 1);
  assert.deepEqual(await data("bamboo_posts/p1"), { isDeleted: true, moderationHidden: true, content: "words", likeCount: 3 });
  assert.deepEqual(await data("bamboo_posts/p3"), { content: "report id only", moderationHidden: true });
  assert.deepEqual(await data("playReviewBambooPosts/rp1"), { isDeleted: true, moderationHidden: true, content: "words", likeCount: 3, dataPartition: "play_review" });
  assert.deepEqual(await data("bamboo_posts/p2/comments/c1"), { content: "reply", moderationHidden: true });
  assert.deepEqual(await data("bamboo_posts/p2/comments/c2"), { content: "legacy", authorId: "author_1", moderationHidden: true });
  assert.deepEqual(await data("bamboo_posts/p2/comments/c3"), { content: "someone else", isDeleted: false });
  assert.deepEqual(await data("bamboo_posts/p2"), { content: "untouched", isDeleted: false });
  assert.deepEqual(await data("users/author_1"), { status: "active", nickname: "n", moderationActionType: "indefinite_suspension" });
  assert.deepEqual(await data("users/other"), { status: "active", nickname: "m" });
  assert.equal((await data("moderation_audit_logs/a1")).actorId, "op_1", "the server-only record keeps the operator");
  assert.equal((await data("reports/legacy_account")).reportKind, "profile");
  assert.equal((await data("reports/legacy_bamboo")).reportKind, undefined, "a Bamboo report is never marked as an account report");
  assert.equal((await data("reports/legacy_content")).reportKind, undefined);

  const again = await run("--apply", "--task", "all");
  assert.equal(again.strip.publicPosts.withField + again.strip.publicComments.withField + again.strip.users.withField, 0);
  assert.equal(again.reportKind.accountReportsWithoutKind, 0);
  assert.equal(again.reportKind.backfilled, 0);
});
