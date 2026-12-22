/**
 * OWNER-Q-03 / AUD-26 — the three Firestore triggers that turn a client-written
 * document into contact between two members (a recommendation like, a profile
 * like, a question) check the campus life zone from the two members' OWN
 * documents before they create anything. The Rules accept any `toUserId`, so
 * these triggers are the server-side boundary for a client that was modified
 * or that renders a stale feed.
 *
 * The triggers live in index.ts and read Firestore, so the decision itself is
 * tested where it is implemented (campusLifeZoneEligibility.test.ts); this
 * file pins that each trigger calls it BEFORE its first side effect, and tests
 * the decision on the shapes a zone-less account can have.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

import { usersShareCampusLifeZone } from "./campusLifeZoneEligibility";

const indexSource = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8");

/** Source of one exported trigger: from its export to the next top-level export. */
function exportBlock(name: string): string {
  const start = indexSource.indexOf(`export const ${name} =`);
  assert.notEqual(start, -1, `${name} is not exported from index.ts`);
  const next = indexSource.indexOf("\nexport const ", start + 1);
  return indexSource.slice(start, next === -1 ? undefined : next);
}

function assertBefore(block: string, first: string, later: string, label: string) {
  const firstAt = block.indexOf(first);
  const laterAt = block.indexOf(later);
  assert.notEqual(firstAt, -1, `${label}: the zone check is missing`);
  assert.notEqual(laterAt, -1, `${label}: expected side effect not found (${later})`);
  assert.equal(firstAt < laterAt, true, `${label}: the zone check must come before ${later}`);
}

test("onRecEventCreated: no recommendation match across zones", () => {
  const block = exportBlock("onRecEventCreated");
  assertBefore(block, "!usersShareCampusLifeZone(", "await checkAndCreateRecMatch(", "onRecEventCreated");
});

test("onInteractionCreated: no like notification and no match across zones", () => {
  const block = exportBlock("onInteractionCreated");
  assertBefore(
    block,
    "if (!usersShareCampusLifeZone(fromUserData, toUserData)) {",
    "createInAppNotification(",
    "onInteractionCreated",
  );
  assertBefore(
    block,
    "if (!usersShareCampusLifeZone(fromUserData, toUserData)) {",
    "sendPushOnce(",
    "onInteractionCreated",
  );
});

test("onAskCreated: no question notification across zones", () => {
  const block = exportBlock("onAskCreated");
  assertBefore(
    block,
    "if (!usersShareCampusLifeZone(fromData, toData)) {",
    "createInAppNotification(",
    "onAskCreated",
  );
  assertBefore(
    block,
    "if (!usersShareCampusLifeZone(fromData, toData)) {",
    "sendPushToUsers(",
    "onAskCreated",
  );
  // The check returns; it is not a log line only.
  const after = block.slice(block.indexOf("if (!usersShareCampusLifeZone(fromData, toData)) {"));
  assert.match(after.slice(0, after.indexOf("\n    }")), /\n      return;$/);
});

test("a member without a usable zone shares a zone with nobody (every damaged shape)", () => {
  const withZones = (value: unknown) => ({ onboarding: { campusLifeZones: value } });
  const sinchon = withZones(["sinchon"]);
  const both = withZones(["sinchon", "songdo"]);
  const songdo = withZones(["songdo"]);

  // Positive controls.
  assert.equal(usersShareCampusLifeZone(sinchon, sinchon), true);
  assert.equal(usersShareCampusLifeZone(sinchon, both), true);
  assert.equal(usersShareCampusLifeZone(both, songdo), true);
  // Different zones.
  assert.equal(usersShareCampusLifeZone(sinchon, songdo), false);

  const damaged: unknown[] = [
    undefined,
    null,
    [],
    "sinchon",
    ["gangnam"],
    ["sinchon", "gangnam"],
    [1],
    { sinchon: true },
  ];
  for (const value of damaged) {
    const zoneless = value === undefined ? { onboarding: {} } : withZones(value);
    for (const other of [sinchon, both, songdo, zoneless]) {
      assert.equal(usersShareCampusLifeZone(zoneless, other), false, JSON.stringify(value));
      assert.equal(usersShareCampusLifeZone(other, zoneless), false, JSON.stringify(value));
    }
  }
  assert.equal(usersShareCampusLifeZone(null, sinchon), false);
  assert.equal(usersShareCampusLifeZone(sinchon, undefined), false);
  assert.equal(usersShareCampusLifeZone({}, {}), false);
});
