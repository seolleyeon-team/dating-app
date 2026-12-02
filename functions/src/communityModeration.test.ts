import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import type { Auth } from "firebase-admin/auth";
import { Timestamp, type Firestore } from "firebase-admin/firestore";
import {
  createCommunityModerationCallables,
  MODERATION_DEADLINE_SCHEDULE_OPTIONS,
  createCommunityModerationDeadlineSchedule,
  legacyOverdueAlertIds,
  moderationAlertDeadline,
  moderationAlertId,
  moderationAlertLevel,
  moderationOverdueBucket,
  moderationQueueOf,
} from "./communityModeration";

const indexSource = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8");
const moduleSource = readFileSync(resolve(__dirname, "../src/communityModeration.ts"), "utf8");
const hideJobSource = readFileSync(resolve(__dirname, "../src/communityContentHideJob.ts"), "utf8");
const HOUR = 3600_000;

test("moderation factories expose the production handler contracts (five recovered + RES-03 / RES-24)", () => {
  const callables = createCommunityModerationCallables({
    firestore: {} as Firestore,
    auth: {} as Auth,
  });

  assert.deepEqual(Object.keys(callables).sort(), [
    "decideCommunityReport",
    "getCommunityModerationAccess",
    "getCommunityModerationReport",
    "liftDeletedAccountSanction",
    "listCommunityModerationReports",
    "restoreCommunityAccount",
    "setCommunityReportReviewing",
  ]);
  for (const handler of Object.values(callables)) {
    assert.equal(typeof handler, "function");
  }
  assert.equal(typeof createCommunityModerationDeadlineSchedule({} as Firestore), "function");
});

test("index registers each recovered moderation function export", () => {
  for (const name of [
    "getCommunityModerationAccess",
    "listCommunityModerationReports",
    "setCommunityReportReviewing",
    "decideCommunityReport",
    "restoreCommunityAccount",
    "getCommunityModerationReport",
    "liftDeletedAccountSanction",
  ]) {
    assert.match(indexSource, new RegExp(`export const ${name} = communityModeration\\.`));
  }
  assert.match(
    indexSource,
    /export const checkCommunityModerationDeadlines = createCommunityModerationDeadlineSchedule\(db\);/,
  );
});

test("a deadline alert never carries an undefined deadline (legacy reports have none stored)", () => {
  const derivedMs = Date.UTC(2026, 8, 18, 3, 0, 0);
  const derived = moderationAlertDeadline(undefined, derivedMs);
  assert.ok(derived instanceof Timestamp);
  assert.equal(derived.toMillis(), derivedMs);

  const stored = Timestamp.fromMillis(Date.UTC(2026, 8, 20));
  assert.equal(moderationAlertDeadline(stored, derivedMs), stored);
  // A non-timestamp leftover is not trusted either.
  assert.equal(moderationAlertDeadline("2026-09-20", derivedMs).toMillis(), derivedMs);
});

test("AUD-14: alert level thresholds (20 h, 23 h, deadline) and their boundaries", () => {
  const created = Date.UTC(2026, 10, 20, 3, 0, 0);
  const deadline = created + 24 * HOUR;
  const level = (offset: number) => moderationAlertLevel(created + offset, created, deadline);
  assert.equal(level(0), "new");
  assert.equal(level(15 * 60_000), "new");
  assert.equal(level(15 * 60_000 + 1), null);
  assert.equal(level(20 * HOUR - 1), null);
  assert.equal(level(20 * HOUR), "20h");
  assert.equal(level(23 * HOUR - 1), "20h");
  assert.equal(level(23 * HOUR), "23h");
  assert.equal(level(24 * HOUR - 1), "23h");
  assert.equal(level(24 * HOUR), "overdue");
  assert.equal(level(240 * HOUR), "overdue");
  // no deadline at all: never due; no createdAt: age follows the 24 h SLA
  assert.equal(moderationAlertLevel(created, null, null), null);
  assert.equal(moderationAlertLevel(deadline - HOUR, null, deadline), "23h");
  assert.equal(moderationAlertLevel(deadline - 5 * HOUR, null, deadline), null);
});

test("RES-11: overdue buckets — hourly for 24 h after the deadline, then daily, no double fire at a boundary", () => {
  const deadline = Date.UTC(2026, 10, 21, 3, 10, 0);
  const key = (offsetMs: number) => moderationOverdueBucket(deadline + offsetMs, deadline).key;
  assert.equal(key(0), "h00");
  assert.equal(key(HOUR - 1), "h00");
  assert.equal(key(HOUR), "h01");
  assert.equal(key(23 * HOUR), "h23");
  assert.equal(key(24 * HOUR - 1), "h23", "the last hourly bucket ends where the first daily one begins");
  assert.equal(key(24 * HOUR), "d1");
  assert.equal(key(25 * HOUR), "d1");
  assert.equal(key(48 * HOUR - 1), "d1");
  assert.equal(key(48 * HOUR), "d2");
  assert.equal(key(72 * HOUR), "d3");
  assert.equal(key(240 * HOUR), "d10");
  // the buckets partition the time after the deadline: each one starts where the previous ended
  let previousEnd = deadline;
  const keys = new Set<string>();
  for (let offset = 0; offset <= 240 * HOUR; offset += 15 * 60_000) {
    const bucket = moderationOverdueBucket(deadline + offset, deadline);
    assert.ok(bucket.startMs <= deadline + offset && deadline + offset < bucket.endMs);
    if (!keys.has(bucket.key)) {
      assert.equal(bucket.startMs, previousEnd, bucket.key);
      previousEnd = bucket.endMs;
      keys.add(bucket.key);
    }
  }
  // the 15-minute schedule over exactly 10 days past the deadline: 24 hourly + 10 daily
  assert.equal(keys.size, 34);
});

test("RES-11: alert ids are deterministic in (report, bucket); pre-deadline ids are unchanged", () => {
  const deadline = Date.UTC(2026, 10, 21, 3, 10, 0);
  assert.equal(moderationAlertId("r1", "20h", deadline - 4 * HOUR, deadline), "r1_20h_once");
  assert.equal(moderationAlertId("r1", "23h", deadline - HOUR, deadline), "r1_23h_once");
  assert.equal(moderationAlertId("r1", "overdue", deadline, deadline), "r1_overdue_h00");
  assert.equal(moderationAlertId("r1", "overdue", deadline + 59 * 60_000, deadline), "r1_overdue_h00");
  assert.equal(moderationAlertId("r1", "overdue", deadline + 60 * 60_000, deadline), "r1_overdue_h01");
  assert.equal(moderationAlertId("r1", "overdue", deadline + 30 * HOUR, deadline), "r1_overdue_d1");
  assert.equal(moderationAlertId("r2", "overdue", deadline + 30 * HOUR, deadline), "r2_overdue_d1");
  // anchored on the report's deadline, not on the wall clock: the same instant, two deadlines
  assert.notEqual(
    moderationAlertId("r1", "overdue", deadline + 90 * 60_000, deadline),
    moderationAlertId("r1", "overdue", deadline + 90 * 60_000, deadline + HOUR),
  );
});

test("RES-11: the clock-hour ids of the previous scheme that fall inside a bucket", () => {
  const deadline = Date.UTC(2026, 10, 21, 3, 10, 0);
  const clockHour = (ms: number) => Math.floor(ms / HOUR);
  const hourly = moderationOverdueBucket(deadline + 5 * HOUR + 20 * 60_000, deadline);
  // bucket h05 = [08:10, 09:10): at 08:30 only clock hour 08 can hold an old alert
  assert.deepEqual(
    legacyOverdueAlertIds("r1", hourly, deadline + 5 * HOUR + 20 * 60_000),
    [`r1_overdue_${clockHour(hourly.startMs)}`],
  );
  // at 09:05 the bucket spans two clock hours
  assert.deepEqual(
    legacyOverdueAlertIds("r1", hourly, deadline + 5 * HOUR + 55 * 60_000),
    [`r1_overdue_${clockHour(hourly.startMs)}`, `r1_overdue_${clockHour(hourly.startMs) + 1}`],
  );
  const daily = moderationOverdueBucket(deadline + 47 * HOUR + 59 * 60_000, deadline);
  assert.equal(daily.key, "d1");
  assert.equal(legacyOverdueAlertIds("r1", daily, deadline + 47 * HOUR + 59 * 60_000).length, 25, "bounded: at most 25 lookups");
  // a new id can never collide with an old one (numeric suffix vs h / d prefix)
  assert.ok(!/_overdue_[0-9]+$/.test(moderationAlertId("r1", "overdue", deadline + HOUR, deadline)));
});

test("RES-03: the queue of a report comes from the stored document; Bamboo is never an account report", () => {
  assert.equal(moderationQueueOf({ source: "bamboo_post", contentType: "bamboo_post", contentId: "p", reportKind: "community" }), "bamboo");
  assert.equal(moderationQueueOf({ source: "bamboo_comment", reportKind: "profile" }), "bamboo");
  assert.equal(moderationQueueOf({ source: "profile", reportKind: "profile", contentSnapshot: null }), "account");
  assert.equal(moderationQueueOf({ source: "chat", reportKind: "profile" }), "account");
  // written before reportKind / source existed
  assert.equal(moderationQueueOf({ reporterId: "a", reportedId: "b", status: "pending" }), "account");
  // anything that points at content or is marked community without a Bamboo source is neither
  assert.equal(moderationQueueOf({ source: "profile", contentId: "p1" }), null);
  assert.equal(moderationQueueOf({ source: "profile", contentSnapshot: { content: "x" } }), null);
  assert.equal(moderationQueueOf({ source: "feed", reportKind: "community" }), null);
  assert.equal(moderationQueueOf({ source: "x", contentType: "bamboo_post" }), null);
});

test("RES-12: no operator identifier is written to a client-readable document", () => {
  // hidden public Bamboo documents receive exactly these fields
  const update = hideJobSource.slice(
    hideJobSource.indexOf("transaction.update(document.ref, {"),
    hideJobSource.indexOf("if (page.targets[index].kind"),
  );
  const fields = [...update.matchAll(/^\s+([A-Za-z]+): /gm)].map((match) => match[1]);
  assert.deepEqual(fields, ["isDeleted", "moderationHidden", "moderationActionedAt", "updatedAt"]);
  const code = hideJobSource.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const forbidden of ["moderationActionedBy", "moderationReportId", "moderatorId", "operatorId", "actorId"]) {
    assert.ok(!code.includes(forbidden), forbidden);
  }
  // users/{uid} is owner-readable: the operator fields are only ever deleted there
  for (const field of ["moderationActionedBy", "moderationRestoredBy"]) {
    const writes = [...moduleSource.matchAll(new RegExp(`${field}: ([^,\\n]+)`, "g"))].map((match) => match[1]);
    assert.ok(writes.length > 0, field);
    for (const value of writes) assert.equal(value, "FieldValue.delete()", field);
  }
});

test("AUD-14: the schedule keeps its cadence and has an explicit timeout and memory", () => {
  assert.deepEqual(MODERATION_DEADLINE_SCHEDULE_OPTIONS, {
    schedule: "every 15 minutes", timeZone: "Asia/Seoul", timeoutSeconds: 300, memory: "256MiB",
  });
});

test("AUD-14: the sweep only ever creates alerts (nothing that could reset read state)", () => {
  const sweep = moduleSource.slice(
    moduleSource.indexOf("export async function runCommunityModerationDeadlineSweep"),
    moduleSource.indexOf("export function createCommunityModerationDeadlineSchedule"),
  );
  assert.ok(sweep.includes("batch.create(alerts.doc(id)"));
  assert.ok(sweep.includes("alerts.doc(id).create("));
  for (const forbidden of ["batch.set(", ".doc(id).set(", ".update(", "merge: true", "reports.orderBy(\"createdAt\"", ".delete("]) {
    assert.ok(!sweep.includes(forbidden), forbidden);
  }
});

test("NEW-25: every console callable is App Check enforced and passes the operator gate first", () => {
  const callables = moduleSource.slice(
    moduleSource.indexOf("export function createCommunityModerationCallables"),
    moduleSource.indexOf("export type ModerationAlertLevel"),
  );
  assert.equal(callables.split("onCall(").length - 1, 7);
  // every onCall is wrapped by withAppCheck (optionally with the registry secret), nothing else
  const handlers = callables
    .split(/onCall\(withAppCheck\((?:\{ secrets: \[SANCTION_IDENTITY_HMAC_KEY\] \})?\), async \(request\) => \{/)
    .slice(1);
  assert.equal(handlers.length, 7);
  for (const handler of handlers) {
    assert.match(handler.trimStart().split("\n")[0], /await requireOperations\(firestore, request\.auth\);$/);
  }
  // claim + active admin record + account state (accountStatePolicy)
  assert.ok(moduleSource.includes("auth?.token?.operations !== true"));
  assert.ok(moduleSource.includes("admin.data()?.active !== true"));
  assert.ok(moduleSource.includes("throw accountStateError(state);"));
});
