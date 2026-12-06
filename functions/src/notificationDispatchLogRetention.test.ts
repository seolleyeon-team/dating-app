/**
 * AUD-25 (notificationDispatchLog retention) — unit pins, no Firestore.
 *
 * A Firestore TTL policy on `expireAt` (owner decision; not configured from
 * source) may delete a record 90 days after its push. That is only safe while
 *   1. the record holds what this test says it holds (no notification text,
 *      no device token), and
 *   2. nothing reads the collection in a way that needs a record older than
 *      the retention.
 * Both are pinned here: a new field or a new reader fails this test and forces
 * the retention policy to be looked at again.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

import { NOTIFICATION_DISPATCH_LOG_RETENTION_MS } from "./shared/notify";

const SRC = join(__dirname, "..", "src");
const DAY = 24 * 60 * 60 * 1000;

function read(rel: string): string {
  return readFileSync(join(SRC, rel), "utf8").replace(/\r\n/g, "\n");
}

function productionSources(dir: string = SRC): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      out.push(...productionSources(full));
    } else if (
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".emulator-test.ts") &&
      !entry.name.endsWith(".d.ts")
    ) {
      out.push(relative(SRC, full).replace(/\\/g, "/"));
    }
  }
  return out.sort();
}

test("the retention is 90 days", () => {
  assert.equal(NOTIFICATION_DISPATCH_LOG_RETENTION_MS, 90 * DAY);
});

test("a dispatch record stores key, type, recipient uids and two timestamps — nothing else", () => {
  const notify = read("shared/notify.ts");
  const start = notify.indexOf("export async function sendPushOnce(");
  assert.notEqual(start, -1);
  const body = notify.slice(start);
  const setStart = body.indexOf("tx.set(ref, {");
  assert.notEqual(setStart, -1, "sendPushOnce writes the record in its transaction");
  const setEnd = body.indexOf("\n    });", setStart);
  assert.notEqual(setEnd, -1);
  const record = body
    .slice(setStart + "tx.set(ref, {".length, setEnd)
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  const fields = [...record.matchAll(/^ {6}([A-Za-z]+)\b[:,]/gm)].map((match) => match[1]).sort();
  assert.deepEqual(fields, ["createdAt", "expireAt", "key", "type", "userIds"]);
  // No notification text and no device token ever reaches the log.
  assert.doesNotMatch(record, /payload\.title|payload\.body|token/i);
  assert.match(
    record,
    /expireAt: Timestamp\.fromMillis\(\s*Date\.now\(\) \+ NOTIFICATION_DISPATCH_LOG_RETENTION_MS\s*\)/
  );
});

test("the collection is touched by exactly two production modules", () => {
  const users = productionSources().filter((rel) =>
    /collection\(\s*"notificationDispatchLog"\s*\)/.test(read(rel))
  );
  assert.deepEqual(users, ["blindMeeting/ops.ts", "shared/notify.ts"]);
});

test("the only writer / dedupe reader is a point lookup by key inside sendPushOnce", () => {
  const notify = read("shared/notify.ts");
  const uses = notify.match(/collection\(\s*"notificationDispatchLog"\s*\)/g) ?? [];
  assert.equal(uses.length, 1);
  assert.match(
    notify,
    /const ref = db\(\)\.collection\("notificationDispatchLog"\)\.doc\(idempotencyKey\);/
  );
  // Dedupe asks "does the record exist": a record removed after the retention
  // simply makes the key usable again; no code compares against its age.
  const start = notify.indexOf("export async function sendPushOnce(");
  const fn = notify.slice(start);
  assert.match(fn, /if \(snap\.exists\) return false;/);
  assert.doesNotMatch(fn, /snap\.get\(|snap\.data\(/);
});

test("the ops view reads only the newest records (bounded, newest first)", () => {
  const ops = read("blindMeeting/ops.ts");
  const at = ops.search(/collection\(\s*"notificationDispatchLog"\s*\)/);
  assert.notEqual(at, -1);
  const query = ops.slice(at, at + 200);
  assert.match(query, /\.orderBy\(\s*"createdAt",\s*"desc"\s*\)\s*\.limit\(\s*\d+\s*\)\s*\.get\(\)/);
  assert.equal((ops.match(/collection\(\s*"notificationDispatchLog"\s*\)/g) ?? []).length, 1);
});
