import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import type { Auth } from "firebase-admin/auth";
import { Timestamp, type Firestore } from "firebase-admin/firestore";
import {
  createCommunityModerationCallables,
  DEFAULT_MODERATION_CATEGORY_CODE,
  MODERATION_APPEAL_CHANNEL,
  MODERATION_DEADLINE_SCHEDULE_OPTIONS,
  MODERATION_CATEGORY_CODES,
  moderationCategoryCode,
  createCommunityModerationDeadlineSchedule,
  legacyOverdueAlertIds,
  moderationAlertDeadline,
  moderationAlertId,
  moderationAlertLevel,
  moderationOverdueBucket,
  moderationQueueOf,
  MAX_TEMPORARY_SUSPENSION_MS,
  MIN_TEMPORARY_SUSPENSION_MS,
  REPORT_FINDING_CODES,
  reportFinding,
  reportRestrictionId,
  reportSanctionId,
  reporterSanctionId,
  temporarySuspensionEnd,
} from "./communityModeration";

const indexSource = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8");
const moduleSource = readFileSync(resolve(__dirname, "../src/communityModeration.ts"), "utf8");
const hideJobSource = readFileSync(resolve(__dirname, "../src/communityContentHideJob.ts"), "utf8");
const safetyConsoleSource = readFileSync(resolve(__dirname, "../src/communityModerationSafety.ts"), "utf8");
const safetyStoreSource = readFileSync(resolve(__dirname, "../src/safety/store.ts"), "utf8");
const accountStateSource = readFileSync(resolve(__dirname, "../src/accountStatePolicy.ts"), "utf8");
const HOUR = 3600_000;

test("moderation factories expose the production handler contracts (five recovered + RES-03 / RES-24)", () => {
  const callables = createCommunityModerationCallables({
    firestore: {} as Firestore,
    auth: {} as Auth,
  });

  assert.deepEqual(Object.keys(callables).sort(), [
    "decideCommunityReport",
    "decideCommunityReporterSanction",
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
  // FND-MOD2-2: a public Bamboo document is written in exactly two places
  // (hide, restore) and receives exactly these fields — no time, no report
  // reference, nothing of the operator.
  const code = hideJobSource.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const publicWrites = [...code.matchAll(/transaction\.update\(document\.ref, \{([\s\S]*?)\}\);/g)].map((match) => match[1]);
  assert.equal(publicWrites.length, 2);
  for (const write of publicWrites) {
    assert.deepEqual([...write.matchAll(/([A-Za-z]+): /g)].map((match) => match[1]), ["isDeleted", "moderationHidden"]);
    assert.ok(!/serverTimestamp|Timestamp|Date/.test(write), write);
  }
  assert.equal([...code.matchAll(/transaction\.(set|create|update|delete)\(document\.ref/g)].length, 2, "no other write to a public document");
  for (const forbidden of ["moderationActionedBy", "moderationReportId", "moderationActionedAt", "moderatorId", "operatorId", "actorId"]) {
    assert.ok(!code.includes(forbidden), forbidden);
  }
  // users/{uid} is owner-readable: the operator fields are only ever deleted there
  for (const field of ["moderationActionedBy", "moderationRestoredBy"]) {
    const writes = [...moduleSource.matchAll(new RegExp(`${field}: ([^,\\n]+)`, "g"))].map((match) => match[1]);
    assert.ok(writes.length > 0, field);
    for (const value of writes) assert.equal(value, "FieldValue.delete()", field);
  }
});

test("FND-MOD2-5: users/{uid} never receives operator free text; the user-visible reason is a fixed code", () => {
  // The free-text fields are only ever deleted on the owner-readable document.
  for (const field of ["moderationActionReason", "moderationRestoreReason"]) {
    const writes = [...moduleSource.matchAll(new RegExp(`${field}: ([^,\n]+)`, "g"))].map((match) => match[1]);
    assert.ok(writes.length >= 1, field);
    for (const value of writes) assert.equal(value, "FieldValue.delete()", field);
  }
  // MOD M1: the sanction is written to users/{uid} by the safety store
  // (restrictionPatch) and removed by the shared restore patch; the console
  // itself only writes the two restore markers / the pre-store restore.
  // No value on any of these writes is the operator's text or names anyone.
  const accountWrites = [...moduleSource.matchAll(/transaction\.set\((accountRef|userRef), \{([\s\S]*?)\}, \{ merge: true \}\);/g)].map((match) => match[2]);
  assert.equal(accountWrites.length, 2);
  const restrictionPatch = safetyStoreSource.slice(
    safetyStoreSource.indexOf("function restrictionPatch("), safetyStoreSource.indexOf("function restorePatch("));
  const restorePatch = accountStateSource.slice(
    accountStateSource.indexOf("export function endedSuspensionRestorePatch("),
    accountStateSource.indexOf("export async function normaliseEndedTimedSuspension("));
  assert.ok(restrictionPatch.length > 200 && restorePatch.length > 200);
  assert.match(safetyStoreSource, /function restorePatch\(nowMs: number\): Record<string, unknown> \{\s*\/\/[^\n]*\n\s*return endedSuspensionRestorePatch\(nowMs\);/);
  for (const write of [...accountWrites, restrictionPatch, restorePatch]) {
    const code = write.replace(/^\s*(\/\/|\*|\/\*).*$/gm, "");
    assert.ok(!/reason(?!Code)/i.test(code.replace(/moderation[A-Za-z]*Reason[A-Za-z]*: FieldValue\.delete\(\)/g, "")), write);
    assert.ok(!/operatorId|actorId|reporterId|reportId/.test(code), write);
  }
  for (const patch of [restrictionPatch, restorePatch]) {
    for (const field of ["moderationActionReason", "moderationRestoreReason", "moderationActionedBy", "moderationRestoredBy"]) {
      assert.ok(patch.includes(`${field}: FieldValue.delete()`), field);
    }
  }
  assert.match(restrictionPatch, /moderationCategoryCode: restriction\.categoryCode/);
  assert.match(restrictionPatch, /moderationAppealChannel: SAFETY_APPEAL_CHANNEL/);
  // The notice ends with the sanction.
  for (const field of ["moderationCategoryCode", "moderationAppealChannel", "suspensionEndsAt", "moderationSanctionId"]) {
    assert.ok(restorePatch.includes(`${field}: FieldValue.delete()`), field);
  }
  // The console confirms every sanction through the store, never by writing the account itself.
  assert.ok(moduleSource.includes("confirmSafetySanction(firestore, {"));
  assert.ok(!/status: decision === "ban"/.test(moduleSource));
  // The code is a closed list; anything else is refused, nothing is passed through.
  assert.equal(moderationCategoryCode(undefined), DEFAULT_MODERATION_CATEGORY_CODE);
  assert.equal(moderationCategoryCode(""), DEFAULT_MODERATION_CATEGORY_CODE);
  for (const code of MODERATION_CATEGORY_CODES) {
    assert.equal(moderationCategoryCode(code), code);
    assert.match(code, /^[a-z_]{1,40}$/);
  }
  for (const bad of ["신고자 김OO 제보", "harassment ", "HARASSMENT", 1, {}, ["harassment"]]) {
    assert.equal(moderationCategoryCode(bad), undefined);
  }
  // M5: the appeal goes to the in-app appeal form (submitSafetyAppeal /
  // submitSafetyAppealWithTicket), not to the support inquiry, which stays
  // behind the active-account gate.
  assert.equal(MODERATION_APPEAL_CHANNEL, "in_app_appeal");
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
  assert.equal(callables.split("onCall(").length - 1, 8);
  // every onCall is wrapped by withAppCheck (optionally with the registry secret), nothing else
  const handlers = callables
    .split(/onCall\(withAppCheck\((?:\{ secrets: \[SANCTION_IDENTITY_HMAC_KEY\] \})?\), async \(request\) => \{/)
    .slice(1);
  assert.equal(handlers.length, 8);
  for (const handler of handlers) {
    assert.match(handler.trimStart().split("\n")[0], /await requireOperations\(firestore, request\.auth\);$/);
  }
  // The second console file (M4 / M5): same wrapper, same first statement.
  // 11 = the nine of M4 / M5 + listCommunityHiddenContent and
  // decideCommunityHiddenContent (FND-MOD-3 / FND-MOD-4), both operator-only.
  assert.equal(safetyConsoleSource.split("onCall(").length - 1, 11);
  const safetyHandlers = safetyConsoleSource.split(/onCall\(withAppCheck\(\), async \(request\) => \{/).slice(1);
  assert.equal(safetyHandlers.length, 11);
  for (const handler of safetyHandlers) {
    assert.match(handler.trimStart().split("\n")[0], /await requireOperations\(firestore, request\.auth\);$/);
  }
  assert.ok(safetyConsoleSource.includes("requireOperations, record, text"));
  // claim + active admin record + account state (accountStatePolicy)
  assert.ok(moduleSource.includes("auth?.token?.operations !== true"));
  assert.ok(moduleSource.includes("admin.data()?.active !== true"));
  assert.ok(moduleSource.includes("throw accountStateError(state);"));
});

// ---- MOD M1 / M4: pure decision helpers --------------------------------------

test("M1 a temporary suspension end is exactly one of endsAt / durationHours, at least one hour and at most 365 days away", () => {
  const now = Date.UTC(2026, 11, 6, 3, 0, 0);
  const detailOf = (input: { endsAt?: unknown; durationHours?: unknown }) => {
    try {
      temporarySuspensionEnd(input, now);
    } catch (error) {
      const e = error as { code?: string; details?: { detail?: string } };
      return `${e.code}:${e.details?.detail}`;
    }
    return "ok";
  };
  assert.equal(temporarySuspensionEnd({ durationHours: 1 }, now), now + HOUR);
  assert.equal(temporarySuspensionEnd({ durationHours: 72 }, now), now + 72 * HOUR);
  assert.equal(temporarySuspensionEnd({ durationHours: 365 * 24 }, now), now + MAX_TEMPORARY_SUSPENSION_MS);
  assert.equal(temporarySuspensionEnd({ endsAt: now + MIN_TEMPORARY_SUSPENSION_MS }, now), now + HOUR);
  assert.equal(temporarySuspensionEnd({ endsAt: now + 7 * 24 * HOUR, durationHours: null }, now), now + 7 * 24 * HOUR);
  // neither, or both: an end is never implied and never ambiguous
  assert.equal(detailOf({}), "invalid-argument:suspension_end_required");
  assert.equal(detailOf({ endsAt: null, durationHours: undefined }), "invalid-argument:suspension_end_required");
  assert.equal(detailOf({ endsAt: now + 2 * HOUR, durationHours: 2 }), "invalid-argument:suspension_end_required");
  // not a number
  for (const endsAt of ["2027-01-01", now + 0.5, Number.NaN, Number.POSITIVE_INFINITY, {}, true]) {
    assert.equal(detailOf({ endsAt }), "invalid-argument:suspension_end_invalid", String(endsAt));
  }
  for (const durationHours of ["24", 0, -1, Number.NaN, Number.POSITIVE_INFINITY, {}]) {
    assert.equal(detailOf({ durationHours }), "invalid-argument:suspension_duration_invalid", String(durationHours));
  }
  // out of bounds: too short, in the past, open-ended in practice
  assert.equal(detailOf({ endsAt: now + HOUR - 1 }), "invalid-argument:suspension_end_out_of_bounds");
  assert.equal(detailOf({ endsAt: now - HOUR }), "invalid-argument:suspension_end_out_of_bounds");
  assert.equal(detailOf({ endsAt: now + MAX_TEMPORARY_SUSPENSION_MS + 1 }), "invalid-argument:suspension_end_out_of_bounds");
  assert.equal(detailOf({ durationHours: 0.5 }), "invalid-argument:suspension_end_out_of_bounds");
  assert.equal(detailOf({ durationHours: 365 * 24 + 1 }), "invalid-argument:suspension_end_out_of_bounds");
});

test("M1 the idempotency key of a decision is derived from the report: one id per report and purpose, a valid document id, no report id in it", () => {
  const ids = (reportId: string) => [reportSanctionId(reportId), reportRestrictionId(reportId), reporterSanctionId(reportId)];
  const first = ids("report_A");
  assert.deepEqual(ids("report_A"), first, "deterministic");
  assert.equal(new Set([...first, ...ids("report_B")]).size, 6, "distinct per report and per purpose");
  assert.match(first[0], /^rs_[0-9a-f]{40}$/);
  assert.match(first[1], /^ri_[0-9a-f]{40}$/);
  assert.match(first[2], /^rp_[0-9a-f]{40}$/);
  for (const id of ids("a/b c@yonsei.ac.kr")) {
    assert.match(id, /^[A-Za-z0-9_-]{1,128}$/, "safe as a document id whatever the report id is");
    assert.ok(!id.includes("yonsei"));
  }
});

test("M4 a dismissal finding is a closed list; a missing one is 'unspecified' and never makes a reporter sanctionable", () => {
  assert.deepEqual([...REPORT_FINDING_CODES], [
    "insufficient_evidence", "factually_wrong", "good_faith_mistake", "deliberately_false", "repeated_malicious",
  ]);
  for (const code of REPORT_FINDING_CODES) assert.equal(reportFinding(code), code);
  for (const missing of [undefined, null, ""]) assert.equal(reportFinding(missing), "unspecified");
  for (const invalid of ["Deliberately_False", "liar", "unspecified ", 1, {}, ["deliberately_false"]]) {
    assert.equal(reportFinding(invalid), undefined, String(invalid));
  }
  // The reporter-sanction callable accepts only the two findings that state intent.
  assert.match(moduleSource, /신고자 제재는 '고의적 허위 신고' 또는 '반복적 악의 신고'로 기각된 신고에 대해서만 결정할 수 있어요\./);
});
