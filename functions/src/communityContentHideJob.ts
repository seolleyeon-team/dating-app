/**
 * RES-24 — hiding a sanctioned account's Bamboo content as a resumable job.
 *
 * Before: decideCommunityReport read every post / comment of the author in
 * four unbounded queries and rewrote all of them BEFORE the sanction
 * transaction, inside the operator's request. A large author made the request
 * time out with content half hidden and no sanction stored.
 *
 * Now the sanction transaction only creates one job document
 * (`moderation_content_hide_jobs/{hide_<sanctionId>}`, server-only: no rule
 * matches it, the default deny applies). The job walks the author's content
 * in pages:
 *   post_owners → comment_owners   private ownership mappings (P0-3)
 *   legacy_posts → legacy_comments documents that still carry `authorId`
 *                                  (not reached by the P0-3 migration)
 * Each page is ONE transaction that re-reads the job, hides the page's
 * documents and advances the checkpoint (phase + cursor + counters) together.
 * A failure therefore loses at most the page in flight, a retry continues at
 * the stored cursor, and two runners cannot apply one page twice: the second
 * finds the checkpoint moved and reloads it. A document that is already
 * hidden is skipped and not counted.
 *
 * What a hidden public document receives: `isDeleted: true` and
 * `moderationHidden: true` — nothing else.
 *   RES-12  no operator uid (`moderationActionedBy` used to be written here).
 *   P0-3 / NEW-20  no report id. A report id is derived from the reporter's
 *   uid (`bamboo_<hash>` / `account_<hash>`), so the reporter could compute
 *   it and query the public collection for it: every post of the reported
 *   account would be listed. The link content → report lives on this job.
 *   FND-MOD2-2  no time. `moderationActionedAt` / `updatedAt` used to be the
 *   commit time of the page, i.e. the same value on up to 200 documents of
 *   ONE anonymous author: a reader could group hidden documents by it. The
 *   time, the document's prior state and its path are one server-only record
 *   per document: `moderation_content_hide_jobs/{job}/items/{item}`.
 *   (Rules additionally make a removed document unreadable; the document
 *   metadata `updateTime` cannot be kept from a reader any other way.)
 *
 * The hide is in place and reversible: `restoreCommunityContentHiddenByJob`
 * walks the item records and gives each document its prior state back. It is
 * NOT called by restoreCommunityAccount (lifting a suspension does not
 * un-hide content — unchanged product behaviour); it exists so that an
 * operator decision to bring content back does not need a hand-written
 * script.
 *
 * The job is driven by the decision request itself (bounded time), by a
 * repeated decision on the same report, and by the moderation schedule.
 */
import { FieldPath, FieldValue, type DocumentReference, type Firestore, type Query } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";

export const CONTENT_HIDE_JOB_COLLECTION = "moderation_content_hide_jobs";

export type ContentHidePartition = "production" | "play_review";
const PHASES = ["post_owners", "comment_owners", "legacy_posts", "legacy_comments"] as const;
type Phase = typeof PHASES[number];

const MAX_PAGE_SIZE = 200;
const DEFAULT_INLINE_BUDGET_MS = 20 * 1000;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** A Bamboo post or comment path of either partition, as the job stored it. */
const SAFE_PATH = /^(bamboo_posts|playReviewBambooPosts)\/[A-Za-z0-9_-]{1,128}(\/comments\/[A-Za-z0-9_-]{1,128})?$/;

export type ContentHideJobView = {
  jobId: string;
  complete: boolean;
  hiddenPosts: number;
  hiddenComments: number;
};

export type ContentHideJobOptions = {
  pageSize?: number;
  /** Stop starting new pages after this long; the job stays resumable. */
  budgetMs?: number;
  /** Test seam: runs before each page transaction (may throw). */
  beforePage?: (pageIndex: number) => void | Promise<void>;
};

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function roots(partition: ContentHidePartition) {
  return partition === "play_review"
    ? { posts: "playReviewBambooPosts", postOwners: "playReviewBambooPostAuthors", commentOwners: "playReviewBambooCommentAuthors" }
    : { posts: "bamboo_posts", postOwners: "bamboo_post_authors", commentOwners: "bamboo_comment_authors" };
}

export function contentHideJobId(sanctionId: string): string {
  return `hide_${sanctionId}`;
}

/** The job document the sanction transaction creates. */
export function newContentHideJob(params: {
  userId: string;
  dataPartition: ContentHidePartition;
  reportId: string;
  sanctionId: string;
}): Record<string, unknown> {
  return {
    ...params,
    status: "pending",
    phase: PHASES[0],
    cursor: null,
    hiddenPosts: 0,
    hiddenComments: 0,
    pages: 0,
    // Retention (09 §2.3): the job (author uid) and its items (document
    // paths) are the record of a confirmed sanction's enforcement. They live
    // exactly as long as the sanction record `safetySanctions/{sanctionId}`
    // and are deleted by the safety retention run when that record is gone.
    retentionCategory: "confirmed_violation",
    retentionFollowsSanction: true,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };
}

function view(jobId: string, data: Record<string, unknown>): ContentHideJobView {
  return {
    jobId,
    complete: data.status === "done",
    hiddenPosts: count(data.hiddenPosts),
    hiddenComments: count(data.hiddenComments),
  };
}

type Target = { ref: DocumentReference; kind: "post" | "comment" };

export const CONTENT_HIDE_ITEM_COLLECTION = "items";

/**
 * Id of the per-document record: the document's path with "/" replaced, so a
 * retried page writes the same record again. Path segments are SAFE_ID
 * (letters, digits, "_" and "-"), therefore "~" cannot collide.
 */
export function contentHideItemId(path: string): string {
  return path.split("/").join("~");
}
type Page = { targets: Target[]; cursor: string | null; exhausted: boolean };

/** One page of the phase, read outside any transaction (no query inside one). */
async function readPage(
  firestore: Firestore,
  job: { userId: string; dataPartition: ContentHidePartition; phase: Phase; cursor: string | null },
  pageSize: number,
): Promise<Page> {
  const names = roots(job.dataPartition);
  const posts = firestore.collection(names.posts);
  const byId = (query: Query) => {
    const ordered = query.orderBy(FieldPath.documentId()).limit(pageSize);
    return job.cursor ? ordered.startAfter(job.cursor) : ordered;
  };
  const targets = new Map<string, Target>();
  const add = (ref: DocumentReference, kind: Target["kind"]) => targets.set(ref.path, { ref, kind });
  let size = 0;
  let last: string | null = null;
  if (job.phase === "post_owners") {
    const page = await byId(firestore.collection(names.postOwners).where("ownerUid", "==", job.userId)).get();
    for (const mapping of page.docs) {
      const postId = text(mapping.get("postId")) || mapping.id;
      if (SAFE_ID.test(postId)) add(posts.doc(postId), "post");
    }
    size = page.size;
    last = page.empty ? null : page.docs[page.size - 1].id;
  } else if (job.phase === "comment_owners") {
    const page = await byId(firestore.collection(names.commentOwners).where("ownerUid", "==", job.userId)).get();
    for (const mapping of page.docs) {
      const postId = text(mapping.get("postId"));
      const commentId = text(mapping.get("commentId"));
      if (SAFE_ID.test(postId) && SAFE_ID.test(commentId)) {
        add(posts.doc(postId).collection("comments").doc(commentId), "comment");
      }
    }
    size = page.size;
    last = page.empty ? null : page.docs[page.size - 1].id;
  } else if (job.phase === "legacy_posts") {
    const page = await byId(posts.where("authorId", "==", job.userId)).get();
    page.docs.forEach((doc) => add(doc.ref, "post"));
    size = page.size;
    last = page.empty ? null : page.docs[page.size - 1].id;
  } else {
    // Collection group: the cursor is a full document path. Comments of the
    // other partition share the group and are skipped by path.
    const ordered = firestore.collectionGroup("comments").where("authorId", "==", job.userId)
      .orderBy(FieldPath.documentId()).limit(pageSize);
    const page = await (job.cursor ? ordered.startAfter(firestore.doc(job.cursor)) : ordered).get();
    page.docs
      .filter((doc) => doc.ref.path.startsWith(`${names.posts}/`))
      .forEach((doc) => add(doc.ref, "comment"));
    size = page.size;
    last = page.empty ? null : page.docs[page.size - 1].ref.path;
  }
  return { targets: [...targets.values()], cursor: last, exhausted: size < pageSize };
}

/**
 * Runs (or continues) one job until it is done or the time budget ends.
 * Safe to call concurrently and repeatedly.
 */
export async function runCommunityContentHideJob(
  firestore: Firestore,
  jobId: string,
  options: ContentHideJobOptions = {},
): Promise<ContentHideJobView> {
  const pageSize = Math.min(Math.max(options.pageSize ?? MAX_PAGE_SIZE, 1), MAX_PAGE_SIZE);
  const budgetMs = options.budgetMs ?? DEFAULT_INLINE_BUDGET_MS;
  const startedAt = Date.now();
  const jobRef = firestore.collection(CONTENT_HIDE_JOB_COLLECTION).doc(jobId);
  for (let pageIndex = 0; ; pageIndex++) {
    const snapshot = await jobRef.get();
    if (!snapshot.exists) throw new Error("content_hide_job_missing");
    const data = (snapshot.data() ?? {}) as Record<string, unknown>;
    if (data.status === "done" || Date.now() - startedAt >= budgetMs) return view(jobId, data);
    const phase = (PHASES as readonly string[]).includes(text(data.phase)) ? data.phase as Phase : PHASES[0];
    const cursor = text(data.cursor) || null;
    const userId = text(data.userId);
    const reportId = text(data.reportId);
    const dataPartition: ContentHidePartition = data.dataPartition === "play_review" ? "play_review" : "production";
    if (!SAFE_ID.test(userId)) throw new Error("content_hide_job_malformed");
    const page = await readPage(firestore, { userId, dataPartition, phase, cursor }, pageSize);
    const nextPhase = page.exhausted ? PHASES[PHASES.indexOf(phase) + 1] ?? null : phase;
    const finishing = page.exhausted && nextPhase === null;
    const reportRef = finishing && SAFE_ID.test(reportId) ? firestore.collection("reports").doc(reportId) : null;
    await options.beforePage?.(pageIndex);
    await firestore.runTransaction(async (transaction) => {
      // One read RPC for the checkpoint, the report and the page (AUD-17).
      const read = await transaction.getAll(
        jobRef, ...(reportRef ? [reportRef] : []), ...page.targets.map((target) => target.ref),
      );
      const current = read[0];
      // Another runner applied this page (or finished the job): reload.
      if (
        !current.exists || current.get("status") === "done" ||
        text(current.get("phase")) !== phase || (text(current.get("cursor")) || null) !== cursor
      ) return;
      const documents = read.slice(reportRef ? 2 : 1);
      let hiddenPosts = count(current.get("hiddenPosts"));
      let hiddenComments = count(current.get("hiddenComments"));
      documents.forEach((document, index) => {
        // A mapping can outlive its document: never create a stub. A hidden
        // document is left exactly as the first job wrote it.
        if (!document.exists || document.get("moderationHidden") === true) return;
        // FND-MOD2-2: no time and no report reference on the public document.
        transaction.update(document.ref, { isDeleted: true, moderationHidden: true });
        transaction.set(jobRef.collection(CONTENT_HIDE_ITEM_COLLECTION).doc(contentHideItemId(document.ref.path)), {
          path: document.ref.path,
          kind: page.targets[index].kind,
          // What a restore must give back: a document its author had already
          // deleted stays deleted.
          wasDeleted: document.get("isDeleted") === true,
          hiddenAt: FieldValue.serverTimestamp(),
          restoredAt: null,
        });
        if (page.targets[index].kind === "post") hiddenPosts += 1;
        else hiddenComments += 1;
      });
      transaction.update(jobRef, {
        status: finishing ? "done" : "running",
        phase: nextPhase ?? phase,
        cursor: page.exhausted ? null : page.cursor,
        hiddenPosts,
        hiddenComments,
        pages: FieldValue.increment(1),
        updatedAt: FieldValue.serverTimestamp(),
        ...(finishing ? { completedAt: FieldValue.serverTimestamp() } : {}),
      });
      if (reportRef && read[1].exists) {
        transaction.update(reportRef, {
          removedContent: { hiddenPosts, hiddenComments },
          contentHiddenAt: FieldValue.serverTimestamp(),
        });
      }
    });
  }
}

export type ContentRestoreView = { jobId: string; complete: boolean; restored: number };

/**
 * Reverses one finished hide job: every document the job hid (and only
 * those) gets `moderationHidden` removed and its prior `isDeleted` back.
 * Paged over the job's item records; each page is one transaction that
 * re-reads the item records and the documents, so a retry or a second
 * runner changes nothing twice. A document that is gone, or that is no
 * longer hidden, is skipped. The public documents again receive no time.
 */
export async function restoreCommunityContentHiddenByJob(
  firestore: Firestore,
  jobId: string,
  options: { pageSize?: number; budgetMs?: number } = {},
): Promise<ContentRestoreView> {
  const pageSize = Math.min(Math.max(options.pageSize ?? MAX_PAGE_SIZE, 1), MAX_PAGE_SIZE);
  const budgetMs = options.budgetMs ?? DEFAULT_INLINE_BUDGET_MS;
  const startedAt = Date.now();
  const jobRef = firestore.collection(CONTENT_HIDE_JOB_COLLECTION).doc(jobId);
  const job = await jobRef.get();
  if (!job.exists) throw new Error("content_hide_job_missing");
  // A job that is still hiding would race the restore page by page.
  if (job.get("status") !== "done") throw new Error("content_hide_job_not_finished");
  let restored = 0;
  for (;;) {
    if (Date.now() - startedAt >= budgetMs) return { jobId, complete: false, restored };
    // Query outside the transaction; the records are re-read by id inside it.
    const page = await jobRef.collection(CONTENT_HIDE_ITEM_COLLECTION)
      .where("restoredAt", "==", null).limit(pageSize).get();
    const pending = page.docs.filter((item) => SAFE_PATH.test(text(item.get("path"))));
    if (pending.length === 0) {
      await jobRef.update({ contentRestoredAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
      return { jobId, complete: true, restored };
    }
    restored += await firestore.runTransaction(async (transaction) => {
      const targets = pending.map((item) => firestore.doc(text(item.get("path"))));
      const read = await transaction.getAll(...pending.map((item) => item.ref), ...targets);
      let count = 0;
      pending.forEach((_, index) => {
        const item = read[index];
        const document = read[pending.length + index];
        if (!item.exists || item.get("restoredAt") != null) return;
        if (document.exists && document.get("moderationHidden") === true) {
          transaction.update(document.ref, {
            isDeleted: item.get("wasDeleted") === true,
            moderationHidden: FieldValue.delete(),
          });
          count += 1;
        }
        transaction.update(item.ref, { restoredAt: FieldValue.serverTimestamp() });
      });
      return count;
    });
  }
}

/** `runCommunityContentHideJob` for a request path: a failure is logged, never thrown. */
export async function runCommunityContentHideJobSafely(
  firestore: Firestore,
  jobId: string,
  options: ContentHideJobOptions = {},
): Promise<ContentHideJobView> {
  try {
    return await runCommunityContentHideJob(firestore, jobId, options);
  } catch (error) {
    logger.error("communityModeration.hide: job interrupted, it resumes from its checkpoint", {
      jobId, error: String(error),
    });
    const snapshot = await firestore.collection(CONTENT_HIDE_JOB_COLLECTION).doc(jobId).get().catch(() => null);
    return view(jobId, (snapshot?.data() ?? {}) as Record<string, unknown>);
  }
}

/** Continues unfinished jobs (moderation schedule). Returns [seen, finished]. */
export async function resumeCommunityContentHideJobs(
  firestore: Firestore,
  options: { budgetMs?: number; limit?: number } = {},
): Promise<{ unfinished: number; finished: number }> {
  const budgetMs = options.budgetMs ?? 40 * 1000;
  const startedAt = Date.now();
  const open = await firestore.collection(CONTENT_HIDE_JOB_COLLECTION)
    .where("status", "in", ["pending", "running"]).limit(options.limit ?? 20).get();
  let finished = 0;
  for (const job of open.docs) {
    const left = budgetMs - (Date.now() - startedAt);
    if (left <= 0) break;
    if ((await runCommunityContentHideJobSafely(firestore, job.id, { budgetMs: left })).complete) finished += 1;
  }
  return { unfinished: open.size, finished };
}
