/**
 * Campus life zone (생활권) hard eligibility for team-vs-team matching
 * (season roulette, team meeting requests).
 *
 * AUD-26: two teams may only be matched when everybody in both teams shares at
 * least one zone. A team or a member whose zone cannot be determined is not
 * compatible with anybody (fail-closed) — never "compatible with everyone".
 *
 * Where a zone comes from (and what is NOT trusted):
 *  - `users/{uid}.onboarding.campusLifeZones` is the source of truth. It is
 *    resolved from grade / department by the onboarding flow and stored on the
 *    member's own document.
 *  - `meetingGroups/{id}.membersSnapshot[].campusLifeZones` and
 *    `.sharedCampusLifeZones` are server-written copies (Functions sync,
 *    Python backfill). They can be stale, so a match is only committed after
 *    the members' own documents have been re-read in the same transaction.
 *  - Nothing in a callable request payload is ever read as a zone.
 *
 * Pure module: no Firestore access, so the same functions are used before the
 * transaction (candidate selection) and inside it (commit-time re-check).
 */
import { isRestrictedAccountData } from "./accountStatePolicy";
import { readPersistedCampusLifeZones } from "./campusLifeZones";
import { dataPartitionOf } from "./playReviewAccess";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

/** Zones every member has in common. Any member without a zone -> `[]`. */
export function intersectCampusLifeZones(
  zoneLists: readonly (readonly string[])[]
): string[] {
  if (zoneLists.length === 0) return [];
  let shared: string[] | null = null;
  for (const zones of zoneLists) {
    const normalized = readPersistedCampusLifeZones([...zones]);
    if (normalized.length === 0) return [];
    if (shared === null) {
      shared = normalized;
    } else {
      const allowed = new Set(normalized);
      shared = shared.filter((zone) => allowed.has(zone));
    }
    if (shared.length === 0) return [];
  }
  return (shared ?? []).slice().sort();
}

/** True when both sides have a zone and at least one zone is common. */
export function campusLifeZonesOverlap(
  left: readonly string[],
  right: readonly string[]
): boolean {
  if (left.length === 0 || right.length === 0) return false;
  const rightSet = new Set(right);
  return left.some((zone) => rightSet.has(zone));
}

/** Zones stored on a `users/{uid}` document (canonical values only). */
export function userCampusLifeZones(
  userData: Record<string, unknown> | null | undefined
): string[] {
  if (!userData) return [];
  const onboarding = isRecord(userData.onboarding) ? userData.onboarding : {};
  const raw =
    onboarding.campusLifeZones !== undefined
      ? onboarding.campusLifeZones
      : userData.campusLifeZones;
  return readPersistedCampusLifeZones(raw);
}

/**
 * Zones a `meetingGroups/{id}` document supports.
 *
 * When the member snapshots carry zones, the team's zones are their
 * intersection (three members in different zones -> `[]`). The snapshots are
 * written together with the membership, so they win over the derived
 * `sharedCampusLifeZones` field, which the Functions sync does not rewrite and
 * which can therefore describe an older membership. Only a legacy document
 * without any per-member zone falls back to the derived field.
 */
export function meetingGroupCampusLifeZones(
  groupData: Record<string, unknown> | null | undefined
): string[] {
  if (!groupData) return [];
  const members = Array.isArray(groupData.membersSnapshot)
    ? groupData.membersSnapshot.filter(isRecord)
    : [];
  const membersCarryZones = members.some(
    (member) => member.campusLifeZones !== undefined
  );
  if (membersCarryZones) {
    return intersectCampusLifeZones(
      members.map((member) =>
        readPersistedCampusLifeZones(member.campusLifeZones)
      )
    );
  }
  return readPersistedCampusLifeZones(groupData.sharedCampusLifeZones);
}

export type TeamPairZoneRefusal =
  | "left_zone_missing"
  | "right_zone_missing"
  | "zone_mismatch";

export type TeamPairZoneVerdict =
  | { ok: true; zones: string[] }
  | { ok: false; reason: TeamPairZoneRefusal };

/**
 * Commit-time verdict for a pair of teams.
 *
 * Both views have to pass: the group documents (what the candidate was
 * selected on) and the members' own `users` documents re-read in the
 * transaction (the source of truth). `leftUsers` / `rightUsers` hold one entry
 * per expected member, `null` for a missing document.
 */
export function evaluateTeamPairCampusLifeZones(input: {
  leftGroup: Record<string, unknown> | null | undefined;
  rightGroup: Record<string, unknown> | null | undefined;
  leftUsers: readonly (Record<string, unknown> | null | undefined)[];
  rightUsers: readonly (Record<string, unknown> | null | undefined)[];
}): TeamPairZoneVerdict {
  const leftGroupZones = meetingGroupCampusLifeZones(input.leftGroup);
  const leftUserZones = intersectCampusLifeZones(
    input.leftUsers.map((user) => userCampusLifeZones(user))
  );
  if (leftGroupZones.length === 0 || leftUserZones.length === 0) {
    return { ok: false, reason: "left_zone_missing" };
  }
  const rightGroupZones = meetingGroupCampusLifeZones(input.rightGroup);
  const rightUserZones = intersectCampusLifeZones(
    input.rightUsers.map((user) => userCampusLifeZones(user))
  );
  if (rightGroupZones.length === 0 || rightUserZones.length === 0) {
    return { ok: false, reason: "right_zone_missing" };
  }
  const left = leftGroupZones.filter((zone) => leftUserZones.includes(zone));
  const right = rightGroupZones.filter((zone) => rightUserZones.includes(zone));
  if (left.length === 0) return { ok: false, reason: "left_zone_missing" };
  if (right.length === 0) return { ok: false, reason: "right_zone_missing" };
  const common = left.filter((zone) => right.includes(zone));
  if (common.length === 0) return { ok: false, reason: "zone_mismatch" };
  return { ok: true, zones: common.sort() };
}

export type TeamPairCommitRefusal =
  | TeamPairZoneRefusal
  | "shared_member"
  | "member_list_invalid"
  | "partition_mismatch"
  | "left_member_unavailable"
  | "right_member_unavailable";

export type TeamPairCommitVerdict =
  | { ok: true; zones: string[] }
  | { ok: false; reason: TeamPairCommitRefusal };

/**
 * Everything that has to hold at the moment two 3-person teams are bound
 * together (roulette result, accepted team meeting request), evaluated on the
 * documents re-read inside the committing transaction:
 *
 *  - the two teams have no member in common,
 *  - every member document exists and is not a restricted account,
 *  - all six members live in the same data partition (Play review isolation),
 *  - both teams have a zone and share one (group documents AND the members'
 *    own documents).
 *
 * `leftUsers[i]` / `rightUsers[i]` is the `users` document of
 * `leftMemberUids[i]` / `rightMemberUids[i]`, or `null` when it is missing.
 */
export function evaluateTeamPairAtCommit(input: {
  leftMemberUids: readonly string[];
  rightMemberUids: readonly string[];
  leftGroup: Record<string, unknown> | null | undefined;
  rightGroup: Record<string, unknown> | null | undefined;
  leftUsers: readonly (Record<string, unknown> | null | undefined)[];
  rightUsers: readonly (Record<string, unknown> | null | undefined)[];
}): TeamPairCommitVerdict {
  const left = [...new Set(input.leftMemberUids)];
  const right = [...new Set(input.rightMemberUids)];
  if (
    left.length === 0 ||
    right.length === 0 ||
    left.length !== input.leftMemberUids.length ||
    right.length !== input.rightMemberUids.length ||
    left.length !== input.leftUsers.length ||
    right.length !== input.rightUsers.length
  ) {
    return { ok: false, reason: "member_list_invalid" };
  }
  const rightSet = new Set(right);
  if (left.some((uid) => rightSet.has(uid))) {
    return { ok: false, reason: "shared_member" };
  }
  if (input.leftUsers.some((user) => !user || isRestrictedAccountData(user))) {
    return { ok: false, reason: "left_member_unavailable" };
  }
  if (input.rightUsers.some((user) => !user || isRestrictedAccountData(user))) {
    return { ok: false, reason: "right_member_unavailable" };
  }
  const partitions = new Set(
    [...input.leftUsers, ...input.rightUsers].map((user) =>
      dataPartitionOf(user)
    )
  );
  if (partitions.size !== 1 || partitions.has("invalid")) {
    return { ok: false, reason: "partition_mismatch" };
  }
  return evaluateTeamPairCampusLifeZones(input);
}

/**
 * 1:1 form: two users may be matched only when both have a zone and share one.
 * (For the mutual-like match path; see the AUD-26 notes.)
 */
export function usersShareCampusLifeZone(
  userA: Record<string, unknown> | null | undefined,
  userB: Record<string, unknown> | null | undefined
): boolean {
  return campusLifeZonesOverlap(
    userCampusLifeZones(userA),
    userCampusLifeZones(userB)
  );
}

/**
 * Message of the `failed-precondition` a caller gets when its own side has no
 * usable zone. The season roulette screen recognises the refusal by the word
 * "생활권" and offers the zone repair flow, so that word must stay.
 */
export const CAMPUS_LIFE_ZONE_REQUIRED_MESSAGE =
  "팀원들의 생활권 정보가 필요해요. 학년·학과 정보를 먼저 등록해주세요.";

/**
 * Message when the two teams' zones do not overlap. There is nothing to
 * repair, so it deliberately avoids the word the repair prompt keys on.
 */
export const CAMPUS_LIFE_ZONE_MISMATCH_MESSAGE =
  "두 팀이 함께 만날 수 있는 캠퍼스가 달라 매칭을 진행할 수 없어요.";
