/**
 * FND-STAMP-1 — the blind 3:3 stamp uses STAMP's proximity model, not a copy
 * of it (source pins; the behaviour is in stampProximity.emulator-test.ts).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { BLIND_MEETING_ACTIONS } from "./callables";
import {
  BLIND_ARRIVAL_STAMP_CLOSE_AFTER_MS,
  BLIND_ARRIVAL_STAMP_OPEN_BEFORE_MS,
  BLIND_MEETING_STAMP_BEACON_SCOPE,
  BLIND_STAMP_PROXIMITY_MESSAGES,
  blindStampProximityError,
  evaluateBlindArrivalStampWindow,
} from "./stampProximity";
import { BLIND_MEETING_ID_PATTERN, isBlindMeetingId } from "./types";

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

  it("a request without evidence is refused: no policy switch, no self-attested path", () => {
    assert.doesNotMatch(moduleSource, /LEGACY|decideLegacySubmission|legacy_client_unverified/);
    assert.match(
      moduleSource,
      /if \(claim == null\) \{[\s\S]{0,300}?throw blindStampProximityError\("proximity_evidence_required"\);\s*\}/
    );
  });

  it("FND-BLINDX-12: the arrival stamp is bounded by the server clock around scheduledStartAt", () => {
    const start = 1_800_000_000_000;
    const at = (deltaMin: number) =>
      evaluateBlindArrivalStampWindow({ nowMs: start + deltaMin * 60_000, scheduleStartMs: start });
    assert.deepEqual(at(-21), { ok: false, reason: "too_early" });
    assert.deepEqual(at(-20), { ok: true });
    assert.deepEqual(at(0), { ok: true });
    assert.deepEqual(at(65), { ok: true });
    assert.deepEqual(at(66), { ok: false, reason: "too_late" });
    assert.deepEqual(
      evaluateBlindArrivalStampWindow({ nowMs: start, scheduleStartMs: null }),
      { ok: false, reason: "schedule_missing" }
    );
    // The window is the lifecycle's own check-in reminder window.
    assert.equal(BLIND_ARRIVAL_STAMP_OPEN_BEFORE_MS, 15 * 60 * 1000);
    assert.equal(BLIND_ARRIVAL_STAMP_CLOSE_AFTER_MS, 60 * 60 * 1000);
    assert.match(src("blindMeeting", "scheduled.ts"), /now - 60 \* MINUTE_MS,\s*now \+ 15 \* MINUTE_MS/);
    // Checked before any evidence, on the arrival phase only.
    const verify = moduleSource.slice(moduleSource.indexOf("export async function verifyBlindMeetingStampProximity("));
    assert.ok(verify.indexOf("evaluateBlindArrivalStampWindow(") < verify.indexOf("readProximityClaim("));
    assert.match(verify, /if \(phase === "meetup"\) \{\s*const window = evaluateBlindArrivalStampWindow/);
  });

  it("FND-BLINDX-12: the seat document gets a server-built record only", () => {
    assert.doesNotMatch(orchestratorSource, /params\.verification/);
    assert.doesNotMatch(src("blindMeeting", "callables.ts"), /data\.verification/);
  });

  it("FND-BLINDX-10: a meeting id is one anchored document id", () => {
    assert.equal(BLIND_MEETING_ID_PATTERN.source, "^[A-Za-z0-9_-]{1,128}$");
    for (const bad of ["a/b", "m/participants/u", "", " ", "a b", ".", "..", "x".repeat(129)]) {
      assert.equal(isBlindMeetingId(bad), false, JSON.stringify(bad));
    }
    assert.equal(isBlindMeetingId("Zx09_-abcDEF"), true);
    assert.match(
      src("blindMeeting", "callables.ts"),
      /function requireMeetingId\([^)]*\): string \{[^}]*isBlindMeetingId\(meetingId\)/
    );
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
