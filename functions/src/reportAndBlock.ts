/**
 * reportAndBlockUser — account reports with mutual blocks.
 *
 * NEW-20 source authority (2026-11-11). The live revision
 * reportandblockuser-00009-dak (deployed 2026-09-21) was built from a tree
 * that exists in no git ref. Compared symbol by symbol against this file:
 *   preserved from live  server-derived 24 h `deadlineAt`, `reportKind`,
 *                        review fixtures in the same `pending` queue,
 *                        the suspended-account gate in resolveAuthedAppUser
 *   rejected from live   Bamboo post/comment reports through this callable
 *                        (client-supplied author uid checked against the
 *                        post = authorship oracle, `contentSnapshot.authorId`,
 *                        a real-name mutual block revealing the reporter) —
 *                        P0-3 moved those to reportBambooContent; the
 *                        "moderation fixture" second review login
 *   added here           content references refused before any read (no
 *                        account-existence oracle), bounded `source`, one
 *                        open report per reporter→reported pair, report and
 *                        both blocks in one transaction
 *
 * REPORT-DEDUP (2026-11-21). "One open report per pair" held only for the
 * first report: once the deterministic report was closed, every later call
 * created a fresh random-id report without looking at the previous one, so
 * several open reports of one pair could pile up. The deterministic report is
 * now also the pair's tracker: it carries `pairLatestReportId`, read and
 * written in the same transaction as the report and the blocks.
 * Drift from now on: the guarded deploy compares the live archive with the
 * reviewed tree before any redeploy (docs/audits/…/06-p1-13-new-20.md).
 *
 * 2026-12 (MOD M2 / M3)
 *   M3  FND-MOD2-4: the operator "new report" alert is created in the SAME
 *       transaction as a new account report (`moderation_alerts/
 *       {reportId}_new_once`): never for a retry or a repeated report of an
 *       open case (they create no report), never without its report, never
 *       twice. It carries the report id, the queue, the partition and the
 *       deadline — nothing about the reporter. An alert that already exists
 *       is left alone (read state).
 *   M2  A report filed AFTER the target withdrew. The reported uid has no
 *       users document any more. Such a report is STORED only when both hold:
 *         (a) the withdrawn account left a safety identity that still names
 *             this uid (30 days after an ordinary withdrawal; longer while a
 *             sanction, an open case or a legal hold keeps it), in the
 *             reporter's partition, and
 *         (b) the server finds, in what the deletion retained, a document
 *             that proves a prior interaction of exactly this pair: their 1:1
 *             chat room, their match, a blind-meeting "met" record, or an
 *             earlier account report between the two (either direction).
 *       That is the line: once the identity is destroyed there is nothing a
 *       case could be bound to, and without (b) nothing shows the reporter
 *       ever dealt with that account — the report is then not stored.
 *       No oracle: for a uid without a users document the callable answers
 *       the SAME success for "never existed", "withdrawn, not accepted" and
 *       "withdrawn, accepted" — the report id is the pair's deterministic id
 *       (computable by the caller), no `duplicate` flag, no block documents
 *       (the reporter can read the own block list, so a block written only
 *       on acceptance would be the oracle). The stored report is linked to
 *       the identity (linkOpenCaseToIdentity), so it follows a
 *       re-registration; the deleted profile is never restored.
 */
import { createHash, randomInt } from "node:crypto";

import {
  FieldValue,
  Timestamp,
  type Firestore,
} from "firebase-admin/firestore";
import {
  HttpsError,
  onCall,
  type CallableOptions,
  type CallableRequest,
} from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";

import { buildDeterministicMatchId, buildDirectRoomId } from "./matchIdentity";
import { linkOpenCaseToIdentity, listIdentityCaseHistory } from "./safety/store";

export const REPORT_AND_BLOCK_USER_CALLABLE_OPTIONS: CallableOptions = {
  timeoutSeconds: 30,
  memory: "256MiB",
  invoker: "public",
  enforceAppCheck: true,
};

export const MAX_REPORT_REASON_LENGTH = 500;
export const MAX_REPORT_DETAILS_LENGTH = 2000;
/** Operations review SLA (communityModeration deadline alerts use the same 24 h). */
export const REPORT_REVIEW_DEADLINE_MS = 24 * 60 * 60 * 1000;
/** Screen tokens the app sends (profile, chat, profile_specific_detail_screen, …). */
const REPORT_SOURCE = /^[a-z][a-z0-9_]{0,63}$/;
const OPEN_REPORT_STATUSES = new Set(["pending", "reviewing"]);
/**
 * Upper bound on legacy open reports of one pair re-read inside the report
 * transaction. More than one is already an anomaly; the first still-open one
 * decides.
 */
const MAX_LEGACY_OPEN_REPORT_CANDIDATES = 10;

/**
 * Field on the pair's deterministic report that names the newest later report
 * of the same pair (set when a report is filed after the first one was closed).
 */
export const PAIR_LATEST_REPORT_FIELD = "pairLatestReportId";

/**
 * FND-MOD-6 — a report against a uid without an account document answers no
 * sooner than this (plus 0..jitter ms), whatever was found and stored.
 */
export const REPORT_AFTER_WITHDRAWAL_RESPONSE_FLOOR_MS = 1200;
export const REPORT_AFTER_WITHDRAWAL_RESPONSE_JITTER_MS = 400;

/**
 * Deterministic id of the first account report of one reporter → reported
 * pair. That document is also the pair's open-report tracker.
 */
export function accountReportId(reporterUid: string, reportedUid: string): string {
  return "account_" + createHash("sha256")
    .update(`account_report_v1\u0000${reporterUid}\u0000${reportedUid}`)
    .digest("hex").slice(0, 40);
}

type ResolvedCallableUser = {
  userId: string;
  data?: Record<string, unknown>;
};

type ResolveCallableUser = (
  request: CallableRequest<unknown>
) => Promise<ResolvedCallableUser>;

export type BlockWrite = {
  ownerUid: string;
  targetUid: string;
  data: Record<string, unknown>;
};

export type ReportAndBlockPlan = {
  reporterUid: string;
  reportedUid: string;
  reportData: Record<string, unknown>;
  blockWrites: BlockWrite[];
};

function dataPartitionOf(data: Record<string, unknown> | undefined): string {
  const value = data?.dataPartition;
  return value === undefined || value === null ? "production" : asString(value);
}

const SAFE_PATH_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function requireSafePathSegment(value: unknown, fieldName: string): string {
  const segment = asString(value);
  if (!SAFE_PATH_SEGMENT.test(segment)) {
    throw new HttpsError("invalid-argument", `${fieldName} is invalid.`);
  }
  return segment;
}

function requireBoundedText(
  value: unknown,
  fieldName: string,
  maxLength: number
): string {
  const text = asString(value);
  if (!text) {
    throw new HttpsError("invalid-argument", `${fieldName} is required.`);
  }
  if (text.length > maxLength) {
    throw new HttpsError(
      "invalid-argument",
      `${fieldName} must be at most ${maxLength} characters.`
    );
  }
  return text;
}

function readOptionalBoundedText(
  value: unknown,
  fieldName: string,
  maxLength: number
): string | null {
  if (value === undefined || value === null) return null;
  const text = asString(value);
  if (!text) return null;
  if (text.length > maxLength) {
    throw new HttpsError(
      "invalid-argument",
      `${fieldName} must be at most ${maxLength} characters.`
    );
  }
  return text;
}

/**
 * Plan the writes for a user report.
 *
 * Blocking is mutual: a report that only hides the reported user from the
 * reporter still leaves the reporter visible to the person they reported, who
 * can keep viewing and liking them. Contact-based blocking already writes both
 * directions, so report-based blocking matches it.
 */
export function buildReportAndBlockPlan(params: {
  reporterUid: string;
  reportedUid: unknown;
  reason: unknown;
  details?: unknown;
  source?: unknown;
  contentType?: unknown;
  contentId?: unknown;
  parentContentId?: unknown;
}): ReportAndBlockPlan {
  const reporterUid = requireSafePathSegment(params.reporterUid, "reporterUid");
  const reportedUid = requireSafePathSegment(params.reportedUid, "reportedUid");
  if (reporterUid === reportedUid) {
    throw new HttpsError("invalid-argument", "자기 자신은 신고할 수 없어요.");
  }

  const reason = requireBoundedText(params.reason, "reason", MAX_REPORT_REASON_LENGTH);
  const details = readOptionalBoundedText(
    params.details,
    "details",
    MAX_REPORT_DETAILS_LENGTH
  );
  const source = asString(params.source) || "profile";
  const contentType = readOptionalBoundedText(params.contentType, "contentType", 80);
  const contentId = params.contentId == null
    ? null
    : requireSafePathSegment(params.contentId, "contentId");
  const parentContentId = params.parentContentId == null
    ? null
    : requireSafePathSegment(params.parentContentId, "parentContentId");
  if ((contentType == null) !== (contentId == null)) {
    throw new HttpsError("invalid-argument", "contentType and contentId must be provided together.");
  }

  return {
    reporterUid,
    reportedUid,
    reportData: {
      reporterId: reporterUid,
      reportedId: reportedUid,
      reason,
      details,
      source,
      contentType,
      contentId,
      parentContentId,
      status: "pending",
    },
    blockWrites: [
      {
        ownerUid: reporterUid,
        targetUid: reportedUid,
        data: {
          fromUserId: reporterUid,
          toUserId: reportedUid,
          reason: "user_report",
          source: "report",
          // G11 / AUD-05: the one edge its owner chose. firestore.rules let an
          // owner read only edges with this marker; the reverse edge below,
          // contact-derived edges and carried-over edges never carry it.
          ownerVisible: true,
        },
      },
      {
        ownerUid: reportedUid,
        targetUid: reporterUid,
        data: {
          fromUserId: reportedUid,
          toUserId: reporterUid,
          reason: "user_report",
          source: "report_mutual",
        },
      },
    ],
  };
}

export function isBambooContentReport(contentType: unknown, source: unknown): boolean {
  const values = [contentType, source].map((v) => (typeof v === "string" ? v.trim() : ""));
  return values.some((v) => v.startsWith("bamboo"));
}

/**
 * True for an account (profile) report, whatever its status. A Bamboo report
 * is never an account report: its `reportedId` is the anonymous author.
 * Reports written before `reportKind` existed carry neither a kind nor a
 * source and are account reports too.
 *
 * RES-03: the moderation console decides which queue a report belongs to
 * with this same predicate, so every report that can block its pair from
 * reporting again can also be closed there.
 */
export function isAccountReportData(
  data: Record<string, unknown> | undefined,
): boolean {
  if (!data) return false;
  if (isBambooContentReport(data.contentType, data.source)) return false;
  if (data.reportKind === "community") return false;
  return data.contentId == null && data.contentSnapshot == null;
}

/**
 * True for an open account report of exactly this pair. Matching a Bamboo
 * report here would answer "did X write what I reported?" (NEW-20).
 */
export function isOpenAccountReportOfPair(
  data: Record<string, unknown> | undefined,
  reporterUid: string,
  reportedUid: string,
): boolean {
  if (!data) return false;
  if (data.reporterId !== reporterUid || data.reportedId !== reportedUid) return false;
  if (!OPEN_REPORT_STATUSES.has(asString(data.status))) return false;
  return isAccountReportData(data);
}

/** Operator alert of a brand-new report (M3). One per report, deterministic. */
export function newReportAlertId(reportId: string): string {
  return `${reportId}_new_once`;
}

/** Kinds of retained material that prove a prior interaction (M2). */
export type InteractionEvidenceKind =
  | "direct_chat_room"
  | "match"
  | "blind_meeting_met"
  | "earlier_report_by_reporter"
  | "earlier_report_by_reported";

/**
 * What the deletion of `reportedUid` retained that proves this pair dealt
 * with each other. Document gets by deterministic id only (no query, no
 * index): the 1:1 room and the match keep both uids after a deletion
 * (accountDeletionSocialCleanup closes / ends them), blindMeetingHistory is
 * kept on purpose. A report of the pair proves it only while it exists: a
 * closed report is destroyed with its material (safety/reportClosure.ts), so
 * the two report lookups find an OPEN report or one that is still held for a
 * follow-up. Likes, asks, blocks and friendships are hard-deleted and
 * therefore prove nothing here.
 */
export async function findRetainedInteraction(
  firestore: Firestore,
  reporterUid: string,
  reportedUid: string,
): Promise<InteractionEvidenceKind[]> {
  const [room, match, met, byReporter, byReported] = await firestore.getAll(
    firestore.collection("chat_rooms").doc(buildDirectRoomId(reporterUid, reportedUid)),
    firestore.collection("matches").doc(buildDeterministicMatchId(reporterUid, reportedUid)),
    firestore.collection("blindMeetingHistory").doc(reporterUid).collection("metUsers").doc(reportedUid),
    firestore.collection("reports").doc(accountReportId(reporterUid, reportedUid)),
    firestore.collection("reports").doc(accountReportId(reportedUid, reporterUid)),
  );
  const both = (value: unknown) =>
    Array.isArray(value) && value.includes(reporterUid) && value.includes(reportedUid);
  const found: InteractionEvidenceKind[] = [];
  if (room.exists && both(room.get("participantIds"))) found.push("direct_chat_room");
  if (match.exists && both(match.get("userIds"))) found.push("match");
  if (met.exists) found.push("blind_meeting_met");
  if (byReporter.exists && isAccountReportData(byReporter.data() as Record<string, unknown>)) {
    found.push("earlier_report_by_reporter");
  }
  if (byReported.exists && isAccountReportData(byReported.data() as Record<string, unknown>)) {
    found.push("earlier_report_by_reported");
  }
  return found;
}

function getCallableData(request: CallableRequest<unknown>): Record<string, unknown> {
  return isRecord(request.data) ? request.data : {};
}

export function createReportAndBlockUserFunction(
  firestore: Firestore,
  resolveUser: ResolveCallableUser
) {
  return onCall(
    REPORT_AND_BLOCK_USER_CALLABLE_OPTIONS,
    async (request): Promise<Record<string, unknown>> => {
      const user = await resolveUser(request);
      const data = getCallableData(request);

      // P0-3: 대나무숲 콘텐츠는 익명이다. 여기서 "클라이언트가 보낸 UID 가 이 글의
      // 작성자인가" 를 검사하면 그 자체가 작성자 확인 오라클이 되고, 이 callable
      // 이 만드는 양방향 차단 문서는 신고자에게 작성자 UID 를, 작성자에게 신고자
      // UID 를 알려 준다. 대나무숲 신고는 reportBambooContent 만 받는다. 어떤
      // 조회보다 먼저 거부해 응답으로 아무것도 시험할 수 없게 한다.
      if (isBambooContentReport(data.contentType, data.source)) {
        throw new HttpsError(
          "failed-precondition",
          "대나무숲 신고는 앱을 업데이트한 뒤 다시 시도해주세요."
        );
      }

      // NEW-20: any content reference is refused BEFORE any read. The only
      // content reports this callable ever verified were Bamboo posts/comments
      // (now reportBambooContent); an unknown or oddly spelled content type
      // must not reach a lookup whose outcome (not-found vs accepted) could be
      // observed.
      if (
        data.contentType != null ||
        data.contentId != null ||
        data.parentContentId != null
      ) {
        throw new HttpsError("invalid-argument", "unsupported content report.");
      }
      if (data.source !== undefined && data.source !== null && !REPORT_SOURCE.test(String(data.source))) {
        throw new HttpsError("invalid-argument", "source is invalid.");
      }

      const plan = buildReportAndBlockPlan({
        reporterUid: user.userId,
        reportedUid: data.reportedUserId,
        reason: data.reason,
        details: data.details,
        source: data.source,
      });

      const reporterPartition = dataPartitionOf(user.data);
      const reportedRef = firestore.collection("users").doc(plan.reportedUid);
      // One open report per (reporter, reported) pair: a retry or a repeated
      // report while moderation is still open returns the same report. The
      // deterministic report is the pair's tracker; every call reads it and
      // every later report is recorded on it, so two concurrent calls always
      // contend on that one document.
      const reports = firestore.collection("reports");
      const anchorRef = reports.doc(accountReportId(plan.reporterUid, plan.reportedUid));
      const isOpenOfPair = (data: Record<string, unknown> | undefined) =>
        isOpenAccountReportOfPair(data, plan.reporterUid, plan.reportedUid);

      // Reports written before the tracker existed (random ids, no pointer)
      // can only be found through the pair's history. That history is read
      // here, BEFORE the transaction, and each open candidate is re-read by id
      // inside it. A query inside the transaction locks its whole range:
      // concurrent first reports of one pair then each held that range while
      // creating a document inside it, and under load every one of them ran
      // out of retries (seen on the first CI run of this change). Nothing is
      // lost by reading it outside: every report created from now on is
      // reachable through the tracker, which IS read in the transaction, so a
      // legacy report can only be closed in between, never appear.
      // Two equality filters need no composite index.
      const legacyOpenRefs = (
        await reports
          .where("reporterId", "==", plan.reporterUid)
          .where("reportedId", "==", plan.reportedUid)
          .get()
      ).docs
        .filter((doc) => isOpenOfPair(doc.data() as Record<string, unknown>))
        .map((doc) => doc.ref)
        .slice(0, MAX_LEGACY_OPEN_REPORT_CANDIDATES);

      const alerts = firestore.collection("moderation_alerts");
      const anchorAlertRef = alerts.doc(newReportAlertId(anchorRef.id));
      const newReportFields = () => ({
        ...plan.reportData,
        status: "pending",
        reportKind: "profile",
        contentSnapshot: null,
        deadlineAt: Timestamp.fromMillis(Date.now() + REPORT_REVIEW_DEADLINE_MS),
        dataPartition: reporterPartition,
        reviewFixture: reporterPartition === "play_review",
        createdAt: FieldValue.serverTimestamp(),
      });
      // M3: written with the report, in its transaction. `deadlineAt` is the
      // report's own deadline; nothing about the reporter is copied.
      const newReportAlert = (reportId: string, deadlineAt: unknown) => ({
        reportId, level: "new", queue: "account", dataPartition: reporterPartition,
        deadlineAt, createdAt: FieldValue.serverTimestamp(), unread: true,
      });

      // M2: the reported uid has no users document. One answer for every such
      // case; whether anything was stored is decided on the server only.
      const reportAfterWithdrawal = async (): Promise<Record<string, unknown>> => {
        const response = { reportId: anchorRef.id, blockedBothDirections: false };
        let stored = false;
        // FND-MOD-6: the answer is the same for "never existed", "withdrew, no
        // interaction" and "report stored" — and so is the time it takes: the
        // same lookups run in every case and the call does not return before
        // a fixed floor plus jitter, which covers the extra transaction of the
        // stored case.
        const releaseAtMs = Date.now() + REPORT_AFTER_WITHDRAWAL_RESPONSE_FLOOR_MS +
          randomInt(REPORT_AFTER_WITHDRAWAL_RESPONSE_JITTER_MS + 1);
        try {
          const history = ["production", "play_review"].includes(reporterPartition)
            ? await listIdentityCaseHistory(firestore, { uid: plan.reportedUid })
            : null;
          const withdrawnHere = history !== null &&
            history.priorUids.includes(plan.reportedUid) &&
            history.dataPartition === reporterPartition;
          // Read in every case (FND-MOD-6); used only for a withdrawn target.
          const retained = await findRetainedInteraction(firestore, plan.reporterUid, plan.reportedUid);
          const evidence = withdrawnHere ? retained : [];
          if (withdrawnHere && evidence.length > 0) {
            const reportId = await firestore.runTransaction(async (tx) => {
              const [reportedSnap, anchorSnap, anchorAlert] = await tx.getAll(reportedRef, anchorRef, anchorAlertRef);
              // The mailbox cannot bring THIS uid back; a document here means
              // the uid was never gone. Leave it to the ordinary path.
              if (reportedSnap.exists) return null;
              const anchorData = anchorSnap.data() as Record<string, unknown> | undefined;
              const trackedId = asString(anchorData?.[PAIR_LATEST_REPORT_FIELD]);
              if (isOpenOfPair(anchorData)) return anchorRef.id;
              const candidates = [
                ...(SAFE_PATH_SEGMENT.test(trackedId) && trackedId !== anchorRef.id ? [reports.doc(trackedId)] : []),
                ...legacyOpenRefs.filter((ref) => ref.id !== anchorRef.id && ref.id !== trackedId),
              ];
              if (candidates.length > 0) {
                const open = (await tx.getAll(...candidates)).find((doc) =>
                  isOpenOfPair(doc.data() as Record<string, unknown> | undefined));
                if (open) return open.id;
              }
              const reportRef = anchorSnap.exists ? reports.doc() : anchorRef;
              if (anchorSnap.exists) tx.update(anchorRef, { [PAIR_LATEST_REPORT_FIELD]: reportRef.id });
              const fields = newReportFields();
              tx.create(reportRef, { ...fields, reportedAfterWithdrawal: true, interactionEvidence: evidence });
              if (reportRef.id !== anchorRef.id || !anchorAlert.exists) {
                tx.set(alerts.doc(newReportAlertId(reportRef.id)), newReportAlert(reportRef.id, fields.deadlineAt));
              }
              return reportRef.id;
            });
            if (reportId) {
              stored = true;
              // The identity is kept until this case closes. A failure here is
              // covered by the retention run, which re-checks the reports
              // against every prior uid before it deletes an identity.
              await linkOpenCaseToIdentity(firestore, { reportId, reportedUid: plan.reportedUid });
            }
          }
        } catch (error) {
          // Never a different answer: the outcome is not observable.
          logger.error("reportAndBlockUser: report after withdrawal not completed", {
            errorType: error instanceof Error ? error.name : typeof error,
          });
        }
        logger.info("reportAndBlockUser: target without account document", { stored });
        const waitMs = releaseAtMs - Date.now();
        if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
        return response;
      };

      const outcome = await firestore.runTransaction(async (tx): Promise<Record<string, unknown> | null> => {
        // One read RPC for the three documents: separate reads let a competing
        // commit slip between them and wait on the first lock (AUD-17).
        const reverseEdgeRef = firestore
          .collection("blocks").doc(plan.reportedUid).collection("targets").doc(plan.reporterUid);
        const [reportedSnap, anchorSnap, anchorAlert, reverseEdge] =
          await tx.getAll(reportedRef, anchorRef, anchorAlertRef, reverseEdgeRef);
        if (!reportedSnap.exists) return null;
        const reportedPartition = dataPartitionOf(
          reportedSnap.data() as Record<string, unknown> | undefined,
        );
        if (
          !["production", "play_review"].includes(reporterPartition) ||
          reporterPartition !== reportedPartition
        ) {
          throw new HttpsError(
            "permission-denied",
            "Account partitions do not match.",
          );
        }
        const anchorData = anchorSnap.data() as Record<string, unknown> | undefined;
        const trackedId = asString(anchorData?.[PAIR_LATEST_REPORT_FIELD]);
        let openReportId: string | null = null;
        if (isOpenOfPair(anchorData)) {
          openReportId = anchorRef.id;
        } else {
          if (SAFE_PATH_SEGMENT.test(trackedId) && trackedId !== anchorRef.id) {
            const tracked = await tx.get(reports.doc(trackedId));
            if (isOpenOfPair(tracked.data() as Record<string, unknown> | undefined)) {
              openReportId = tracked.id;
            }
          }
          if (!openReportId) {
            // Legacy candidates found before the transaction: confirm, by id,
            // that one is still open now.
            const candidates = legacyOpenRefs.filter(
              (ref) => ref.id !== anchorRef.id && ref.id !== trackedId,
            );
            if (candidates.length > 0) {
              const current = await tx.getAll(...candidates);
              const legacy = current.find((doc) =>
                isOpenOfPair(doc.data() as Record<string, unknown> | undefined));
              if (legacy) openReportId = legacy.id;
            }
          }
        }
        const reportRef = openReportId
          ? null
          : anchorSnap.exists ? reports.doc() : anchorRef;
        const latestId = reportRef?.id ?? openReportId;
        if (anchorSnap.exists && latestId && latestId !== anchorRef.id && latestId !== trackedId) {
          // History is kept: the closed first report only gains the pointer.
          tx.update(anchorRef, { [PAIR_LATEST_REPORT_FIELD]: latestId });
        }
        const now = FieldValue.serverTimestamp();
        if (reportRef) {
          // Production schema of the live moderation contract (recovered from
          // reportandblockuser-00009-dak): server-derived 24 h review deadline,
          // report kind, and the same operations queue for review fixtures
          // (the partition keeps them isolated). Never a content snapshot here.
          const fields = newReportFields();
          tx.create(reportRef, fields);
          // M3: the first alert of a genuinely new report. An alert that is
          // already there (same id) keeps its read state.
          if (reportRef.id !== anchorRef.id || !anchorAlert.exists) {
            tx.set(alerts.doc(newReportAlertId(reportRef.id)), newReportAlert(reportRef.id, fields.deadlineAt));
          }
        }
        // The report and both blocks commit together or not at all.
        for (const write of plan.blockWrites) {
          // An edge the REPORTED user chose earlier (their own report of the
          // reporter) is readable by them: rewriting its source and time here
          // would tell them that — and when — the reporter reported them. The
          // block is already in force in that direction; it is left as it is.
          if (
            write.ownerUid === plan.reportedUid &&
            reverseEdge.exists && reverseEdge.get("ownerVisible") === true
          ) {
            continue;
          }
          tx.set(
            firestore
              .collection("blocks")
              .doc(write.ownerUid)
              .collection("targets")
              .doc(write.targetUid),
            {
              ...write.data,
              dataPartition: reporterPartition,
              reviewFixture: reporterPartition === "play_review",
              createdAt: now,
            },
            { merge: true }
          );
        }
        return {
          reportId: latestId ?? anchorRef.id,
          blockedBothDirections: true,
          ...(reportRef ? {} : { duplicate: true }),
        };
      });
      return outcome ?? reportAfterWithdrawal();
    }
  );
}
