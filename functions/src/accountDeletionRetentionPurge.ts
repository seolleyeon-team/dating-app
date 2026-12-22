/**
 * Scheduled retention purge for deleted-author chat messages, empty event
 * teams, avatar private media whose owner identity no longer exists, and the
 * safety-lifecycle retention run (safety/retentionEngine.ts).
 */

import { type Firestore } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { onSchedule } from "firebase-functions/v2/scheduler";

import { purgeExpiredDeletedAuthorMessages } from "./accountDeletionChatLifecycle";
import { purgeEmptyEventTeams } from "./accountDeletionEventTeamCleanup";
import {
  createDeletedAccountAvatarPurgeDeps,
  purgeAvatarPrivateMediaForDeletedAccounts,
} from "./accountDeletionAvatarMediaPurge";
import { SAFETY_IDENTITY_HMAC_KEY as SANCTION_IDENTITY_HMAC_KEY } from "./safety/identity";
import { runSafetyRetention } from "./safety/retentionEngine";

export type RetentionPurgeStageName =
  | "messages"
  | "teams"
  | "avatarMedia"
  | "safetyRetention";

export type RetentionPurgeStages = {
  [K in RetentionPurgeStageName]: () => Promise<unknown>;
};

export type RetentionPurgeStageOutcome =
  | { stage: RetentionPurgeStageName; status: "ok"; result: unknown }
  | { stage: RetentionPurgeStageName; status: "error"; error: unknown };

export type RetentionPurgeRunSummary = {
  outcomes: RetentionPurgeStageOutcome[];
  failedStages: RetentionPurgeStageName[];
};

export class RetentionPurgeStageError extends Error {
  readonly failedStages: RetentionPurgeStageName[];

  constructor(failedStages: RetentionPurgeStageName[]) {
    super(`account_deletion_retention_purge_stage_failed:${failedStages.join(",")}`);
    this.name = "RetentionPurgeStageError";
    this.failedStages = failedStages;
  }
}

export const RETENTION_PURGE_STAGE_ORDER: readonly RetentionPurgeStageName[] = [
  "messages",
  "teams",
  "avatarMedia",
  "safetyRetention",
];

/**
 * Runs every purge stage to completion regardless of the others (per-stage
 * isolation). A stage that throws is recorded and the caller still fails the
 * run at the end so the scheduler keeps reporting the failure; a failing stage
 * never prevents the remaining stages from running.
 *
 * Rationale: the stages own different data (chat messages, event teams,
 * avatar private media, safety identities and sanctions) and have independent
 * failure modes (e.g. a missing
 * composite index on one query). Sequencing them behind a fail-fast
 * `Promise.all` silently starved the avatar purge for as long as the messages
 * query failed.
 */
export async function runAccountDeletionRetentionPurgeStages(
  stages: RetentionPurgeStages,
): Promise<RetentionPurgeRunSummary> {
  const outcomes: RetentionPurgeStageOutcome[] = [];
  for (const stage of RETENTION_PURGE_STAGE_ORDER) {
    try {
      outcomes.push({ stage, status: "ok", result: await stages[stage]() });
    } catch (error) {
      outcomes.push({ stage, status: "error", error });
    }
  }
  return {
    outcomes,
    failedStages: outcomes
      .filter((outcome) => outcome.status === "error")
      .map((outcome) => outcome.stage),
  };
}

/**
 * OWNER-Q-09 (b): the head of an error message for the operations log, with
 * everything that can name an account or a document taken out. A Firestore
 * error text can end in a document path (a direct chat room id is built from
 * two account ids), and this run handles withdrawn accounts: the text is cut
 * before the first path or link, and any id-like token (six or more digits in
 * a row, or a long token that contains a digit) is replaced.
 * What stays is what an operator needs: the status and the fixed wording
 * ("9 FAILED_PRECONDITION: The query requires an index.").
 */
export function safeErrorMessageHead(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  // (`[\w-]`, not the id allow-list class: these two patterns search free text
  // and are deliberately unanchored.)
  const cut = raw.search(/projects\/|documents\/|https?:|[\w-]+\/[\w-]+\//);
  return (cut >= 0 ? raw.slice(0, cut) : raw)
    .replace(/[\w-]*\d[\w-]*/g, (token) =>
      /\d{6,}/.test(token) || token.length >= 12 ? "[id]" : token
    )
    .replace(/[^\x20-\x7E]/g, " ")
    .slice(0, 120)
    .trim();
}

function loggableError(error: unknown): {
  errorType: string;
  errorCode?: string | number;
  errorMessageHead: string;
} {
  const code =
    error && typeof error === "object" && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  return {
    errorType: error instanceof Error ? error.name : typeof error,
    ...(typeof code === "string" || typeof code === "number" ? { errorCode: code } : {}),
    errorMessageHead: safeErrorMessageHead(error),
  };
}

/**
 * Wall-clock budget of the safety retention stage. The schedule has 540 s;
 * the earlier stages are budgeted at 120 s (teams) and 240 s (avatar media).
 */
export const SAFETY_RETENTION_BUDGET_MS = 120_000;

export function createAccountDeletionRetentionPurgeSchedule(
  firestore: Firestore
) {
  return onSchedule(
    {
      schedule: "30 4 * * *",
      timeZone: "Asia/Seoul",
      region: "asia-northeast3",
      cpu: "gcf_gen1",
      concurrency: 1,
      maxInstances: 1,
      // RES-07: the stages page through their whole input with time budgets
      // (teams 120 s, avatar media 240 s); the default 60 s cut them off.
      timeoutSeconds: 540,
      // The avatar cleanup executor records the safety identity of the owner
      // it deletes, which needs the HMAC key in this function's runtime.
      secrets: [SANCTION_IDENTITY_HMAC_KEY],
    },
    async () => {
      const summary = await runAccountDeletionRetentionPurgeStages({
        messages: () => purgeExpiredDeletedAuthorMessages(firestore, { limit: 300 }),
        teams: () => purgeEmptyEventTeams(firestore),
        // Owner-lifecycle authority for avatar private media: an identity whose
        // Firebase Auth account is gone is purged through the same idempotent
        // cleanup contract the app withdrawal path uses (reason=account_deletion).
        avatarMedia: async () => {
          const result = await purgeAvatarPrivateMediaForDeletedAccounts(
            createDeletedAccountAvatarPurgeDeps(firestore),
            { limit: 25 },
          );
          return { ...result, candidates: undefined };
        },
        // Paged, budgeted and checkpointed; per-obligation (never a TTL).
        safetyRetention: () =>
          runSafetyRetention(firestore, { budgetMs: SAFETY_RETENTION_BUDGET_MS }),
      });
      const logged: Record<string, unknown> = {};
      for (const outcome of summary.outcomes) {
        logged[outcome.stage] =
          outcome.status === "ok"
            ? outcome.result
            : { status: "error", ...loggableError(outcome.error) };
      }
      if (summary.failedStages.length > 0) {
        logger.error("accountDeletionRetentionPurge completed with stage failures", {
          failedStages: summary.failedStages,
          ...logged,
        });
        throw new RetentionPurgeStageError(summary.failedStages);
      }
      logger.info("accountDeletionRetentionPurge completed", logged);
    }
  );
}
