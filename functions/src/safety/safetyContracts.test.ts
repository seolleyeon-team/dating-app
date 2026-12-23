/**
 * Source contracts of the safety lifecycle store (09 §2): no client access
 * path to its collections, nothing identifying in its logs, the appeal
 * endpoint answers with one shape, no period outside the policy module.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import { SAFETY_APPEAL_TICKET_COLLECTION } from "./appeals";
import {
  SAFETY_APPEAL_COLLECTION,
  SAFETY_BLOCK_CARRYOVER_COLLECTION,
  SAFETY_BLOCK_CARRYOVER_EDGES,
  SAFETY_IDENTITY_COLLECTION,
  SAFETY_RETENTION_REVIEW_COLLECTION,
  SAFETY_SANCTION_COLLECTION,
} from "./identity";

const repoRoot = resolve(__dirname, "../../..");
const safetyDir = join(repoRoot, "functions", "src", "safety");
const sources = readdirSync(safetyDir)
  .filter((file) => file.endsWith(".ts") && !file.includes("test"))
  .map((file) => [file, readFileSync(join(safetyDir, file), "utf8")] as const);
const COLLECTIONS = [
  SAFETY_IDENTITY_COLLECTION,
  SAFETY_SANCTION_COLLECTION,
  SAFETY_APPEAL_COLLECTION,
  SAFETY_BLOCK_CARRYOVER_COLLECTION,
  SAFETY_RETENTION_REVIEW_COLLECTION,
  SAFETY_APPEAL_TICKET_COLLECTION,
];

/** The text of `match /<name>/{…} { … }` with its nested blocks. */
function matchBlock(rules: string, name: string): string | null {
  const start = rules.search(new RegExp(`match /${name}/\\{[A-Za-z]+\\}\\s*\\{`));
  if (start < 0) return null;
  let depth = 0;
  for (let i = rules.indexOf("{", rules.indexOf("}", start)); i < rules.length; i += 1) {
    if (rules[i] === "{") depth += 1;
    if (rules[i] === "}") {
      depth -= 1;
      if (depth === 0) return rules.slice(start, i + 1);
    }
  }
  return null;
}

test("Firestore rules: every safety collection is closed to every client, the edges subcollection explicitly", () => {
  const rules = readFileSync(join(repoRoot, "firestore.rules"), "utf8");
  for (const name of COLLECTIONS) {
    const block = matchBlock(rules, name);
    assert.ok(block, `firestore.rules states ${name} explicitly`);
    const allows = block.match(/allow[^;]*;/g) ?? [];
    assert.ok(allows.length > 0, name);
    for (const allow of allows) {
      assert.match(allow, /^allow read, write: if false;$/, `${name}: ${allow}`);
    }
  }
  const carryover = matchBlock(rules, SAFETY_BLOCK_CARRYOVER_COLLECTION) ?? "";
  assert.match(
    carryover,
    new RegExp(`match /${SAFETY_BLOCK_CARRYOVER_EDGES}/\\{[A-Za-z]+\\}\\s*\\{\\s*allow read, write: if false;`),
    "a parent rule does not cover a subcollection"
  );
});

test("the client has no path to the safety collections", () => {
  const lib = join(repoRoot, "lib");
  if (!existsSync(lib)) return; // functions-only checkout
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (entry.endsWith(".dart")) {
        const text = readFileSync(path, "utf8");
        if (COLLECTIONS.some((name) => text.includes(name)) || /sanctionIdentityRegistry|priorUids/.test(text)) {
          offenders.push(path);
        }
      }
    }
  };
  walk(lib);
  assert.deepEqual(offenders, []);
});

test("logs: labels and counts only — never a mailbox, a hash, an identity id or a uid", () => {
  let calls = 0;
  for (const [file, source] of sources) {
    for (const match of source.matchAll(/logger\.(?:info|warn|error|debug)\(([\s\S]*?)\);/g)) {
      calls += 1;
      // The message text and "is there one" booleans are not values.
      const payload = match[1].replace(/^"[^"]*"/, "").replace(/[\w.?]+ !== null/g, "");
      assert.equal(
        /mailbox|email|hmac|identityId|identityRef|priorUid|currentUid|subjectUid|\buid\b|\.id\b|sanctionId|reportId|appealId|message/i.test(
          payload
        ),
        false,
        `${file}: ${payload.slice(0, 80)}`
      );
    }
    assert.equal(/console\.(log|info|warn|error)/.test(source), false, `${file} logs through the logger only`);
  }
  assert.ok(calls >= 8, "the scan saw the log calls");
});

test("the appeal endpoint has one answer; no safety function returns to a client anything but that", () => {
  const appeals = sources.find(([file]) => file === "appeals.ts")?.[1] ?? "";
  const factory = appeals.slice(appeals.indexOf("export function createSubmitSafetyAppealFunction"));
  const handler = factory.slice(factory.indexOf("async (request) => {"));
  const body = handler.slice(0, handler.indexOf("\n}\n"));
  const returns = body.match(/return [^;]*;/g) ?? [];
  assert.deepEqual(returns, ["return { accepted: true };"]);
  // FND-SAFE-2: the ticket endpoint (appeal without a session) has the same
  // single answer, whatever the ticket was.
  const ticketFactory = appeals.slice(appeals.indexOf("export function createSubmitSafetyAppealWithTicketFunction"));
  const ticketHandler = ticketFactory.slice(ticketFactory.indexOf("async (request) => {"));
  const ticketBody = ticketHandler.slice(0, ticketHandler.indexOf("\n}\n"));
  assert.deepEqual(ticketBody.match(/return [^;]*;/g) ?? [], ["return { accepted: true };"]);
  // The ticket is random, stored only as a hash, and never logged.
  assert.ok(appeals.includes("randomBytes(32)"));
  // OWNER-Q-01: the appeal ticket and the purpose-bound rights tickets of one
  // refusal are created in ONE batch, every document from the same literal;
  // the document id is the hash, the literal carries neither a ticket value
  // nor the mailbox.
  assert.ok(appeals.includes(
    "db.collection(SAFETY_APPEAL_TICKET_COLLECTION).doc(appealTicketDocId(ticket)),\n    { ...base, purpose: APPEAL_TICKET_PURPOSE }"
  ));
  assert.ok(appeals.includes(
    "db.collection(SAFETY_RIGHTS_TICKET_COLLECTION).doc(rightsTicketDocId(purpose, value)),\n      { ...base, purpose }"
  ));
  assert.equal(appeals.split("batch.create(").length - 1, 2, "no third kind of ticket document");
  assert.equal(appeals.split("  const base = {").length - 1, 1);
  const ticketDoc = appeals.slice(appeals.indexOf("  const base = {"));
  const literal = ticketDoc.slice(ticketDoc.indexOf("{"), ticketDoc.indexOf("};"));
  for (const field of ["identityId", "uid: liveUid", "usedAt: null", "expiresAt"]) assert.ok(literal.includes(field), field);
  assert.equal(/\bticket\b[,:]/.test(literal), false);
  assert.equal(/\bvalue\b[,:]/.test(literal), false);
  assert.equal(/mailbox/.test(literal), false);
  // A rights ticket is hashed with its purpose: a ticket of one purpose does
  // not resolve to a document of another.
  const rightsId = appeals.slice(appeals.indexOf("function rightsTicketDocId("));
  assert.ok(/^function rightsTicketDocId\(purpose: RightsTicketPurpose, ticket: string\)/.test(rightsId));
  assert.ok(rightsId.slice(0, 400).includes('createHash("sha256")'));
  assert.ok(rightsId.slice(0, 400).includes("safety_rights_ticket_v1\\u0000${purpose}\\u0000${ticket}"));
  // The only onCalls in the store are those two endpoints: everything else is server API.
  const onCalls = sources.flatMap(([, source]) => source.match(/\bonCall\(/g) ?? []);
  assert.equal(onCalls.length, 2);
});

test("periods live in retentionPolicy.ts only; nothing restricts by a count of reports", () => {
  for (const [file, source] of sources) {
    if (file === "retentionPolicy.ts") continue;
    assert.equal(/\b(30|365|366)\s*\*\s*(DAY|24)/.test(source), false, `${file} carries its own period`);
    assert.equal(/RETENTION_(DAYS|YEARS)\s*=/.test(source), false, `${file} defines a period`);
  }
  const store = sources.find(([file]) => file === "store.ts")?.[1] ?? "";
  const restriction = store.slice(
    store.indexOf("export function effectiveRestriction"),
    store.indexOf("function restrictionPatch")
  );
  assert.ok(restriction.length > 200);
  assert.equal(/openCase|report/i.test(restriction), false, "a restriction is derived from sanctions, never from reports");
});
