import assert from "node:assert/strict";
import test from "node:test";

import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  purgeExpiredSanctionIdentityBatches,
  RETENTION_PURGE_STAGE_ORDER,
  RetentionPurgeStageError,
  runAccountDeletionRetentionPurgeStages,
  SANCTION_IDENTITY_PURGE_MAX_BATCHES,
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
    sanctionIdentities: async () => {
      ran.push("sanctionIdentities");
      return { deleted: 0 };
    },
  });
  assert.deepEqual(ran, ["messages", "teams", "avatarMedia", "sanctionIdentities"]);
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
    sanctionIdentities: async () => (ran.push("sanctionIdentities"), { deleted: 0 }),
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
    sanctionIdentities: async () => ({ deleted: 0 }),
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
    sanctionIdentities: async () => ({ deleted: 0 }),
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
    sanctionIdentities: async () => ({ deleted: 2 }),
  });
  assert.deepEqual(summary.failedStages, ["avatarMedia"]);
  assert.equal(summary.outcomes[0].status, "ok");
  assert.equal(summary.outcomes[1].status, "ok");
  // The stage behind the failing one still ran.
  assert.deepEqual(summary.outcomes[3], {
    stage: "sanctionIdentities",
    status: "ok",
    result: { deleted: 2 },
  });
});

test("a failing sanction identity stage is isolated and surfaced like any other", async () => {
  const summary = await runAccountDeletionRetentionPurgeStages({
    messages: async () => ({ purged: 1 }),
    teams: async () => ({ purged: 1 }),
    avatarMedia: async () => ({ purged: 1 }),
    sanctionIdentities: async () => {
      throw new Error("registry unavailable");
    },
  });
  assert.deepEqual(summary.failedStages, ["sanctionIdentities"]);
  assert.deepEqual(
    summary.outcomes.slice(0, 3).map((outcome) => outcome.status),
    ["ok", "ok", "ok"],
  );
});

test("the sanction identity purge runs bounded batches and stops when a batch is not full", async () => {
  const limits: number[] = [];
  const drained = await purgeExpiredSanctionIdentityBatches(async (limit) => {
    limits.push(limit);
    return limits.length < 3 ? limit : 7;
  });
  assert.deepEqual(drained, { deleted: 807, batches: 3, exhausted: true });
  assert.ok(limits.every((limit) => limit === 400));

  let calls = 0;
  const capped = await purgeExpiredSanctionIdentityBatches(async (limit) => {
    calls += 1;
    return limit;
  });
  assert.equal(calls, SANCTION_IDENTITY_PURGE_MAX_BATCHES, "a backlog cannot keep the run going forever");
  assert.equal(capped.exhausted, false);
  assert.equal(capped.deleted, 400 * SANCTION_IDENTITY_PURGE_MAX_BATCHES);

  const empty = await purgeExpiredSanctionIdentityBatches(async () => 0);
  assert.deepEqual(empty, { deleted: 0, batches: 1, exhausted: true });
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
  assert.match(schedule, /purgeExpiredSanctionIdentities\(firestore, \{ limit \}\)/);
});
