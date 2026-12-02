/**
 * 3:3 블라인드 취향 미팅 — 함수 런타임 옵션
 * 경로: functions/src/blindMeeting/runtime.ts
 *
 * region을 함수마다 명시한다.
 * index.ts의 setGlobalOptions는 모듈 body에서 실행되지만 `export * from`는
 * import로 먼저 평가되므로, 전역 옵션에 의존하면 us-central1로 배포된다.
 *
 * 또한 프로젝트에 이미 많은 함수가 있어 region당 CPU 할당량이 빡빡하다.
 * 그래서 gen1 수준 CPU + 낮은 maxInstances를 사용하고,
 * 개별 callable을 하나의 dispatcher로 모아 함수 개수를 줄인다.
 */

export const BLIND_MEETING_REGION = "asia-northeast3";

export const BLIND_MEETING_CALLABLE_OPTIONS = {
  region: BLIND_MEETING_REGION,
  cpu: "gcf_gen1" as const,
  concurrency: 1,
  memory: "256MiB" as const,
  maxInstances: 5,
  // 다른 모든 callable과 동일하게 App Check를 강제한다. 이 dispatcher만
  // 빠지면 수락/취소/안전스탬프 action이 앱 밖에서 스크립트로 호출될 수 있다.
  enforceAppCheck: true,
};

export const BLIND_MEETING_SCHEDULE_OPTIONS = {
  region: BLIND_MEETING_REGION,
  timeZone: "Asia/Seoul",
  cpu: "gcf_gen1" as const,
  concurrency: 1,
  memory: "256MiB" as const,
  maxInstances: 2,
  retryCount: 2,
};

/**
 * RES-08 - explicit limits of the two ticks (they ran on the default 60 s).
 *
 * The time budget is what the tick itself watches: when it is spent no new
 * meeting / date is started, the cursors are saved and the next run resumes.
 * It ends well before the function timeout (room for the work in flight) and
 * before the next scheduled run, so two runs of one tick do not normally
 * overlap. The caps bound the reads of one run regardless of the backlog.
 */
export const BLIND_MEETING_LIFECYCLE_TICK_LIMITS = {
  /** Every 5 minutes: finish inside the period. */
  timeoutSeconds: 300,
  budgetMs: 220_000,
  /** Meetings read per query page. */
  pageSize: 50,
  /** Meetings one step handles per run; the rest waits for the next run. */
  maxMeetingsPerStep: 200,
  /** Meetings handled at the same time inside one step. */
  concurrency: 4,
} as const;

export const BLIND_MEETING_MATCHING_TICK_LIMITS = {
  /** Every 10 minutes. */
  timeoutSeconds: 540,
  budgetMs: 420_000,
  /** Open applications loaded for one date (the matcher's candidate pool). */
  maxApplicationsPerDate: 400,
  /** Meetings with an open replacement search handled per run. */
  maxReplacementSearches: 50,
  /** Waiting applications considered for one replacement search. */
  maxReplacementCandidates: 300,
} as const;

/** Legacy-status repair: meetings read per run (the sets should be empty). */
export const LEGACY_REPAIR_BATCH_LIMIT = 200;
