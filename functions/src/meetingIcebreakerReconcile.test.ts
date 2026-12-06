/**
 * RES-09 unit pins (no Firestore). The behaviour runs against the emulator in
 * meetingIcebreakerReconcile.emulator-test.ts; these pin the shape that the
 * emulator cannot check (the emulator does not enforce composite indexes) and
 * the schedule options.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const read = (rel: string) =>
  readFileSync(join(__dirname, "..", "src", "meetingIcebreaker", rel), "utf8").replace(/\r\n/g, "\n");

test("the overdue query keeps the shape the (isActive, nextPromptAt) collection-group index serves", () => {
  const reconcile = read("reconcile.ts");
  assert.match(
    reconcile,
    /\.collectionGroup\(MEETING_ICEBREAKER_COLLECTIONS\.promptParticipants\)\s*\.where\("isActive", "==", true\)\s*\.where\("nextPromptAt", "<=", cutoff\)\s*\.orderBy\("nextPromptAt", "asc"\)\s*\.limit\(pageSize\)/
  );
  // Exactly one query on the collection group, and no other filter or order.
  assert.equal((reconcile.match(/\.collectionGroup\(/g) ?? []).length, 1);
  assert.equal((reconcile.match(/\.where\(/g) ?? []).length, 2);
  assert.equal((reconcile.match(/\.orderBy\(/g) ?? []).length, 1);
  // Paging continues from the last document instead of re-reading the front.
  assert.match(reconcile, /if \(cursor\) query = query\.startAfter\(cursor\);/);
});

test("the tick runs the paged reconcile with an explicit timeout above its time budget", () => {
  const functions = read("functions.ts");
  const start = functions.indexOf("export const meetingIcebreakerReconcileTick = onSchedule(");
  assert.notEqual(start, -1);
  const tick = functions.slice(start, functions.indexOf("\n);\n", start));
  assert.match(tick, /timeoutSeconds: 300/);
  assert.match(tick, /\.\.\.MEETING_ICEBREAKER_SCHEDULE_OPTIONS/);
  assert.match(tick, /await reconcileOverdueMeetingIcebreakerPrompts\(/);
  assert.doesNotMatch(tick, /loadOverduePromptParticipants/);

  const reconcile = read("reconcile.ts");
  const budget = /const DEFAULT_TIME_BUDGET_MS = ([0-9_]+);/.exec(reconcile);
  assert.ok(budget);
  assert.ok(Number(budget[1].replace(/_/g, "")) < 300_000, "the budget leaves room inside the timeout");
});

test("the fixed-window loader is gone and re-scheduling from reconcile is guarded against overlap", () => {
  const session = read("session.ts");
  assert.doesNotMatch(session, /export async function loadOverduePromptParticipants/);
  assert.doesNotMatch(session, /reconcileBatchLimit/);
  assert.match(session, /onlyIfNextPromptAtOrBeforeMs\?: number;/);
  const reconcile = read("reconcile.ts");
  assert.match(reconcile, /onlyIfNextPromptAtOrBeforeMs: cutoffMs/);
  // A malformed row is never given a made-up stop reason.
  const quarantine = reconcile.slice(
    reconcile.indexOf("export async function quarantineMalformedPromptParticipant("),
    reconcile.indexOf("export async function normalizeOptedOutActivePromptParticipant(")
  );
  assert.doesNotMatch(quarantine, /stopReason/);
  assert.match(quarantine, /reconcileQuarantineReason: reason/);
});
