import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CAMPUS_LIFE_ZONE_MISMATCH_MESSAGE,
  CAMPUS_LIFE_ZONE_REQUIRED_MESSAGE,
  campusLifeZonesOverlap,
  evaluateTeamPairAtCommit,
  evaluateTeamPairCampusLifeZones,
  intersectCampusLifeZones,
  meetingGroupCampusLifeZones,
  userCampusLifeZones,
  usersShareCampusLifeZone,
} from "./campusLifeZoneEligibility";

const user = (zones: unknown, extra: Record<string, unknown> = {}) => ({
  status: "active",
  isActive: true,
  onboarding: { campusLifeZones: zones },
  ...extra,
});

const group = (
  memberZones: unknown[] | null,
  shared?: unknown
): Record<string, unknown> => ({
  membersSnapshot:
    memberZones == null
      ? [{ uid: "a" }, { uid: "b" }, { uid: "c" }]
      : memberZones.map((zones, index) => ({
          uid: `m${index}`,
          campusLifeZones: zones,
        })),
  ...(shared === undefined ? {} : { sharedCampusLifeZones: shared }),
});

describe("campus life zone eligibility (AUD-26)", () => {
  it("a user's zone is read from the stored document, canonical values only", () => {
    assert.deepEqual(userCampusLifeZones(user(["sinchon"])), ["sinchon"]);
    assert.deepEqual(userCampusLifeZones(user(["songdo", "sinchon"])), [
      "sinchon",
      "songdo",
    ]);
    // legacy top-level field
    assert.deepEqual(userCampusLifeZones({ campusLifeZones: ["songdo"] }), [
      "songdo",
    ]);
    // forged / corrupted values are not a zone
    assert.deepEqual(userCampusLifeZones(user(["sinchon", "everywhere"])), []);
    assert.deepEqual(userCampusLifeZones(user("sinchon")), []);
    assert.deepEqual(userCampusLifeZones(user(["*"])), []);
    assert.deepEqual(userCampusLifeZones(user(null)), []);
    assert.deepEqual(userCampusLifeZones({}), []);
    assert.deepEqual(userCampusLifeZones(null), []);
    // an explicit (empty) onboarding value is not rescued by a top-level one
    assert.deepEqual(
      userCampusLifeZones({
        onboarding: { campusLifeZones: [] },
        campusLifeZones: ["sinchon"],
      }),
      []
    );
  });

  it("a missing zone is compatible with nobody", () => {
    assert.equal(campusLifeZonesOverlap([], []), false);
    assert.equal(campusLifeZonesOverlap(["sinchon"], []), false);
    assert.equal(campusLifeZonesOverlap([], ["sinchon"]), false);
    assert.equal(campusLifeZonesOverlap(["sinchon"], ["songdo"]), false);
    assert.equal(campusLifeZonesOverlap(["sinchon"], ["songdo", "sinchon"]), true);
    assert.equal(usersShareCampusLifeZone(user(["sinchon"]), user(undefined)), false);
    assert.equal(usersShareCampusLifeZone(null, user(["sinchon"])), false);
    assert.equal(usersShareCampusLifeZone(user(["sinchon"]), user(["songdo"])), false);
    assert.equal(usersShareCampusLifeZone(user(["sinchon"]), user(["sinchon"])), true);
  });

  it("a team's zone is the intersection of its members", () => {
    assert.deepEqual(intersectCampusLifeZones([]), []);
    assert.deepEqual(
      intersectCampusLifeZones([["sinchon"], ["sinchon", "songdo"], ["sinchon"]]),
      ["sinchon"]
    );
    assert.deepEqual(
      intersectCampusLifeZones([["sinchon"], ["songdo"], ["sinchon"]]),
      []
    );
    assert.deepEqual(intersectCampusLifeZones([["sinchon"], [], ["sinchon"]]), []);
    assert.deepEqual(intersectCampusLifeZones([["sinchon"], ["garbage"]]), []);
  });

  it("group zones come from the member snapshots; the derived field cannot widen them", () => {
    assert.deepEqual(
      meetingGroupCampusLifeZones(group([["sinchon"], ["sinchon"], ["sinchon"]])),
      ["sinchon"]
    );
    // members in different zones: no team zone, whatever the derived field says
    assert.deepEqual(
      meetingGroupCampusLifeZones(
        group([["sinchon"], ["sinchon"], ["songdo"]], ["sinchon"])
      ),
      []
    );
    // a stale derived field from an older membership does not override members
    assert.deepEqual(
      meetingGroupCampusLifeZones(
        group([["songdo"], ["songdo"], ["songdo"]], ["sinchon"])
      ),
      ["songdo"]
    );
    // one member without a zone
    assert.deepEqual(
      meetingGroupCampusLifeZones(group([["sinchon"], [], ["sinchon"]], ["sinchon"])),
      []
    );
    // legacy document without per-member zones: derived field only
    assert.deepEqual(meetingGroupCampusLifeZones(group(null, ["songdo"])), ["songdo"]);
    assert.deepEqual(meetingGroupCampusLifeZones(group(null)), []);
    assert.deepEqual(meetingGroupCampusLifeZones(group(null, "sinchon")), []);
    assert.deepEqual(meetingGroupCampusLifeZones(null), []);
  });

  it("pair verdict needs both the group documents and the members' documents", () => {
    const sinchonGroup = group([["sinchon"], ["sinchon"], ["sinchon"]]);
    const songdoGroup = group([["songdo"], ["songdo"], ["songdo"]]);
    const sinchonUsers = [user(["sinchon"]), user(["sinchon"]), user(["sinchon"])];
    const songdoUsers = [user(["songdo"]), user(["songdo"]), user(["songdo"])];

    assert.deepEqual(
      evaluateTeamPairCampusLifeZones({
        leftGroup: sinchonGroup,
        rightGroup: sinchonGroup,
        leftUsers: sinchonUsers,
        rightUsers: sinchonUsers,
      }),
      { ok: true, zones: ["sinchon"] }
    );
    assert.deepEqual(
      evaluateTeamPairCampusLifeZones({
        leftGroup: sinchonGroup,
        rightGroup: songdoGroup,
        leftUsers: sinchonUsers,
        rightUsers: songdoUsers,
      }),
      { ok: false, reason: "zone_mismatch" }
    );
    // group document still says sinchon, but a member moved to songdo
    assert.deepEqual(
      evaluateTeamPairCampusLifeZones({
        leftGroup: sinchonGroup,
        rightGroup: sinchonGroup,
        leftUsers: sinchonUsers,
        rightUsers: [user(["sinchon"]), user(["songdo"]), user(["sinchon"])],
      }),
      { ok: false, reason: "right_zone_missing" }
    );
    // members are fine, group document lost its zone
    assert.deepEqual(
      evaluateTeamPairCampusLifeZones({
        leftGroup: group(null),
        rightGroup: sinchonGroup,
        leftUsers: sinchonUsers,
        rightUsers: sinchonUsers,
      }),
      { ok: false, reason: "left_zone_missing" }
    );
    // group says songdo, members say sinchon -> the team has no agreed zone
    assert.deepEqual(
      evaluateTeamPairCampusLifeZones({
        leftGroup: sinchonGroup,
        rightGroup: songdoGroup,
        leftUsers: sinchonUsers,
        rightUsers: sinchonUsers,
      }),
      { ok: false, reason: "right_zone_missing" }
    );
    // a missing member document
    assert.deepEqual(
      evaluateTeamPairCampusLifeZones({
        leftGroup: sinchonGroup,
        rightGroup: sinchonGroup,
        leftUsers: [user(["sinchon"]), null, user(["sinchon"])],
        rightUsers: sinchonUsers,
      }),
      { ok: false, reason: "left_zone_missing" }
    );
  });

  it("commit verdict: shared member, missing / restricted member, partition, zone", () => {
    const sinchonGroup = group([["sinchon"], ["sinchon"], ["sinchon"]]);
    const users = () => [user(["sinchon"]), user(["sinchon"]), user(["sinchon"])];
    const base = {
      leftMemberUids: ["a1", "a2", "a3"],
      rightMemberUids: ["b1", "b2", "b3"],
      leftGroup: sinchonGroup,
      rightGroup: sinchonGroup,
      leftUsers: users(),
      rightUsers: users(),
    };
    assert.deepEqual(evaluateTeamPairAtCommit(base), {
      ok: true,
      zones: ["sinchon"],
    });
    assert.deepEqual(
      evaluateTeamPairAtCommit({ ...base, rightMemberUids: ["b1", "a2", "b3"] }),
      { ok: false, reason: "shared_member" }
    );
    assert.deepEqual(
      evaluateTeamPairAtCommit({ ...base, rightMemberUids: ["b1", "b1", "b3"] }),
      { ok: false, reason: "member_list_invalid" }
    );
    assert.deepEqual(
      evaluateTeamPairAtCommit({ ...base, rightMemberUids: [], rightUsers: [] }),
      { ok: false, reason: "member_list_invalid" }
    );
    assert.deepEqual(
      evaluateTeamPairAtCommit({
        ...base,
        rightUsers: [user(["sinchon"]), null, user(["sinchon"])],
      }),
      { ok: false, reason: "right_member_unavailable" }
    );
    assert.deepEqual(
      evaluateTeamPairAtCommit({
        ...base,
        rightUsers: [
          user(["sinchon"]),
          user(["sinchon"], { status: "banned" }),
          user(["sinchon"]),
        ],
      }),
      { ok: false, reason: "right_member_unavailable" }
    );
    assert.deepEqual(
      evaluateTeamPairAtCommit({
        ...base,
        leftUsers: [
          user(["sinchon"], { status: "banned" }),
          user(["sinchon"]),
          user(["sinchon"]),
        ],
      }),
      { ok: false, reason: "left_member_unavailable" }
    );
    // Play review partition isolation
    assert.deepEqual(
      evaluateTeamPairAtCommit({
        ...base,
        rightUsers: users().map((entry) => ({
          ...entry,
          dataPartition: "play_review",
        })),
      }),
      { ok: false, reason: "partition_mismatch" }
    );
    assert.deepEqual(
      evaluateTeamPairAtCommit({
        ...base,
        leftUsers: users().map((entry) => ({ ...entry, dataPartition: "play_review" })),
        rightUsers: users().map((entry) => ({ ...entry, dataPartition: "play_review" })),
      }),
      { ok: true, zones: ["sinchon"] }
    );
    assert.deepEqual(
      evaluateTeamPairAtCommit({
        ...base,
        rightUsers: users().map((entry) => ({ ...entry, dataPartition: "other" })),
      }),
      { ok: false, reason: "partition_mismatch" }
    );
    assert.deepEqual(
      evaluateTeamPairAtCommit({
        ...base,
        rightUsers: [user(["sinchon"]), user(["songdo"]), user(["sinchon"])],
      }),
      { ok: false, reason: "right_zone_missing" }
    );
  });

  it("the own-side refusal keeps the word the client repair prompt keys on", () => {
    // lib/features/event/screens/season_meeting_roulette_screen.dart
    // (_isCampusLifeZoneError) recognises the refusal by this word.
    assert.match(CAMPUS_LIFE_ZONE_REQUIRED_MESSAGE, /생활권/);
    assert.doesNotMatch(CAMPUS_LIFE_ZONE_MISMATCH_MESSAGE, /생활권/);
  });
});
