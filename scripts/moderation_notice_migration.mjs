/**
 * FND-MOD2-2 / FND-MOD2-5 — one-off clean-up of documents the moderation
 * console wrote before 2026-12-04. Sibling of
 * scripts/moderation_operator_id_migration.mjs (same safety model).
 *
 * Task `hidden-content` (FND-MOD2-2)
 *   The hide job used to write on every PUBLIC Bamboo post / comment it hid
 *             moderationActionedAt   (the commit time of the page)
 *             updatedAt              (the same commit time)
 *   so up to 200 documents of one anonymous author shared one stored time.
 *   The new job writes `isDeleted: true` and `moderationHidden: true` only.
 *   For every document with `moderationHidden == true` this task
 *     - deletes `moderationActionedAt`,
 *     - sets `updatedAt` back to the document's own `createdAt` (deletes it
 *       when there is no `createdAt`),
 *     - sets `isDeleted: true` when it is anything else (the new rules read
 *       either flag; list queries filter on `isDeleted`).
 *   Content, counters and every other field stay as they are. No per-document
 *   record is created: which decision hid a legacy document is not derivable.
 *
 * Task `user-reason` (FND-MOD2-5)
 *   decideCommunityReport / restoreCommunityAccount used to write the
 *   operator's free text on the owner-readable users/{uid}
 *             moderationActionReason, moderationRestoreReason.
 *   For every users document that still carries one of them this task
 *     - makes sure the text is on a server-only moderation_audit_logs record:
 *       when no record of that account already holds the same text, one is
 *       created (`type: "legacy_user_reason_migrated"`),
 *     - deletes both fields from users/{uid},
 *     - when the account is still under a console sanction, sets the fixed
 *       `moderationCategoryCode` (the general code — the category of a legacy
 *       sanction is not derivable from free text) and
 *       `moderationAppealChannel`, unless they are already there.
 *
 * Safety
 * - Dry run by default: without `--apply` nothing is written.
 * - `--project` is required and must be in the allowlist; writing to
 *   production needs `--allow-production`; other projects only through the
 *   emulator.
 * - `--apply` needs an explicit `--task hidden-content|user-reason|all`.
 * - Idempotent: a second run finds nothing. Every write re-checks the document
 *   in a transaction.
 * - Output is counts only. No uid, no document id, no content, no reason text.
 *
 * Hidden comments are found through a collection-group query on
 * `moderationHidden`; without that collection-group index the fallback walks
 * the comments of every author a moderation decision sanctioned (private
 * ownership mappings). The output says which method ran; `--comment-walk`
 * forces the fallback.
 *
 * Usage
 *   node scripts/moderation_notice_migration.mjs --project seolleyeon-final
 *   node scripts/moderation_notice_migration.mjs --project seolleyeon-final \
 *     --apply --task all --allow-production
 * Emulator
 *   firebase emulators:exec --only firestore --project demo-moderation-migration \
 *     "node --test scripts/moderation_notice_migration.emulator-test.mjs"
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

import { PRODUCTION_PROJECTS, ROOTS } from "./moderation_operator_id_migration.mjs";

export const ALLOWED_PROJECTS = new Set([...PRODUCTION_PROJECTS, "demo-moderation-migration"]);
export const USER_REASON_FIELDS = ["moderationActionReason", "moderationRestoreReason"];
export const LEGACY_REASON_AUDIT_TYPE = "legacy_user_reason_migrated";
/** Mirrors functions/src/communityModeration.ts. */
export const DEFAULT_MODERATION_CATEGORY_CODE = "policy_violation";
export const MODERATION_APPEAL_CHANNEL = "in_app_appeal";
const SANCTION_TYPES = new Set(["indefinite_suspension", "permanent_ban"]);
const SANCTIONED_STATUS = new Set(["suspended", "banned"]);
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const TASKS = new Set(["hidden-content", "user-reason", "all"]);

export function parseArgs(argv) {
  const options = { projectId: "", apply: false, allowProduction: false, task: "", commentWalk: false, help: false };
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
      default: throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (options.task && !TASKS.has(options.task)) throw new Error("--task must be hidden-content, user-reason or all");
  if (options.apply && !options.task) throw new Error("--apply requires --task hidden-content|user-reason|all");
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

function isMissingIndex(error) {
  return error?.code === 9 || error?.code === "failed-precondition";
}

const isTimestamp = (value) => value != null && typeof value.toMillis === "function";

/** The fields of one hidden document that still need a change, or null. */
export function hiddenContentPatch(data, deleteField) {
  if (!data || data.moderationHidden !== true) return null;
  const patch = {};
  if (data.moderationActionedAt !== undefined) patch.moderationActionedAt = deleteField;
  if (data.updatedAt !== undefined) {
    if (!isTimestamp(data.createdAt)) patch.updatedAt = deleteField;
    else if (!isTimestamp(data.updatedAt) || data.updatedAt.toMillis() !== data.createdAt.toMillis()) patch.updatedAt = data.createdAt;
  }
  if (data.isDeleted !== true) patch.isDeleted = true;
  return Object.keys(patch).length > 0 ? patch : null;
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

async function hiddenCommentRefs(firestore, forceWalk) {
  if (!forceWalk) {
    try {
      const found = await firestore.collectionGroup("comments").where("moderationHidden", "==", true).select().get();
      const roots = new Set(ROOTS.map((root) => root.posts));
      return { method: "collection_group_field", refs: found.docs.map((doc) => doc.ref).filter((ref) => roots.has(ref.path.split("/")[0])) };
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
  }
  return { method: "sanctioned_author_walk", sanctionedAuthors: authors.size, refs };
}

async function cleanHidden(firestore, admin, refs, apply) {
  const deleteField = admin.firestore.FieldValue.delete();
  const result = { hidden: 0, needingChange: 0, withActionTime: 0, withSharedUpdateTime: 0, notMarkedDeleted: 0, changed: 0 };
  const unique = [...new Map(refs.map((ref) => [ref.path, ref])).values()];
  for (let i = 0; i < unique.length; i += 300) {
    for (const snapshot of await firestore.getAll(...unique.slice(i, i + 300))) {
      if (!snapshot.exists || snapshot.get("moderationHidden") !== true) continue;
      result.hidden += 1;
      const patch = hiddenContentPatch(snapshot.data(), deleteField);
      if (!patch) continue;
      result.needingChange += 1;
      if (patch.moderationActionedAt !== undefined) result.withActionTime += 1;
      if (patch.updatedAt !== undefined) result.withSharedUpdateTime += 1;
      if (patch.isDeleted !== undefined) result.notMarkedDeleted += 1;
      if (!apply) continue;
      // Re-read in a transaction; `update` never creates a document.
      const done = await firestore.runTransaction(async (tx) => {
        const current = await tx.get(snapshot.ref);
        const again = current.exists ? hiddenContentPatch(current.data(), deleteField) : null;
        if (!again) return false;
        tx.update(snapshot.ref, again);
        return true;
      });
      if (done) result.changed += 1;
    }
  }
  return result;
}

export async function runHiddenContent(firestore, admin, apply, forceCommentWalk = false) {
  const postRefs = [];
  for (const root of ROOTS) {
    postRefs.push(...(await firestore.collection(root.posts).where("moderationHidden", "==", true).select().get()).docs.map((doc) => doc.ref));
  }
  const comments = await hiddenCommentRefs(firestore, forceCommentWalk);
  return {
    publicPosts: await cleanHidden(firestore, admin, postRefs, apply),
    publicComments: {
      method: comments.method,
      ...(comments.sanctionedAuthors === undefined ? {} : { sanctionedAuthors: comments.sanctionedAuthors }),
      ...await cleanHidden(firestore, admin, comments.refs, apply),
    },
  };
}

const reasonText = (value) => (typeof value === "string" ? value : "");

export async function runUserReason(firestore, admin, apply) {
  const FieldValue = admin.firestore.FieldValue;
  const result = {
    usersWithFreeText: 0, perField: Object.fromEntries(USER_REASON_FIELDS.map((field) => [field, 0])),
    stillSanctioned: 0, textAlreadyInAuditLog: 0, auditRecordsCreated: 0, usersCleaned: 0,
  };
  const refs = new Map();
  for (const field of USER_REASON_FIELDS) {
    // "> ''" matches every non-empty string value; the field was only ever a string.
    for (const doc of (await firestore.collection("users").where(field, ">", "").select().get()).docs) refs.set(doc.ref.path, doc.ref);
  }
  const audits = firestore.collection("moderation_audit_logs");
  for (const ref of refs.values()) {
    const uid = ref.id;
    // The texts already on a server-only record of this account. Queried
    // outside the transaction (no query inside one); the audit log is
    // append-only, so a record found here is still there at commit.
    const [byTarget, byAccount] = await Promise.all([
      audits.where("reportedId", "==", uid).select("reason").get(),
      audits.where("userId", "==", uid).select("reason").get(),
    ]);
    const known = new Set([...byTarget.docs, ...byAccount.docs].map((doc) => reasonText(doc.get("reason"))));
    const done = await firestore.runTransaction(async (tx) => {
      const user = await tx.get(ref);
      const present = user.exists ? USER_REASON_FIELDS.filter((field) => reasonText(user.get(field)) !== "") : [];
      if (present.length === 0) return null;
      const seen = new Set(known); // per attempt: a retried transaction starts over
      const sanctioned = SANCTIONED_STATUS.has(reasonText(user.get("status")).trim().toLowerCase()) &&
        SANCTION_TYPES.has(reasonText(user.get("moderationActionType")));
      const outcome = { present, sanctioned, alreadyKnown: 0, created: 0 };
      const patch = Object.fromEntries(USER_REASON_FIELDS.map((field) => [field, FieldValue.delete()]));
      if (sanctioned) {
        if (reasonText(user.get("moderationCategoryCode")) === "") patch.moderationCategoryCode = DEFAULT_MODERATION_CATEGORY_CODE;
        if (reasonText(user.get("moderationAppealChannel")) === "") patch.moderationAppealChannel = MODERATION_APPEAL_CHANNEL;
      }
      for (const field of present) {
        const reason = reasonText(user.get(field));
        if (seen.has(reason)) {
          outcome.alreadyKnown += 1;
          continue;
        }
        outcome.created += 1;
        seen.add(reason);
        if (apply) {
          tx.set(audits.doc(), {
            type: LEGACY_REASON_AUDIT_TYPE, userId: uid, sourceField: field, reason,
            sanctionId: reasonText(user.get("moderationSanctionId")) || null,
            actorId: "migration:moderation_notice", createdAt: FieldValue.serverTimestamp(),
          });
        }
      }
      if (apply) tx.update(ref, patch);
      return outcome;
    });
    if (!done) continue;
    result.usersWithFreeText += 1;
    for (const field of done.present) result.perField[field] += 1;
    if (done.sanctioned) result.stillSanctioned += 1;
    result.textAlreadyInAuditLog += done.alreadyKnown;
    result.auditRecordsCreated += apply ? done.created : 0;
    if (!apply) result.auditRecordsToCreate = (result.auditRecordsToCreate ?? 0) + done.created;
    if (apply) result.usersCleaned += 1;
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
    console.log("Usage: node scripts/moderation_notice_migration.mjs --project <id> [--dry-run | --apply --task hidden-content|user-reason|all] [--allow-production] [--comment-walk]");
    return null;
  }
  assertRunnable(options, env);
  const admin = requireAdmin();
  if (admin.apps.length === 0) admin.initializeApp({ projectId: options.projectId });
  const firestore = admin.firestore();
  const tasks = options.task || "all";
  const output = { project: options.projectId, mode: options.apply ? "apply" : "dry-run", task: tasks };
  if (tasks === "all" || tasks === "hidden-content") {
    output.hiddenContent = await runHiddenContent(firestore, admin, options.apply, options.commentWalk);
  }
  if (tasks === "all" || tasks === "user-reason") output.userReason = await runUserReason(firestore, admin, options.apply);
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
