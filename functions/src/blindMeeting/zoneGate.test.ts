/**
 * FND-ZONE-4 — the apply-time campus life zone verdict (pure).
 */
import assert from "node:assert/strict";
import test from "node:test";

import { CAMPUS_LIFE_ZONE_REQUIRED_MESSAGE } from "../campusLifeZoneEligibility";
import {
  BLIND_MEETING_PARTY_ZONE_MISMATCH_MESSAGE,
  BLIND_MEETING_PARTY_ZONE_REQUIRED_MESSAGE,
  BLIND_MEETING_ZONE_REQUIRED_MESSAGE,
  blindMeetingCampusLifeZones,
  blindMeetingZoneRefusal,
  buildCandidate,
} from "./store";

const user = (zones?: unknown) => ({
  onboarding: {
    gender: "male",
    lifestyle: { drinking: "sometimes", smoking: "nonSmoker" },
    ...(zones === undefined ? {} : { campusLifeZones: zones }),
  },
});

test("zone refusal messages: the repairable ones carry the word the client's repair prompt keys on", () => {
  assert.match(CAMPUS_LIFE_ZONE_REQUIRED_MESSAGE, /생활권/);
  assert.match(BLIND_MEETING_ZONE_REQUIRED_MESSAGE, /생활권/);
  assert.match(BLIND_MEETING_PARTY_ZONE_REQUIRED_MESSAGE, /생활권/);
  // Nothing to repair: the mismatch message must not trigger the repair prompt.
  assert.doesNotMatch(BLIND_MEETING_PARTY_ZONE_MISMATCH_MESSAGE, /생활권/);
});

test("solo applicant: refused without a usable zone, accepted with one", () => {
  for (const zones of [undefined, null, [], ["not-a-zone"], [42]]) {
    assert.equal(
      blindMeetingZoneRefusal({ applicant: user(zones), partyMembers: [] }),
      BLIND_MEETING_ZONE_REQUIRED_MESSAGE,
      "zones=" + JSON.stringify(zones)
    );
  }
  for (const applicant of [null, undefined, "x", {}, { onboarding: null }]) {
    assert.equal(
      blindMeetingZoneRefusal({ applicant, partyMembers: [] }),
      BLIND_MEETING_ZONE_REQUIRED_MESSAGE
    );
  }
  assert.equal(blindMeetingZoneRefusal({ applicant: user(["sinchon"]), partyMembers: [] }), null);
  assert.equal(blindMeetingZoneRefusal({ applicant: user(["sinchon", "songdo"]), partyMembers: [] }), null);
});

test("a top-level campusLifeZones field is not a zone: the matcher reads onboarding only", () => {
  const legacy = { campusLifeZones: ["sinchon"], onboarding: { gender: "male" } };
  assert.deepEqual(blindMeetingCampusLifeZones(legacy), []);
  assert.equal(
    blindMeetingZoneRefusal({ applicant: legacy, partyMembers: [] }),
    BLIND_MEETING_ZONE_REQUIRED_MESSAGE
  );
});

test("friend party: one zone-less or missing member refuses everyone; disjoint zones refuse without the repair word", () => {
  assert.equal(
    blindMeetingZoneRefusal({ applicant: user(["sinchon"]), partyMembers: [user(["sinchon"]), user([])] }),
    BLIND_MEETING_PARTY_ZONE_REQUIRED_MESSAGE
  );
  assert.equal(
    blindMeetingZoneRefusal({ applicant: user(["sinchon"]), partyMembers: [null] }),
    BLIND_MEETING_PARTY_ZONE_REQUIRED_MESSAGE,
    "a member whose users document is missing fails closed"
  );
  // The caller's own missing zone wins: that is the one the caller can repair.
  assert.equal(
    blindMeetingZoneRefusal({ applicant: user([]), partyMembers: [user([])] }),
    BLIND_MEETING_ZONE_REQUIRED_MESSAGE
  );
  assert.equal(
    blindMeetingZoneRefusal({ applicant: user(["sinchon"]), partyMembers: [user(["songdo"])] }),
    BLIND_MEETING_PARTY_ZONE_MISMATCH_MESSAGE
  );
  assert.equal(
    blindMeetingZoneRefusal({
      applicant: user(["sinchon", "songdo"]),
      partyMembers: [user(["songdo"]), user(["songdo", "sinchon"])],
    }),
    null
  );
});

test("the gate and the matcher read the same zones", () => {
  const dna = {
    conversationAtmosphere: "calm",
    conversationInitiative: "adaptive",
    meetingPurpose: "both",
    alcoholCompanionPreference: "noPreference",
    smokingCompanionPreference: "noPreference",
    drinkingLevelSnapshot: "sometimes",
    smokingStatusSnapshot: "nonSmoker",
    interestIds: ["커피"],
    availableDateKeys: ["2099-01-01"],
  };
  let built = 0;
  for (const zones of [["sinchon"], ["songdo", "sinchon"], [], undefined]) {
    const account = { ...user(zones), isStudentVerified: true, adultVerified: true, realNameVerified: true };
    const candidate = buildCandidate({
      userId: "u1",
      dna,
      user: account,
      blockedUserIds: [],
      recentlyMetUserIds: [],
      restricted: false,
      nowMs: Date.now(),
      appliedAtMs: Date.now(),
    });
    if (candidate == null) continue;
    built += 1;
    assert.deepEqual(candidate.campusLifeZones, blindMeetingCampusLifeZones(account));
  }
  assert.ok(built > 0, "the fixture hydrates at least one candidate");
});

test("F: commit-time zone check of a replacement fill — everybody who will hold a seat shares a valid zone, else refused (no switch)", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { finalRosterSharesCampusLifeZone } = require("./automaticReplacement") as typeof import("./automaticReplacement");
  const snap = (id: string, data: Record<string, unknown> | null) => ({ id, exists: data != null, data: () => data ?? undefined });
  const zoned = (zones: unknown, extra: Record<string, unknown> = {}) => ({ onboarding: { campusLifeZones: zones }, ...extra });
  const staying = ["a", "b", "c", "d", "e"].map((id) => snap(id, zoned(["sinchon"])));
  const check = (users: ReturnType<typeof snap>[], vacated: string[] = []) =>
    finalRosterSharesCampusLifeZone({ users, newcomerIds: new Set(["n"]), vacatedSeatIds: new Set(vacated) });

  assert.equal(check([...staying, snap("n", zoned(["sinchon"]))]), true);
  assert.equal(check([...staying, snap("n", zoned(["songdo", "sinchon"]))]), true, "one common zone is enough");
  // Newcomer: another zone, no zone, a non-canonical value, no document, a restricted account.
  assert.equal(check([...staying, snap("n", zoned(["songdo"]))]), false);
  assert.equal(check([...staying, snap("n", zoned([]))]), false);
  assert.equal(check([...staying, snap("n", zoned(["garbage"]))]), false);
  assert.equal(check([...staying, snap("n", {})]), false);
  assert.equal(check([...staying, snap("n", null)]), false);
  assert.equal(check([...staying, snap("n", zoned(["sinchon"], { status: "deleting" }))]), false);
  // The top-level legacy field is not a zone source for the blind matcher.
  assert.equal(check([...staying, snap("n", { campusLifeZones: ["sinchon"] })]), false);
  // A member who stays lost the zone / moved / has no document any more.
  assert.equal(check([snap("a", zoned(["songdo"])), ...staying.slice(1), snap("n", zoned(["sinchon"]))]), false);
  assert.equal(check([snap("a", zoned(undefined)), ...staying.slice(1), snap("n", zoned(["sinchon"]))]), false);
  assert.equal(check([snap("a", null), ...staying.slice(1), snap("n", zoned(["sinchon"]))]), false);
  // A seat that is still vacated is nobody: its (missing / other-zone) document does not count ...
  assert.equal(check([snap("gone", null), ...staying.slice(1), snap("n", zoned(["sinchon"]))], ["gone"]), true);
  assert.equal(check([snap("gone", zoned(["songdo"])), ...staying.slice(1), snap("n", zoned(["sinchon"]))], ["gone"]), true);
  // ... but a newcomer is always checked, whatever the seat list says.
  assert.equal(check([...staying, snap("n", zoned(["songdo"]))], ["n"]), false);
  assert.equal(finalRosterSharesCampusLifeZone({ users: [], newcomerIds: new Set(), vacatedSeatIds: new Set() }), false);
});

