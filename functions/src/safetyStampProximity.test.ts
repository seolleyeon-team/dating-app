/**
 * Safety stamp — opposing-side proximity evidence (pure decisions).
 *
 * Run:
 *   cd functions && npx tsc -p . --outDir .audit-lib
 *   node --test .audit-lib/safetyStampProximity.test.js
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { BLIND_MEETING_COLLECTIONS } from "./blindMeeting/types";
import {
  SAFETY_STAMP_BEACON_ACCEPTED_PAST_SLOTS,
  SAFETY_STAMP_BEACON_SLOT_MS,
  SAFETY_STAMP_NAMELESS_CLOCK_GRACE_MS,
  SAFETY_STAMP_NAMELESS_WINDOW_MS,
  SAFETY_STAMP_PRESENCE_FRESH_MS,
  beaconServiceUuid,
  beaconSlot,
  beaconToken,
  classifySafetyStampRoom,
  evaluateProximityEvidence,
  readProximityClaim,
  resolveSafetyStampSides,
} from "./safetyStampProximity";

const secret = randomBytes(32);
const scope = { roomId: "season_m1", promiseId: "p1" };
const A = ["a1", "a2", "a3"];
const B = ["b1", "b2", "b3"];
const ALL = [...A, ...B];
const NOW = 1_800_000_000_000;
const seasonRoom = { participantIds: ALL, roomType: "season_meeting_group" };
const seasonMatch = {
  eventType: "season_meeting",
  chatRoomId: "season_m1",
  leftMemberUids: A,
  rightMemberUids: B,
  participantUids: ALL,
};

function sides(callerUid: string, overrides: Record<string, unknown> = {}) {
  return resolveSafetyStampSides({
    callerUid,
    roomId: "season_m1",
    room: seasonRoom,
    seasonMatch: { ...seasonMatch, ...overrides },
  });
}

function evidence(params: {
  caller: string;
  observed: string | null;
  token?: "current" | "none" | string;
  nowMs?: number;
  phase?: "meetup" | "goodbye";
  opposing?: string[];
  state?: Record<string, unknown> | null;
  scheduleStartMs?: number | null;
  observedScope?: { roomId: string; promiseId: string };
  observedSecret?: Buffer;
  acceptNameless?: boolean;
}) {
  const nowMs = params.nowMs ?? NOW;
  const fromScope = params.observedScope ?? scope;
  const fromSecret = params.observedSecret ?? secret;
  const serviceUuid = params.observed == null
    ? "00000000-0000-4000-8000-000000000000"
    : beaconServiceUuid(fromSecret, fromScope, params.observed);
  const token = params.token === "none"
    ? null
    : params.token == null || params.token === "current"
      ? beaconToken(fromSecret, fromScope, params.observed ?? "nobody", beaconSlot(nowMs))
      : params.token;
  return evaluateProximityEvidence({
    nowMs,
    phase: params.phase ?? "meetup",
    secret,
    scope,
    callerUid: params.caller,
    participants: ALL,
    opposing: params.opposing ?? (A.includes(params.caller) ? B : A),
    claim: { serviceUuid, token },
    state: params.state ?? null,
    scheduleStartMs: params.scheduleStartMs === undefined ? NOW : params.scheduleStartMs,
    acceptNameless: params.acceptNameless,
  });
}

describe("safety stamp sides — who is the other side (server records only)", () => {
  it("1:1: the counterpart is the other participant of the two-person room", () => {
    const result = resolveSafetyStampSides({ callerUid: "u1", roomId: "u1_u2", room: { participantIds: ["u1", "u2"] } });
    assert.deepEqual(result, { ok: true, mode: "one_to_one", participants: ["u1", "u2"], opposing: ["u2"] });
    // blind 1:1 follow-up room: same model
    assert.equal(classifySafetyStampRoom("bd_1", { participantIds: ["u1", "u2"], roomType: "blind_meeting_direct" }).kind, "two_person");
  });

  it("3:3 season meeting: the opposing team, never one's own", () => {
    const left = sides("a1");
    assert.equal(left.ok && left.mode, "team");
    assert.deepEqual(left.ok && left.opposing, B);
    const right = sides("b2");
    assert.deepEqual(right.ok && right.opposing, A);
  });

  it("fails closed: missing / unlinked / inconsistent team record, or a caller on no side", () => {
    const refused = { ok: false, reason: "sides_unavailable" };
    assert.deepEqual(resolveSafetyStampSides({ callerUid: "a1", roomId: "season_m1", room: seasonRoom, seasonMatch: null }), refused);
    assert.deepEqual(sides("a1", { chatRoomId: "season_other" }), refused, "the match of another meeting");
    assert.deepEqual(sides("a1", { eventType: "something_else" }), refused);
    assert.deepEqual(sides("a1", { rightMemberUids: ["a1", "b2", "b3"] }), refused, "on both sides");
    assert.deepEqual(sides("a1", { leftMemberUids: ["a2", "a3"] }), refused, "on neither side");
    assert.deepEqual(sides("a1", { participantUids: ["a2", "a3", ...B] }), refused, "no longer a participant of the match");
    assert.deepEqual(
      resolveSafetyStampSides({ callerUid: "zz", roomId: "season_m1", room: seasonRoom, seasonMatch }),
      { ok: false, reason: "caller_not_participant" },
    );
    // a group room with no team record has no "other side"
    assert.deepEqual(
      resolveSafetyStampSides({ callerUid: "u1", roomId: "group_1", room: { participantIds: ["u1", "u2", "u3"] } }),
      refused,
    );
  });

  it("a participant who left the room or the match is not a counterpart", () => {
    const room = { ...seasonRoom, participantIds: ALL.filter((id) => id !== "b3") };
    const gone = resolveSafetyStampSides({ callerUid: "a1", roomId: "season_m1", room, seasonMatch });
    assert.deepEqual(gone.ok && gone.opposing, ["b1", "b2"]);
    const dropped = sides("a1", { participantUids: ALL.filter((id) => id !== "b1") });
    assert.deepEqual(dropped.ok && dropped.opposing, ["b2", "b3"]);
  });

  it("blind 3:3 meeting: teamA / teamB of the meeting; replaced, cancelled and no-show seats are excluded", () => {
    const room = { participantIds: ALL, roomType: "blind_meeting_group", meetingId: "bm1" };
    const meeting = { groupChatId: "blind_bm1", teamAUserIds: A, teamBUserIds: B, participantIds: ALL };
    const ok = resolveSafetyStampSides({ callerUid: "a2", roomId: "blind_bm1", room, blindMeeting: meeting });
    assert.deepEqual(ok.ok && ok.opposing, B);
    const withStatuses = resolveSafetyStampSides({
      callerUid: "a2", roomId: "blind_bm1", room, blindMeeting: meeting,
      blindSeatStatuses: { b1: "replaced", b2: "no_show", b3: "attended", a1: "cancelled" },
    });
    assert.deepEqual(withStatuses.ok && withStatuses.opposing, ["b3"]);
    // NEW-19: the replacement took the seat; the replaced account is in neither list
    const replaced = resolveSafetyStampSides({
      callerUid: "a2", roomId: "blind_bm1",
      room: { ...room, participantIds: [...A, "b1", "b2", "n9"] },
      blindMeeting: { ...meeting, teamBUserIds: ["b1", "b2", "n9"], participantIds: [...A, "b1", "b2", "n9"] },
    });
    assert.deepEqual(replaced.ok && replaced.opposing, ["b1", "b2", "n9"]);
    assert.deepEqual(
      resolveSafetyStampSides({ callerUid: "a2", roomId: "blind_other", room, blindMeeting: meeting }),
      { ok: false, reason: "sides_unavailable" },
      "the meeting does not link back to this room",
    );
    assert.equal(BLIND_MEETING_COLLECTIONS.meetings, "blindMeetings");
    assert.equal(BLIND_MEETING_COLLECTIONS.participants, "participants");
  });
});

describe("safety stamp beacons", () => {
  it("identifier format: a lowercase RFC 4122 v4-shaped UUID and a 7-hex token (SYN<token> is 10 bytes) — same on Android and iOS", () => {
    for (const uid of ALL) {
      const uuid = beaconServiceUuid(secret, scope, uid);
      assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      const token = beaconToken(secret, scope, uid, beaconSlot(NOW));
      assert.match(token, /^[0-9a-f]{7}$/);
      assert.equal(Buffer.byteLength(`SYN${token}`, "utf8"), 10);
      assert.ok(parseInt(token, 16) < 2 ** 28, "fits four manufacturer-data bytes");
    }
    assert.equal(new Set(ALL.map((uid) => beaconServiceUuid(secret, scope, uid))).size, 6);
  });

  it("is bound to the promise, the room, the participant, the slot and the secret", () => {
    const uuid = beaconServiceUuid(secret, scope, "b1");
    assert.notEqual(uuid, beaconServiceUuid(secret, { ...scope, promiseId: "p2" }, "b1"));
    assert.notEqual(uuid, beaconServiceUuid(secret, { ...scope, roomId: "season_m2" }, "b1"));
    assert.notEqual(uuid, beaconServiceUuid(randomBytes(32), scope, "b1"));
    const slot = beaconSlot(NOW);
    assert.notEqual(beaconToken(secret, scope, "b1", slot), beaconToken(secret, scope, "b1", slot + 1));
    assert.notEqual(beaconToken(secret, scope, "b1", slot), beaconToken(secret, scope, "b2", slot));
  });

  it("claims are parsed strictly", () => {
    const uuid = beaconServiceUuid(secret, scope, "b1");
    assert.deepEqual(readProximityClaim({ serviceUuid: uuid.toUpperCase(), token: "0ABCDEF" }), { serviceUuid: uuid, token: "0abcdef" });
    assert.deepEqual(readProximityClaim({ serviceUuid: uuid }), { serviceUuid: uuid, token: null });
    for (const bad of [null, true, "x", {}, { serviceUuid: "nope" }, { serviceUuid: uuid, token: "zz" }, { serviceUuid: uuid, token: "12345678" }, { teamId: "left" }]) {
      assert.equal(readProximityClaim(bad), null);
    }
  });
});

describe("safety stamp proximity evidence — only the other side counts", () => {
  it("1:1: the counterpart nearby is accepted; an unrelated user's beacon is not", () => {
    const one = { roomId: "u1_u2", promiseId: "p1" };
    const ok = evaluateProximityEvidence({
      nowMs: NOW, phase: "meetup", secret, scope: one, callerUid: "u1", participants: ["u1", "u2"], opposing: ["u2"],
      claim: { serviceUuid: beaconServiceUuid(secret, one, "u2"), token: beaconToken(secret, one, "u2", beaconSlot(NOW)) },
      state: null, scheduleStartMs: NOW,
    });
    assert.deepEqual(ok, { ok: true, evidence: "beacon_token", counterpartUid: "u2" });
    const stranger = evaluateProximityEvidence({
      nowMs: NOW, phase: "meetup", secret, scope: one, callerUid: "u1", participants: ["u1", "u2"], opposing: ["u2"],
      claim: { serviceUuid: beaconServiceUuid(secret, one, "stranger"), token: beaconToken(secret, one, "stranger", beaconSlot(NOW)) },
      state: null, scheduleStartMs: NOW,
    });
    assert.deepEqual(stranger, { ok: false, reason: "unknown_beacon" });
  });

  it("3:3: one or two same-team members nearby never count", () => {
    assert.deepEqual(evidence({ caller: "a1", observed: "a2" }), { ok: false, reason: "not_opposing_side" });
    assert.deepEqual(evidence({ caller: "a1", observed: "a3" }), { ok: false, reason: "not_opposing_side" });
    assert.deepEqual(evidence({ caller: "b3", observed: "b1" }), { ok: false, reason: "not_opposing_side" });
  });

  it("3:3: one opposing member nearby is enough; any of several works; same + opposing passes on the opposing evidence", () => {
    for (const observed of B) {
      assert.deepEqual(evidence({ caller: "a1", observed }), { ok: true, evidence: "beacon_token", counterpartUid: observed });
    }
    // a caller near a2 (same team) AND b2 (opposing) reports b2: accepted; reporting a2: refused
    assert.equal(evidence({ caller: "a1", observed: "b2" }).ok, true);
    assert.equal(evidence({ caller: "a1", observed: "a2" }).ok, false);
  });

  it("the caller's own signal is refused", () => {
    assert.deepEqual(evidence({ caller: "a1", observed: "a1" }), { ok: false, reason: "own_signal" });
  });

  it("a participant of another meeting, another promise or another secret is refused", () => {
    assert.deepEqual(
      evidence({ caller: "a1", observed: "b1", observedScope: { roomId: "season_m2", promiseId: "p1" } }),
      { ok: false, reason: "unknown_beacon" },
    );
    // evidence from an earlier promise of the SAME room, reused
    assert.deepEqual(
      evidence({ caller: "a1", observed: "b1", observedScope: { roomId: "season_m1", promiseId: "p0" } }),
      { ok: false, reason: "unknown_beacon" },
    );
    assert.deepEqual(
      evidence({ caller: "a1", observed: "b1", observedSecret: randomBytes(32) }),
      { ok: false, reason: "unknown_beacon" },
    );
    assert.deepEqual(evidence({ caller: "a1", observed: null }), { ok: false, reason: "unknown_beacon" });
  });

  it("a withdrawn or replaced participant is not in the eligible set, so its beacon is refused", () => {
    assert.deepEqual(
      evidence({ caller: "a1", observed: "b1", opposing: ["b2", "b3"] }),
      { ok: false, reason: "not_opposing_side" },
    );
  });

  it("a forged token, or the right token for the wrong participant, is refused", () => {
    assert.deepEqual(evidence({ caller: "a1", observed: "b1", token: "0000000" }), { ok: false, reason: "token_invalid" });
    const tokenOfB2 = beaconToken(secret, scope, "b2", beaconSlot(NOW));
    assert.deepEqual(evidence({ caller: "a1", observed: "b1", token: tokenOfB2 }), { ok: false, reason: "token_invalid" });
    // a teammate's token does not help either (their UUID is not a counterpart)
    assert.equal(evidence({ caller: "a1", observed: "a2" }).ok, false);
  });

  it("reuse: a token is accepted for its own slot and the next two, then never again; a future slot is never accepted", () => {
    const issuedAt = NOW;
    const token = beaconToken(secret, scope, "b1", beaconSlot(issuedAt));
    for (let later = 0; later <= SAFETY_STAMP_BEACON_ACCEPTED_PAST_SLOTS; later += 1) {
      assert.equal(evidence({ caller: "a1", observed: "b1", token, nowMs: issuedAt + later * SAFETY_STAMP_BEACON_SLOT_MS }).ok, true);
    }
    const stale = issuedAt + (SAFETY_STAMP_BEACON_ACCEPTED_PAST_SLOTS + 1) * SAFETY_STAMP_BEACON_SLOT_MS;
    assert.deepEqual(evidence({ caller: "a1", observed: "b1", token, nowMs: stale }), { ok: false, reason: "token_invalid" });
    // an arrival-time token replayed for the goodbye stamp hours later
    assert.deepEqual(
      evidence({ caller: "a1", observed: "b1", token, nowMs: issuedAt + 3 * 60 * 60 * 1000, phase: "goodbye" }),
      { ok: false, reason: "token_invalid" },
    );
    const future = beaconToken(secret, scope, "b1", beaconSlot(NOW) + 1);
    assert.deepEqual(evidence({ caller: "a1", observed: "b1", token: future }), { ok: false, reason: "token_invalid" });
  });

  it("the decision has no device-clock input: only the server's nowMs moves the slot", () => {
    const parameters = evaluateProximityEvidence.toString();
    assert.equal(/clientNow|deviceNow|verifiedAt/.test(parameters), false);
  });

  describe("nameless sighting (iOS background, RES-15)", () => {
    const uuidOfB1 = beaconServiceUuid(secret, scope, "b1");
    const iosPresence = (issuedAtMs: number, nameless = true) => ({ presence: { [uuidOfB1]: { issuedAtMs, nameless } } });

    it("accepted only for an arrival stamp, a fresh iOS presence, and a server time within ten minutes of the promise", () => {
      assert.deepEqual(
        evidence({ caller: "a1", observed: "b1", token: "none", state: iosPresence(NOW - 60_000) }),
        { ok: true, evidence: "beacon_nameless", counterpartUid: "b1" },
      );
      const refused = { ok: false, reason: "nameless_not_accepted" };
      // no presence registered / an Android presence / a stale one
      assert.deepEqual(evidence({ caller: "a1", observed: "b1", token: "none", state: null }), refused);
      assert.deepEqual(evidence({ caller: "a1", observed: "b1", token: "none", state: iosPresence(NOW - 60_000, false) }), refused);
      assert.deepEqual(evidence({ caller: "a1", observed: "b1", token: "none", state: iosPresence(NOW - SAFETY_STAMP_PRESENCE_FRESH_MS - 1) }), refused);
      // outside promise time ± 10 minutes (+ clock grace): the attendance window is wider, this path is not
      const edge = SAFETY_STAMP_NAMELESS_WINDOW_MS + SAFETY_STAMP_NAMELESS_CLOCK_GRACE_MS;
      assert.equal(evidence({ caller: "a1", observed: "b1", token: "none", state: iosPresence(NOW - 60_000), scheduleStartMs: NOW - edge }).ok, true);
      assert.deepEqual(evidence({ caller: "a1", observed: "b1", token: "none", state: iosPresence(NOW - 60_000), scheduleStartMs: NOW - edge - 1 }), refused);
      assert.deepEqual(evidence({ caller: "a1", observed: "b1", token: "none", state: iosPresence(NOW - 60_000), scheduleStartMs: NOW + edge + 1 }), refused);
      assert.deepEqual(evidence({ caller: "a1", observed: "b1", token: "none", state: iosPresence(NOW - 60_000), scheduleStartMs: null }), refused);
      // never for the goodbye stamp, never when switched off
      assert.deepEqual(evidence({ caller: "a1", observed: "b1", token: "none", state: iosPresence(NOW - 60_000), phase: "goodbye" }), refused);
      assert.deepEqual(evidence({ caller: "a1", observed: "b1", token: "none", state: iosPresence(NOW - 60_000), acceptNameless: false }), refused);
    });

    it("never turns a same-team or unknown UUID into evidence", () => {
      const uuidOfA2 = beaconServiceUuid(secret, scope, "a2");
      const state = { presence: { [uuidOfA2]: { issuedAtMs: NOW - 1000, nameless: true } } };
      assert.deepEqual(evidence({ caller: "a1", observed: "a2", token: "none", state }), { ok: false, reason: "not_opposing_side" });
    });
  });
});

describe("requests without evidence", () => {
  const read = (file: string) => readFileSync(join(__dirname, "..", "src", file), "utf8");

  it("there is no legacy policy, switch or self-attested evidence kind left", () => {
    for (const file of ["safetyStampProximity.ts", "safetyStamp.ts", join("blindMeeting", "stampProximity.ts")]) {
      const source = read(file);
      assert.doesNotMatch(source, /LEGACY_CLIENT_POLICY|decideLegacySubmission|accept_two_person_rooms/, file);
      assert.doesNotMatch(source, /legacy_client_unverified|accept_unverified/, file);
    }
  });

  it("a missing claim ends in proximity_evidence_required on both stamp paths", () => {
    assert.match(
      read("safetyStamp.ts"),
      /if \(proximityClaim == null\) \{[\s\S]{0,400}?throw safetyStampProximityError\("proximity_evidence_required"\);\s*\} else \{/,
    );
    assert.match(
      read(join("blindMeeting", "stampProximity.ts")),
      /if \(claim == null\) \{[\s\S]{0,300}?throw blindStampProximityError\("proximity_evidence_required"\);\s*\}/,
    );
  });

  it("§17.2: no log line of the stamp path carries a direct room id (it is made of both uids)", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { roomIdForLog } = require("./safetyStampProximity") as typeof import("./safetyStampProximity");
    assert.equal(roomIdForLog("season_abcDEF123"), "season_abcDEF123");
    for (const direct of ["dm_uidAAAAAAAAAAAAAAAAAAAAAAAA_uidBBBBBBBBBBBBBBBBBBBBBBBB", "uidA_uidB", "blind_meeting1", ""]) {
      assert.equal(roomIdForLog(direct), "(direct room)", direct);
    }
    for (const file of ["safetyStamp.ts", "safetyStampProximity.ts"]) {
      const source = read(file);
      const calls = source.match(/logger\.(?:info|warn|error|debug)\([\s\S]*?\);/g) ?? [];
      assert.ok(calls.length > 0, file);
      for (const call of calls) {
        assert.doesNotMatch(call, /[{,]\s*roomId\s*[,}:]|roomId\s*:\s*roomId|\buid\b|userId|email/i, `${file}: ${call.slice(0, 60)}`);
      }
    }
  });

  it("no client-supplied verification blob is read or stored (FND-BLINDX-12)", () => {
    assert.doesNotMatch(read("safetyStamp.ts"), /data\.verification|\.\.\.\(verification/);
    assert.doesNotMatch(read(join("blindMeeting", "callables.ts")), /data\.verification/);
    assert.doesNotMatch(read(join("blindMeeting", "orchestrator.ts")), /params\.verification/);
  });
});
