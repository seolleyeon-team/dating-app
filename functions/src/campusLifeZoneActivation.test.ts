import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";

import {
  CAMPUS_LIFE_ZONE_ENFORCED_FIELD,
  RECOMMENDATION_CONFIG_COLLECTION,
  RECOMMENDATION_CONFIG_DOC,
  campusLifeZoneActivationFromConfig,
  campusLifeZoneDisableRequestIgnored,
  campusLifeZoneEnforcedFromConfig,
} from "./campusLifeZoneActivation";
import {
  bestGroup,
  checkGroupConstraints,
  evaluateReplacement,
  groupScore,
  isGroupAllowed,
  type Candidate,
} from "./blindMeeting/matching";
import { CURRENT_MATCHING_CONFIG } from "./blindMeeting/matchingConfig";

const DATE = "2026-08-01";

function candidate(
  userId: string,
  overrides: Partial<Candidate> = {}
): Candidate {
  return {
    userId,
    // 생활권 테스트 fixture. 성비는 별도 테스트에서 다룬다.
    gender: "male",
    atmosphere: "calm",
    initiative: "adaptive",
    purpose: "both",
    alcoholPreference: "noPreference",
    smokingPreference: "noPreference",
    drinkingLevel: "sometimes",
    smokingStatus: "nonSmoker",
    interestIds: ["커피", "영화"],
    mbti: "ENFP",
    availableDateKeys: [DATE],
    campusLifeZones: ["sinchon"],
    schoolVerified: true,
    eligible: true,
    blockedUserIds: [],
    recentlyMetUserIds: [],
    waitedMinutes: 0,
    ...overrides,
  };
}

// 3:3 에서 한 팀은 동성 3명이다. 6인 pool 은 남성 팀 + 여성 팀으로 만든다.
function zonedTeam(
  prefix: string,
  zones: string[],
  gender: Candidate["gender"] = "male"
): Candidate[] {
  const roles: Candidate["initiative"][] = [
    "initiator",
    "adaptive",
    "listener",
  ];
  return roles.map((initiative, index) =>
    candidate(`${prefix}${index}`, {
      gender,
      initiative,
      campusLifeZones: zones,
    })
  );
}

// AUD-26 (owner decision): same-zone is a hard eligibility constraint with no
// production switch. These tests used to pin "missing document = explicit OFF";
// that policy is reversed, and they now pin the opposite.
describe("campus life zone enforcement has no off state (AUD-26)", () => {
  it("a missing or empty config document is ENFORCED", () => {
    assert.equal(campusLifeZoneEnforcedFromConfig(null), true);
    assert.equal(campusLifeZoneEnforcedFromConfig(undefined), true);
    assert.equal(campusLifeZoneEnforcedFromConfig({}), true);
    assert.equal(campusLifeZoneActivationFromConfig(null), "enforced");
    assert.equal(campusLifeZoneActivationFromConfig({}), "enforced");
  });

  it("no config value can disable the constraint", () => {
    for (const value of [true, false, "true", "false", 1, 0, null, [], {}]) {
      assert.equal(
        campusLifeZoneEnforcedFromConfig({
          [CAMPUS_LIFE_ZONE_ENFORCED_FIELD]: value,
        }),
        true,
        `campusLifeZoneEnforced=${JSON.stringify(value)} must stay enforced`
      );
    }
  });

  it("an ignored disable request is detectable (for the warning log)", () => {
    assert.equal(campusLifeZoneDisableRequestIgnored(null), false);
    assert.equal(campusLifeZoneDisableRequestIgnored({}), false);
    assert.equal(
      campusLifeZoneDisableRequestIgnored({
        [CAMPUS_LIFE_ZONE_ENFORCED_FIELD]: true,
      }),
      false
    );
    for (const value of [false, "false", 0, null, "true"]) {
      assert.equal(
        campusLifeZoneDisableRequestIgnored({
          [CAMPUS_LIFE_ZONE_ENFORCED_FIELD]: value,
        }),
        true
      );
    }
  });

  it("config 위치가 기존 관례를 따른다", () => {
    assert.equal(RECOMMENDATION_CONFIG_COLLECTION, "recommendationConfig");
    assert.equal(RECOMMENDATION_CONFIG_DOC, "current");
  });

  it("no server caller can switch the constraint off, and the blind-meeting code reads no activation state", () => {
    for (const file of [
      "blindMeeting/orchestrator.js",
      "blindMeeting/automaticReplacement.js",
      "blindMeeting/matching.js",
      "recommendationRefresh.js",
      "index.js",
      "teamMeetingRequest.js",
    ]) {
      const source = readFileSync(resolve(__dirname, file), "utf8");
      assert.doesNotMatch(
        source,
        /campusLifeZoneEnforced\s*[:=]\s*false|enforceCampusZone\s*[:=]\s*false|unknownAs:\s*["']off["']/,
        `${file} must not switch the campus life zone constraint off`
      );
    }
    // Owner decision 2026-12-12: unconditional in the blind-meeting paths —
    // no parameter, no loader, no config document.
    for (const file of [
      "blindMeeting/orchestrator.ts",
      "blindMeeting/automaticReplacement.ts",
      "blindMeeting/matching.ts",
    ]) {
      const source = readFileSync(resolve(__dirname, "..", "src", file), "utf8");
      assert.doesNotMatch(
        source,
        /campusLifeZoneEnforced|loadCampusLifeZoneEnforced|loadCampusLifeZoneActivation|campusLifeZoneActivation["']/,
        `${file} must not consult an activation state`
      );
    }
    // Both transactions that seat somebody re-check the zone on live documents.
    const orchestrator = readFileSync(resolve(__dirname, "..", "src", "blindMeeting/orchestrator.ts"), "utf8");
    assert.match(orchestrator, /const liveZones = intersectCampusLifeZones\(\s*userSnaps\.map\(\(userSnap\) => blindMeetingCampusLifeZones\(userSnap\.data\(\)\)\)\s*\);\s*if \(liveZones\.length === 0\) \{/);
    const replacement = readFileSync(resolve(__dirname, "..", "src", "blindMeeting/automaticReplacement.ts"), "utf8");
    assert.match(replacement, /\.\.\.zoneUserIds\.map\(\(uid\) => db\(\)\.collection\("users"\)\.doc\(uid\)\)/);
    assert.match(replacement, /!finalRosterSharesCampusLifeZone\(\{/);
  });
});

// Owner decision 2026-12-12: the matcher has no switch. These used to assert
// what an "OFF" parameter did; the parameter is gone, so the same inputs must
// now be refused.
describe("blind meeting matcher: the campus life zone constraint has no switch", () => {
  const sinchonTeam = () => zonedTeam("s", ["sinchon"]);
  const songdoTeam = () => zonedTeam("o", ["songdo"], "female");

  it("생활권이 다르면 6인 구성이 불가능하다 (끌 방법 없음)", () => {
    const pool = [...sinchonTeam(), ...songdoTeam()];
    assert.equal(bestGroup(pool, DATE, false), null);
    assert.equal(bestGroup(pool, DATE, false, CURRENT_MATCHING_CONFIG), null);
    // A fifth positional argument (the removed switch) changes nothing.
    const legacyCall = bestGroup as unknown as (...args: unknown[]) => unknown;
    assert.equal(legacyCall(pool, DATE, false, CURRENT_MATCHING_CONFIG, false), null);
    assert.equal(bestGroup.length <= 4, true);
  });

  it("생활권 정보가 없으면 구성 불가능하다", () => {
    const pool = [...zonedTeam("a", []), ...zonedTeam("b", [], "female")];
    assert.equal(bestGroup(pool, DATE, false), null);
    assert.ok(checkGroupConstraints(pool, DATE, false, 6).includes("campusLifeZoneMissing"));
    const legacyCheck = checkGroupConstraints as unknown as (...args: unknown[]) => string[];
    assert.ok(legacyCheck(pool, DATE, false, 6, false).includes("campusLifeZoneMissing"));
  });

  it("생활권 조건은 다른 조건과 함께 항상 나타난다", () => {
    const blocked = [
      ...sinchonTeam(),
      ...zonedTeam("o", ["songdo"], "female").map((member, index) =>
        index === 0
          ? { ...member, blockedUserIds: ["s0"] }
          : member
      ),
    ];
    const violations = checkGroupConstraints(blocked, DATE, false, 6);
    assert.ok(violations.includes("blockedContact"));
    assert.ok(violations.includes("campusLifeZoneMismatch"));
    assert.equal(isGroupAllowed(blocked, DATE, false, 6), false);
    assert.equal(
      isGroupAllowed([...sinchonTeam(), ...songdoTeam()], DATE, false, 6),
      false
    );
  });

  it("대체 참가자 경로도 끌 수 없다", () => {
    const teamA = zonedTeam("a", ["sinchon"]);
    const teamB = zonedTeam("b", ["sinchon"], "female");
    const baseline = groupScore(
      teamA,
      teamB,
      CURRENT_MATCHING_CONFIG,
      false
    ).finalGroupScore;
    // 빈자리는 teamA(남성)의 a0 이므로 대체 후보도 남성이어야 한다.
    const crossZone = candidate("x", {
      gender: "male",
      campusLifeZones: ["songdo"],
    });
    const base = {
      teamA,
      teamB,
      vacantUserId: "a0",
      candidate: crossZone,
      baselineFinalGroupScore: baseline,
      dateKey: DATE,
      alcoholFree: false,
      config: CURRENT_MATCHING_CONFIG,
    };
    assert.equal(evaluateReplacement(base).accepted, false);
    // The removed option is ignored when an old caller still passes it.
    const withRemovedOption = { ...base, campusLifeZoneEnforced: false };
    const offResult = evaluateReplacement(withRemovedOption);
    assert.equal(offResult.accepted, false);
    assert.ok(offResult.violations.includes("campusLifeZoneMismatch"));
  });

  it("ON 은 기존에 검증된 hard filter semantics 그대로다", () => {
    assert.equal(bestGroup([...sinchonTeam(), ...songdoTeam()], DATE, false), null);
    const ok = bestGroup(
      [
        ...zonedTeam("a", ["sinchon"]),
        ...zonedTeam("b", ["sinchon", "songdo"], "female"),
      ],
      DATE,
      false
    );
    assert.ok(ok != null, "dual-zone bridge 는 ON 에서도 허용된다");
  });
});
