import assert from "node:assert/strict";
import test from "node:test";

import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  RETENTION_PURGE_STAGE_ORDER,
  RetentionPurgeStageError,
  runAccountDeletionRetentionPurgeStages,
  SAFETY_RETENTION_BUDGET_MS,
  safeErrorMessageHead,
} from "./accountDeletionRetentionPurge";

/**
 * Stage isolation contract for the daily accountDeletionRetentionPurge run.
 *
 * Production evidence (2026-08-07 .. 2026-09-05): the messages stage threw
 * FAILED_PRECONDITION (missing composite index) on every run, and because the
 * stages were chained fail-fast the avatar private media purge never executed.
 */

test("a failing messages stage does not prevent the teams and avatar media stages from running", async () => {
  const ran: string[] = [];
  const summary = await runAccountDeletionRetentionPurgeStages({
    messages: async () => {
      ran.push("messages");
      const error = new Error("9 FAILED_PRECONDITION: The query requires an index") as Error & { code?: number };
      error.code = 9;
      throw error;
    },
    teams: async () => {
      ran.push("teams");
      return { scanned: 0, purged: 0 };
    },
    avatarMedia: async () => {
      ran.push("avatarMedia");
      return { scanned: 3, authMissing: 0, purged: 0, errors: 0 };
    },
    safetyRetention: async () => {
      ran.push("safetyRetention");
      return { deleted: 0 };
    },
  });
  assert.deepEqual(ran, ["messages", "teams", "avatarMedia", "safetyRetention"]);
  assert.deepEqual(summary.failedStages, ["messages"]);
  assert.equal(summary.outcomes.length, 4);
  assert.equal(summary.outcomes[2].status, "ok");
  assert.equal(summary.outcomes[3].status, "ok");
});

test("every stage runs in the documented order and a clean run reports no failed stages", async () => {
  const ran: string[] = [];
  const summary = await runAccountDeletionRetentionPurgeStages({
    messages: async () => (ran.push("messages"), { purged: 1 }),
    teams: async () => (ran.push("teams"), { purged: 2 }),
    avatarMedia: async () => (ran.push("avatarMedia"), { purged: 0 }),
    safetyRetention: async () => (ran.push("safetyRetention"), { deleted: 0 }),
  });
  assert.deepEqual(ran, [...RETENTION_PURGE_STAGE_ORDER]);
  assert.deepEqual(summary.failedStages, []);
  assert.deepEqual(
    summary.outcomes.map((outcome) => outcome.status),
    ["ok", "ok", "ok", "ok"],
  );
});

test("multiple failing stages are all recorded and the avatar stage still runs last", async () => {
  const summary = await runAccountDeletionRetentionPurgeStages({
    messages: async () => {
      throw new Error("messages down");
    },
    teams: async () => {
      throw new Error("teams down");
    },
    avatarMedia: async () => ({ purged: 0 }),
    safetyRetention: async () => ({ deleted: 0 }),
  });
  assert.deepEqual(summary.failedStages, ["messages", "teams"]);
  const error = new RetentionPurgeStageError(summary.failedStages);
  assert.match(error.message, /stage_failed:messages,teams/);
  assert.deepEqual(error.failedStages, ["messages", "teams"]);
});

test("rerun after a partial failure retries every stage and an already-converged stage does no duplicate work", async () => {
  // Stage runners are stateless; convergence lives in each stage's own
  // idempotency (completed cleanup requests short-circuit, purged messages
  // carry purgedAt). Model that with a stage whose work set drains.
  const pendingAvatarOwners = new Set(["owner_a"]);
  const deletes: string[] = [];
  let messagesHealthy = false;
  const stages = {
    messages: async () => {
      if (!messagesHealthy) throw new Error("index missing");
      return { purged: 0 };
    },
    teams: async () => ({ purged: 0 }),
    avatarMedia: async () => {
      const purged = [...pendingAvatarOwners];
      for (const owner of purged) {
        deletes.push(owner);
        pendingAvatarOwners.delete(owner);
      }
      return { purged: purged.length };
    },
    safetyRetention: async () => ({ deleted: 0 }),
  };
  const first = await runAccountDeletionRetentionPurgeStages(stages);
  assert.deepEqual(first.failedStages, ["messages"]);
  assert.deepEqual(deletes, ["owner_a"], "avatar stage did its work despite the messages failure");

  messagesHealthy = true;
  const second = await runAccountDeletionRetentionPurgeStages(stages);
  assert.deepEqual(second.failedStages, []);
  assert.deepEqual(deletes, ["owner_a"], "rerun performs no duplicate delete for the converged stage");
  assert.deepEqual(
    second.outcomes.map((outcome) => outcome.status),
    ["ok", "ok", "ok", "ok"],
  );
});

test("an avatar media stage failure is isolated to that stage and surfaced", async () => {
  const summary = await runAccountDeletionRetentionPurgeStages({
    messages: async () => ({ purged: 0 }),
    teams: async () => ({ purged: 0 }),
    avatarMedia: async () => {
      throw new Error("storage unavailable");
    },
    safetyRetention: async () => ({ deleted: 2 }),
  });
  assert.deepEqual(summary.failedStages, ["avatarMedia"]);
  assert.equal(summary.outcomes[0].status, "ok");
  assert.equal(summary.outcomes[1].status, "ok");
  // The stage behind the failing one still ran.
  assert.deepEqual(summary.outcomes[3], {
    stage: "safetyRetention",
    status: "ok",
    result: { deleted: 2 },
  });
});

test("a failing sanction identity stage is isolated and surfaced like any other", async () => {
  const summary = await runAccountDeletionRetentionPurgeStages({
    messages: async () => ({ purged: 1 }),
    teams: async () => ({ purged: 1 }),
    avatarMedia: async () => ({ purged: 1 }),
    safetyRetention: async () => {
      throw new Error("registry unavailable");
    },
  });
  assert.deepEqual(summary.failedStages, ["safetyRetention"]);
  assert.deepEqual(
    summary.outcomes.slice(0, 3).map((outcome) => outcome.status),
    ["ok", "ok", "ok"],
  );
});

test("the safety retention stage runs under a wall-clock budget that fits the schedule", () => {
  // The stage itself (paging, budget, checkpoint, double run) is exercised
  // against the emulator in safety/retentionEngine.emulator-test.ts; here the
  // budget handed to it must leave room for the other stages (teams 120 s,
  // avatar media 240 s) inside the 540 s schedule timeout.
  assert.ok(SAFETY_RETENTION_BUDGET_MS > 0);
  assert.ok(SAFETY_RETENTION_BUDGET_MS + 120_000 + 240_000 <= 540_000 - 30_000);
});

test("RES-07: the schedule declares its timeout, the sanction secret and unwindowed stages", () => {
  const source = readFileSync(
    join(__dirname, "..", "src", "accountDeletionRetentionPurge.ts"),
    "utf8",
  ).replace(/\r\n/g, "\n");
  const schedule = source.slice(source.indexOf("export function createAccountDeletionRetentionPurgeSchedule("));
  assert.match(schedule, /timeoutSeconds: 540/);
  assert.match(schedule, /secrets: \[SANCTION_IDENTITY_HMAC_KEY\]/);
  assert.match(schedule, /maxInstances: 1/);
  // No fixed first-N window is passed to the team purge any more.
  assert.match(schedule, /teams: \(\) => purgeEmptyEventTeams\(firestore\)/);
  assert.match(
    schedule,
    /safetyRetention: \(\) =>\s*runSafetyRetention\(firestore, \{ budgetMs: SAFETY_RETENTION_BUDGET_MS \}\)/,
  );
});

test("OWNER-Q-09: the logged head of a stage error keeps the status and drops every path, link and id", () => {
  const uid = "4212345678";
  const cases: Array<[unknown, string]> = [
    [
      new Error("9 FAILED_PRECONDITION: The query requires an index. You can create it here: https://console.firebase.google.com/v1/r/project/p/firestore/indexes?create_composite=abc"),
      "9 FAILED_PRECONDITION: The query requires an index. You can create it here:",
    ],
    [
      new Error(`5 NOT_FOUND: No document to update: projects/p/databases/(default)/documents/chat_rooms/dm_${uid}_4298765432/messages/m1`),
      "5 NOT_FOUND: No document to update:",
    ],
    [new Error(`cleanup failed for ${uid}`), "cleanup failed for [id]"],
    [new Error("owner Zk3vQ9pLm2XyT7uA1bCd could not be purged"), "owner [id] could not be purged"],
    [new Error(`users/${uid}/deviceTokens is not empty`), ""],
    [new Error("account_deletion_retention_purge_stage_failed:messages,teams"), "account_deletion_retention_purge_stage_failed:messages,teams"],
    [new Error("10 ABORTED: Too much contention on these documents."), "10 ABORTED: Too much contention on these documents."],
    ["plain text 12345678", "plain text [id]"],
    [{ message: uid }, ""],
    [undefined, ""],
  ];
  for (const [error, expected] of cases) {
    const head = safeErrorMessageHead(error);
    assert.equal(head, expected);
    assert.ok(!head.includes(uid) && head.length <= 120);
  }
  // The only error text the schedule logs goes through that function.
  const source = readFileSync(join(__dirname, "..", "src", "accountDeletionRetentionPurge.ts"), "utf8");
  assert.equal((source.match(/\.message\b/g) ?? []).length, 1, "one read of an error message: inside safeErrorMessageHead");
  assert.match(source, /errorMessageHead: safeErrorMessageHead\(error\),/);
  assert.doesNotMatch(source, /String\(error\)|error\.stack|\$\{error\}/);
});
