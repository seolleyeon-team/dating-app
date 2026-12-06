/**
 * RES-12 / RES-03 — one-off clean-up of documents written by the moderation
 * console before 2026-11-23.
 *
 * Task `strip` (RES-12, P0-3)
 *   decideCommunityReport used to write on every hidden PUBLIC Bamboo post /
 *   comment   moderationActionedBy  (the operator's uid)
 *             moderationReportId    (derived from the reporter's uid: the
 *                                    reporter could compute it and list every
 *                                    document of the reported author with it)
 *   and on the owner-readable users/{uid}
 *             moderationActionedBy, moderationRestoredBy (operator uids).
 *   The new code writes none of them (the operator is on the server-only
 *   moderation_audit_logs record, which every sanction / lift already had).
 *   This task deletes the leftover fields. Nothing else on a document changes.
 *
 * Task `report-kind` (RES-03, RES-11)
 *   Account reports written before `reportKind` existed carry no kind. The
 *   console lists and decides them (the queue is derived from the document),
 *   but the deadline sweep and the open-queue query read account reports by
 *   `reportKind == "profile"`. This task sets that one field on reports that
 *   are account reports by the same predicate the server uses
 *   (functions/src/reportAndBlock.ts isAccountReportData) and have no kind.
 *
 * Safety
 * - Dry run by default: without `--apply` nothing is written.
 * - `--project` is required and must be in the allowlist; writing to
 *   production needs `--allow-production`; other projects only through the
 *   emulator.
 * - `--apply` needs an explicit `--task strip|report-kind|all`.
 * - Idempotent: a second run finds nothing. Every write re-checks the document
 *   in a transaction and deletes / sets only the fields named above.
 * - Output is counts only. No uid, no document id, no content.
 *
 * Comments are found through a collection-group query on the field; that needs
 * a collection-group index production does not have, so the fallback walks the
 * comments of every author a moderation decision sanctioned (private
 * ownership mappings + legacy authorId). The output says which method ran;
 * `--comment-walk` forces the fallback.
 *
 * Usage
 *   node scripts/moderation_operator_id_migration.mjs --project seolleyeon-final
 *   node scripts/moderation_operator_id_migration.mjs --project seolleyeon-final \
 *     --apply --task all --allow-production
 * Emulator
 *   firebase emulators:exec --only firestore --project demo-moderation-migration \
 *     "node --test scripts/moderation_operator_id_migration.emulator-test.mjs"
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

export const PRODUCTION_PROJECTS = new Set(["seolleyeon-final"]);
export const ALLOWED_PROJECTS = new Set([...PRODUCTION_PROJECTS, "demo-moderation-migration"]);
export const PUBLIC_FIELDS = ["moderationActionedBy", "moderationReportId"];
export const USER_FIELDS = ["moderationActionedBy", "moderationRestoredBy"];
export const ROOTS = [
  { posts: "bamboo_posts", postOwners: "bamboo_post_authors", commentOwners: "bamboo_comment_authors" },
  { posts: "playReviewBambooPosts", postOwners: "playReviewBambooPostAuthors", commentOwners: "playReviewBambooCommentAuthors" },
];
const SANCTION_TYPES = new Set(["indefinite_suspension", "permanent_ban"]);
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const TASKS = new Set(["strip", "report-kind", "all"]);

export function parseArgs(argv) {
  const options = { projectId: "", apply: false, allowProduction: false, task: "", maxScan: 20000, commentWalk: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new Error(`${arg} requires a value`);
      i += 1;
      return v;
    };
    switch (arg) {
      case "--help": case "-h": options.help = true; break;
      case "--dry-run": options.apply = false; break;
      case "--apply": options.apply = true; break;
      case "--allow-production": options.allowProduction = true; break;
      case "--project": options.projectId = value(); break;
      case "--task": options.task = value(); break;
      case "--comment-walk": options.commentWalk = true; break;
      case "--max-scan": {
        const parsed = Number(value());
        if (!Number.isInteger(parsed) || parsed < 1) throw new Error("--max-scan must be an integer >= 1");
        options.maxScan = parsed;
        break;
      }
      default: throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (options.task && !TASKS.has(options.task)) throw new Error("--task must be strip, report-kind or all");
  if (options.apply && !options.task) throw new Error("--apply requires --task strip|report-kind|all");
  return options;
}

export function assertRunnable(options, env = process.env) {
  if (!options.projectId) throw new Error("--project is required");
  if (!ALLOWED_PROJECTS.has(options.projectId)) {
    throw new Error(`--project ${options.projectId} is not in the allowlist`);
  }
  if (!options.apply) return;
  if (env.FIRESTORE_EMULATOR_HOST) return;
  if (PRODUCTION_PROJECTS.has(options.projectId) && !options.allowProduction) {
    throw new Error("refusing to write to production without --allow-production");
  }
  if (!PRODUCTION_PROJECTS.has(options.projectId)) {
    throw new Error("non-production projects may only be written through the emulator");
  }
}

/** Mirror of functions/src/reportAndBlock.ts isAccountReportData. */
export function isAccountReportData(data) {
  if (!data) return false;
  const bamboo = [data.contentType, data.source].some((v) => typeof v === "string" && v.trim().startsWith("bamboo"));
  if (bamboo || data.reportKind === "community") return false;
  return data.contentId == null && data.contentSnapshot == null;
}

function isMissingIndex(error) {
  return error?.code === 9 || error?.code === "failed-precondition";
}

/** Deletes `fields` from the documents that still carry one of them. Returns how many did. */
async function stripFields(firestore, admin, refs, fields, apply) {
  const result = { withField: 0, stripped: 0, perField: Object.fromEntries(fields.map((f) => [f, 0])) };
  const unique = [...new Map(refs.map((ref) => [ref.path, ref])).values()];
  for (let i = 0; i < unique.length; i += 300) {
    const snapshots = await firestore.getAll(...unique.slice(i, i + 300));
    for (const snapshot of snapshots) {
      if (!snapshot.exists) continue;
      const present = fields.filter((field) => snapshot.get(field) !== undefined);
      if (present.length === 0) continue;
      result.withField += 1;
      for (const field of present) result.perField[field] += 1;
      if (!apply) continue;
      // Re-read in a transaction; `update` never creates a document.
      const done = await firestore.runTransaction(async (tx) => {
        const current = await tx.get(snapshot.ref);
        const still = current.exists ? fields.filter((field) => current.get(field) !== undefined) : [];
        if (still.length === 0) return false;
        tx.update(snapshot.ref, Object.fromEntries(still.map((field) => [field, admin.firestore.FieldValue.delete()])));
        return true;
      });
      if (done) result.stripped += 1;
    }
  }
  return result;
}

async function refsWithAnyField(query, fields) {
  const refs = [];
  for (const field of fields) {
    // "> ''" matches every string value; the field is only ever a string.
    refs.push(...(await query.where(field, ">", "").select().get()).docs.map((doc) => doc.ref));
  }
  return refs;
}

async function sanctionedAuthors(firestore) {
  const audits = await firestore.collection("moderation_audit_logs").select("type", "reportedId").get();
  const authors = new Set();
  for (const doc of audits.docs) {
    const uid = doc.get("reportedId");
    if (SANCTION_TYPES.has(doc.get("type")) && typeof uid === "string" && SAFE_ID.test(uid)) authors.add(uid);
  }
  return authors;
}

async function commentRefs(firestore, forceWalk) {
  if (!forceWalk) {
    try {
      return { method: "collection_group_field", refs: await refsWithAnyField(firestore.collectionGroup("comments"), PUBLIC_FIELDS) };
    } catch (error) {
      if (!isMissingIndex(error)) throw error;
    }
  }
  const refs = [];
  const authors = await sanctionedAuthors(firestore);
  for (const author of authors) {
    for (const root of ROOTS) {
      const mappings = await firestore.collection(root.commentOwners).where("ownerUid", "==", author).get();
      for (const mapping of mappings.docs) {
        const postId = mapping.get("postId");
        const commentId = mapping.get("commentId");
        if (typeof postId === "string" && typeof commentId === "string" && SAFE_ID.test(postId) && SAFE_ID.test(commentId)) {
          refs.push(firestore.collection(root.posts).doc(postId).collection("comments").doc(commentId));
        }
      }
    }
    const legacy = await firestore.collectionGroup("comments").where("authorId", "==", author).select().get();
    refs.push(...legacy.docs.map((doc) => doc.ref));
  }
  return { method: "sanctioned_author_walk", sanctionedAuthors: authors.size, refs };
}

export async function runStrip(firestore, admin, apply, forceCommentWalk = false) {
  const postRefs = [];
  for (const root of ROOTS) postRefs.push(...await refsWithAnyField(firestore.collection(root.posts), PUBLIC_FIELDS));
  const comments = await commentRefs(firestore, forceCommentWalk);
  const userRefs = await refsWithAnyField(firestore.collection("users"), USER_FIELDS);
  return {
    publicPosts: await stripFields(firestore, admin, postRefs, PUBLIC_FIELDS, apply),
    publicComments: {
      method: comments.method,
      ...(comments.sanctionedAuthors === undefined ? {} : { sanctionedAuthors: comments.sanctionedAuthors }),
      ...await stripFields(firestore, admin, comments.refs, PUBLIC_FIELDS, apply),
    },
    users: await stripFields(firestore, admin, userRefs, USER_FIELDS, apply),
  };
}

export async function runReportKind(firestore, admin, apply, maxScan) {
  const result = { scanned: 0, withoutKind: 0, accountReportsWithoutKind: 0, backfilled: 0, truncated: false };
  let cursor = null;
  for (;;) {
    let query = firestore.collection("reports").orderBy(admin.firestore.FieldPath.documentId()).limit(300)
      .select("reportKind", "source", "contentType", "contentId", "contentSnapshot");
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    if (page.empty) break;
    for (const doc of page.docs) {
      result.scanned += 1;
      if (doc.get("reportKind") !== undefined) continue;
      result.withoutKind += 1;
      if (!isAccountReportData(doc.data())) continue;
      result.accountReportsWithoutKind += 1;
      if (!apply) continue;
      const done = await firestore.runTransaction(async (tx) => {
        const current = await tx.get(doc.ref);
        if (!current.exists || current.get("reportKind") !== undefined || !isAccountReportData(current.data())) return false;
        tx.update(doc.ref, { reportKind: "profile" });
        return true;
      });
      if (done) result.backfilled += 1;
    }
    cursor = page.docs[page.docs.length - 1].id;
    if (page.size < 300) break;
    if (result.scanned >= maxScan) {
      result.truncated = true;
      break;
    }
  }
  return result;
}

function requireAdmin() {
  const require = createRequire(import.meta.url);
  return require("../functions/node_modules/firebase-admin");
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log("Usage: node scripts/moderation_operator_id_migration.mjs --project <id> [--dry-run | --apply --task strip|report-kind|all] [--allow-production] [--comment-walk] [--max-scan <n>]");
    return null;
  }
  assertRunnable(options, env);
  const admin = requireAdmin();
  if (admin.apps.length === 0) admin.initializeApp({ projectId: options.projectId });
  const firestore = admin.firestore();
  const tasks = options.task || "all";
  const output = { project: options.projectId, mode: options.apply ? "apply" : "dry-run", task: tasks };
  if (tasks === "all" || tasks === "strip") output.strip = await runStrip(firestore, admin, options.apply, options.commentWalk);
  if (tasks === "all" || tasks === "report-kind") {
    output.reportKind = await runReportKind(firestore, admin, options.apply, options.maxScan);
  }
  console.log(JSON.stringify(output, null, 2));
  return output;
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((error) => {
    console.error(String(error?.message ?? error));
    process.exit(1);
  });
}
