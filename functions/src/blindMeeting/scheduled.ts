/**
 * 3:3 블라인드 취향 미팅 — 예약 작업
 * 경로: functions/src/blindMeeting/scheduled.ts
 *
 * 클라이언트 local timer가 아니라 서버 예약 작업으로 처리한다.
 *  - 매칭 재시도
 *  - 24시간 / 3시간 전 참석 재확인
 *  - 미응답자 위험 표시 + 대체 후보 탐색
 *  - 미팅 시작/종료 안전도장 안내
 *  - 종료 후 약 15분 뒤 후속 대화 푸시
 *  - 후속 선택 마감 전 1회 리마인더
 *  - 단체 채팅 lifecycle (48시간 읽기 전용, 7일 보관)
 *
 * RES-08 — both ticks are bounded and resumable (tickRuntime.ts):
 *  - an explicit timeout and a smaller wall-clock budget; a step that runs out
 *    saves its cursor and the next run continues there;
 *  - no unbounded read: the time-driven steps query only the meetings whose
 *    start time is inside the window the step acts on (existing index
 *    `serverStatus, scheduledStartAt`), the others page a status by document
 *    id; both with a page size and a per-run cap;
 *  - every meeting is handled in isolation: a meeting that throws is logged,
 *    the ones behind it proceed, and it is met again on a later run (the
 *    handlers are idempotent state transitions).
 *
 * A meeting stuck in `checkin_open` / `in_progress` (a check-in that never
 * completes) used to be re-read, with its participants, by three steps every
 * five minutes for ever. It now leaves each step's start-time window and is
 * no longer read.
 */

import { Timestamp, type Query } from "firebase-admin/firestore";
import { onSchedule } from "firebase-functions/v2/scheduler";
import * as logger from "firebase-functions/logger";

import { repairLegacyAwaitingAcceptanceMeetings } from "./legacyAcceptance";
import { repairLegacyMeetingStatuses } from "./legacyDepositNormalizer";
import { repairConfirmedMeetingGroupChat } from "./meetingConfirmation";
import { notifyBlindMeeting } from "./notifications";
import {
  applyChatLifecycle,
  finalizeExpiredScheduleVotes,
  handleVacancy,
  openFollowUp,
  runMatchingForAllDates,
  settleCancellation,
} from "./orchestrator";
import { processBlindMeetingReplacementSearches } from "./automaticReplacement";
import {
  WITHDRAWN_APPLICANT_STEP,
  closeWithdrawnApplicantApplications,
} from "./withdrawnApplicant";
import {
  MeetingDoc,
  db,
  loadParticipants,
  loadPolicy,
  readMeetingDoc,
  updateParticipant,
} from "./store";
import {
  BLIND_MEETING_LIFECYCLE_TICK_LIMITS,
  BLIND_MEETING_MATCHING_TICK_LIMITS,
  BLIND_MEETING_SCHEDULE_OPTIONS,
} from "./runtime";
import {
  TickCheckpoints,
  createTickBudget,
  runPagedStep,
  type TickBudget,
} from "./tickRuntime";
import { BLIND_MEETING_COLLECTIONS } from "./types";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * How long after the start time a meeting is still looked at by the no-show
 * step. The step runs every five minutes, so this is several hundred
 * attempts; a meeting that is still unresolved after it needs an operator,
 * not another read.
 */
const NO_SHOW_RETRY_HORIZON_MS = 72 * HOUR_MS;
/** The check-out reminder is sent once; a meeting is not asked for a day after it started. */
const CHECKOUT_REMINDER_HORIZON_MS = 24 * HOUR_MS;

export type BlindMeetingTickOptions = {
  /** Replaces the wall-clock budget (tests). */
  budget?: TickBudget;
  /** Overrides of the page size / per-step cap (tests). */
  pageSize?: number;
  maxMeetingsPerStep?: number;
  maxApplicationsPerDate?: number;
  /**
   * Test seam: called before a meeting is handled by a lifecycle step. A
   * throw is treated exactly like a failure of the step for that meeting.
   */
  beforeMeeting?: (step: string, meetingId: string) => void | Promise<void>;
};

type TickContext = {
  budget: TickBudget;
  checkpoints: TickCheckpoints;
  pageSize: number;
  maxMeetingsPerStep: number;
  beforeMeeting?: BlindMeetingTickOptions["beforeMeeting"];
};

export type BlindMeetingTickReport = {
  /** Steps that ran (to completion or to their cap). */
  ran: string[];
  /** Steps not started because the budget was spent; they run first next time. */
  deferred: string[];
};

const meetings = () => db().collection(BLIND_MEETING_COLLECTIONS.meetings);

/** Meetings in `status` whose start time is inside [fromMs, toMs] (index: serverStatus, scheduledStartAt). */
function startingBetween(status: string, fromMs: number, toMs: number): Query {
  return meetings()
    .where("serverStatus", "==", status)
    .where("scheduledStartAt", ">=", Timestamp.fromMillis(fromMs))
    .where("scheduledStartAt", "<=", Timestamp.fromMillis(toMs));
}

/**
 * Pages the meetings of one or more status queries through `handle`. Each
 * status has its own cursor. The handler runs in isolation (runPagedStep).
 */
async function forEachMeeting(
  ctx: TickContext,
  step: string,
  queries: Array<{ status: string; query: Query; ordered: boolean }>,
  handle: (meeting: MeetingDoc) => Promise<void>
): Promise<void> {
  for (const entry of queries) {
    await runPagedStep({
      step: `${step}:${entry.status}`,
      query: entry.query,
      orderField: entry.ordered ? "scheduledStartAt" : undefined,
      pageSize: ctx.pageSize,
      maxDocs: ctx.maxMeetingsPerStep,
      concurrency: BLIND_MEETING_LIFECYCLE_TICK_LIMITS.concurrency,
      budget: ctx.budget,
      checkpoints: ctx.checkpoints,
      handle: async (doc) => {
        const meeting = readMeetingDoc(doc.id, doc.data());
        if (meeting == null) return;
        if (ctx.beforeMeeting) await ctx.beforeMeeting(step, meeting.meetingId);
        await handle(meeting);
      },
    });
  }
}

const byStatus = (statuses: string[]) =>
  statuses.map((status) => ({
    status,
    query: meetings().where("serverStatus", "==", status),
    ordered: false,
  }));

const byStatusAndStart = (statuses: string[], fromMs: number, toMs: number) =>
  statuses.map((status) => ({
    status,
    query: startingBetween(status, fromMs, toMs),
    ordered: true,
  }));

/** 10분마다 대기 중인 날짜에 대해 팀 구성을 재시도한다. */
async function runBlindMeetingMatchingStep(
  ctx: TickContext,
  maxApplicationsPerDate: number
): Promise<void> {
  // 대타가 필요한 순간에는 새 3:3을 먼저 만들지 않는다. 대기열 후보를
  // 기존 방의 빈자리부터 채우며, 탐색 기한 안에 빈자리가 남아 있으면 일반
  // 매칭 전체를 잠시 멈춘다. 그래야 먼저 신청한 후보가 새 방으로 빠져
  // 대타 충원 우선순위가 뒤집히지 않는다.
  await processBlindMeetingReplacementSearches(ctx);
  const pendingReplacement = await meetings()
    .where("replacementSearchActive", "==", true)
    .limit(1)
    .get();
  if (!pendingReplacement.empty) {
    logger.info("blindMeeting scheduled matching deferred for replacement", {
      meetingId: pendingReplacement.docs[0]?.id,
    });
    return;
  }

  const created = await runMatchingForAllDates({
    budget: ctx.budget,
    checkpoints: ctx.checkpoints,
    maxApplicationsPerDate,
  });
  logger.info("blindMeeting scheduled matching", {
    createdMeetings: created.length,
  });
}

/**
 * 이 변경 이전에 만들어진 결제 대기 상태의 미팅 문서를 canonical 비결제
 * 상태로 복구한다 (LEGACY_STATE_NORMALIZATION). 결제를 요구하거나 결제
 * 화면으로 보내지 않는다. 손상된 문서는 repair 표시만 하고 건너뛴다.
 */
async function normalizeLegacyBlindMeetingsStep(): Promise<void> {
  const outcomes = await repairLegacyMeetingStatuses();
  if (outcomes.length > 0) {
    logger.info("blindMeeting legacy statuses normalized", { outcomes });
  }
}

/**
 * LEGACY_COMPATIBILITY_ONLY — 수락 단계가 있던 시절에 만들어져 아직
 * `awaiting_acceptance` 로 남은 미팅을 새 계약(매칭 = 확정)으로 옮긴다.
 * 온전한 canonical match 는 확정, 대체 충원이 진행 중이면 replacement FSM 에
 * 맡기고, 그 외(빈 좌석·손상)는 repair 표시 1회. 수락 응답 창 만료로 미팅을
 * 취소하는 단계는 존재하지 않는다 (acceptance timeout 완전 제거).
 */
async function normalizeLegacyAcceptanceStep(): Promise<void> {
  const outcomes = await repairLegacyAwaitingAcceptanceMeetings();
  if (outcomes.length > 0) {
    logger.info("blindMeeting legacy acceptance meetings normalized", {
      outcomes,
    });
  }
}

/**
 * confirmed 에서 멈춘 미팅을 chat_open 으로 되살린다.
 *
 * 신규 매칭은 채팅방을 미팅과 같은 트랜잭션에서 만들지만, 그 뒤의
 * chat_open 전이·만남 이력·알림은 별개 단계라 사이에서 실패하면 미팅이
 * `confirmed` 에서 멈춘다. 이 상태를 집어가는 스케줄이 없으면 영구히
 * 방치된다. openGroupChatForConfirmedMeeting 은 idempotent 다.
 */
async function repairBlindMeetingGroupChatsStep(ctx: TickContext): Promise<void> {
  await forEachMeeting(ctx, "groupChatRepair", byStatus(["confirmed"]), async (meeting) => {
    // groupChatId 유무로 거르지 않는다. 방 id 를 쓴 뒤 chat_open 전이
    // 직전에 죽으면 confirmed + groupChatId 인 채로 멈추는데, 그 문서를
    // 건너뛰면 영영 복구되지 않는다.
    // 이미 repair 표시된 미팅은 repairConfirmedMeetingGroupChat 이 곧바로
    // repair_pending 을 돌려줘 같은 오류/write 를 반복하지 않는다.
    if (meeting.raw.groupChatRepairRequired === true) return;
    logger.warn("blindMeeting confirmed without open chat, repairing", {
      meetingId: meeting.meetingId,
    });
    // 한 미팅의 실패(근거 부족 → repair 표시, 일시 오류 → 재시도)는 paged step
    // 이 격리한다: 나머지 복구를 막지 않고 다음 실행에서 다시 만난다.
    const outcome = await repairConfirmedMeetingGroupChat(meeting.meetingId);
    logger.info("blindMeeting group chat repair outcome", {
      meetingId: meeting.meetingId,
      outcome,
    });
  });
}

/**
 * 약속잡기 기한이 지난 미팅을 확정한다.
 *
 * 이 단계가 lifecycle의 나머지 단계보다 먼저 돌아야 한다.
 * scheduledStartAt이 없으면 이후 단계가 모두 건너뛰어지기 때문이다.
 */
async function finalizeBlindMeetingScheduleVotesStep(ctx: TickContext): Promise<void> {
  const finalized = await finalizeExpiredScheduleVotes(ctx);
  if (finalized > 0) {
    logger.info("blindMeeting schedule auto-confirmed", { finalized });
  }
}

/** 참석 재확인 알림과 미응답 위험 처리를 수행한다. */
async function dispatchBlindMeetingAttendanceChecksStep(ctx: TickContext): Promise<void> {
  const policy = await loadPolicy();
  const now = Date.now();
  // Only meetings that start within the first re-confirmation window can
  // have anything to do here (both phases need 0 < untilStart <= window).
  const queries = byStatusAndStart(
    ["chat_open", "schedule_confirmed"],
    now,
    now + Math.max(policy.firstAttendanceCheckBeforeMs, policy.secondAttendanceCheckBeforeMs)
  );
  await forEachMeeting(ctx, "attendance", queries, async (meeting) => {
    const startAt = meeting.scheduledStartAtMs;
    if (startAt == null) return;
    const untilStart = startAt - now;
    const participants = await loadParticipants(meeting.meetingId);

    const runPhase = async (
      phase: "24h" | "3h",
      windowMs: number,
      field: "attendance24h" | "attendance3h"
    ) => {
      if (untilStart > windowMs || untilStart <= 0) return;
      const pending = participants
        .filter((p) => p.status === "confirmed")
        .filter((p) => p[field] === "pending")
        .map((p) => p.userId);
      if (pending.length === 0) return;

      await notifyBlindMeeting({
        userIds: pending,
        meetingId: meeting.meetingId,
        kind: phase === "24h" ? "attendance_24h" : "attendance_3h",
      });

      // 응답 마감을 넘긴 미응답자는 위험 상태로 표시하고 대체 후보를 찾는다.
      const overdue = untilStart <= windowMs - policy.attendanceResponseWindowMs;
      if (!overdue) return;
      for (const userId of pending) {
        // One member's failure must not leave the other overdue members of
        // the meeting unhandled; the member stays `confirmed` + pending, so
        // the next run tries again.
        try {
          await updateParticipant(meeting.meetingId, userId, {
            extra: { attendanceRisk: phase },
          });
          await handleVacancy({
            meetingId: meeting.meetingId,
            vacantUserId: userId,
            urgent: phase === "3h",
          });
        } catch (error) {
          logger.error("blindMeeting attendance vacancy handling failed", {
            meetingId: meeting.meetingId,
            error,
          });
        }
      }
    };

    await runPhase("24h", policy.firstAttendanceCheckBeforeMs, "attendance24h");
    await runPhase("3h", policy.secondAttendanceCheckBeforeMs, "attendance3h");
  });
}

/** 미팅 시작 시각 전후로 도착 안전도장을 안내한다. */
async function dispatchBlindMeetingCheckinRemindersStep(ctx: TickContext): Promise<void> {
  const now = Date.now();
  // Same window as before, applied by the query: 15 minutes before the start
  // until 60 minutes after it.
  const queries = byStatusAndStart(
    ["schedule_confirmed", "checkin_open", "in_progress"],
    now - 60 * MINUTE_MS,
    now + 15 * MINUTE_MS
  );
  await forEachMeeting(ctx, "checkin", queries, async (meeting) => {
    const startAt = meeting.scheduledStartAtMs;
    if (startAt == null) return;
    const delta = now - startAt;
    if (delta < -15 * MINUTE_MS || delta > 60 * MINUTE_MS) return;

    const participants = await loadParticipants(meeting.meetingId);
    const pending = participants
      .filter((p) => p.status === "confirmed" && !p.checkedIn)
      .map((p) => p.userId);
    if (pending.length === 0) return;

    await notifyBlindMeeting({
      userIds: pending,
      meetingId: meeting.meetingId,
      kind: "checkin",
    });
  });
}

/**
 * 당일 노쇼 처리.
 *
 * 긴급 대체 탐색 기간이 지나도 도착 안전도장이 없으면 노쇼로 확정한다.
 */
async function finalizeBlindMeetingNoShowsStep(ctx: TickContext): Promise<void> {
  const policy = await loadPolicy();
  const now = Date.now();
  const queries = byStatusAndStart(
    ["checkin_open", "in_progress"],
    now - NO_SHOW_RETRY_HORIZON_MS,
    now - policy.urgentReplacementSearchWindowMs
  );
  await forEachMeeting(ctx, "noShow", queries, async (meeting) => {
    const startAt = meeting.scheduledStartAtMs;
    if (startAt == null) return;
    if (now - startAt < policy.urgentReplacementSearchWindowMs) return;

    const participants = await loadParticipants(meeting.meetingId);
    for (const participant of participants) {
      // A seat still waiting for its stamp, or a no-show settlement that
      // started and did not finish (the seat is already `no_show`, so the
      // `confirmed` filter alone would never retry it).
      const unsettled =
        (participant.status === "confirmed" && !participant.checkedIn) ||
        participant.settlementPending === "no_show";
      if (!unsettled) continue;
      // 한 참가자의 정산이 실패해도 나머지 참가자·나머지 미팅의 노쇼
      // 처리를 막으면 안 된다. 여기서 멈추면 그 사람들은 confirmed 로
      // 남아 다음 tick 에서도 계속 재시도되거나, 이미 no_show 로 바뀐
      // 사람이 채팅방에서 빠지지 못한 채 방치된다.
      try {
        await settleCancellation({
          meetingId: meeting.meetingId,
          userId: participant.userId,
          replacementFound: false,
          emergency: false,
          isNoShowWithoutContact: true,
        });
        logger.info("blindMeeting no-show finalized", {
          meetingId: meeting.meetingId,
        });
      } catch (error) {
        logger.error("blindMeeting no-show finalize failed", {
          meetingId: meeting.meetingId,
          error,
        });
      }
    }
  });
}

/** 종료 안전도장 안내 */
async function dispatchBlindMeetingCheckoutRemindersStep(ctx: TickContext): Promise<void> {
  const now = Date.now();
  // 미팅 시작 2시간 후부터 종료 도장을 안내한다.
  const queries = byStatusAndStart(
    ["in_progress"],
    now - CHECKOUT_REMINDER_HORIZON_MS,
    now - 2 * HOUR_MS
  );
  await forEachMeeting(ctx, "checkout", queries, async (meeting) => {
    const startAt = meeting.scheduledStartAtMs;
    if (startAt == null) return;
    if (now - startAt < 2 * HOUR_MS) return;

    const participants = await loadParticipants(meeting.meetingId);
    const pending = participants
      .filter((p) => p.checkedIn && !p.checkedOut)
      .map((p) => p.userId);
    if (pending.length === 0) return;

    await notifyBlindMeeting({
      userIds: pending,
      meetingId: meeting.meetingId,
      kind: "checkout",
    });
  });
}

/**
 * 미팅 종료 후 약 15분 뒤 후속 대화 선택 푸시.
 *
 * 조건: 종료 예정 시간 경과 + 종료 안전도장 완료 + 심각한 신고 없음.
 */
async function openBlindMeetingFollowUpsStep(ctx: TickContext): Promise<void> {
  const policy = await loadPolicy();
  const now = Date.now();
  await forEachMeeting(ctx, "followUpOpen", byStatus(["completed"]), async (meeting) => {
    const completedAt = meeting.raw.completedAt;
    if (!(completedAt instanceof Timestamp)) return;
    if (now - completedAt.toMillis() < policy.followUpPushDelayMs) return;
    await openFollowUp(meeting.meetingId);
  });
}

/** 후속 선택 마감 전 리마인더 (미응답자에게 최대 1회) */
async function remindBlindMeetingFollowUpsStep(ctx: TickContext): Promise<void> {
  const policy = await loadPolicy();
  const now = Date.now();
  await forEachMeeting(ctx, "followUpReminder", byStatus(["followup_open"]), async (meeting) => {
    const closesAt = meeting.raw.followupClosesAt;
    if (!(closesAt instanceof Timestamp)) return;
    const remaining = closesAt.toMillis() - now;
    if (remaining <= 0) {
      // Written once: this was repeated on every run until the meeting
      // left `followup_open`.
      if (meeting.raw.followupClosed !== true) {
        await meetings()
          .doc(meeting.meetingId)
          .set({ followupClosed: true }, { merge: true });
      }
      return;
    }
    if (remaining > policy.followUpReminderBeforeCloseMs) return;

    const choices = await meetings()
      .doc(meeting.meetingId)
      .collection(BLIND_MEETING_COLLECTIONS.followUpChoices)
      .get();
    const submitted = new Set(
      choices.docs
        .filter((doc) => doc.data()?.submittedAt != null)
        .map((doc) => doc.id)
    );

    const participants = await loadParticipants(meeting.meetingId);
    const pending = participants
      .filter((p) => p.checkedIn && !submitted.has(p.userId))
      .map((p) => p.userId);
    if (pending.length === 0) return;

    // 알림 idempotency key로 최대 1회만 발송된다.
    await notifyBlindMeeting({
      userIds: pending,
      meetingId: meeting.meetingId,
      kind: "follow_up_reminder",
    });
  });
}

/** 단체 채팅 lifecycle: 48시간 후 읽기 전용, 7일 후 보관 */
async function applyBlindMeetingChatLifecycleStep(ctx: TickContext): Promise<void> {
  const policy = await loadPolicy();
  await forEachMeeting(
    ctx,
    "chatLifecycle",
    byStatus(["completed", "followup_open", "read_only"]),
    // The transitions inside are transactional and re-read the meeting.
    (meeting) => applyChatLifecycle(meeting, policy)
  );
}

// -----------------------------------------------------------------------------
// 예약 작업 진입점
//
// 개별 스케줄러 7개를 2개로 모았다 (region당 CPU 할당량 절약).
// 모든 단계는 idempotent 하므로 실행 주기가 잦아도 중복 처리되지 않는다.
// -----------------------------------------------------------------------------

const RESUME_STEP = "tick:resumeStep";

/**
 * Runs the steps in order, starting with the one a budget-cut run did not get
 * to. One step's failure does not stop the others (한 단계가 실패해도 나머지
 * 단계는 계속 진행한다).
 */
async function runSteps(
  ctx: TickContext,
  steps: Array<{ name: string; run: () => Promise<void> }>
): Promise<BlindMeetingTickReport> {
  const resume = ctx.checkpoints.get(RESUME_STEP)?.id ?? null;
  const first = Math.max(0, steps.findIndex((step) => step.name === resume));
  const ordered = [...steps.slice(first), ...steps.slice(0, first)];
  const report: BlindMeetingTickReport = { ran: [], deferred: [] };
  for (const step of ordered) {
    if (ctx.budget.exhausted()) {
      report.deferred.push(step.name);
      continue;
    }
    try {
      await step.run();
    } catch (error) {
      logger.error("blindMeeting scheduled step failed", { step: step.name, error });
    }
    report.ran.push(step.name);
  }
  ctx.checkpoints.set(
    RESUME_STEP,
    report.deferred.length > 0 ? { id: report.deferred[0] } : null
  );
  if (report.deferred.length > 0) {
    logger.warn("blindMeeting tick cut by its time budget", {
      deferred: report.deferred,
    });
  }
  await ctx.checkpoints.save();
  return report;
}

async function openTick(
  tickName: string,
  budgetMs: number,
  options: BlindMeetingTickOptions
): Promise<TickContext> {
  return {
    budget: options.budget ?? createTickBudget(budgetMs),
    checkpoints: await TickCheckpoints.load(db(), tickName),
    pageSize: options.pageSize ?? BLIND_MEETING_LIFECYCLE_TICK_LIMITS.pageSize,
    maxMeetingsPerStep:
      options.maxMeetingsPerStep ?? BLIND_MEETING_LIFECYCLE_TICK_LIMITS.maxMeetingsPerStep,
    beforeMeeting: options.beforeMeeting,
  };
}

/** The matching tick body (exported for the emulator suites). */
export async function runBlindMeetingMatchingTick(
  options: BlindMeetingTickOptions = {}
): Promise<BlindMeetingTickReport> {
  const ctx = await openTick(
    "matching",
    BLIND_MEETING_MATCHING_TICK_LIMITS.budgetMs,
    options
  );
  return runSteps(ctx, [
    {
      // FND-ZONE-10: before the matcher, so an application whose applicant
      // is gone no longer keeps the "nobody is waiting" short cut from
      // applying in the same run.
      name: WITHDRAWN_APPLICANT_STEP,
      run: async () => {
        await closeWithdrawnApplicantApplications({
          budget: ctx.budget,
          checkpoints: ctx.checkpoints,
        });
      },
    },
    {
      name: "matching",
      run: () =>
        runBlindMeetingMatchingStep(
          ctx,
          options.maxApplicationsPerDate ??
            BLIND_MEETING_MATCHING_TICK_LIMITS.maxApplicationsPerDate
        ),
    },
  ]);
}

/** The lifecycle tick body (exported for the emulator suites). */
export async function runBlindMeetingLifecycleTick(
  options: BlindMeetingTickOptions = {}
): Promise<BlindMeetingTickReport> {
  const ctx = await openTick(
    "lifecycle",
    BLIND_MEETING_LIFECYCLE_TICK_LIMITS.budgetMs,
    options
  );
  return runSteps(ctx, [
    { name: "legacyNormalize", run: normalizeLegacyBlindMeetingsStep },
    { name: "legacyAcceptance", run: normalizeLegacyAcceptanceStep },
    { name: "groupChatRepair", run: () => repairBlindMeetingGroupChatsStep(ctx) },
    { name: "automaticReplacement", run: () => processBlindMeetingReplacementSearches(ctx) },
    { name: "scheduleVotes", run: () => finalizeBlindMeetingScheduleVotesStep(ctx) },
    { name: "attendance", run: () => dispatchBlindMeetingAttendanceChecksStep(ctx) },
    { name: "checkin", run: () => dispatchBlindMeetingCheckinRemindersStep(ctx) },
    { name: "noShow", run: () => finalizeBlindMeetingNoShowsStep(ctx) },
    { name: "checkout", run: () => dispatchBlindMeetingCheckoutRemindersStep(ctx) },
    { name: "followUpOpen", run: () => openBlindMeetingFollowUpsStep(ctx) },
    { name: "followUpReminder", run: () => remindBlindMeetingFollowUpsStep(ctx) },
    { name: "chatLifecycle", run: () => applyBlindMeetingChatLifecycleStep(ctx) },
  ]);
}

/** 10분마다 팀 구성을 재시도한다. */
export const blindMeetingMatchingTick = onSchedule(
  {
    schedule: "every 10 minutes",
    ...BLIND_MEETING_SCHEDULE_OPTIONS,
    timeoutSeconds: BLIND_MEETING_MATCHING_TICK_LIMITS.timeoutSeconds,
  },
  async () => {
    await runBlindMeetingMatchingTick();
  }
);

/**
 * 5분마다 미팅 lifecycle을 진행한다.
 *
 * 약속잡기 기한 확정 → 참석 재확인 → 도착 도장 안내 → 노쇼 확정
 * → 종료 도장 안내 → 후속 선택 개방(종료 15분 후) → 마감 전 리마인더
 * → 채팅 lifecycle
 */
export const blindMeetingLifecycleTick = onSchedule(
  {
    schedule: "every 5 minutes",
    ...BLIND_MEETING_SCHEDULE_OPTIONS,
    timeoutSeconds: BLIND_MEETING_LIFECYCLE_TICK_LIMITS.timeoutSeconds,
  },
  async () => {
    await runBlindMeetingLifecycleTick();
  }
);
