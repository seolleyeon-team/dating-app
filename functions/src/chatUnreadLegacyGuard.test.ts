/**
 * P0-2 pre-launch closure: the per-message `readBy` receipt model is retired.
 * The runtime must neither write nor read it. The only place allowed to know
 * the legacy field is the one-time migration module (and tests/docs).
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";

const SRC = join(__dirname, "..", "src");
const ALLOWED = new Set(["chatUnreadLegacyMigration.ts"]);

function runtimeSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...runtimeSources(full));
      continue;
    }
    if (!entry.endsWith(".ts") || entry.endsWith(".test.ts") || entry.endsWith("emulator-test.ts")) continue;
    if (ALLOWED.has(entry)) continue;
    out.push(full);
  }
  return out;
}

/** Code lines only: block/line comments may still describe the history. */
function codeLines(source: string): string[] {
  const lines: string[] = [];
  let inBlock = false;
  for (const raw of source.split("\n")) {
    const line = raw.trim();
    if (inBlock) {
      if (line.includes("*/")) inBlock = false;
      continue;
    }
    if (line.startsWith("/*")) {
      if (!line.includes("*/")) inBlock = true;
      continue;
    }
    if (line.startsWith("//") || line.startsWith("*")) continue;
    lines.push(raw);
  }
  return lines;
}

test("no runtime source writes or reads the legacy readBy field", () => {
  const offenders: string[] = [];
  for (const file of runtimeSources(SRC)) {
    codeLines(readFileSync(file, "utf8")).forEach((line, i) => {
      if (/\breadBy\b/.test(line)) offenders.push(`${relative(SRC, file)}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, []);
});

test("the accounting module carries no legacy readBy rule", () => {
  const source = readFileSync(join(SRC, "chatUnread.ts"), "utf8");
  assert.equal(source.includes("legacyMessageIsUnreadFor"), false);
  assert.equal(/\breadBy\b/.test(codeLines(source).join("\n")), false);
});

test("NEW-18 retired: the rules carry no per-message receipt branch at all and refuse readBy on create", () => {
  const rules = readFileSync(join(__dirname, "..", "..", "firestore.rules"), "utf8");
  assert.equal(rules.includes("onlyMessageReadReceiptUpdate"), false);
  assert.equal(rules.includes("request.resource.data.readBy is list"), false);
  // The transitional tolerance for installed old builds (exactly [own uid] on
  // create, "append my uid" on update) is gone: the owner decided on
  // 2026-12-12 that no old client is supported.
  assert.equal(rules.includes("legacyReadByOnCreateTolerated"), false);
  assert.equal(rules.includes("legacyOwnReceiptAppend"), false);
  assert.equal(/request\.resource\.data\.readBy\b/.test(rules), false);
  assert.equal(/before\.get\('readBy'/.test(rules), false);
  // A message that carries the field in any shape is refused on create.
  assert.match(
    rules,
    /!request\.resource\.data\.keys\(\)\.hasAny\(\[[^\]]*'readBy'[^\]]*\]\)/
  );
  // Outside comments, that refusal list is the only place the field is named:
  // no rule can let a client write or change it on an existing message.
  const code = rules
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/!request\.resource\.data\.keys\(\)\.hasAny\(\[[^\]]*'readBy'[^\]]*\]\)/g, "");
  assert.equal(/\breadBy\b/.test(code), false);
  assert.ok(rules.includes("NEW-18"), "the refusal must name the item that retired the field");
});
