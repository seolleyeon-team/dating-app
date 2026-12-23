/** Automatic, no-acceptance replacement for blind meeting chat departures. */
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";

import { isRestrictedAccountData } from "../accountStatePolicy";
import { intersectCampusLifeZones } from "../campusLifeZoneEligibility";
import { Candidate, checkGroupConstraints, groupCommonDateKeys } from "./matching";
import { refuseMeetingExit } from "./exitPolicy";
import { normalizeLegacyMeetingStatus } from "./legacyDepositStatus";
import { notifyBlindMeeting } from "./notifications";
import { BLIND_MEETING_MATCHING_TICK_LIMITS } from "./runtime";
import {
  TickCheckpoints,
  UNLIMITED_TICK_BUDGET,
  runPagedStep,
  type TickBudget,
} from "./tickRuntime";
import {
  ApplicationDoc,
  appendSystemMessage,
  applyHeartRefund,
  blindMeetingCampusLifeZones,
  buildPublicProfile,
  db,
  deletePublicProfilesOfCancelledMeeting,
  loadCandidate,
  loadOpenApplicationsForDates,
  loadMeeting,
  loadPolicy,
  cancelledApplicationRefundFields,
  readHeartRefundContexts,
  releasePartiesOfEndedMeeting,
} from "./store";
import {
  BLIND_MEETING_COLLECTIONS,
  MEETING_STATUS_TO_APP,
  PARTICIPANT_STATUS_TO_APP,
  asStrArray,
  formatDateKey,
  isVacatedSeatServerStatus,
  kstDayOf,
} from "./types";

type Vacancy = { userId: string; team: "teamA" | "teamB"; gender: Candidate["gender"] };
type PartyUnit = { members: Candidate[]; appliedAtMs: number; partyId: string };

function futureCommonDates(members: Candidate[]): string[] {
  const today = formatDateKey(kstDayOf(Date.now()));
  return groupCommonDateKeys(members).filter((key) => key >= today);
}

function partyUnits(
  applications: ApplicationDoc[],
  candidates: Map<string, Candidate>
): PartyUnit[] {
  const appsByUid = new Map(applications.map((app) => [app.userId, app]));
  const byParty = new Map<string, ApplicationDoc[]>();
  for (const app of applications) {
    const list = byParty.get(app.partyId) ?? [];
    list.push(app);
    byParty.set(app.partyId, list);
  }
  const result: PartyUnit[] = [];
  for (const [partyId, apps] of byParty) {
    const declared = apps[0]?.partyMemberIds ?? [];
    // A friend party may only enter as its complete, still-waiting unit.
    if (declared.length === 0 || declared.some((uid) => !appsByUid.has(uid))) continue;
    const members = declared.map((uid) => candidates.get(uid)).filter((c): c is Candidate => c != null);
    if (members.length !== declared.length) continue;
    result.push({
      partyId,
      members,
      appliedAtMs: Math.min(...apps.map((app) => app.appliedAtMs)),
    });
  }
  // When multiple seats are empty, a fitting friend party is preferred over
  // splitting the space with earlier solo applications. Within a class FIFO wins.
  return result.sort(
    (a, b) => b.members.length - a.members.length || a.appliedAtMs - b.appliedAtMs || a.partyId.localeCompare(b.partyId)
  );
}

function assignParty(
  unit: PartyUnit,
  vacancies: Vacancy[],
  roster: Map<string, Candidate>,
  alcoholFree: boolean
): { assignments: Map<string, Candidate>; commonDates: string[] } | null {
  if (unit.members.length > vacancies.length) return null;
  const available = [...vacancies];
  const assignments = new Map<string, Candidate>();
  for (const member of unit.members) {
    const index = available.findIndex((seat) => seat.gender === member.gender);
    if (index < 0) return null;
    const [seat] = available.splice(index, 1);
    assignments.set(seat.userId, member);
  }
  const next = new Map(roster);
  assignments.forEach((candidate, departedUid) => next.set(departedUid, candidate));
  const members = [...next.values()];
  const commonDates = futureCommonDates(members);
  if (commonDates.length === 0) return null;
  // A vacated seat whose account no longer exists is not in the roster, so
  // the group is short until it is filled too; the 3M+3F size/balance check
  // applies once all six seats are known. Each replacement takes a seat of
  // its own gender, so the balance cannot drift in between.
  const expectedSize = members.length === 6 ? 6 : undefined;
  // The campus-life-zone constraint is part of checkGroupConstraints and has
  // no switch (owner decision 2026-12-12).
  if (checkGroupConstraints(members, commonDates[0], alcoholFree, expectedSize).length > 0) {
    return null;
  }
  return { assignments, commonDates };
}

/**
 * Commit-time campus-life-zone check of a replacement fill, on `users`
 * documents read in the same transaction. True only when
 *  - every newcomer has a `users` document that is not restricted, and
 *  - everybody who will hold a seat (the members who stay — a seat that is
 *    still vacated is nobody — plus the newcomers) has at least one valid
 *    zone, and all of them share one.
 * A missing document, a missing / non-canonical zone or an empty intersection
 * refuses the fill. No flag, no config document.
 */
export function finalRosterSharesCampusLifeZone(params: {
  users: readonly { id: string; exists: boolean; data(): Record<string, unknown> | undefined }[];
  newcomerIds: ReadonlySet<string>;
  vacatedSeatIds: ReadonlySet<string>;
}): boolean {
  const zoneLists: string[][] = [];
  for (const snap of params.users) {
    const newcomer = params.newcomerIds.has(snap.id);
    if (!newcomer && params.vacatedSeatIds.has(snap.id)) continue;
    if (!snap.exists) return false;
    const user = snap.data() ?? {};
    if (newcomer && isRestrictedAccountData(user)) return false;
    const zones = blindMeetingCampusLifeZones(user);
    if (zones.length === 0) return false;
    zoneLists.push(zones);
  }
  return zoneLists.length > 0 && intersectCampusLifeZones(zoneLists).length > 0;
}

/**
 * A participant's request to leave the meeting / its group room.
 *
 * D-G (owner decision 2026-12-22): refused, always — a seat exists only in a
 * meeting whose room is open, and after that nobody leaves by request. This
 * used to release the seat (seatRelease.ts, mode "leave") and start the
 * automatic replacement. The automatic replacement itself is unchanged and is
 * now entered only by the account-deletion cleanup (mode "account_deletion").
 * Reads the meeting document once and writes nothing.
 */
export async function leaveBlindMeeting(params: { meetingId: string; userId: string }): Promise<void> {
  logger.info("blindMeeting exit request refused", { meetingId: params.meetingId, kind: "leave" });
  await refuseMeetingExit({ meetingId: params.meetingId, userId: params.userId });
}

/** Canonical seat gender recorded on a participant document / the meeting snapshot. */
function recordedSeatGender(value: unknown): Candidate["gender"] | null {
  return value === "male" || value === "female" ? value : null;
}

/**
 * Meeting states in which a replacement may still be filled or the search
 * may end in a cancellation. Any other state — cancelled through another
 * path, check-in already open (members are stamping in on the day; the
 * meeting can no longer start until every listed seat checks in, so it stays
 * in checkin_open), started, finished, or an unrecognised value — makes the
 * search stale: it is closed without filling or cancelling (fail closed).
 * T04 (2026-12-23): the removed pre-confirmation status
 * (`awaiting_acceptance`, or an older value the parser reads as it) is not
 * replaceable either: nothing confirms such a document any more, so a
 * newcomer would stay bound to it for ever.
 * leaveBlindMeeting accepts any confirmed member, so a seat can open on the
 * day while the lifecycle tick moves the meeting on.
 */
const REPLACEABLE_MEETING_STATUSES: ReadonlySet<string> = new Set([
  "confirmed",
  "chat_open",
  "schedule_confirmed",
]);

const SERVER_STATUS_BY_APP_STATUS: ReadonlyMap<string, string> = new Map(
  Object.entries(MEETING_STATUS_TO_APP).map(([server, app]) => [app, server])
);

/** serverStatus, or the app-format status mapped back (documents written by older code carry only one). */
function meetingServerStatus(data: Record<string, unknown> | undefined): string {
  const raw = (typeof data?.serverStatus === "string" ? data.serverStatus.trim() : "") ||
    (typeof data?.status === "string" ? data.status.trim() : "");
  // Same legacy normalisation as store.toServerStatus (pre-2026-09 states).
  const value = normalizeLegacyMeetingStatus(raw);
  if (value in MEETING_STATUS_TO_APP) return value;
  return SERVER_STATUS_BY_APP_STATUS.get(value) ?? "";
}

function replacementSearchIsStale(data: Record<string, unknown> | undefined): boolean {
  return !REPLACEABLE_MEETING_STATUSES.has(meetingServerStatus(data));
}

/** Finds FIFO eligible replacement units and commits every selected member atomically. */
export async function fillBlindMeetingVacancies(meetingId: string): Promise<number> {
  const [meeting, policy] = await Promise.all([loadMeeting(meetingId), loadPolicy()]);
  if (!meeting.raw.replacementSearchActive || replacementSearchIsStale(meeting.raw)) return 0;
  const participantSnap = await db().collection(BLIND_MEETING_COLLECTIONS.meetings).doc(meetingId).collection(BLIND_MEETING_COLLECTIONS.participants).get();
  const openSeatDocs = participantSnap.docs
    .filter((doc) => doc.data()?.replacementSearchActive === true && doc.data()?.serverStatus === "cancelled");
  if (openSeatDocs.length === 0) return 0;
  const allSeatCandidates = await Promise.all(meeting.participantIds.map((uid) => loadCandidate(uid, policy, Date.now(), Date.now())));
  const roster = new Map(allSeatCandidates.filter((c): c is Candidate => c != null).map((c) => [c.userId, c]));
  // Every occupied seat must hydrate (fail closed). A vacated seat may not:
  // account deletion removes the member's DNA and users documents (AUD-08).
  // Such a seat is matched by the gender recorded at confirmation instead of
  // blocking every replacement for the meeting until the deadline cancels it.
  const openSeatIds = new Set(openSeatDocs.map((doc) => doc.id));
  if (meeting.participantIds.some((uid) => !roster.has(uid) && !openSeatIds.has(uid))) return 0;
  const snapshotGenders = (meeting.raw.participantGenders ?? {}) as Record<string, unknown>;
  const vacancies: Vacancy[] = [];
  for (const doc of openSeatDocs) {
    const gender = roster.get(doc.id)?.gender ??
      recordedSeatGender(doc.data()?.gender) ??
      recordedSeatGender(snapshotGenders[doc.id]);
    if (gender == null) return 0;
    vacancies.push({ userId: doc.id, team: doc.data()?.team === "teamB" ? "teamB" : "teamA", gender });
  }
  // RES-08: a replacement has to share a future date with every member who
  // stays, so only applications that requested one of those dates are read
  // (existing index, capped) — not every open application in the system, and
  // not five documents for each of them. No such date: nobody can fill.
  const stayingDates = futureCommonDates([...roster.values()].filter((member) => !openSeatIds.has(member.userId)));
  if (stayingDates.length === 0) return 0;
  const applications = await loadOpenApplicationsForDates(stayingDates, BLIND_MEETING_MATCHING_TICK_LIMITS.maxReplacementCandidates);
  if (applications.length === 0) return 0;
  const candidateRows = await Promise.all(applications.map(async (app) => [app.userId, await loadCandidate(app.userId, policy, Date.now(), app.appliedAtMs, app.partyId, app.partyMemberIds)] as const));
  const candidateMap = new Map(candidateRows.filter((row): row is readonly [string, Candidate] => row[1] != null));
  let remaining = [...vacancies];
  let nextRoster = new Map(roster);
  const selections = new Map<string, Candidate>();
  let commonDates = futureCommonDates([...nextRoster.values()]);
  for (const unit of partyUnits(applications, candidateMap)) {
    const assignment = assignParty(unit, remaining, nextRoster, meeting.isAlcoholFree);
    if (assignment == null) continue;
    assignment.assignments.forEach((candidate, departedUid) => selections.set(departedUid, candidate));
    nextRoster = new Map(nextRoster);
    assignment.assignments.forEach((candidate, departedUid) => nextRoster.set(departedUid, candidate));
    remaining = remaining.filter((seat) => !assignment.assignments.has(seat.userId));
    commonDates = assignment.commonDates;
    if (remaining.length === 0) break;
  }
  if (selections.size === 0) return 0;
  const profiles = await Promise.all([...selections.values()].map((candidate) => buildPublicProfile(candidate.userId)));
  // FND-BLINDX-2: no query inside the transaction (a query takes a range
  // lock on the seat collection; concurrent fills / leaves then exhaust their
  // retries). The seats are known before it: every seat document read above
  // plus the roster. They are re-read BY ID in the one tx.getAll below. A
  // seat that could have appeared in between belongs to a member a concurrent
  // fill added, and that changes `participantIds`, which aborts this plan.
  const seatIds = [...new Set([...participantSnap.docs.map((doc) => doc.id), ...meeting.participantIds])];
  // Owner decision 2026-12-12: the transaction that seats a newcomer re-reads
  // the `users` documents of everybody who will sit in the meeting and checks
  // the common campus life zone again (the plan above used data read earlier).
  const zoneUserIds = [...new Set([
    ...meeting.participantIds.filter((uid) => !selections.has(uid)),
    ...[...selections.values()].map((candidate) => candidate.userId),
  ])];
  const committed = await db().runTransaction(async (tx) => {
    const meetingRef = db().collection(BLIND_MEETING_COLLECTIONS.meetings).doc(meetingId);
    const roomRef = db().collection("chat_rooms").doc(meeting.groupChatId!);
    const seatsRef = meetingRef.collection(BLIND_MEETING_COLLECTIONS.participants);
    const selected = [...selections.values()];
    const [freshMeeting, roomSnap, ...records] = await tx.getAll(
      meetingRef,
      roomRef,
      ...seatIds.map((uid) => seatsRef.doc(uid)),
      ...selected.map((candidate) => db().collection(BLIND_MEETING_COLLECTIONS.applications).doc(candidate.userId)),
      ...zoneUserIds.map((uid) => db().collection("users").doc(uid)),
    );
    const seats = records.slice(0, seatIds.length);
    const apps = records.slice(seatIds.length, seatIds.length + selected.length);
    const users = records.slice(seatIds.length + selected.length);
    const departed = seats.filter((snap) => selections.has(snap.id));
    // Seats still waiting for a replacement at commit time: another leave may
    // have opened one, or another fill closed one, after this plan was made.
    const openSeats = { docs: seats.filter((snap) => snap.data()?.replacementSearchActive === true) };
    if (
      !freshMeeting.exists ||
      !roomSnap.exists ||
      departed.length !== selections.size ||
      departed.some((snap) => snap.data()?.serverStatus !== "cancelled" || snap.data()?.replacementSearchActive !== true) ||
      // A newcomer must not already hold a seat here (no double assignment),
      // and its application must still be open.
      selected.some((candidate) => seats.some((snap) => snap.id === candidate.userId && snap.exists)) ||
      apps.some((snap) => snap.data()?.open !== true)
    ) {
      return false;
    }
    if (
      !finalRosterSharesCampusLifeZone({
        users,
        newcomerIds: new Set(selected.map((candidate) => candidate.userId)),
        vacatedSeatIds: new Set(
          seats
            .filter((snap) => snap.exists && isVacatedSeatServerStatus(snap.data()?.serverStatus ?? snap.data()?.status))
            .map((snap) => snap.id)
        ),
      })
    ) {
      logger.info("blindMeeting replacement fill refused at commit: no common campus life zone", {
        code: "blindMeetingZoneRecheckFailed",
        meetingId,
      });
      return false;
    }
    const data = freshMeeting.data() ?? {};
    if (data.replacementSearchActive !== true || replacementSearchIsStale(data)) return false;
    // A concurrent fill replaced someone: the roster this plan was checked
    // against is gone. The next tick replans.
    if (asStrArray(data.participantIds).join("|") !== meeting.participantIds.join("|")) return false;
    const stillOpen = openSeats.docs
      .filter((doc) => doc.data()?.serverStatus === "cancelled" && !selections.has(doc.id));
    const nextIds = asStrArray(data.participantIds).map((uid) => selections.get(uid)?.userId ?? uid);
    const nextA = asStrArray(data.teamAUserIds).map((uid) => selections.get(uid)?.userId ?? uid);
    const nextB = asStrArray(data.teamBUserIds).map((uid) => selections.get(uid)?.userId ?? uid);
    // RES-21: only the entries that change are written. A departed member's
    // entry is removed with the delete sentinel (merging a map that merely
    // lacks the key removes nothing); the keys are field NAMES under
    // set({merge:true}), never paths. Normally the seat release already
    // removed it; this also clears an entry left by a room written before the
    // fix. The other members' entries are not touched.
    const info: Record<string, unknown> = {};
    selections.forEach((candidate, departedUid) => { info[departedUid] = FieldValue.delete(); });
    profiles.forEach((profile) => { info[profile.userId] = { nickname: profile.nickname, avatarUrl: "", avatarSeed: profile.avatarSeed }; });
    const oldDate = String(data.slotId ?? "").split("#")[0];
    const reschedule = oldDate.length > 0 && !commonDates.includes(oldDate);
    // 아직 약속을 정하는 중인 방은 새 참가자의 가능 날짜에 맞춰 처음부터
    // 투표해야 한다. 이미 확정된 시간이 새 참가자에게도 가능할 때만 유지한다.
    const resetVotes =
      reschedule ||
      String(data.serverStatus ?? "") === "chat_open" ||
      String(data.status ?? "") === "chatOpen";
    tx.set(meetingRef, {
      participantIds: nextIds,
      teamAUserIds: nextA,
      teamBUserIds: nextB,
      commonAvailableDateKeys: commonDates,
      replacementSearchActive: stillOpen.length > 0,
      ...(reschedule ? {
        status: "chatOpen",
        serverStatus: "chat_open",
        slotId: "",
        scheduledStartAt: FieldValue.delete(),
        confirmedDateKey: FieldValue.delete(),
        scheduleConfirmedAt: FieldValue.delete(),
        venue: null,
      } : {}),
      ...(resetVotes ? {
        scheduleVoteDeadlineAt: Timestamp.fromMillis(Date.now() + policy.scheduleVoteWindowMs),
        scheduleVoteRound: Math.max(0, Math.floor(Number(data.scheduleVoteRound ?? 0))) + 1,
        ...(reschedule
          ? { scheduleResetAt: FieldValue.serverTimestamp() }
          : { scheduleVoteRosterChangedAt: FieldValue.serverTimestamp() }),
      } : {}),
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    const roomMembers = asStrArray(roomSnap.data()?.participantIds);
    selections.forEach((candidate, departedUid) => {
      tx.set(meetingRef.collection(BLIND_MEETING_COLLECTIONS.participants).doc(departedUid), { replacementSearchActive: false, replacementUserId: candidate.userId, replacedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      tx.set(meetingRef.collection(BLIND_MEETING_COLLECTIONS.participants).doc(candidate.userId), { userId: candidate.userId, team: nextA.includes(candidate.userId) ? "teamA" : "teamB", gender: candidate.gender, status: PARTICIPANT_STATUS_TO_APP.confirmed, serverStatus: "confirmed", isReplacement: true, joinedChatAt: FieldValue.serverTimestamp(), createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      tx.set(db().collection(BLIND_MEETING_COLLECTIONS.applications).doc(candidate.userId), { open: false, meetingId, status: PARTICIPANT_STATUS_TO_APP.confirmed, serverStatus: "confirmed", stage: "matched", updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      tx.set(meetingRef.collection(BLIND_MEETING_COLLECTIONS.publicProfiles).doc(candidate.userId), profiles.find((p) => p.userId === candidate.userId)!, { merge: true });
      // RES-21: the departed member's snapshot goes with the seat. The seat
      // release already deletes it; this clears one left by a release that
      // ran before that fix (after this fill the member is no longer in
      // `participantIds`, so nothing else would find it).
      tx.delete(meetingRef.collection(BLIND_MEETING_COLLECTIONS.publicProfiles).doc(departedUid));
    });
    tx.set(roomRef, { participantIds: [...new Set([...roomMembers, ...[...selections.values()].map((c) => c.userId)])], participantInfo: info, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    return true;
  });
  if (!committed) return 0;
  for (const candidate of selections.values()) {
    const profile = profiles.find((item) => item.userId === candidate.userId);
    await appendSystemMessage(meeting.groupChatId!, `${profile?.nickname ?? "새 참가자"}님이 초대되었어요.`);
    await notifyBlindMeeting({ userIds: [candidate.userId], meetingId, kind: "matched", dedupeSuffix: `replacement_${candidate.userId}` });
  }
  return selections.size;
}

/**
 * Re-runs matching until the configured deadline, then cancels and refunds remaining members 30H.
 *
 * RES-08: the open searches are paged (per-run cap, time budget, cursor)
 * instead of read with one unbounded query. Meetings are handled one at a
 * time on purpose: fills for different meetings draw on the same waiting
 * applicants, and the order keeps the outcome deterministic. A meeting that
 * throws is logged and does not stop the others (or the matching step after
 * this); it is met again on the next run.
 */
export async function processBlindMeetingReplacementSearches(
  options: { budget?: TickBudget; checkpoints?: TickCheckpoints } = {}
): Promise<void> {
  await runPagedStep({
    step: "replacementSearches",
    query: db().collection(BLIND_MEETING_COLLECTIONS.meetings).where("replacementSearchActive", "==", true),
    pageSize: 25,
    maxDocs: BLIND_MEETING_MATCHING_TICK_LIMITS.maxReplacementSearches,
    concurrency: 1,
    budget: options.budget ?? UNLIMITED_TICK_BUDGET,
    checkpoints: options.checkpoints ?? TickCheckpoints.inMemory(),
    handle: async (doc) => {
      // A meeting cancelled through another path (cancelMeeting: schedule
      // window expired, five-person vote rejected, ops rematch) keeps the flag;
      // left open it would defer ordinary matching in the matching tick forever.
      // A meeting whose check-in already opened, or that started or finished,
      // keeps it too.
      if (replacementSearchIsStale(doc.data())) {
        await closeStaleReplacementSearch(doc.id);
        return;
      }
      const deadline = doc.data()?.replacementSearchDeadlineAt;
      if (deadline instanceof Timestamp && deadline.toMillis() <= Date.now()) {
        await cancelReplacementFailedMeeting(doc.id);
      } else {
        await fillBlindMeetingVacancies(doc.id);
      }
    },
  });
}

async function closeStaleReplacementSearch(meetingId: string): Promise<void> {
  const meetingRef = db().collection(BLIND_MEETING_COLLECTIONS.meetings).doc(meetingId);
  await db().runTransaction(async (tx) => {
    const snap = await tx.get(meetingRef);
    if (!snap.exists || !replacementSearchIsStale(snap.data()) || snap.data()?.replacementSearchActive !== true) return;
    tx.set(meetingRef, { replacementSearchActive: false, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  });
}

/**
 * Exported for the emulator regression tests; production calls it only from the search processor.
 *
 * D-I (AUD-10): the members who still hold a seat get back what THEIR seat was
 * actually paid with — `max(0, deduction − refunds already made for it)` of
 * the spend ledger entry their application names (store.decideHeartRefund,
 * the decision of the application cancel). This was a fixed 30 hearts for
 * everybody, with no look at a deduction. A free seat, a deduction that
 * cannot be identified and one that was already returned get nothing; each
 * such case leaves an operator review (`refund_reconciliation`) written in
 * the same transaction. The ledger id of the request is unchanged
 * (meeting + member), so a retry or a concurrent run adds nothing.
 */
export async function cancelReplacementFailedMeeting(meetingId: string): Promise<void> {
  const firestore = db();
  const meetingRef = firestore.collection(BLIND_MEETING_COLLECTIONS.meetings).doc(meetingId);
  // Everything is decided inside the transaction: the search may have been
  // completed by a concurrent fill (the other tick, or leaveBlindMeeting)
  // after the processor's query, and the confirmed roster may have changed.
  const knownSeatIds = (await meetingRef.collection(BLIND_MEETING_COLLECTIONS.participants).get()).docs.map((doc) => doc.id);
  let cancelled = false;
  let refundedByUser = new Map<string, number>();
  const remaining = await firestore.runTransaction(async (tx) => {
    cancelled = false;
    refundedByUser = new Map<string, number>();
    const meetingSnap = await tx.get(meetingRef);
    if (!meetingSnap.exists) return [] as string[];
    const meetingData = meetingSnap.data() ?? {};
    if (meetingData.replacementSearchActive !== true) return [] as string[];
    if (replacementSearchIsStale(meetingData)) {
      tx.set(meetingRef, { replacementSearchActive: false, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      return [] as string[];
    }
    // The deadline cancels a meeting only for a seat that is actually still
    // open. If concurrent fills closed every seat but left the flag on, the
    // meeting goes ahead and only the flag is cleared.
    //
    // FND-BLINDX-2: the seats are re-read BY ID (one tx.getAll), never
    // queried inside the transaction: the ids listed before it plus the
    // roster of the meeting document just read. Every seat that can be
    // `confirmed` or waiting for a replacement is in the roster.
    const seatsRef = meetingRef.collection(BLIND_MEETING_COLLECTIONS.participants);
    const seatIds = [...new Set([...knownSeatIds, ...asStrArray(meetingData.participantIds)])];
    const seats = seatIds.length > 0 ? await tx.getAll(...seatIds.map((uid) => seatsRef.doc(uid))) : [];
    const openSeats = { docs: seats.filter((doc) => doc.data()?.replacementSearchActive === true) };
    if (!openSeats.docs.some((doc) => doc.data()?.serverStatus === "cancelled")) {
      tx.set(meetingRef, { replacementSearchActive: false, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      return [] as string[];
    }
    const remaining = seats.filter((doc) => doc.data()?.serverStatus === "confirmed").map((doc) => doc.id);
    // The application of each remaining member names the deduction the seat
    // was paid with; only one that is still bound to this meeting counts.
    // Then users + ledger entries, all by id (readHeartRefundContexts).
    const applications = firestore.collection(BLIND_MEETING_COLLECTIONS.applications);
    const applicationSnaps = remaining.length > 0 ? await tx.getAll(...remaining.map((uid) => applications.doc(uid))) : [];
    const bound = applicationSnaps.map((snap) => snap.exists && String(snap.data()?.meetingId ?? "").trim() === meetingId);
    const refundContexts = await readHeartRefundContexts(
      tx,
      remaining.map((uid, index) => ({ userId: uid, applicationRaw: bound[index] ? applicationSnaps[index].data() ?? {} : {} })),
      firestore,
      { kind: "replacement_cancel", meetingId }
    );
    cancelled = true;
    tx.set(meetingRef, { status: "cancelled", serverStatus: "cancelled", replacementSearchActive: false, cancelledAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    tx.set(firestore.collection("chat_rooms").doc(String(meetingSnap.data()?.groupChatId ?? "")), { participantIds: [], writable: false, status: "archived", updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    remaining.forEach((uid, index) => {
      const ctx = refundContexts[index];
      const { refunded } = applyHeartRefund(tx, ctx, firestore);
      refundedByUser.set(uid, refunded);
      const reason = !bound[index] ? "application_not_bound" : !ctx.userExists ? "account_missing" : ctx.decision.reason;
      if (refunded <= 0 && reason !== "already_refunded") {
        // Nothing is granted; the case is left for reconciliation.
        tx.set(
          firestore.collection(BLIND_MEETING_COLLECTIONS.opsReviews).doc(`${meetingId}_${uid}_refund_reconciliation`),
          { meetingId, userId: uid, kind: "refund_reconciliation", detail: { path: "replacement_cancel", reason, heartChargeCount: ctx.decision.chargeCount }, status: "open", createdAt: FieldValue.serverTimestamp() },
          { merge: true }
        );
      }
      tx.set(meetingRef.collection(BLIND_MEETING_COLLECTIONS.participants).doc(uid), { status: PARTICIPANT_STATUS_TO_APP.cancelled, serverStatus: "cancelled", updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      tx.set(applications.doc(uid), { status: PARTICIPANT_STATUS_TO_APP.cancelled, serverStatus: "cancelled", open: false, meetingId: null, updatedAt: FieldValue.serverTimestamp(), ...cancelledApplicationRefundFields(ctx, refunded) }, { merge: true });
    });
    return remaining;
  });
  if (cancelled) {
    // FND-BLINDX-7: the meeting is cancelled; its profile snapshots go too.
    try {
      await deletePublicProfilesOfCancelledMeeting(meetingId);
    } catch (error) {
      logger.error("blindMeeting cancelled-meeting profile purge failed", { meetingId, error });
    }
  }
  if (cancelled) {
    // D-H (AUD-03): the meeting is over; no friend party stays matched to it.
    try {
      await releasePartiesOfEndedMeeting(meetingId, "replacement_timeout");
    } catch (error) {
      logger.error("blindMeeting party release after replacement timeout failed", { meetingId, error });
    }
  }
  // The message states what was actually returned to its recipient.
  const byAmount = new Map<number, string[]>();
  for (const uid of remaining) {
    const amount = refundedByUser.get(uid) ?? 0;
    byAmount.set(amount, [...(byAmount.get(amount) ?? []), uid]);
  }
  for (const [amount, userIds] of byAmount) {
    await notifyBlindMeeting({
      userIds,
      meetingId,
      kind: "cancelled",
      bodyOverride: amount > 0
        ? `대타를 찾지 못해 미팅이 취소되었어요. 신청에 사용한 하트 ${amount}개를 돌려드렸어요.`
        : "대타를 찾지 못해 미팅이 취소되었어요.",
      dedupeSuffix: "replacement_timeout",
    });
  }
}
