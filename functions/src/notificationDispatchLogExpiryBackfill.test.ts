/**
 * OWNER-Q-09 (a) — expiry back-fill: pure parts and the CLI's argument guard.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { Timestamp } from "firebase-admin/firestore";

import {
  DISPATCH_LOG_TTL_GRACE_MS,
  backfilledExpireAtMs,
} from "./notificationDispatchLogExpiryBackfill";
import {
  DispatchLogExpiryCliUsageError,
  parseArgs,
} from "./notificationDispatchLogExpiryBackfillCli";
import { NOTIFICATION_DISPATCH_LOG_RETENTION_MS } from "./shared/notify";

const DAY = 24 * 60 * 60 * 1000;

test("a back-filled expiry is the record's own creation + 90 days; without a creation time, the run + 90 days", () => {
  const now = Date.UTC(2026, 11, 23);
  const created = Timestamp.fromMillis(now - 200 * DAY);
  assert.equal(NOTIFICATION_DISPATCH_LOG_RETENTION_MS, 90 * DAY);
  assert.equal(backfilledExpireAtMs(created, now), now - 110 * DAY);
  for (const missing of [undefined, null, "2026-01-01", 123, {}]) {
    assert.equal(backfilledExpireAtMs(missing, now), now + 90 * DAY);
  }
  assert.equal(DISPATCH_LOG_TTL_GRACE_MS, 3 * DAY);
});

test("CLI: the default is a dry run; a write outside the emulator needs --allow-production and --expect", () => {
  const production = {};
  const emulator = { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" };
  assert.deepEqual(parseArgs(["--project", "p"], production), {
    project: "p",
    apply: false,
    allowProduction: false,
    expect: null,
  });
  assert.equal(parseArgs(["--project", "p", "--dry-run"], production).apply, false);
  // --allow-production alone never turns a dry run into a write.
  assert.equal(parseArgs(["--project", "p", "--allow-production"], production).apply, false);

  assert.throws(() => parseArgs(["--project", "p", "--apply"], production), /--allow-production/);
  assert.throws(
    () => parseArgs(["--project", "p", "--apply", "--allow-production"], production),
    /--expect/
  );
  assert.throws(() => parseArgs(["--project", "p", "--apply", "--expect", "3"], production), /--allow-production/);
  assert.deepEqual(
    parseArgs(["--project", "p", "--apply", "--expect", "3", "--allow-production"], production),
    { project: "p", apply: true, allowProduction: true, expect: 3 }
  );
  // The emulator rehearsal needs neither.
  assert.equal(parseArgs(["--project", "demo-x", "--apply"], emulator).apply, true);

  for (const bad of [[], ["--apply"], ["--project", "p", "--expect", "-1"], ["--project", "p", "--expect", "x"], ["--project", "p", "--delete"]]) {
    assert.throws(() => parseArgs(bad, production), DispatchLogExpiryCliUsageError);
  }
});
