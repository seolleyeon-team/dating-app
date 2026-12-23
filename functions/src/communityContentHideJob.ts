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
 *
 * 2026-12-12 (FND-MOD-3 / FND-MOD-4) — what is hidden, and why, is recorded:
 *   scope "reported_content"  the ONE post / comment a Bamboo report was about,
 *                             hidden because that content itself violates
 *                             (basisKind "content_violation"). Hidden inside
 *                             the decision's transaction; the job is created
 *                             already "done".
 *   scope "all_content"       everything the account wrote, hidden only when
 *                             the operator records a concrete safety need
 *                             (basisKind "safety_need", a code of
 *                             CONTENT_SAFETY_NEED_CODES). A sanction alone no
 *                             longer hides anything.
 * Lifting a sanction never un-hides content. A restore is an operator
 * decision of its own (`decideCommunityHiddenContent`); a job whose sanction
 * was overturned waits for that decision (`contentReview: "pending"`, kept by
 * the retention run). One document can be hidden on several bases: every job
 * records an item for it (`alreadyHidden` when another job hid it first) and a
 * restore leaves a document hidden while another job of the same author
 * still holds it. The job does not need its report (the report is destroyed
 * at closure): it is addressed by its sanction.
 *
 * 2026-12-12 (FND-MOD-1) — what an open comment stream can still receive
 * after its post was hidden. Rules refuse every NEW get / list / like under a
 * post that is not visible, and createCommunityComment refuses a new comment
 * there, so nothing new is ever written under a hidden post except by this
 * job (scope "all_content": the comments of the sanctioned account). A
 * listener attached before the hide is not re-evaluated by the rules and
 * would see those comments leave the thread — in the thread of the account's
 * OWN post that marks them as written by the post's author. Therefore a
 * comment under a post this job holds hidden is recorded
 * (`underHeldPost: true`) but not rewritten; it is unreadable through its
 * post and becomes readable again with it. `hiddenComments` counts rewritten
 * comments only. Not solved here (inherent to hiding in place, FND-HIDE-5):
 * a listener on ANOTHER, visible thread sees the account's comments leave it.
 */
import {
  FieldPath, FieldValue,
  type DocumentReference, type DocumentSnapshot, type Firestore, type Query, type Transaction,
} from "firebase-admin/firestore";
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

export type ContentHideScope = "reported_content" | "all_content";
export type ContentHideBasisKind = "content_violation" | "safety_need";
/** The concrete safety need an operator records to hide ALL content of an account. */
export const CONTENT_SAFETY_NEED_CODES = [
  "ongoing_harassment", "coordinated_abuse", "personal_data_exposure", "threat_of_harm", "spam_flood",
] as const;
/** Why hidden content is brought back / stays hidden after its sanction was overturned. */
export const CONTENT_RESTORE_BASIS_CODES = [
  "sanction_overturned", "content_not_violating", "operator_error", "safety_need_ended",
] as const;
export const CONTENT_KEEP_HIDDEN_BASIS_CODES = ["content_violates_policy", "safety_need_continues"] as const;

/** The job document the sanction transaction creates. */
export function newContentHideJob(params: {
  userId: string;
  dataPartition: ContentHidePartition;
  reportId: string;
  sanctionId: string;
  scope?: ContentHideScope;
  basisKind?: ContentHideBasisKind;
  /** content_violation: the sanction's category code; safety_need: a CONTENT_SAFETY_NEED_CODES code. */
  basisCode?: string;
}): Record<string, unknown> {
  return {
    ...params,
    scope: params.scope ?? "all_content",
    basisKind: params.basisKind ?? "safety_need",
    basisCode: params.basisCode ?? "unspecified",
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

/** Path of the Bamboo post / comment a report is about; null when the report does not name one. */
export function reportedContentPath(report: {
  dataPartition: ContentHidePartition; contentType: unknown; contentId: unknown; parentContentId: unknown;
}): string | null {
  const posts = roots(report.dataPartition).posts;
  const contentId = text(report.contentId);
  if (!SAFE_ID.test(contentId)) return null;
  if (report.contentType === "bamboo_post") return `${posts}/${contentId}`;
  const postId = text(report.parentContentId);
  if (report.contentType !== "bamboo_comment" || !SAFE_ID.test(postId)) return null;
  return `${posts}/${postId}/comments/${contentId}`;
}

/**
 * Scope "reported_content": hides the one reported document inside the
 * caller's transaction (write only — `content` and `job` were read by it) and
 * creates the job, already finished, with its item record. Idempotent: an
 * existing job is left alone.
 */
export function hideReportedContentInTransaction(
  transaction: Transaction,
  jobRef: DocumentReference,
  job: DocumentSnapshot,
  content: DocumentSnapshot,
  params: Parameters<typeof newContentHideJob>[0],
): { hiddenPosts: number; hiddenComments: number } {
  const kind: Target["kind"] = content.ref.path.includes("/comments/") ? "comment" : "post";
  const alreadyHidden = content.exists && content.get("moderationHidden") === true;
  const hides = content.exists && !alreadyHidden;
  const counts = { hiddenPosts: hides && kind === "post" ? 1 : 0, hiddenComments: hides && kind === "comment" ? 1 : 0 };
  if (job.exists) return { hiddenPosts: count(job.get("hiddenPosts")), hiddenComments: count(job.get("hiddenComments")) };
  // FND-MOD2-2: no time and no report reference on the public document.
  if (hides) transaction.update(content.ref, { isDeleted: true, moderationHidden: true });
  transaction.create(jobRef, {
    ...newContentHideJob({ ...params, scope: "reported_content", basisKind: "content_violation" }),
    targetPath: content.ref.path,
    status: "done", phase: null, ...counts, pages: 1,
    completedAt: FieldValue.serverTimestamp(),
  });
  if (content.exists) {
    transaction.set(jobRef.collection(CONTENT_HIDE_ITEM_COLLECTION).doc(contentHideItemId(content.ref.path)), {
      path: content.ref.path, kind,
      wasDeleted: alreadyHidden ? null : content.get("isDeleted") === true,
      ...(alreadyHidden ? { alreadyHidden: true } : {}),
      hiddenAt: FieldValue.serverTimestamp(),
      restoredAt: null,
    });
  }
  return counts;
}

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
    // FND-MOD-1: this job's own records of the posts the page's comments sit
    // under (see `underHeldPost` below). Read by id in the page transaction.
    const parentItemRefs = [...new Set(page.targets.flatMap((target) => {
      const post = target.kind === "comment" ? target.ref.parent.parent : null;
      return post ? [post.path] : [];
    }))].map((path) => jobRef.collection(CONTENT_HIDE_ITEM_COLLECTION).doc(contentHideItemId(path)));
    await firestore.runTransaction(async (transaction) => {
      // One read RPC for the checkpoint, the report and the page (AUD-17).
      const read = await transaction.getAll(
        jobRef, ...(reportRef ? [reportRef] : []), ...page.targets.map((target) => target.ref), ...parentItemRefs,
      );
      const current = read[0];
      // Another runner applied this page (or finished the job): reload.
      if (
        !current.exists || current.get("status") === "done" ||
        text(current.get("phase")) !== phase || (text(current.get("cursor")) || null) !== cursor
      ) return;
      const first = reportRef ? 2 : 1;
      const documents = read.slice(first, first + page.targets.length);
      // Posts this job itself holds hidden (hidden by an earlier page, or
      // recorded as already hidden): item ids of `items/{post path}`.
      const heldPostItems = new Set(read.slice(first + page.targets.length)
        .filter((item) => item.exists && item.get("restoredAt") == null)
        .map((item) => item.id));
      let hiddenPosts = count(current.get("hiddenPosts"));
      let hiddenComments = count(current.get("hiddenComments"));
      documents.forEach((document, index) => {
        // A mapping can outlive its document: never create a stub. A hidden
        // document is left exactly as the first job wrote it; this job only
        // records that it holds the document too (a restore of the other job
        // must not un-hide it).
        if (!document.exists) return;
        const itemRef = jobRef.collection(CONTENT_HIDE_ITEM_COLLECTION).doc(contentHideItemId(document.ref.path));
        if (document.get("moderationHidden") === true) {
          transaction.set(itemRef, {
            path: document.ref.path, kind: page.targets[index].kind,
            wasDeleted: null, alreadyHidden: true,
            hiddenAt: FieldValue.serverTimestamp(), restoredAt: null,
          }, { merge: true });
          return;
        }
        // FND-MOD-1: a comment under a post that THIS job holds hidden is
        // not rewritten. The security rules already refuse every read of a
        // comment whose post is not visible, so the write would add no
        // protection — but it would be delivered to a comment listener that
        // was attached before the post was hidden (rules are not re-evaluated
        // for an open stream), and the comments that vanish from the thread
        // at that moment are exactly the ones the post's author wrote: an
        // authorship link (P0-3). The record keeps the hold, so the comment
        // shares the fate of its post: readable again only when the post is.
        const parentPost = page.targets[index].kind === "comment" ? document.ref.parent.parent : null;
        if (parentPost && heldPostItems.has(contentHideItemId(parentPost.path))) {
          transaction.set(itemRef, {
            path: document.ref.path, kind: "comment",
            wasDeleted: document.get("isDeleted") === true, underHeldPost: true,
            hiddenAt: FieldValue.serverTimestamp(), restoredAt: null,
          }, { merge: true });
          return;
        }
        // FND-MOD2-2: no time and no report reference on the public document.
        transaction.update(document.ref, { isDeleted: true, moderationHidden: true });
        transaction.set(itemRef, {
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

export type ContentRestoreView = {
  jobId: string;
  complete: boolean;
  /** Documents that are readable again. */
  restored: number;
  /** Documents this job let go of that stay hidden on another job's basis. */
  stillHeldByOtherBasis: number;
};

/**
 * Reverses one finished hide job: every document the job hid (and only
 * those) gets `moderationHidden` removed and its prior `isDeleted` back.
 * Paged over the job's item records; each page is one transaction that
 * re-reads the item records and the documents, so a retry or a second
 * runner changes nothing twice. A document that is gone, or that is no
 * longer hidden, is skipped. The public documents again receive no time.
 *
 * Other bases: a document that another unfinished-or-finished job of the same
 * author still holds (an item record without `restoredAt`) stays hidden; this
 * job only releases its own hold and hands the document's prior state to the
 * job that keeps it. A document whose prior state is not known (it was
 * already hidden when this job recorded it, and the first job's record is
 * gone) comes back as deleted, never as visible.
 */
export async function restoreCommunityContentHiddenByJob(
  firestore: Firestore,
  jobId: string,
  options: { pageSize?: number; budgetMs?: number } = {},
): Promise<ContentRestoreView> {
  const pageSize = Math.min(Math.max(options.pageSize ?? MAX_PAGE_SIZE, 1), 100);
  const budgetMs = options.budgetMs ?? DEFAULT_INLINE_BUDGET_MS;
  const startedAt = Date.now();
  const jobs = firestore.collection(CONTENT_HIDE_JOB_COLLECTION);
  const jobRef = jobs.doc(jobId);
  const job = await jobRef.get();
  if (!job.exists) throw new Error("content_hide_job_missing");
  // A job that is still hiding would race the restore page by page.
  if (job.get("status") !== "done") throw new Error("content_hide_job_not_finished");
  // The other jobs of the same author (query outside the transaction; their
  // item records are read by id inside it).
  const userId = text(job.get("userId"));
  const others = SAFE_ID.test(userId)
    ? (await jobs.where("userId", "==", userId).limit(50).get()).docs
        .filter((other) => other.id !== jobId)
        .map((other) => other.ref)
    : [];
  let restored = 0;
  let stillHeldByOtherBasis = 0;
  for (;;) {
    if (Date.now() - startedAt >= budgetMs) return { jobId, complete: false, restored, stillHeldByOtherBasis };
    // Query outside the transaction; the records are re-read by id inside it.
    const page = await jobRef.collection(CONTENT_HIDE_ITEM_COLLECTION)
      .where("restoredAt", "==", null).limit(pageSize).get();
    const pending = page.docs.filter((item) => SAFE_PATH.test(text(item.get("path"))));
    if (pending.length === 0) {
      await jobRef.update({ contentRestoredAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
      return { jobId, complete: true, restored, stillHeldByOtherBasis };
    }
    const counts = await firestore.runTransaction(async (transaction) => {
      const targets = pending.map((item) => firestore.doc(text(item.get("path"))));
      const otherItems = pending.flatMap((item) =>
        others.map((other) => other.collection(CONTENT_HIDE_ITEM_COLLECTION).doc(item.id)));
      const read = await transaction.getAll(...pending.map((item) => item.ref), ...targets, ...otherItems);
      const local = { restored: 0, held: 0 };
      pending.forEach((_, index) => {
        const item = read[index];
        const document = read[pending.length + index];
        if (!item.exists || item.get("restoredAt") != null) return;
        const holders = read
          .slice(2 * pending.length + index * others.length, 2 * pending.length + (index + 1) * others.length)
          .filter((other) => other.exists && other.get("restoredAt") == null);
        if (holders.length > 0) {
          // Still hidden on another basis. The job that keeps it learns the
          // prior state this job recorded.
          if (item.get("alreadyHidden") !== true) {
            const heir = holders.find((other) => other.get("alreadyHidden") === true);
            if (heir) {
              transaction.update(heir.ref, { wasDeleted: item.get("wasDeleted") === true, alreadyHidden: FieldValue.delete() });
            }
          }
          transaction.update(item.ref, { restoredAt: FieldValue.serverTimestamp(), releasedToOtherBasis: true });
          local.held += 1;
          return;
        }
        if (document.exists && document.get("moderationHidden") === true) {
          // Unknown prior state: deleted (a document its author had removed
          // must never come back).
          const wasDeleted = item.get("alreadyHidden") === true || item.get("wasDeleted") === true;
          transaction.update(document.ref, { isDeleted: wasDeleted, moderationHidden: FieldValue.delete() });
          if (!wasDeleted) local.restored += 1;
        }
        transaction.update(item.ref, { restoredAt: FieldValue.serverTimestamp() });
      });
      return local;
    });
    restored += counts.restored;
    stillHeldByOtherBasis += counts.held;
  }
}

/** What the console shows about one hide record (server-only fields; never a client response of a user). */
export function contentHideRecordView(jobId: string, data: Record<string, unknown>) {
  const ms = (value: unknown) =>
    value && typeof (value as { toMillis?: unknown }).toMillis === "function" ? (value as { toMillis: () => number }).toMillis() : null;
  return {
    hideJobId: jobId,
    sanctionId: text(data.sanctionId) || null,
    authorId: text(data.userId) || null,
    dataPartition: data.dataPartition === "play_review" ? "play_review" : "production",
    scope: data.scope === "reported_content" ? "reported_content" : "all_content",
    basisKind: text(data.basisKind) || null,
    basisCode: text(data.basisCode) || null,
    targetPath: text(data.targetPath) || null,
    status: text(data.status) || "pending",
    hiddenPosts: count(data.hiddenPosts),
    hiddenComments: count(data.hiddenComments),
    createdAt: ms(data.createdAt),
    completedAt: ms(data.completedAt),
    // "pending": the sanction was overturned and an operator has to decide.
    contentReview: text(data.contentReview) || null,
    contentReviewBasisCode: text(data.contentReviewBasisCode) || null,
    contentRestoredAt: ms(data.contentRestoredAt),
    legalHold: data.legalHold === true,
  };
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
      // OWNER-Q-09: the error's class only. A Firestore error message can
      // quote the path of the post or comment the page was writing, next to
      // a job id that resolves to the author.
      jobId, errorType: error instanceof Error ? error.name : typeof error,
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
