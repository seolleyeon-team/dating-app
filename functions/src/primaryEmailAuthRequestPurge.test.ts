/**
 * FND-AUTHX-7 — when the residue of a sign-in mail request may be deleted
 * (pure decisions), and that the purge is wired to what the send handler
 * really writes.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { Timestamp } from "firebase-admin/firestore";

import {
  PRIMARY_AUTH_RATE_LIMITS_COLLECTION,
  PRIMARY_AUTH_REQUESTS_COLLECTION,
  isPrimaryAuthRateLimitExpired,
  isPrimaryAuthRequestPurgeable,
} from "./primaryEmailAuthRequestPurge";
import {
  STUDENT_VERIFICATION_DAY_WINDOW_MS,
  STUDENT_VERIFICATION_MINUTE_WINDOW_MS,
  decideStudentVerificationRateLimit,
} from "./studentVerificationEmail";

const NOW = Date.UTC(2026, 11, 12, 3, 0, 0);
const ts = (ms: number) => Timestamp.fromMillis(ms);
const source = (name: string) => readFileSync(join(__dirname, "..", "src", name), "utf8");

test("a reservation is purgeable exactly from its own purgeAt; one the purge cannot date never is", () => {
  assert.equal(isPrimaryAuthRequestPurgeable({ purgeAt: ts(NOW + 1) }, NOW), false);
  assert.equal(isPrimaryAuthRequestPurgeable({ purgeAt: ts(NOW) }, NOW), true);
  assert.equal(isPrimaryAuthRequestPurgeable({ purgeAt: new Date(NOW - 1) }, NOW), true);
  for (const undated of [undefined, {}, { purgeAt: null }, { purgeAt: "2020-01-01" }, { purgeAt: 0 }]) {
    assert.equal(isPrimaryAuthRequestPurgeable(undated as Record<string, unknown> | undefined, NOW), false);
  }
});

test("a rate document expires only when BOTH windows have ended", () => {
  const day = STUDENT_VERIFICATION_DAY_WINDOW_MS;
  const minute = STUDENT_VERIFICATION_MINUTE_WINDOW_MS;
  const state = (dayAgo: number, minuteAgo: number) => ({
    dayWindowStartedAt: ts(NOW - dayAgo),
    minuteWindowStartedAt: ts(NOW - minuteAgo),
  });
  assert.equal(isPrimaryAuthRateLimitExpired(state(day, minute), NOW), true);
  assert.equal(isPrimaryAuthRateLimitExpired(state(day - 1, day - 1), NOW), false, "day window still running");
  assert.equal(isPrimaryAuthRateLimitExpired(state(day, minute - 1), NOW), false, "minute window still running");
  for (const malformed of [
    undefined,
    {},
    { dayWindowStartedAt: ts(NOW - 2 * day) },
    { dayWindowStartedAt: "old", minuteWindowStartedAt: ts(NOW - 2 * day) },
  ]) {
    assert.equal(isPrimaryAuthRateLimitExpired(malformed as Record<string, unknown> | undefined, NOW), false);
  }
});

test("deleting an expired rate document cannot change the next decision", () => {
  const stored = {
    dayWindowStartedAtMs: NOW - STUDENT_VERIFICATION_DAY_WINDOW_MS,
    dayRequestCount: 10,
    minuteWindowStartedAtMs: NOW - STUDENT_VERIFICATION_MINUTE_WINDOW_MS,
    minuteRequestCount: 2,
  };
  assert.equal(
    isPrimaryAuthRateLimitExpired(
      {
        dayWindowStartedAt: ts(stored.dayWindowStartedAtMs),
        minuteWindowStartedAt: ts(stored.minuteWindowStartedAtMs),
      },
      NOW
    ),
    true
  );
  const missing = {
    dayWindowStartedAtMs: null,
    dayRequestCount: 0,
    minuteWindowStartedAtMs: null,
    minuteRequestCount: 0,
  };
  assert.deepEqual(
    decideStudentVerificationRateLimit(stored, NOW),
    decideStudentVerificationRateLimit(missing, NOW)
  );
});

test("the purge names the collections and fields the send handler writes, and runs in the nightly purge schedule", () => {
  const handler = source("primaryEmailAuth.ts");
  assert.ok(handler.includes(`.collection("${PRIMARY_AUTH_REQUESTS_COLLECTION}")`));
  assert.ok(handler.includes(`.collection("${PRIMARY_AUTH_RATE_LIMITS_COLLECTION}")`));
  assert.match(handler, /purgeAt: Timestamp\.fromMillis\(nowMs \+ PRIMARY_AUTH_REQUEST_TTL_MS\)/);
  assert.match(handler, /dayWindowStartedAt: Timestamp\.fromMillis\(/);
  assert.match(handler, /minuteWindowStartedAt: Timestamp\.fromMillis\(/);
  // A step of the nightly token purge schedule, not a function of its own.
  assert.match(
    source("emailLinkTokenPurge.ts"),
    /await runPrimaryAuthRequestPurgeStep\(firestore\);/
  );
  assert.ok(!source("index.ts").includes("purgeExpiredPrimaryAuthRequests"));
  // Counts only: the purge logs its result object and nothing else.
  const purge = source("primaryEmailAuthRequestPurge.ts");
  assert.equal((purge.match(/logger\.(info|warn|error)\(/g) ?? []).length, 1);
  assert.match(purge, /logger\.info\("purgeExpiredPrimaryAuthRequests completed", result\)/);
});
