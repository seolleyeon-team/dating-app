/**
 * Shared Firestore-emulator fixtures for the blind-meeting suites added with
 * RES-08 / RES-10 / RES-21 / FND-ZONE-4.
 *
 * Test-only. Not imported by any deployed function. The module initialises
 * the default admin app, so a test file imports it BEFORE the modules under
 * test (they resolve Firestore lazily through blindMeeting/store.db()).
 */
import assert from "node:assert/strict";

import { getApps, initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore, type Firestore } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error(
    "FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`."
  );
}
if (getApps().length === 0) {
  initializeApp({ projectId: process.env.GCLOUD_PROJECT ?? "demo-blind2" });
}

import {
  MEETING_CLEANUP_OPERATION_KINDS,
  applyMeetingCleanupOperation,
} from "../../accountDeletionMeetingCleanup";
import { applySocialCleanupOperation } from "../../accountDeletionSocialCleanup";
import {
  loadAccountDeletionDocs,
  planAccountDeletionPiiOperations,
  type CleanupOperation,
} from "../../avatarCleanup";
import { handleVacancy, runMatchingForDate } from "../orchestrator";
import {
  createBlindMeetingPartyInvite,
  ensureBlindMeetingParty,
  lockBlindMeetingParty,
  reconcileBlindMeetingParty,
  respondBlindMeetingPartyInvite,
} from "../party";
import { fillBlindMeetingVacancies } from "../automaticReplacement";
import { planSeatRelease } from "../seatRelease";
import { prepareBlindMeetingStampProximity } from "../stampProximity";
import {
  blindMeetingHeartSpendId,
  createPaidBlindMeetingApplication,
  loadPolicy,
  startPaidBlindMeetingDna,
  updateParticipant,
} from "../store";

export type Gender = "male" | "female";

export const firestore = (): Firestore => getFirestore();

/** A date key `offsetDays` from now (inside the application window). */
export function dateKeyInWindow(offsetDays: number): string {
  const base = new Date(Date.now() + offsetDays * 24 * 3600 * 1000);
  return `${base.getUTCFullYear()}-${String(base.getUTCMonth() + 1).padStart(2, "0")}-${String(base.getUTCDate()).padStart(2, "0")}`;
}

/** File-specific id generator: two files may share one emulator session. */
export function tagGenerator(fileTag: string): () => string {
  let seq = 0;
  return () => `${fileTag}${++seq}_${Date.now().toString(36)}`;
}

export function dnaPayload(userId: string, dateKeys: string[]): Record<string, unknown> {
  return {
    userId,
    schemaVersion: 1,
    conversationAtmosphere: "calm",
    conversationInitiative: "adaptive",
    meetingPurpose: "both",
    alcoholCompanionPreference: "noPreference",
    smokingCompanionPreference: "noPreference",
    drinkingLevelSnapshot: "sometimes",
    smokingStatusSnapshot: "nonSmoker",
    interestIds: ["커피", "영화"],
    mbtiSnapshot: "ENFP",
    availableDateKeys: dateKeys,
    waitlistOptIn: true,
  };
}

/** An account that passes every gate of the paid application path. */
export async function seedUser(
  userId: string,
  gender: Gender,
  options: { zones?: string[] | null; heartBalance?: number } = {}
): Promise<void> {
  const zones = options.zones === undefined ? ["sinchon"] : options.zones;
  await firestore().collection("users").doc(userId).set({
    status: "active",
    isActive: true,
    isStudentVerified: true,
    adultVerified: true,
    realNameVerified: true,
    isWithdrawn: false,
    loginDisabled: false,
    nickname: userId,
    heartBalance: options.heartBalance ?? 100,
    onboarding: {
      gender,
      nickname: `nick_${userId}`,
      ...(zones == null ? {} : { campusLifeZones: zones }),
      lifestyle: { drinking: "sometimes", smoking: "nonSmoker" },
    },
  });
}

/** A solo applicant written straight into the open pool (no charge). */
export async function seedApplicant(
  userId: string,
  gender: Gender,
  dateKeys: string[],
  appliedAt = new Date()
): Promise<void> {
  await seedUser(userId, gender, { heartBalance: 0 });
  await firestore().collection("blindMeetingDna").doc(userId).set(dnaPayload(userId, dateKeys));
  await firestore().collection("blindMeetingApplications").doc(userId).set({
    userId,
    open: true,
    status: "applied",
    serverStatus: "applied",
    stage: "searchingCandidates",
    requestedDateKeys: dateKeys,
    meetingId: null,
    appliedAt,
  });
}

/**
 * Turns a seeded (free) seat into one that was paid for: the spend ledger
 * entry the paid path writes for charge no. 1 and the charge fields on the
 * application. The balance is left alone — it is the balance AFTER that
 * deduction. D-I (AUD-10): a refund needs an identified deduction, so the
 * suites that assert a refund seed the deduction with this.
 */
export async function recordPaidSeat(userId: string, amount = 30): Promise<void> {
  const db = firestore();
  await db.collection("heartTransactions").doc(blindMeetingHeartSpendId(userId, 1)).set({
    uid: userId,
    feature: "blind_meeting",
    resourceId: userId,
    amount,
    heartBalanceAfter: 0,
    createdAt: FieldValue.serverTimestamp(),
  });
  await db.collection("blindMeetingApplications").doc(userId).set(
    { heartChargeCount: 1, heartCost: amount },
    { merge: true }
  );
}

/** The paid application path of one member (DNA start charge + submit). */
export async function payAndApply(
  userId: string,
  dateKeys: string[],
  party?: { partyId: string; memberIds: string[] }
): Promise<void> {
  await startPaidBlindMeetingDna(userId);
  await createPaidBlindMeetingApplication({
    userId,
    dnaPayload: dnaPayload(userId, dateKeys),
    requestedDateKeys: dateKeys,
    prefersAlcoholFree: false,
    waitlistOptIn: true,
    partyId: party?.partyId ?? null,
    partyMemberIds: party?.memberIds ?? [userId],
  });
}

export type PartyStage = "forming" | "locked" | "ready";

/**
 * A friend party built with the real handlers: ensure → invite → accept →
 * (lock) → (every member pays and applies → reconcile). `memberIds[0]` is the
 * leader. Every member starts with 100 hearts.
 */
export async function formParty(
  memberIds: string[],
  gender: Gender,
  stage: PartyStage,
  dateKeys: string[]
): Promise<string> {
  const db = firestore();
  const [leader, ...invitees] = memberIds;
  for (const uid of memberIds) await seedUser(uid, gender);
  for (const invitee of invitees) {
    await db.collection("users").doc(leader).collection("friends").doc(invitee).set({ createdAt: new Date() });
  }
  const party = await ensureBlindMeetingParty(leader);
  for (const invitee of invitees) {
    const { inviteId } = await createBlindMeetingPartyInvite({
      userId: leader,
      partyId: party.partyId,
      inviteeUserId: invitee,
    });
    await respondBlindMeetingPartyInvite({ userId: invitee, inviteId, accept: true });
  }
  if (stage === "forming") return party.partyId;
  await lockBlindMeetingParty(leader, party.partyId);
  if (stage === "locked") return party.partyId;
  for (const uid of memberIds) {
    await payAndApply(uid, dateKeys, { partyId: party.partyId, memberIds });
  }
  const readiness = await reconcileBlindMeetingParty(party.partyId);
  assert.equal(readiness.ready, true, "the party is ready for matching");
  return party.partyId;
}

/** Tests share one emulator database: close every other open application and search first. */
export async function isolate(): Promise<void> {
  const db = firestore();
  const open = await db.collection("blindMeetingApplications").where("open", "==", true).get();
  const searching = await db.collection("blindMeetings").where("replacementSearchActive", "==", true).get();
  const refs = [
    ...open.docs.map((d) => ({ ref: d.ref, data: { open: false, status: "cancelled", serverStatus: "cancelled" } })),
    ...searching.docs.map((d) => ({ ref: d.ref, data: { replacementSearchActive: false } })),
  ];
  for (let i = 0; i < refs.length; i += 400) {
    const batch = db.batch();
    refs.slice(i, i + 400).forEach((entry) => batch.set(entry.ref, entry.data, { merge: true }));
    await batch.commit();
  }
}

/** Six solo applicants on one date, matched by the real matcher. */
export async function matchMeeting(
  tag: string,
  dateKey: string
): Promise<{ meetingId: string; males: string[]; females: string[] }> {
  const males = [1, 2, 3].map((i) => `${tag}_m${i}`);
  const females = [1, 2, 3].map((i) => `${tag}_f${i}`);
  for (const uid of males) await seedApplicant(uid, "male", [dateKey]);
  for (const uid of females) await seedApplicant(uid, "female", [dateKey]);
  const created = await runMatchingForDate(dateKey);
  assert.equal(created.length, 1, "exactly one meeting is created");
  return { meetingId: created[0], males, females };
}

/**
 * A seat vacated by the system, followed by the automatic replacement.
 *
 * D-G (owner decision 2026-12-22): no user request vacates a seat any more
 * (`leaveBlindMeeting` is refused, exitPolicy.ts), so the suites that test
 * what happens AFTER a seat is vacated (replacement search, fill, timeout
 * cancel, profile / room clean-up) produce the vacancy here. This is the body
 * the leave callable had: the shared seat-release transition
 * (seatRelease.planSeatRelease, the transition the account deletion uses),
 * in the mode that also closes the member's application and leaves the
 * `users` document alone, then one fill attempt. Refusals throw.
 */
export async function vacateSeat(params: { meetingId: string; userId: string }): Promise<void> {
  const db = firestore();
  const policy = await loadPolicy();
  await db.runTransaction(async (tx) => {
    const plan = await planSeatRelease(tx, db, {
      meetingId: params.meetingId,
      userId: params.userId,
      replacementSearchWindowMs: policy.replacementSearchWindowMs,
      mode: "leave",
    });
    if (plan.refusal != null) throw new Error(`seat release refused: ${plan.refusal}`);
    plan.write();
  });
  await fillBlindMeetingVacancies(params.meetingId);
}

/**
 * The legacy replacement-OFFER flow, entered the only way it still can be:
 * the operator's replacement search (ops `triggerBlindMeetingReplacement` →
 * orchestrator.handleVacancy). The seat is marked `cancel_requested` first —
 * the state the participant's cancellation request (refused since D-G,
 * 2026-12-22) left it in — so the offer suites keep their exact starting
 * point. Returns the number of offers made.
 */
export async function openReplacementOffers(params: { meetingId: string; userId: string }): Promise<number> {
  await updateParticipant(params.meetingId, params.userId, {
    status: "cancel_requested",
    extra: {
      cancelRequestedAt: FieldValue.serverTimestamp(),
      cancelReason: "operator_replacement",
      emergencyReviewRequested: false,
    },
  });
  return handleVacancy({ meetingId: params.meetingId, vacantUserId: params.userId, urgent: false });
}

/**
 * FND-STAMP-1: what a device next to `memberUid` observes — that member's
 * beacon for this meeting, exactly as the server issued it (the member's own
 * prepare call). Throws when the member is not a live participant.
 */
export async function observedBeaconOf(
  meetingId: string,
  memberUid: string,
  nowMs?: number
): Promise<{ serviceUuid: string; token: string }> {
  const plan = await prepareBlindMeetingStampProximity({
    meetingId,
    userId: memberUid,
    platform: "android",
    nowMs,
  });
  return { serviceUuid: plan.self.serviceUuid, token: plan.self.token };
}

/**
 * FND-BLINDX-12: the arrival stamp is accepted only around the meeting's
 * start. The server clock a test stamps at: the meeting's scheduledStartAt
 * (undefined — the real clock — while no time is confirmed).
 */
export async function stampClockOf(meetingId: string): Promise<number | undefined> {
  const startAt = (await firestore().collection("blindMeetings").doc(meetingId).get()).get("scheduledStartAt");
  return startAt != null && typeof startAt.toMillis === "function" ? startAt.toMillis() : undefined;
}

/**
 * Evidence `userId` can stamp with: the beacon of a live member of the
 * OPPOSING team (teams from the meeting document). For tests that are about
 * what a stamp does afterwards, not about the proximity check itself.
 */
export async function opposingBeaconFor(
  meetingId: string,
  userId: string,
  nowMs?: number
): Promise<{ serviceUuid: string; token: string }> {
  const meeting = (await firestore().collection("blindMeetings").doc(meetingId).get()).data() ?? {};
  const teamA = (meeting.teamAUserIds ?? []) as string[];
  const teamB = (meeting.teamBUserIds ?? []) as string[];
  const current = new Set((meeting.participantIds ?? []) as string[]);
  const opposing = (teamA.includes(userId) ? teamB : teamA).filter((uid) => current.has(uid));
  let lastError: unknown = new Error("no opposing member");
  for (const uid of opposing) {
    try {
      return await observedBeaconOf(meetingId, uid, nowMs);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

const SOCIAL_KINDS = new Set(["closeChatRoom", "detachGroupChatMember", "anonymizeChatMessages"]);

/**
 * The blind-meeting and chat part of the account-deletion executor, in its
 * real order (executeAvatarCleanup: load → plan → lock the account → social
 * operations → meeting operations → delete the users document). `afterLoad`
 * runs between the document load and the first operation. `rerun` applies the
 * planned operations a second time before the users document is deleted (a
 * cleanup resumed after a crash).
 */
export async function deleteAccount(
  uid: string,
  options: { afterLoad?: () => Promise<void>; rerun?: boolean } = {}
): Promise<CleanupOperation[]> {
  const db = firestore();
  const docs = await loadAccountDeletionDocs(db, uid);
  const operations = planAccountDeletionPiiOperations({ uid, docs });
  if (options.afterLoad) await options.afterLoad();
  const userRef = db.collection("users").doc(uid);
  if ((await userRef.get()).exists) {
    await userRef.set({ status: "deleting", isWithdrawn: true, loginDisabled: true, profileVisible: false }, { merge: true });
  }
  for (let pass = 0; pass < (options.rerun ? 2 : 1); pass++) {
    for (const operation of operations) {
      if (SOCIAL_KINDS.has(operation.kind)) {
        await applySocialCleanupOperation(db, uid, operation as never);
      } else if (MEETING_CLEANUP_OPERATION_KINDS.has(operation.kind)) {
        await applyMeetingCleanupOperation(db, uid, operation as never);
      }
    }
  }
  await userRef.delete();
  return operations;
}

export const meetingData = async (id: string) =>
  (await firestore().collection("blindMeetings").doc(id).get()).data() ?? {};
export const participantData = async (id: string, uid: string) =>
  (await firestore().collection("blindMeetings").doc(id).collection("participants").doc(uid).get()).data() ?? {};
export const applicationData = async (uid: string) =>
  (await firestore().collection("blindMeetingApplications").doc(uid).get()).data() ?? {};
export const partyData = async (id: string) =>
  (await firestore().collection("blindMeetingParties").doc(id).get()).data() ?? {};
export const membershipSnap = (uid: string) =>
  firestore().collection("blindMeetingPartyMemberships").doc(uid).get();
export const roomData = async (meetingId: string) =>
  (await firestore().collection("chat_rooms").doc(`blind_${meetingId}`).get()).data() ?? {};
export const heartBalanceOf = async (uid: string) =>
  (await firestore().collection("users").doc(uid).get()).data()?.heartBalance;

export async function heartTransactionsOf(uid: string): Promise<Array<Record<string, unknown>>> {
  const snap = await firestore().collection("heartTransactions").where("uid", "==", uid).get();
  return snap.docs.map((d) => d.data());
}

export async function refundsOf(uid: string): Promise<Array<Record<string, unknown>>> {
  return (await heartTransactionsOf(uid)).filter(
    (entry) => entry.type === "heart_refund" || entry.type === "meeting_cancel_refund"
  );
}
