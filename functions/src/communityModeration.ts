/**
 * Moderation console (Bamboo content reports + account reports) and deadline
 * alerts.
 *
 * NEW-25 source authority (2026-11-21). The five functions deployed 2026-09-17
 * (getCommunityModerationAccess, listCommunityModerationReports,
 * setCommunityReportReviewing, restoreCommunityAccount,
 * checkCommunityModerationDeadlines) serve two images whose Cloud Build inputs
 * are still in the source bucket; `src/communityModeration.ts` of that archive
 * is byte-identical to git 94f6b0b8 (PR #146), the ancestor of this file.
 *   preserved from live  operations claim + admin/{uid}.active gate, queue view
 *                        and its fields, reviewing transition, restore + audit
 *                        record, alert ids / fields, partition scope
 *   changed since        P0-3 hide path through the private owner mappings,
 *                        dismissal of owner-less reports, defined alert
 *                        deadline (AUD-14 first half)
 *   added 2026-11-21     restricted operator refused; reviewing / decision /
 *                        restore re-check state inside a transaction; restore
 *                        refuses a withdrawn account; Auth enforcement of a
 *                        sanction can be retried; open queue and deadline sweep
 *                        query only open Bamboo reports and page through all of
 *                        them; an alert is created once and never reset
 *
 * 2026-11-23 (owner-decided policies)
 *   RES-03  account (profile) reports are a second queue of the same console:
 *           list (`queue: "account"`), open (getCommunityModerationReport),
 *           reviewing, dismiss, suspend / ban through the SAME sanction path.
 *           The queue of a report is derived from the stored document
 *           (reportAndBlock.isAccountReportData), never from the request. An
 *           account report has no content snapshot and its view never reads
 *           one. Nothing is closed automatically.
 *   RES-24  report counts per partition, kind and status; hiding content is a
 *           resumable job created by the sanction transaction
 *           (communityContentHideJob.ts); restore only lifts a suspension that
 *           a moderation decision applied (provenance: the sanction's audit
 *           record), once; the sanction-identity registry is lifted after a
 *           restore and by liftDeletedAccountSanction (appeal after deletion).
 *   RES-11  overdue alerts: hourly for 24 h after the deadline, then daily.
 *   RES-12  no operator uid on a client-readable document: the public Bamboo
 *           documents and `users/{uid}` (owner-readable) no longer receive
 *           `moderationActionedBy` / `moderationRestoredBy`. The operator is
 *           on the server-only audit record (`moderation_audit_logs`) of every
 *           transition and on the server-only report.
 */
import { FieldPath, FieldValue, Timestamp, type DocumentReference, type Firestore, type QueryDocumentSnapshot } from "firebase-admin/firestore";
import type { Auth } from "firebase-admin/auth";
import * as logger from "firebase-functions/logger";
import { HttpsError, onCall, type CallableRequest } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { accountStateError, classifyAccountState } from "./accountStatePolicy";
import { withAppCheck } from "./appCheckPolicy";
import {
  CONTENT_HIDE_JOB_COLLECTION,
  contentHideJobId,
  newContentHideJob,
  resumeCommunityContentHideJobs,
  runCommunityContentHideJobSafely,
} from "./communityContentHideJob";
import { isAccountReportData } from "./reportAndBlock";
import {
  SANCTION_IDENTITY_HMAC_KEY,
  liftSanctionIdentityForMailbox,
  liftSanctionIdentityForUser,
  normalizeSanctionIdentityMailbox,
} from "./sanctionIdentityRegistry";

type AuthContext = { uid?: string; token?: Record<string, unknown> } | null | undefined;
type Partition = "production" | "play_review";
type Scope = "all" | Partition;
type ReportStatus = "pending" | "reviewing" | "actioned" | "dismissed";
/** The two queues of the console. They are never listed or counted together. */
export type ModerationQueue = "bamboo" | "account";
type SanctionType = "indefinite_suspension" | "permanent_ban";

type Dependencies = {
  firestore: Firestore;
  auth: Auth;
};

const MAX_ACTION_REASON_LENGTH = 2000;
const MAX_REPORTS = 150;
const HOUR_MS = 60 * 60 * 1000;
/** Bamboo content reports (reportBambooContent writes them). */
const QUEUE_SOURCES = ["bamboo_post", "bamboo_comment"] as const;
/** `reportKind` of an account report (reportAndBlockUser writes it). */
const ACCOUNT_REPORT_KIND = "profile";
const OPEN_STATUSES = ["pending", "reviewing"] as const;
const CLOSED_STATUSES = ["actioned", "dismissed"];
const STATUSES: readonly ReportStatus[] = ["pending", "reviewing", "actioned", "dismissed"];
const AUDIT_COLLECTION = "moderation_audit_logs";
/** Upper bound of one account's reports read for its counts. */
const SUMMARY_READ_LIMIT = 200;
const HISTORY_LIMIT = 50;
const SANCTION_RANK: Record<SanctionType, number> = { indefinite_suspension: 1, permanent_ban: 2 };
/** First deadline alert: 20 h after the report, i.e. 4 h before the 24 h SLA. */
const FIRST_ALERT_AGE_MS = 20 * HOUR_MS;
const DEADLINE_PAGE_SIZE = 200;
/** Stop paging well before the schedule timeout; the next run continues. */
const DEADLINE_SWEEP_BUDGET_MS = 240 * 1000;
/** Share of one schedule run spent on unfinished content-hide jobs. */
const HIDE_JOB_RESUME_BUDGET_MS = 40 * 1000;
export const MODERATION_DEADLINE_SCHEDULE_OPTIONS = {
  schedule: "every 15 minutes",
  timeZone: "Asia/Seoul",
  // The 60 s default was the only bound of an unpaged scan.
  timeoutSeconds: 300,
  memory: "256MiB",
} as const;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function text(value: unknown, maxLength = 4000): string {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function requestData(request: CallableRequest<unknown>): Record<string, unknown> {
  return record(request.data);
}

function safeUid(value: unknown, field = "userId"): string {
  const uid = text(value, 128);
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) {
    throw new HttpsError("invalid-argument", `${field} is invalid.`);
  }
  return uid;
}

function partition(value: unknown): Partition {
  if (value === "play_review") return "play_review";
  return "production";
}

function scope(value: unknown): Scope {
  if (value === "all" || value === "production" || value === "play_review") return value;
  return "all";
}

/** The Bamboo queue is the default: the pre-RES-03 console sends no queue. */
function requestedQueue(value: unknown): ModerationQueue {
  return value === "account" ? "account" : "bamboo";
}

async function requireOperations(firestore: Firestore, auth: AuthContext): Promise<string> {
  const uid = text(auth?.uid, 128);
  if (!uid) throw new HttpsError("unauthenticated", "로그인이 필요해요.");
  if (auth?.token?.operations !== true) {
    throw new HttpsError("permission-denied", "운영팀 권한이 필요해요.");
  }
  const [admin, account] = await Promise.all([
    firestore.collection("admin").doc(uid).get(),
    firestore.collection("users").doc(uid).get(),
  ]);
  if (!admin.exists || admin.data()?.active !== true) {
    throw new HttpsError("permission-denied", "활성 운영팀 계정을 확인할 수 없어요.");
  }
  // An operator is a promoted app account (provision_operations_account.js).
  // A moderation sanction or withdrawal on that account ends its console
  // access even while the claim and the admin record are still in place.
  const state = classifyAccountState(account.exists ? record(account.data()) : null);
  if (state === "suspended" || state === "banned" || state === "withdrawn") {
    throw accountStateError(state);
  }
  return uid;
}

function isMissingIndex(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 9 || code === "failed-precondition";
}

function isAlreadyExists(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 6 || code === "already-exists";
}

function isQueueSource(value: unknown): boolean {
  return (QUEUE_SOURCES as readonly string[]).includes(text(value, 80));
}

/**
 * The queue a stored report belongs to, or null for a document the console
 * does not handle. Bamboo first: a Bamboo report can never be read as an
 * account report (its `reportedId` is the anonymous author).
 */
export function moderationQueueOf(data: Record<string, unknown>): ModerationQueue | null {
  if (isQueueSource(data.source)) return "bamboo";
  return isAccountReportData(data) ? "account" : null;
}

function timestampMs(value: unknown): number | null {
  if (value instanceof Timestamp) return value.toMillis();
  return null;
}

function reportView(id: string, data: Record<string, unknown>, queue: ModerationQueue) {
  const createdAt = timestampMs(data.createdAt);
  const deadlineAt = timestampMs(data.deadlineAt) ?? (createdAt == null ? null : createdAt + 24 * HOUR_MS);
  const status = text(data.status, 40) as ReportStatus;
  const bamboo = queue === "bamboo";
  return {
    reportId: id,
    queue,
    reporterId: text(data.reporterId, 128),
    reportedId: text(data.reportedId, 128),
    reason: text(data.reason, 500),
    details: text(data.details, 2000) || null,
    source: text(data.source, 80),
    // An account report has no content: these are never read from it.
    contentType: bamboo ? text(data.contentType, 80) || null : null,
    contentId: bamboo ? text(data.contentId, 128) || null : null,
    parentContentId: bamboo ? text(data.parentContentId, 128) || null : null,
    dataPartition: partition(data.dataPartition),
    reviewFixture: data.reviewFixture === true,
    status: STATUSES.includes(status) ? status : "pending",
    createdAt,
    deadlineAt,
    contentSnapshot: bamboo ? record(data.contentSnapshot) : {},
    actionType: text(data.actionType, 40) || null,
    actionReason: text(data.actionReason, MAX_ACTION_REASON_LENGTH) || null,
    actionedAt: timestampMs(data.actionedAt),
    actionedBy: text(data.actionedBy, 128) || null,
    dismissalReason: text(data.dismissalReason, MAX_ACTION_REASON_LENGTH) || null,
    dismissedAt: timestampMs(data.dismissedAt),
    dismissedBy: text(data.dismissedBy, 128) || null,
  };
}

type StatusCounts = Record<ReportStatus, number> & { total: number };
const emptyCounts = (): StatusCounts => ({ pending: 0, reviewing: 0, actioned: 0, dismissed: 0, total: 0 });

/**
 * One account's console summary (RES-24).
 *
 * The counts used to be "every report whose reportedId is this uid": Bamboo
 * and account reports, production and review fixtures, in one number (first
 * 100 documents). They are now kept per partition, per queue and per status,
 * and a row only ever receives the cell of its own partition and queue. The
 * read is bounded and projected (no report text is loaded).
 */
async function accountSummary(firestore: Firestore, uid: string) {
  const [account, reports] = await Promise.all([
    firestore.collection("users").doc(uid).get(),
    firestore.collection("reports").where("reportedId", "==", uid)
      .select("status", "source", "contentType", "contentId", "reportKind", "dataPartition")
      .limit(SUMMARY_READ_LIMIT).get(),
  ]);
  const data = record(account.data());
  const onboarding = record(data.onboarding);
  const cells = new Map<string, StatusCounts>();
  for (const doc of reports.docs) {
    const report = record(doc.data());
    const queue = moderationQueueOf(report);
    const status = text(report.status, 40) as ReportStatus;
    if (!queue) continue;
    const key = `${partition(report.dataPartition)}|${queue}`;
    const cell = cells.get(key) ?? emptyCounts();
    if (STATUSES.includes(status)) cell[status] += 1;
    cell.total += 1;
    cells.set(key, cell);
  }
  return {
    nickname: text(data.nickname, 80) || text(onboarding.nickname, 80) || "이름 미설정",
    status: text(data.status, 80) || "active",
    truncated: reports.size >= SUMMARY_READ_LIMIT,
    cell: (dataPartition: Partition, queue: ModerationQueue) => cells.get(`${dataPartition}|${queue}`) ?? emptyCounts(),
  };
}

type AccountSummary = Awaited<ReturnType<typeof accountSummary>>;

function summaryView(summary: AccountSummary | undefined, dataPartition: Partition, queue: ModerationQueue) {
  if (!summary) return null;
  const counts = summary.cell(dataPartition, queue);
  return {
    nickname: summary.nickname,
    status: summary.status,
    // Same two fields as before, now scoped to the row's partition and queue.
    previousReportCount: counts.total,
    previousActionCount: counts.actioned,
    reportCounts: counts,
    reportCountsTruncated: summary.truncated,
  };
}

/** The moderation sanction an account is under right now, if any. */
function currentSanction(data: Record<string, unknown>): SanctionType | null {
  const state = classifyAccountState(data);
  if (state === "banned") return "permanent_ban";
  if (state === "suspended") return "indefinite_suspension";
  return null;
}

function auditView(id: string, data: Record<string, unknown>) {
  return {
    auditId: id,
    type: text(data.type, 60),
    actorId: text(data.actorId, 128) || null,
    reason: text(data.reason, MAX_ACTION_REASON_LENGTH) || null,
    createdAt: timestampMs(data.createdAt),
    sanctionApplied: typeof data.sanctionApplied === "boolean" ? data.sanctionApplied : null,
  };
}

export function createCommunityModerationCallables(deps: Dependencies) {
  const { firestore, auth } = deps;
  // Resolved per call: the factory itself touches no Firestore handle.
  const reports = () => firestore.collection("reports");
  const audits = () => firestore.collection(AUDIT_COLLECTION);
  const alreadyClosed = () => new HttpsError("failed-precondition", "이미 처리된 신고예요.");
  const isClosed = (status: unknown) => CLOSED_STATUSES.includes(text(status, 40));

  const getCommunityModerationAccess = onCall(withAppCheck(), async (request) => {
    const operatorId = await requireOperations(firestore, request.auth);
    return { allowed: true, operatorId };
  });

  const listCommunityModerationReports = onCall(withAppCheck(), async (request) => {
    await requireOperations(firestore, request.auth);
    const input = requestData(request);
    const requestedScope = scope(input.scope);
    const queue = requestedQueue(input.queue);
    // Include recent legacy reports that predate deadlineAt, while preserving
    // a deadline-first order for the active operations queue.
    // The two unfiltered reads used to be the whole queue: 150 reports of any
    // kind, so one kind could push the open reports of the other out of it.
    // The open reports of the requested queue are read by kind and status
    // (oldest first) in addition to them; the unfiltered reads keep processed
    // history and legacy documents visible exactly as before.
    let open: QueryDocumentSnapshot[] = [];
    try {
      const byKind = queue === "bamboo"
        ? QUEUE_SOURCES.map((source) => reports().where("source", "==", source))
        : [reports().where("reportKind", "==", ACCOUNT_REPORT_KIND)];
      const pages = await Promise.all(byKind.flatMap((query) => OPEN_STATUSES.map((status) =>
        query.where("status", "==", status).orderBy("createdAt", "asc").limit(MAX_REPORTS).get())));
      open = pages.flatMap((snapshot) => snapshot.docs);
    } catch (error) {
      if (!isMissingIndex(error)) throw error;
      // reports(source | reportKind, status, createdAt) is not deployed yet: previous reads only.
      logger.error("communityModeration.list: composite index missing, using the unfiltered queue", { queue, error: String(error) });
    }
    const [byDeadline, recent] = await Promise.all([
      reports().orderBy("deadlineAt", "asc").limit(MAX_REPORTS).get(),
      reports().orderBy("createdAt", "desc").limit(MAX_REPORTS).get(),
    ]);
    const rows = [...new Map([...open, ...byDeadline.docs, ...recent.docs]
      .map((doc) => [doc.id, doc])).values()]
      .map((doc) => ({ id: doc.id, data: record(doc.data()) }))
      .filter((doc) => moderationQueueOf(doc.data) === queue)
      .map((doc) => reportView(doc.id, doc.data, queue))
      .filter((item) => requestedScope === "all" || item.dataPartition === requestedScope)
      .sort((a, b) => (a.deadlineAt ?? Number.MAX_SAFE_INTEGER) - (b.deadlineAt ?? Number.MAX_SAFE_INTEGER));
    const accountIds = [...new Set(rows.map((item) => item.reportedId).filter(Boolean))];
    const summaries = new Map(await Promise.all(accountIds.map(async (uid) => [uid, await accountSummary(firestore, uid)] as const)));
    return {
      serverNow: Date.now(),
      queue,
      reports: rows.map((item) => ({ ...item, account: summaryView(summaries.get(item.reportedId), item.dataPartition, queue) })),
    };
  });

  // RES-03 / RES-12: one report with its handling history. The history is the
  // server-only audit trail: who started the review, who decided, who lifted.
  const getCommunityModerationReport = onCall(withAppCheck(), async (request) => {
    await requireOperations(firestore, request.auth);
    const reportId = safeUid(requestData(request).reportId, "reportId");
    const snapshot = await reports().doc(reportId).get();
    const data = record(snapshot.data());
    const queue = snapshot.exists ? moderationQueueOf(data) : null;
    if (!queue) throw new HttpsError("not-found", "신고를 찾을 수 없어요.");
    const item = reportView(reportId, data, queue);
    const [summary, byReport, byAccount] = await Promise.all([
      item.reportedId ? accountSummary(firestore, item.reportedId) : undefined,
      audits().where("reportId", "==", reportId).limit(HISTORY_LIMIT).get(),
      item.reportedId ? audits().where("userId", "==", item.reportedId).limit(HISTORY_LIMIT).get() : null,
    ]);
    // A lift belongs to this report's history only when it lifted a sanction
    // this report applied; the account's other history is not mixed in.
    const sanctionIds = new Set(byReport.docs.map((doc) => doc.id));
    const lifts = (byAccount?.docs ?? []).filter((doc) => sanctionIds.has(text(doc.get("sanctionId"), 128)));
    const history = [...byReport.docs, ...lifts]
      .map((doc) => auditView(doc.id, record(doc.data())))
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
    return {
      serverNow: Date.now(),
      report: { ...item, account: summaryView(summary, item.dataPartition, queue) },
      history,
    };
  });

  const setCommunityReportReviewing = onCall(withAppCheck(), async (request) => {
    const operatorId = await requireOperations(firestore, request.auth);
    const reportId = safeUid(requestData(request).reportId, "reportId");
    const ref = reports().doc(reportId);
    // Read and write in one transaction: a decision committed in between must
    // not be overwritten back to "reviewing".
    await firestore.runTransaction(async (transaction) => {
      const report = await transaction.get(ref);
      const queue = report.exists ? moderationQueueOf(record(report.data())) : null;
      if (!queue) throw new HttpsError("not-found", "신고를 찾을 수 없어요.");
      if (isClosed(report.get("status"))) throw alreadyClosed();
      transaction.set(ref, { status: "reviewing", reviewingBy: operatorId, reviewingAt: FieldValue.serverTimestamp() }, { merge: true });
      transaction.set(audits().doc(), {
        type: "report_reviewing", reportId, reportKind: queue, dataPartition: partition(report.get("dataPartition")),
        actorId: operatorId, createdAt: FieldValue.serverTimestamp(),
      });
    });
    return { ok: true };
  });

  const decideCommunityReport = onCall(withAppCheck(), async (request) => {
    const operatorId = await requireOperations(firestore, request.auth);
    const input = requestData(request);
    const reportId = safeUid(input.reportId, "reportId");
    const decision = text(input.decision, 40);
    const reason = text(input.reason, MAX_ACTION_REASON_LENGTH);
    if (!reason) throw new HttpsError("invalid-argument", "처리 사유를 입력해주세요.");
    if (!["dismiss", "suspend", "ban"].includes(decision)) {
      throw new HttpsError("invalid-argument", "decision is invalid.");
    }
    const reportRef = reports().doc(reportId);
    const reportSnap = await reportRef.get();
    if (!reportSnap.exists) throw new HttpsError("not-found", "신고를 찾을 수 없어요.");
    const report = record(reportSnap.data());
    const queue = moderationQueueOf(report);
    if (!queue) {
      throw new HttpsError("failed-precondition", "운영 콘솔에서 처리하는 신고가 아니에요.");
    }
    const actionType: SanctionType = decision === "ban" ? "permanent_ban" : "indefinite_suspension";
    // The sign-in block (Auth disable + token revocation) runs after the
    // sanction is stored and cannot share its transaction. When it failed, the
    // report was already "actioned" and refused every retry, leaving the
    // account sanctioned in Firestore but enabled in Auth. The same decision
    // on such a report now only repeats the unfinished steps.
    const enforceSignInBlock = async (uid: string) => {
      try {
        await auth.updateUser(uid, { disabled: true });
        await auth.revokeRefreshTokens(uid);
      } catch (error) {
        logger.error("communityModeration.decide: sign-in block failed after the sanction was stored", {
          reportId, decision, error: String(error),
        });
        throw new HttpsError("unavailable", "제재는 기록됐지만 로그인 차단을 완료하지 못했어요. 같은 처리를 다시 시도해주세요.");
      }
      await reportRef.set({ authEnforcedAt: FieldValue.serverTimestamp() }, { merge: true });
    };
    if (isClosed(report.status)) {
      const sanctionedId = text(report.reportedId, 128);
      const decided = text(report.decisionActionType, 40) || text(report.actionType, 40);
      if (decision === "dismiss" || text(report.status, 40) !== "actioned" || decided !== actionType || !sanctionedId) {
        throw alreadyClosed();
      }
      const hideJobId = text(report.hideJobId, 160);
      const hideJob = hideJobId ? await firestore.collection(CONTENT_HIDE_JOB_COLLECTION).doc(hideJobId).get() : null;
      const authPending = !(report.authEnforcedAt instanceof Timestamp);
      const hidePending = hideJob?.exists === true && hideJob.get("status") !== "done";
      if (!authPending && !hidePending) throw alreadyClosed();
      // Only while the account still carries this sanction (not restored since).
      const sanctioned = record((await firestore.collection("users").doc(safeUid(sanctionedId, "reportedId")).get()).data());
      const state = classifyAccountState(sanctioned);
      if (text(sanctioned.moderationActionType, 40) !== text(report.actionType, 40) || (state !== "suspended" && state !== "banned")) {
        throw alreadyClosed();
      }
      if (authPending) await enforceSignInBlock(sanctionedId);
      const resumed = hidePending ? await runCommunityContentHideJobSafely(firestore, hideJobId) : null;
      return {
        ok: true, decision,
        ...(authPending ? { signInBlockRetried: true } : {}),
        ...(resumed ? {
          contentHideResumed: true, hiddenPosts: resumed.hiddenPosts, hiddenComments: resumed.hiddenComments,
          contentHideComplete: resumed.complete,
        } : {}),
      };
    }
    const dataPartition = partition(report.dataPartition);
    if (decision === "dismiss") {
      // A dismissal never touches the reported account, so it needs none: a
      // report on content without a proven owner (P0-3, reportedId null) or on
      // an account that has since been deleted can still be closed. The
      // decision is written only if the report is still open at commit time
      // (two operators, or a decision racing the reviewing transition).
      await firestore.runTransaction(async (transaction) => {
        const current = await transaction.get(reportRef);
        if (!current.exists || isClosed(current.get("status"))) throw alreadyClosed();
        transaction.set(reportRef, {
          status: "dismissed", dismissalReason: reason, dismissedBy: operatorId,
          dismissedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
        transaction.set(audits().doc(), {
          type: "report_dismissed", reportId, reportKind: queue, reportedId: text(report.reportedId, 128) || null,
          dataPartition, reason, actorId: operatorId, createdAt: FieldValue.serverTimestamp(),
        });
      });
      return { ok: true, decision };
    }
    // An account action needs a resolved account of the report's partition.
    const reportedId = safeUid(report.reportedId, "reportedId");
    const accountRef = firestore.collection("users").doc(reportedId);
    // The sanction's audit record is its provenance (restore checks it); the
    // content-hide job is named after it.
    const sanctionRef = audits().doc();
    const hideJobRef = firestore.collection(CONTENT_HIDE_JOB_COLLECTION).doc(contentHideJobId(sanctionRef.id));
    const applied = await firestore.runTransaction(async (transaction) => {
      // One read RPC for both documents (AUD-17).
      const [current, account] = await transaction.getAll(reportRef, accountRef);
      if (!current.exists || isClosed(current.get("status"))) throw alreadyClosed();
      if (!account.exists) throw new HttpsError("not-found", "피신고 계정을 찾을 수 없어요.");
      const accountData = record(account.data());
      if (partition(accountData.dataPartition) !== dataPartition) {
        throw new HttpsError("failed-precondition", "신고와 계정의 데이터 풀이 일치하지 않아요.");
      }
      // The deletion lock owns `status` from here on (P1-5): a sanction would
      // overwrite "deleting" and strand the deletion pipeline.
      if (classifyAccountState(accountData) === "withdrawn") {
        throw new HttpsError("failed-precondition", "탈퇴 처리 중인 계정에는 제재를 적용할 수 없어요.");
      }
      // No double sanction: an account already under the same or a stronger
      // sanction keeps it untouched (first reason, first time, first job); the
      // report is closed as actioned against that sanction.
      const existing = currentSanction(accountData);
      const apply = !existing || SANCTION_RANK[actionType] > SANCTION_RANK[existing];
      if (apply) {
        transaction.set(accountRef, {
          status: decision === "ban" ? "banned" : "suspended",
          loginDisabled: true, isActive: false,
          moderationActionType: actionType, moderationActionReason: reason,
          moderationActionedAt: FieldValue.serverTimestamp(),
          moderationSanctionId: sanctionRef.id,
          // RES-12: the owner can read this document; the operator is on the audit record.
          moderationActionedBy: FieldValue.delete(),
          moderationRestoredBy: FieldValue.delete(),
          updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
        transaction.create(hideJobRef, newContentHideJob({
          userId: reportedId, dataPartition, reportId, sanctionId: sanctionRef.id,
        }));
      }
      transaction.set(reportRef, {
        status: "actioned", actionType: apply ? actionType : existing, decisionActionType: actionType,
        actionReason: reason, actionedBy: operatorId, actionedAt: FieldValue.serverTimestamp(),
        sanctionApplied: apply,
        sanctionId: apply ? sanctionRef.id : text(accountData.moderationSanctionId, 128) || null,
        ...(apply ? { hideJobId: hideJobRef.id } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      transaction.set(sanctionRef, {
        type: apply ? actionType : "report_actioned", reportId, reportKind: queue, reportedId, dataPartition,
        reason, actorId: operatorId, sanctionApplied: apply,
        ...(apply ? { hideJobId: hideJobRef.id } : { existingSanction: existing }),
        createdAt: FieldValue.serverTimestamp(),
      });
      return apply;
    });
    // Neither step can share the transaction. Both are attempted; the hide job
    // keeps its checkpoint and the sign-in block can be repeated.
    let signInError: unknown = null;
    try {
      await enforceSignInBlock(reportedId);
    } catch (error) {
      signInError = error;
    }
    const hidden = applied ? await runCommunityContentHideJobSafely(firestore, hideJobRef.id) : null;
    if (signInError) throw signInError;
    return {
      ok: true, decision,
      ...(hidden
        ? { hiddenPosts: hidden.hiddenPosts, hiddenComments: hidden.hiddenComments, contentHideComplete: hidden.complete }
        : { alreadySanctioned: true }),
    };
  });

  // Legacy sanctions (before `moderationSanctionId`): the newest suspension
  // record of this account. Queried outside the transaction, re-read inside.
  const legacySanctionRef = async (userId: string): Promise<DocumentReference | null> => {
    const found = await audits().where("reportedId", "==", userId).limit(HISTORY_LIMIT).get();
    const newest = found.docs
      .filter((doc) => doc.get("type") === "indefinite_suspension")
      .sort((a, b) => (timestampMs(b.get("createdAt")) ?? 0) - (timestampMs(a.get("createdAt")) ?? 0))[0];
    return newest?.ref ?? null;
  };

  const restoreCommunityAccount = onCall(withAppCheck({ secrets: [SANCTION_IDENTITY_HMAC_KEY] }), async (request) => {
    const operatorId = await requireOperations(firestore, request.auth);
    const input = requestData(request);
    const userId = safeUid(input.userId);
    const reason = text(input.reason, MAX_ACTION_REASON_LENGTH);
    if (!reason) throw new HttpsError("invalid-argument", "해제 사유를 입력해주세요.");
    const userRef = firestore.collection("users").doc(userId);
    // Steps that cannot share the transaction: Auth is re-enabled and the
    // sanction-identity registry entry of this mailbox (written when a
    // sanctioned account started deleting itself) is lifted. They are marked
    // pending by the transaction and can be repeated until they succeed.
    const finishRestore = async () => {
      try {
        await auth.updateUser(userId, { disabled: false });
        await liftSanctionIdentityForUser(firestore, userId);
      } catch (error) {
        logger.error("communityModeration.restore: follow-up step failed after the suspension was lifted", {
          error: String(error),
        });
        throw new HttpsError("unavailable", "정지는 해제됐지만 로그인 복구 또는 재가입 제한 해제를 완료하지 못했어요. 같은 처리를 다시 시도해주세요.");
      }
      await userRef.update({ moderationRestorePending: FieldValue.delete() });
    };
    const before = await userRef.get();
    if (!before.exists) throw new HttpsError("not-found", "계정을 찾을 수 없어요.");
    const beforeData = record(before.data());
    if (classifyAccountState(beforeData) === "active" && beforeData.moderationRestorePending === true) {
      await finishRestore();
      return { ok: true, restoreStepsRetried: true };
    }
    const storedSanctionId = text(beforeData.moderationSanctionId, 128);
    const sanctionRef = /^[A-Za-z0-9_-]{1,128}$/.test(storedSanctionId)
      ? audits().doc(storedSanctionId)
      : await legacySanctionRef(userId);
    const notModerationSanction = () =>
      new HttpsError("failed-precondition", "운영 제재로 정지된 계정이 아니에요.");
    // The state check, the provenance check, the account update and the audit
    // record commit together (RES-24): only a suspension that a moderation
    // decision applied is lifted, and only once.
    await firestore.runTransaction(async (transaction) => {
      const [user, sanction] = await transaction.getAll(userRef, ...(sanctionRef ? [sanctionRef] : []));
      if (!user.exists) throw new HttpsError("not-found", "계정을 찾을 수 없어요.");
      const data = record(user.data());
      const state = classifyAccountState(data);
      if (state === "banned") {
        throw new HttpsError("failed-precondition", "영구 정지는 별도 운영 절차로 검토해주세요.");
      }
      // A withdrawn / deleted account is not a suspension: lifting it would
      // bring a deleted account back (P1-5).
      if (state === "withdrawn") {
        throw new HttpsError("failed-precondition", "탈퇴한 계정은 정지 해제 대상이 아니에요.");
      }
      // Already restored (a second restore), or never sanctioned.
      if (state === "active") {
        throw new HttpsError("failed-precondition", "정지 상태가 아닌 계정이에요.");
      }
      // "inactive" (review fixture, legacy flag, another system) is not ours to lift.
      if (
        state !== "suspended" || text(data.status, 40).toLowerCase() !== "suspended" ||
        text(data.moderationActionType, 40) !== "indefinite_suspension"
      ) {
        throw notModerationSanction();
      }
      // Provenance: the audit record of the decision that suspended THIS
      // account, and no lift after it.
      const currentSanctionId = text(data.moderationSanctionId, 128);
      const actionedAt = timestampMs(data.moderationActionedAt);
      const restoredAt = timestampMs(data.moderationRestoredAt);
      if (
        !sanction?.exists || sanction.get("type") !== "indefinite_suspension" ||
        sanction.get("reportedId") !== userId ||
        (currentSanctionId !== "" && currentSanctionId !== sanction.id) ||
        (restoredAt != null && (actionedAt == null || restoredAt >= actionedAt))
      ) {
        throw notModerationSanction();
      }
      // Another restriction would survive the lift (legacy flags, status
      // alias): the account must not be reported as restored.
      if (classifyAccountState({ ...data, status: "active", loginDisabled: false, isActive: true }) !== "active") {
        throw new HttpsError("failed-precondition", "다른 제재가 남아 있는 계정이에요.");
      }
      const liftRef = audits().doc();
      transaction.set(userRef, {
        status: "active", loginDisabled: false, isActive: true,
        moderationRestoredAt: FieldValue.serverTimestamp(),
        moderationRestoreReason: reason, moderationRestoreId: liftRef.id,
        moderationRestorePending: true,
        moderationSanctionId: FieldValue.delete(),
        // RES-12: no operator uid on the owner-readable document.
        moderationActionedBy: FieldValue.delete(),
        moderationRestoredBy: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      transaction.set(liftRef, {
        type: "suspension_lifted", userId, reason, actorId: operatorId,
        dataPartition: partition(data.dataPartition), sanctionId: sanction.id,
        createdAt: FieldValue.serverTimestamp(),
      });
    });
    await finishRestore();
    return { ok: true };
  });

  // Appeal after deletion (RES-02 / RES-24). A deleted account cannot be
  // restored; what remains of its sanction is the registry entry that keeps
  // its mailbox from registering again. Lifting it lets the mailbox register
  // as a brand-new account. The audit record is written BEFORE the lift (no
  // lift without a record) and never carries the address or a free text that
  // could contain it: operator, time, kind and outcome only.
  const liftDeletedAccountSanction = onCall(withAppCheck({ secrets: [SANCTION_IDENTITY_HMAC_KEY] }), async (request) => {
    const operatorId = await requireOperations(firestore, request.auth);
    const input = requestData(request);
    const mailbox = normalizeSanctionIdentityMailbox(input.email);
    if (!mailbox) throw new HttpsError("invalid-argument", "연세 메일 주소를 확인해주세요.");
    const includePermanentBan = input.includePermanentBan === true;
    const dataPartition = partition(input.dataPartition);
    const auditRef = audits().doc();
    await auditRef.create({
      type: "sanction_identity_lift",
      kind: includePermanentBan ? "suspension_or_permanent_ban" : "suspension",
      outcome: "started", actorId: operatorId, dataPartition,
      createdAt: FieldValue.serverTimestamp(),
    });
    let outcome = "failed";
    let lifted = 0;
    let skippedPermanentBan = 0;
    try {
      ({ lifted, skippedPermanentBan } = await liftSanctionIdentityForMailbox(firestore, mailbox, {
        includePermanentBan, partition: dataPartition,
      }));
      outcome = lifted > 0 ? "lifted" : skippedPermanentBan > 0 ? "permanent_ban_not_lifted" : "nothing_to_lift";
    } finally {
      await auditRef.update({ outcome, lifted, skippedPermanentBan, completedAt: FieldValue.serverTimestamp() });
    }
    return { ok: true, outcome, lifted, skippedPermanentBan };
  });

  return {
    getCommunityModerationAccess, listCommunityModerationReports, getCommunityModerationReport,
    setCommunityReportReviewing, decideCommunityReport, restoreCommunityAccount, liftDeletedAccountSanction,
  };
}

// The deadline stored on an alert. A legacy report has no `deadlineAt`; its
// deadline is derived (createdAt + 24 h) a few lines below, but the alert used
// to copy the raw field. Firestore refuses `undefined`, so one such pending
// report threw inside the batch and every alert of that run was lost, again
// on each 15-minute run while the report stayed overdue.
export function moderationAlertDeadline(storedDeadlineAt: unknown, deadlineMs: number): Timestamp {
  return storedDeadlineAt instanceof Timestamp ? storedDeadlineAt : Timestamp.fromMillis(deadlineMs);
}

export type ModerationAlertLevel = "overdue" | "23h" | "20h" | "new";

/**
 * Alert level of an open report (the 2026-09-17 rule, unchanged): overdue at
 * the deadline, otherwise by age. `createdAt` is absent only on malformed
 * documents; their age is then taken from the deadline (24 h SLA).
 */
export function moderationAlertLevel(
  nowMs: number,
  createdAtMs: number | null,
  deadlineMs: number | null,
): ModerationAlertLevel | null {
  if (deadlineMs == null) return null;
  if (nowMs >= deadlineMs) return "overdue";
  const ageMs = nowMs - (createdAtMs ?? deadlineMs - 24 * HOUR_MS);
  if (ageMs >= 23 * HOUR_MS) return "23h";
  if (ageMs >= FIRST_ALERT_AGE_MS) return "20h";
  return ageMs <= 15 * 60 * 1000 ? "new" : null;
}

export type ModerationOverdueBucket = {
  /** `h00` … `h23`, then `d1`, `d2`, … */
  key: string;
  /** The bucket is [startMs, endMs). */
  startMs: number;
  endMs: number;
};

/**
 * RES-11 — the overdue reminder cadence (owner decision 2026-11): one alert
 * per hour for the first 24 hours after the deadline, then one per 24 hours.
 *
 * With h = whole hours since the deadline (floor, h ≥ 0):
 *   h < 24   hourly bucket `h<h>`  = [deadline + h h, deadline + (h + 1) h)
 *   h ≥ 24   daily bucket  `d<n>`, n = floor(h / 24)
 *                                  = [deadline + 24n h, deadline + 24(n + 1) h)
 * The buckets partition the time after the deadline: `h23` ends exactly where
 * `d1` begins (deadline + 24 h), so that instant belongs to `d1` alone and
 * nothing fires twice at a boundary. `d1` is the alert of hours 24 – 48; a
 * report that stays open for exactly N whole days past its deadline (N ≥ 1)
 * has had at most 24 + N overdue alerts (34 after 10 days, instead of 240).
 * The bucket is anchored on the report's deadline, not on the wall clock.
 */
export function moderationOverdueBucket(nowMs: number, deadlineMs: number): ModerationOverdueBucket {
  const hours = Math.max(0, Math.floor((nowMs - deadlineMs) / HOUR_MS));
  if (hours < 24) {
    const startMs = deadlineMs + hours * HOUR_MS;
    return { key: `h${String(hours).padStart(2, "0")}`, startMs, endMs: startMs + HOUR_MS };
  }
  const days = Math.floor(hours / 24);
  const startMs = deadlineMs + days * 24 * HOUR_MS;
  return { key: `d${days}`, startMs, endMs: startMs + 24 * HOUR_MS };
}

/**
 * Alert document id: one alert per report and level (`_20h_once`,
 * `_23h_once`, unchanged); an overdue report gets one per cadence bucket
 * (`_overdue_h07`, `_overdue_d3`). Deterministic in (report id, bucket), so a
 * repeated or overlapping run addresses the same document.
 */
export function moderationAlertId(
  reportId: string,
  level: ModerationAlertLevel,
  nowMs: number,
  deadlineMs: number,
): string {
  return `${reportId}_${level}_${level === "overdue" ? moderationOverdueBucket(nowMs, deadlineMs).key : "once"}`;
}

/**
 * Ids the pre-RES-11 sweep used for an overdue report: one per CLOCK hour
 * (`<reportId>_overdue_<floor(epochMs / 1 h)>`). The ones that can have been
 * written inside the given bucket up to `nowMs` (at most 2 for an hourly
 * bucket, 25 for a daily one). An alert found under one of them with a
 * creation time inside the bucket IS this bucket's alert: the first run after
 * the deploy must not add a second one next to it.
 */
export function legacyOverdueAlertIds(reportId: string, bucket: ModerationOverdueBucket, nowMs: number): string[] {
  const ids: string[] = [];
  for (let hour = Math.floor(bucket.startMs / HOUR_MS); hour <= Math.floor(nowMs / HOUR_MS); hour++) {
    ids.push(`${reportId}_overdue_${hour}`);
  }
  return ids;
}

export type ModerationDeadlineSweepStats = {
  /** Report documents read. */
  scanned: number;
  /** Reports that are due for an alert at `now`. */
  due: number;
  /** Alert documents created by this run. */
  created: number;
  /** Alerts that already existed and were left untouched. */
  existing: number;
  /** Of `existing`: found under a pre-RES-11 clock-hour id of the same bucket. */
  legacyCovered: number;
  pages: number;
  /** True when a composite index was missing and the status-only scan ran. */
  usedFallback: boolean;
  /** True when the time budget ended the run before the last page. */
  truncated: boolean;
};

/**
 * One deadline sweep (AUD-14, RES-11).
 *
 * The previous run read the newest 150 reports of any kind, so an open Bamboo
 * report older than the 150 newest documents never got its deadline alert, and
 * it rewrote every alert it touched (`unread: true`, `createdAt`) every
 * 15 minutes. Now:
 *  - only open reports of the two console queues old enough for the first
 *    deadline alert are read, by kind and status, oldest first, page after
 *    page until none is left. Every writer sets `deadlineAt = createdAt +
 *    24 h`, so the age bound is the "20 h" alert of that deadline; a legacy
 *    report without `deadlineAt` is covered by the same query. Account
 *    reports (RES-03) are part of the sweep since the console can close them.
 *  - an alert is created only when it does not exist yet (`create`, never
 *    `set`): the admin app's read state is never touched and two overlapping
 *    runs cannot produce two alerts or reset one.
 *  - an overdue report is reminded once per cadence bucket
 *    (moderationOverdueBucket), not once per clock hour without end.
 * The "new" alert is written by reportBambooContent in the report's own
 * transaction; a report that young is not read here.
 */
export async function runCommunityModerationDeadlineSweep(
  firestore: Firestore,
  options: { nowMs?: number; pageSize?: number; budgetMs?: number } = {},
): Promise<ModerationDeadlineSweepStats> {
  const nowMs = options.nowMs ?? Date.now();
  const pageSize = options.pageSize ?? DEADLINE_PAGE_SIZE;
  const budgetMs = options.budgetMs ?? DEADLINE_SWEEP_BUDGET_MS;
  const startedAt = Date.now();
  const reports = firestore.collection("reports");
  const alerts = firestore.collection("moderation_alerts");
  const cutoff = Timestamp.fromMillis(nowMs - FIRST_ALERT_AGE_MS);
  const stats: ModerationDeadlineSweepStats = {
    scanned: 0, due: 0, created: 0, existing: 0, legacyCovered: 0, pages: 0, usedFallback: false, truncated: false,
  };

  const alertPage = async (docs: QueryDocumentSnapshot[]) => {
    stats.pages += 1;
    stats.scanned += docs.length;
    const wanted = new Map<string, Record<string, unknown>>();
    const overdue = new Map<string, { reportId: string; bucket: ModerationOverdueBucket }>();
    for (const doc of docs) {
      const data = record(doc.data());
      const queue = moderationQueueOf(data);
      if (!queue) continue;
      if (!(OPEN_STATUSES as readonly string[]).includes(text(data.status, 40))) continue;
      const createdAt = timestampMs(data.createdAt);
      const deadline = timestampMs(data.deadlineAt) ?? (createdAt == null ? null : createdAt + 24 * HOUR_MS);
      const level = moderationAlertLevel(nowMs, createdAt, deadline);
      if (level == null || level === "new" || deadline == null) continue;
      const id = moderationAlertId(doc.id, level, nowMs, deadline);
      const bucket = level === "overdue" ? moderationOverdueBucket(nowMs, deadline) : null;
      if (bucket) overdue.set(id, { reportId: doc.id, bucket });
      wanted.set(id, {
        reportId: doc.id, level, queue, dataPartition: partition(data.dataPartition),
        deadlineAt: moderationAlertDeadline(data.deadlineAt, deadline),
        ...(bucket ? { overdueBucket: bucket.key } : {}),
        createdAt: FieldValue.serverTimestamp(), unread: true,
      });
    }
    stats.due += wanted.size;
    if (wanted.size === 0) return;
    const present = await firestore.getAll(...[...wanted.keys()].map((id) => alerts.doc(id)));
    let missing = present.filter((snapshot) => !snapshot.exists).map((snapshot) => snapshot.id);
    stats.existing += wanted.size - missing.length;
    // Transition from the clock-hour ids: a bucket that already holds an alert
    // of the previous scheme is not alerted again. Looked up only for a bucket
    // whose new document does not exist yet, i.e. once per report and bucket.
    const legacy = missing.flatMap((id) => {
      const entry = overdue.get(id);
      return entry ? legacyOverdueAlertIds(entry.reportId, entry.bucket, nowMs).map((legacyId) => ({ id, legacyId, startMs: entry.bucket.startMs })) : [];
    });
    const covered = new Set<string>();
    for (let index = 0; index < legacy.length; index += 300) {
      const slice = legacy.slice(index, index + 300);
      const found = await firestore.getAll(...slice.map((entry) => alerts.doc(entry.legacyId)));
      found.forEach((snapshot, position) => {
        if (!snapshot.exists) return;
        const writtenAt = timestampMs(snapshot.get("createdAt"));
        if (writtenAt == null || writtenAt >= slice[position].startMs) covered.add(slice[position].id);
      });
    }
    if (covered.size > 0) {
      missing = missing.filter((id) => !covered.has(id));
      stats.existing += covered.size;
      stats.legacyCovered += covered.size;
    }
    if (missing.length === 0) return;
    const batch = firestore.batch();
    for (const id of missing) batch.create(alerts.doc(id), wanted.get(id) as Record<string, unknown>);
    try {
      await batch.commit();
      stats.created += missing.length;
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      // An overlapping run created some of them first: keep its documents.
      for (const id of missing) {
        try {
          await alerts.doc(id).create(wanted.get(id) as Record<string, unknown>);
          stats.created += 1;
        } catch (inner) {
          if (!isAlreadyExists(inner)) throw inner;
          stats.existing += 1;
        }
      }
    }
  };

  const outOfTime = () => {
    if (Date.now() - startedAt < budgetMs) return false;
    stats.truncated = true;
    return true;
  };

  // Primary: reports(source ASC, status ASC, createdAt ASC) for Bamboo and
  // reports(reportKind ASC, status ASC, createdAt ASC) for account reports.
  const sweepIndexed = async () => {
    const byKind = [
      ...QUEUE_SOURCES.map((source) => reports.where("source", "==", source)),
      reports.where("reportKind", "==", ACCOUNT_REPORT_KIND),
    ];
    for (const kind of byKind) {
      for (const status of OPEN_STATUSES) {
        let cursor: QueryDocumentSnapshot | null = null;
        for (;;) {
          if (outOfTime()) return;
          let query = kind.where("status", "==", status)
            .where("createdAt", "<=", cutoff).orderBy("createdAt", "asc").limit(pageSize);
          if (cursor) query = query.startAfter(cursor);
          const page = await query.get();
          if (page.empty) break;
          await alertPage(page.docs);
          cursor = page.docs[page.docs.length - 1];
          if (page.size < pageSize) break;
        }
      }
    }
  };

  // Fallback while an index is not deployed: every open report by status
  // (single-field index), filtered in memory. More reads, same alerts.
  const sweepByStatus = async () => {
    for (const status of OPEN_STATUSES) {
      let cursor: string | null = null;
      for (;;) {
        if (outOfTime()) return;
        let query = reports.where("status", "==", status).orderBy(FieldPath.documentId()).limit(pageSize);
        if (cursor) query = query.startAfter(cursor);
        const page = await query.get();
        if (page.empty) break;
        await alertPage(page.docs);
        cursor = page.docs[page.docs.length - 1].id;
        if (page.size < pageSize) break;
      }
    }
  };

  try {
    await sweepIndexed();
  } catch (error) {
    if (!isMissingIndex(error)) throw error;
    logger.error("communityModeration.deadlines: composite index on reports(source | reportKind, status, createdAt) missing, scanning by status", {
      error: String(error),
    });
    stats.usedFallback = true;
    await sweepByStatus();
  }
  return stats;
}

// The schedule persists queue alerts for the admin app and continues
// unfinished content-hide jobs. It never makes an automated moderation
// decision: reports remain human-reviewed.
export function createCommunityModerationDeadlineSchedule(firestore: Firestore) {
  return onSchedule(MODERATION_DEADLINE_SCHEDULE_OPTIONS, async () => {
    try {
      const jobs = await resumeCommunityContentHideJobs(firestore, { budgetMs: HIDE_JOB_RESUME_BUDGET_MS });
      if (jobs.unfinished > 0) logger.info("communityModeration.hide: unfinished jobs continued", jobs);
    } catch (error) {
      // Never let the hide jobs cost the deadline alerts of this run.
      logger.error("communityModeration.hide: resume failed", { error: String(error) });
    }
    const stats = await runCommunityModerationDeadlineSweep(firestore);
    if (stats.truncated) {
      logger.error("communityModeration.deadlines: time budget reached before the last page", stats);
    } else {
      logger.info("communityModeration.deadlines: sweep finished", stats);
    }
  });
}
