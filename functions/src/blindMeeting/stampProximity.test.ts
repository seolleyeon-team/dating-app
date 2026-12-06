/**
 * FND-STAMP-1 — the blind 3:3 stamp uses STAMP's proximity model, not a copy
 * of it (source pins; the behaviour is in stampProximity.emulator-test.ts).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { SAFETY_STAMP_LEGACY_CLIENT_POLICY } from "../safetyStampProximity";
import { BLIND_MEETING_ACTIONS } from "./callables";
import {
  BLIND_MEETING_STAMP_BEACON_SCOPE,
  BLIND_STAMP_PROXIMITY_MESSAGES,
  blindStampProximityError,
} from "./stampProximity";

const src = (...parts: string[]) =>
  readFileSync(join(__dirname, "..", "..", "src", ...parts), "utf8");
const moduleSource = src("blindMeeting", "stampProximity.ts");
const orchestratorSource = src("blindMeeting", "orchestrator.ts");
const stampSource = src("safetyStamp.ts");

describe("FND-STAMP-1: blind 3:3 stamp proximity", () => {
  it("refusals carry the same reasons and the same user-visible text as the 1:1 stamp", () => {
    assert.deepEqual(Object.keys(BLIND_STAMP_PROXIMITY_MESSAGES).sort(), [
      "proximity_evidence_required",
      "proximity_not_verified",
      "proximity_sides_unavailable",
    ]);
    for (const [reason, message] of Object.entries(BLIND_STAMP_PROXIMITY_MESSAGES)) {
      assert.ok(stampSource.includes(`"${reason}"`), reason);
      assert.ok(stampSource.includes(`"${message}"`), `no new string: ${message}`);
      const error = blindStampProximityError(reason as keyof typeof BLIND_STAMP_PROXIMITY_MESSAGES);
      assert.equal(error.code, "failed-precondition");
      assert.equal(error.message, message);
      assert.deepEqual(error.details, { reason });
    }
  });

  it("an installed old client is handled by the same policy switch as the 1:1 stamp", () => {
    assert.equal(SAFETY_STAMP_LEGACY_CLIENT_POLICY, "refuse");
    assert.match(
      moduleSource,
      /decideLegacySubmission\(\{\s*policy: SAFETY_STAMP_LEGACY_CLIENT_POLICY,/
    );
    // No policy of its own.
    assert.doesNotMatch(moduleSource, /policy:\s*"(refuse|accept[a-z_]*)"/);
  });

  it("sides and evidence are decided by STAMP's functions; nothing is re-implemented here", () => {
    for (const fn of [
      "resolveSafetyStampSides(",
      "evaluateProximityEvidence(",
      "readProximityClaim(",
      "readProximitySecret(",
      "blindSeatRefs(",
      "beaconServiceUuid(",
      "beaconToken(",
    ]) {
      assert.ok(moduleSource.includes(fn), fn);
    }
    assert.doesNotMatch(moduleSource, /createHmac|createHash|timingSafeEqual/);
    // Which team a caller is on never comes from the request.
    assert.doesNotMatch(moduleSource, /params\.(team|opposing|counterpart)/);
  });

  it("the meeting's beacons live in their own scope and state document", () => {
    assert.equal(BLIND_MEETING_STAMP_BEACON_SCOPE, "blind_meeting_stamp");
    assert.match(moduleSource, /\.collection\(SAFETY_STAMP_STATE_COLLECTION\)\s*\.doc\(SAFETY_STAMP_PROXIMITY_DOC\)/);
  });

  it("markSafetyStamp verifies before it records the first stamp of either phase", () => {
    const start = orchestratorSource.indexOf("export async function markSafetyStamp(");
    const end = orchestratorSource.indexOf("async function maybeStartMeeting(");
    assert.ok(start >= 0 && end > start);
    const body = orchestratorSource.slice(start, end);
    const verifies = [...body.matchAll(/await verifyBlindMeetingStampProximity\(/g)].map((m) => m.index ?? -1);
    assert.equal(verifies.length, 2, "meetup and goodbye");
    const checkIn = body.indexOf("checkInVerification");
    const checkOut = body.indexOf("checkOutVerification");
    assert.ok(verifies[0] < checkIn && checkIn < verifies[1] && verifies[1] < checkOut);
    // The server's verdict is written last, so a client value cannot replace it.
    assert.equal((body.match(/verifierUserId: params\.userId,\s*proximityEvidence,?\s*\}/g) ?? []).length, 2);
  });

  it("the plan is an action of the existing dispatcher, not a new callable", () => {
    assert.ok(BLIND_MEETING_ACTIONS.includes("prepareBlindMeetingSafetyStampProximity"));
    assert.ok(BLIND_MEETING_ACTIONS.includes("markBlindMeetingSafetyStamp"));
    assert.doesNotMatch(src("index.ts"), /prepareBlindMeetingSafetyStampProximity/);
  });
});
