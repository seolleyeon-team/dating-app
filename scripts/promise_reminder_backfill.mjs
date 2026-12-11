/**
 * RES-01 legacy — one-off backfill of promise reminders that were never
 * scheduled.
 *
 * Before RES-01 the write trigger asked Cloud Tasks for one task at the
 * reminder time. Cloud Tasks refuses a task more than 30 days ahead, the
 * trigger is not retried, and the promise stayed confirmed with no reminder.
 * The trigger only runs when the promise document is written, so such a
 * promise never gets one unless somebody edits it.
 *
 * A candidate is a chat_rooms/{roomId}/promises/{promiseId} that is
 *   - status "confirmed" (a cancelled / rejected / requested promise is not),
 *   - still ahead: its reminder time (dateTime - 1 h) is at least
 *     MIN_LEAD_MS from now,
 *   - without a reminder: no exactReminderTaskToken and no
 *     exactReminderScheduledForMs,
 *   - never reminded: no oneHourReminderSentAt.
 * For each candidate — and for nothing else — the script does what the
 * trigger does (functions/src/promiseReminder.ts): plan the next task with
 * planPromiseReminderTask (a hop of at most 29 days), enqueue it under the
 * deterministic id of buildPromiseReminderTaskId, then store the token.
 * It never lists, changes or deletes a task of another promise, and a promise
 * that has a token or was reminded is not written.
 *
 * ORDER (the script enforces it): the deployed `dispatchPromiseReminder`
 * must be the RES-01 dispatcher. The old dispatcher treats every task as the
 * final one, so a hop task would send the reminder up to 29 days early.
 * Before enqueueing anything the script verifies, read-only:
 *   1. the Cloud Tasks queue of the dispatcher has the retry configuration
 *      the RES-01 source declares (maxAttempts 8, maxDoublings 6, backoff
 *      30 s .. 1800 s) — the queue configuration is written by the same
 *      deploy as the dispatcher's code (the pre-RES-01 queue has 3 / 16 /
 *      3600 s);
 *   2. `dispatchPromiseReminder` and `schedulePromiseReminderTask` were both
 *      updated on or after 2026-11-23 (the day RES-01 landed in source).
 * If either check fails, or cannot be made, `--apply` refuses. A dry run
 * reports the result of the check and what it would do.
 *
 * Safety
 * - Dry run by default; `--apply` also needs `--allow-production` for
 *   production; other projects only through the emulator.
 * - Per promise: the task is enqueued first, then the token is stored in a
 *   transaction that re-reads the promise and re-checks every condition
 *   above. If the promise changed meanwhile nothing is stored and the task
 *   that was enqueued is inert (the dispatcher skips a task whose token is
 *   not the stored one).
 * - Idempotent: a promise with a stored token is not a candidate any more.
 * - A reminder is sent at most once whatever this script does: the
 *   dispatcher marks oneHourReminderSentAt in the transaction that decides
 *   to send.
 * - Output is counts only. No room id, promise id, uid, place or time.
 *
 * Usage
 *   (cd functions && npm run build)
 *   node scripts/promise_reminder_backfill.mjs --project seolleyeon-final
 *   node scripts/promise_reminder_backfill.mjs --project seolleyeon-final \
 *     --apply --allow-production
 * Emulator
 *   firebase emulators:exec --only firestore --project demo-blindx-reminders \
 *     "node --test scripts/promise_reminder_backfill.emulator-test.mjs"
 */
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PRODUCTION_PROJECTS = new Set(["seolleyeon-final"]);
export const ALLOWED_PROJECTS = new Set([...PRODUCTION_PROJECTS, "demo-blindx-reminders"]);
/** The retryConfig of dispatchPromiseReminder in functions/src/index.ts (RES-01). */
export const RES01_QUEUE_RETRY = { maxAttempts: 8, maxDoublings: 6, minBackoffSeconds: 30, maxBackoffSeconds: 1800 };
/** RES-01 landed in source on this day; a function updated earlier cannot contain it. */
export const RES01_SOURCE_DATE_MS = Date.UTC(2026, 10, 23);
/** A reminder closer than this is left alone: its task could fire before the token is stored. */
export const MIN_LEAD_MS = 10 * 60 * 1000;
const REGION = "asia-northeast3";
const PAGE = 200;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** An error whose message is written by this script (never a document path). */
export class UsageError extends Error {}

export function parseArgs(argv) {
  const options = { projectId: "", apply: false, allowProduction: false, maxScan: 20000, lib: "", help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new UsageError(`${arg} requires a value`);
      i += 1;
      return v;
    };
    switch (arg) {
      case "--help": case "-h": options.help = true; break;
      case "--dry-run": options.apply = false; break;
      case "--apply": options.apply = true; break;
      case "--allow-production": options.allowProduction = true; break;
      case "--project": options.projectId = value(); break;
      case "--lib": options.lib = value(); break;
      case "--max-scan": {
        const parsed = Number(value());
        if (!Number.isInteger(parsed) || parsed < 1) throw new UsageError("--max-scan must be an integer >= 1");
        options.maxScan = parsed;
        break;
      }
      default: throw new UsageError(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

export function assertRunnable(options, env = process.env) {
  if (!options.projectId) throw new UsageError("--project is required");
  if (!ALLOWED_PROJECTS.has(options.projectId)) {
    throw new UsageError(`--project ${options.projectId} is not in the allowlist`);
  }
  if (!options.apply) return;
  if (env.FIRESTORE_EMULATOR_HOST) return;
  if (PRODUCTION_PROJECTS.has(options.projectId) && !options.allowProduction) {
    throw new UsageError("refusing to write to production without --allow-production");
  }
  if (!PRODUCTION_PROJECTS.has(options.projectId)) {
    throw new UsageError("non-production projects may only be written through the emulator");
  }
}

const require = createRequire(import.meta.url);

function loadAdmin(projectId) {
  const admin = require("../functions/node_modules/firebase-admin");
  if (admin.apps.length === 0) admin.initializeApp({ projectId });
  if (admin.app().options.projectId !== projectId) {
    throw new UsageError("the default firebase-admin app belongs to another project");
  }
  return admin;
}

function loadReminderLib(options) {
  const file = path.resolve(REPO_ROOT, options.lib || "functions/lib", "promiseReminder.js");
  try {
    return require(file);
  } catch (error) {
    throw new UsageError(`compiled functions not found (promiseReminder.js): build them or pass --lib <dir> [${error?.code ?? "error"}]`);
  }
}

const seconds = (duration) => (typeof duration === "string" && /^\d+(\.\d+)?s$/.test(duration) ? Number(duration.slice(0, -1)) : null);

/**
 * Decides from what the two read-only API answers say whether the deployed
 * dispatcher is the RES-01 one. Pure.
 */
export function evaluateDeployment({ queue, dispatcher, trigger }) {
  const retry = queue?.retryConfig ?? {};
  const queueRetryConfigMatches =
    retry.maxAttempts === RES01_QUEUE_RETRY.maxAttempts &&
    retry.maxDoublings === RES01_QUEUE_RETRY.maxDoublings &&
    seconds(retry.minBackoff) === RES01_QUEUE_RETRY.minBackoffSeconds &&
    seconds(retry.maxBackoff) === RES01_QUEUE_RETRY.maxBackoffSeconds;
  const updatedAfter = (fn) => {
    const at = Date.parse(fn?.updateTime ?? "");
    return Number.isFinite(at) && at >= RES01_SOURCE_DATE_MS;
  };
  const dispatcherUpdatedSinceRes01 = updatedAfter(dispatcher);
  const triggerUpdatedSinceRes01 = updatedAfter(trigger);
  const verified = queueRetryConfigMatches && dispatcherUpdatedSinceRes01 && triggerUpdatedSinceRes01;
  return {
    verified,
    queueRetryConfigMatches,
    dispatcherUpdatedSinceRes01,
    triggerUpdatedSinceRes01,
    reason: verified
      ? "res01_dispatcher_deployed"
      : !queueRetryConfigMatches
        ? "queue_retry_config_is_not_res01"
        : !dispatcherUpdatedSinceRes01
          ? "dispatcher_older_than_res01"
          : "trigger_older_than_res01",
  };
}

/** Read-only GETs against the Cloud Tasks and Cloud Functions APIs. */
async function probeDeployedDispatcher(projectId, env) {
  if (env.FIRESTORE_EMULATOR_HOST) {
    return { verified: false, reason: "emulator_has_no_deployed_dispatcher" };
  }
  try {
    const { GoogleAuth } = require("../functions/node_modules/google-auth-library");
    const client = await new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] }).getClient();
    const get = async (url) => (await client.request({ url, method: "GET" })).data;
    const location = `projects/${projectId}/locations/${REGION}`;
    const [queue, dispatcher, trigger] = await Promise.all([
      get(`https://cloudtasks.googleapis.com/v2/${location}/queues/dispatchPromiseReminder`),
      get(`https://cloudfunctions.googleapis.com/v2/${location}/functions/dispatchPromiseReminder`),
      get(`https://cloudfunctions.googleapis.com/v2/${location}/functions/schedulePromiseReminderTask`),
    ]);
    return evaluateDeployment({ queue, dispatcher, trigger });
  } catch {
    return { verified: false, reason: "deployment_could_not_be_read" };
  }
}

function cloudTasksEnqueue(admin, queuePath) {
  const { getFunctions } = require("../functions/node_modules/firebase-admin/lib/functions/index.js");
  return async (payload, { delaySeconds, taskId }) => {
    try {
      await getFunctions(admin.app()).taskQueue(queuePath).enqueue(payload, {
        scheduleDelaySeconds: delaySeconds,
        dispatchDeadlineSeconds: 180,
        id: taskId,
      });
    } catch (error) {
      // Deterministic id: "already exists" means the task is there.
      if (error?.code === "functions/task-already-exists") return;
      throw error;
    }
  };
}

const toMillis = (value) => {
  if (value && typeof value.toMillis === "function") return value.toMillis();
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value).getTime();
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
};

/** Why a promise is, or is not, a backfill candidate. Pure. */
export function classifyPromise(lib, data, nowMs) {
  const status = typeof data?.status === "string" ? data.status.trim().toLowerCase() : "";
  if (status !== "confirmed") return { kind: "notConfirmed" };
  if (data.oneHourReminderSentAt != null) return { kind: "alreadySent" };
  const hasToken = typeof data.exactReminderTaskToken === "string" && data.exactReminderTaskToken.trim().length > 0;
  if (hasToken || data.exactReminderScheduledForMs != null) return { kind: "alreadyScheduled" };
  const dateTimeMs = toMillis(data.dateTime);
  if (dateTimeMs == null) return { kind: "invalidDateTime" };
  const scheduledForMs = lib.buildReminderScheduledForMs(dateTimeMs);
  if (scheduledForMs <= nowMs) return { kind: "past" };
  if (scheduledForMs - nowMs < MIN_LEAD_MS) return { kind: "tooClose" };
  return { kind: "candidate", scheduledForMs };
}

export async function run(options, env = process.env, deps = {}) {
  const admin = loadAdmin(options.projectId);
  const db = admin.firestore();
  const { FieldPath, FieldValue } = admin.firestore;
  const lib = loadReminderLib(options);
  const now = deps.now ?? Date.now;
  const dispatcher = await (deps.probeDeployment ?? probeDeployedDispatcher)(options.projectId, env);
  if (options.apply && dispatcher?.verified !== true) {
    throw new UsageError(
      `refusing to enqueue: the deployed dispatchPromiseReminder is not verified as the RES-01 dispatcher (${dispatcher?.reason ?? "unknown"}); deploy dispatchPromiseReminder and schedulePromiseReminderTask first`
    );
  }
  const enqueue = deps.enqueue ?? cloudTasksEnqueue(admin, lib.PROMISE_REMINDER_QUEUE_PATH);
  const newTaskToken = deps.newTaskToken ?? (() => randomBytes(16).toString("hex"));

  const counts = {
    scanned: 0, notPromiseOfAChatRoom: 0, notConfirmed: 0, alreadySent: 0, alreadyScheduled: 0,
    invalidDateTime: 0, past: 0, tooClose: 0, candidates: 0, byPlan: { final: 0, hop: 0 },
    wouldEnqueue: 0, enqueued: 0, stored: 0, changedMeanwhile: 0, failed: 0, truncated: false,
  };

  let cursor = null;
  scan: for (;;) {
    let query = db.collectionGroup("promises").orderBy(FieldPath.documentId()).limit(PAGE);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    for (const doc of page.docs) {
      if (counts.scanned >= options.maxScan) {
        counts.truncated = true;
        break scan;
      }
      counts.scanned += 1;
      const segments = doc.ref.path.split("/");
      if (segments.length !== 4 || segments[0] !== "chat_rooms") {
        counts.notPromiseOfAChatRoom += 1;
        continue;
      }
      const [, roomId, , promiseId] = segments;
      const verdict = classifyPromise(lib, doc.data(), now());
      if (verdict.kind !== "candidate") {
        counts[verdict.kind] += 1;
        continue;
      }
      counts.candidates += 1;
      const nowMs = now();
      const plan = lib.planPromiseReminderTask({ nowMs, scheduledForMs: verdict.scheduledForMs });
      counts.byPlan[plan.kind] += 1;
      if (!options.apply) {
        counts.wouldEnqueue += 1;
        continue;
      }
      try {
        const taskToken = newTaskToken();
        // Same order as the trigger: the task first, the token second.
        await enqueue(
          { roomId, promiseId, taskToken, scheduledForMs: verdict.scheduledForMs, hop: 0 },
          { delaySeconds: plan.delaySeconds, taskId: lib.buildPromiseReminderTaskId({ roomId, promiseId, taskToken, hop: 0 }) }
        );
        counts.enqueued += 1;
        const stored = await db.runTransaction(async (tx) => {
          const fresh = await tx.get(doc.ref);
          if (!fresh.exists) return false;
          const again = classifyPromise(lib, fresh.data(), now());
          if (again.kind !== "candidate" || again.scheduledForMs !== verdict.scheduledForMs) return false;
          tx.update(doc.ref, {
            exactReminderScheduledForMs: verdict.scheduledForMs,
            exactReminderTaskToken: taskToken,
            exactReminderHop: 0,
            exactReminderNextRunAtMs: plan.runAtMs,
            exactReminderTaskCreatedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
          return true;
        });
        if (stored) counts.stored += 1;
        else counts.changedMeanwhile += 1;
      } catch {
        counts.failed += 1;
      }
    }
    if (page.size < PAGE) break;
    cursor = page.docs[page.docs.length - 1];
  }

  return { project: options.projectId, mode: options.apply ? "apply" : "dry-run", dispatcher, ...counts };
}

export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log("See the header of scripts/promise_reminder_backfill.mjs");
    return null;
  }
  assertRunnable(options, env);
  const report = await run(options, env, deps);
  console.log(JSON.stringify(report, null, 2));
  if (report.failed > 0) process.exitCode = 1;
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    // Only this script's own messages are printed: a Firestore error text can
    // carry a document path.
    console.error(`promise_reminder_backfill failed: ${error instanceof UsageError ? error.message : error?.code ?? "error"}`);
    process.exit(1);
  });
}
