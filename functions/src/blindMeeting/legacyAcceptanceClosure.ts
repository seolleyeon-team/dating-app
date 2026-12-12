/**
 * FND-BLINDX-4 — closing a legacy `awaiting_acceptance` meeting that can never
 * be confirmed (LEGACY_COMPATIBILITY_ONLY, operator tool only).
 *
 * What the lifecycle does with such a document: legacyAcceptance.ts confirms
 * it when the canonical match is intact; otherwise it sets
 * `legacyRepairRequired` once and never looks at it again (`repair_pending`).
 * No other lifecycle step selects the status, no group room exists, no stamp
 * is possible. The document is inert — except that every application still
 * bound to it is an ACTIVE application of a meeting that is not settled, so
 * the submit guard (store: `blind_reapplication_blocked_active_meeting`)
 * refuses every new application of the remaining members for ever, and the
 * profile snapshots of the whole roster (accounts that have since been
 * deleted included) stay under the meeting.
 *
 * This module is the one place that ends that state, and only for a meeting
 * that is provably beyond repair: flagged by the lifecycle AND a roster seat
 * is vacated, missing, or held by an account without a users document.
 *
 * The end state is the one every other code path already understands:
 *  - meeting `cancelled` (terminal, settled);
 *  - every seat that may still be cancelled -> `cancelled`;
 *  - the applications bound to THIS meeting are closed and unbound
 *    (`cancelled`, `open: false`, `meetingId: null`), so a remaining member
 *    may apply again. They are NOT re-opened into the waiting pool: the
 *    consent is months old and was given under the acceptance contract. The
 *    application of an account that is gone is closed with the fields the
 *    account deletion writes, and its questionnaire is deleted (G13);
 *  - the profile snapshots under the meeting are deleted (FND-BLINDX-7);
 *  - the repair flag is cleared, its reasons (which could name a uid) removed
 *    and the operator review document resolved.
 * Nobody is notified and no heart moves: a meeting whose applications carry a
 * heart charge, or whose documents carry a legacy payment record, is refused
 * and left for a ledger decision.
 *
 * Never touched: a Play review fixture, a meeting with a group room, a
 * meeting with a replacement in progress, a meeting the lifecycle has not
 * flagged, a flagged meeting whose roster is whole.
 */
import { FieldValue, type Firestore } from "firebase-admin/firestore";

import { carriesLegacyPaymentEvidence, normalizeLegacyParticipantStatus } from "./legacyDepositStatus";
import {
  APP_STATUS_TO_SERVER,
  db,
  readMeetingDoc,
  readParticipantDoc,
} from "./store";
import {
  BLIND_MEETING_COLLECTIONS,
  MEETING_STATUS_TO_APP,
  PARTICIPANT_STATUS_TO_APP,
  type ParticipantStatus,
  asNum,
  asStr,
  asTrimmedOrNull,
  canTransitionApplication,
  canTransitionParticipant,
  hasVacatedSeat,
  isRecord,
} from "./types";

export const LEGACY_ACCEPTANCE_CLOSE_REASON = "legacy_acceptance_unrecoverable";
export const LEGACY_ACCEPTANCE_APPLICATION_CLOSE_REASON = "legacy_acceptance_meeting_closed";
/** closedReason of an application whose account is gone (same value as withdrawnApplicant.ts). */
const WITHDRAWN_APPLICATION_CLOSE_REASON = "applicant_account_missing";

export type LegacyAcceptanceClosureRefusal =
  | "meeting_missing"
  /** Not a legacy acceptance-stage meeting (any other status). */
  | "not_legacy_acceptance"
  /** Play review fixture: never written by any correction. */
  | "review_fixture"
  /** The lifecycle has not given the meeting up (it confirms or flags it itself). */
  | "not_flagged"
  | "has_group_room"
  | "replacement_in_progress"
  /** Flagged, but every roster seat is held by an existing account: an operator decides. */
  | "roster_intact"
  /** A bound application carries a heart charge: the ledger decides, not this tool. */
  | "heart_charge"
  /** A legacy payment record (money taken or returned) on the meeting or a seat. */
  | "legacy_payment_record"
  /** A bound application belongs to a friend party. */
  | "party_bound"
  /** A bound application is in a status that cannot be closed. */
  | "application_not_closable";

export type LegacyAcceptanceClosureInput = {
  meetingId: string;
  meetingRaw: unknown;
  /** Seat documents under the meeting, by uid (roster members without one are absent). */
  seats: ReadonlyMap<string, unknown>;
  /** blindMeetingApplications/{uid} of the roster, by uid (absent when missing). */
  applications: ReadonlyMap<string, unknown>;
  /** Roster uids that have a users document. */
  existingUserIds: ReadonlySet<string>;
  /** An `offered` replacement offer of this meeting exists. */
  hasOpenReplacementOffer: boolean;
};

export type LegacyAcceptanceClosurePlan =
  | { refusal: LegacyAcceptanceClosureRefusal }
  | {
      refusal: null;
      rosterIds: string[];
      seatsToCancel: string[];
      /** Applications bound to this meeting; `withdrawn`: no users document. */
      applicationsToClose: { userId: string; withdrawn: boolean }[];
      /** Seats and roster members whose profile snapshot goes with the meeting. */
      profileIds: string[];
      rosterWithoutUsersDocument: number;
    };

function isReviewFixture(raw: Record<string, unknown>): boolean {
  return raw.reviewFixture === true || raw.dataPartition === "play_review";
}

function applicationStatus(raw: Record<string, unknown>): ParticipantStatus | null {
  return (
    APP_STATUS_TO_SERVER[
      normalizeLegacyParticipantStatus(asStr(raw.serverStatus ?? raw.status, ""))
    ] ?? null
  );
}

/**
 * Decides, from documents already read, whether the meeting may be closed
 * and what the closure writes. Pure: the dry run and the transaction use the
 * same decision.
 */
export function planLegacyAcceptanceClosure(
  input: LegacyAcceptanceClosureInput
): LegacyAcceptanceClosurePlan {
  const meeting = readMeetingDoc(input.meetingId, input.meetingRaw);
  if (meeting == null) return { refusal: "meeting_missing" };
  if (meeting.status !== "awaiting_acceptance") return { refusal: "not_legacy_acceptance" };
  if (isReviewFixture(meeting.raw)) return { refusal: "review_fixture" };
  if (meeting.raw.legacyRepairRequired !== true) return { refusal: "not_flagged" };
  if (meeting.groupChatId != null) return { refusal: "has_group_room" };

  const rosterIds = [...new Set(meeting.participantIds)];
  const seatStatus = new Map<string, ParticipantStatus>();
  for (const [userId, raw] of input.seats) {
    const seat = readParticipantDoc(userId, raw);
    if (seat != null) seatStatus.set(userId, seat.status);
  }
  const replacementInProgress =
    meeting.raw.replacementSearchActive === true ||
    input.hasOpenReplacementOffer ||
    [...input.seats.entries()].some(
      ([userId, raw]) =>
        seatStatus.get(userId) === "replacement_pending" ||
        seatStatus.get(userId) === "cancel_requested" ||
        (isRecord(raw) && raw.replacementSearchActive === true)
    );
  if (replacementInProgress) return { refusal: "replacement_in_progress" };

  const rosterWithoutUsersDocument = rosterIds.filter(
    (userId) => !input.existingUserIds.has(userId)
  ).length;
  const beyondRepair =
    rosterIds.length === 0 ||
    rosterWithoutUsersDocument > 0 ||
    rosterIds.some((userId) => {
      const status = seatStatus.get(userId);
      return status == null || hasVacatedSeat(status);
    });
  if (!beyondRepair) return { refusal: "roster_intact" };

  if (
    carriesLegacyPaymentEvidence(meeting.raw) ||
    [...input.seats.values()].some(carriesLegacyPaymentEvidence)
  ) {
    return { refusal: "legacy_payment_record" };
  }

  const applicationsToClose: { userId: string; withdrawn: boolean }[] = [];
  for (const userId of rosterIds) {
    const raw = input.applications.get(userId);
    if (!isRecord(raw)) continue;
    // Only an application still bound to THIS meeting: one that was re-opened
    // or claimed by another meeting has its own lifecycle.
    if (asTrimmedOrNull(raw.meetingId) !== input.meetingId) continue;
    if (asTrimmedOrNull(raw.partyId) != null) return { refusal: "party_bound" };
    if (
      Math.floor(asNum(raw.heartChargeCount, 0)) > 0 &&
      Math.floor(asNum(raw.heartCost, 0)) > 0
    ) {
      return { refusal: "heart_charge" };
    }
    const status = applicationStatus(raw);
    if (status == null) return { refusal: "application_not_closable" };
    if (status !== "cancelled" && !canTransitionApplication(status, "cancelled")) {
      return { refusal: "application_not_closable" };
    }
    applicationsToClose.push({ userId, withdrawn: !input.existingUserIds.has(userId) });
  }

  return {
    refusal: null,
    rosterIds,
    seatsToCancel: [...seatStatus.entries()]
      .filter(([, status]) => canTransitionParticipant(status, "cancelled"))
      .map(([userId]) => userId),
    applicationsToClose,
    profileIds: [...new Set([...rosterIds, ...input.seats.keys()])],
    rosterWithoutUsersDocument,
  };
}

export type LegacyAcceptanceClosureResult = {
  outcome: "closed" | "would_close" | LegacyAcceptanceClosureRefusal;
  seatsCancelled: number;
  applicationsClosed: number;
  applicationsOfMissingAccounts: number;
  rosterWithoutUsersDocument: number;
  profilesDeleted: number;
};

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function refused(outcome: LegacyAcceptanceClosureRefusal): LegacyAcceptanceClosureResult {
  return {
    outcome,
    seatsCancelled: 0,
    applicationsClosed: 0,
    applicationsOfMissingAccounts: 0,
    rosterWithoutUsersDocument: 0,
    profilesDeleted: 0,
  };
}

/**
 * Closes one legacy acceptance-stage meeting that is beyond repair, or
 * reports why it is left alone. `apply: false` reads and decides only.
 *
 * Idempotent: a closed meeting is `cancelled` and answers
 * `not_legacy_acceptance`. Everything the decision depends on is re-read by
 * id in the transaction that writes (no query inside it): the meeting, the
 * seats and profile snapshots listed just before it plus the roster of the
 * meeting document, the roster's applications and users documents.
 *
 * Called only by scripts/blindx_residue_correction.mjs (task
 * `legacy-acceptance-meetings`); no callable, trigger or scheduled step
 * reaches it.
 */
export async function closeUnrecoverableLegacyAcceptanceMeeting(
  meetingId: string,
  options: { apply: boolean },
  firestore: Firestore = db()
): Promise<LegacyAcceptanceClosureResult> {
  if (!SAFE_ID.test(meetingId)) return refused("meeting_missing");
  const meetingRef = firestore.collection(BLIND_MEETING_COLLECTIONS.meetings).doc(meetingId);
  const seatsRef = meetingRef.collection(BLIND_MEETING_COLLECTIONS.participants);
  const profilesRef = meetingRef.collection(BLIND_MEETING_COLLECTIONS.publicProfiles);
  const applicationsRef = firestore.collection(BLIND_MEETING_COLLECTIONS.applications);
  const reviewRef = firestore
    .collection(BLIND_MEETING_COLLECTIONS.opsReviews)
    .doc(`${meetingId}_meeting_legacy_status_repair`);

  // Listed before the transaction (ids only), re-read by id inside it.
  const [knownSeats, knownProfiles, openOffers] = await Promise.all([
    seatsRef.select().get(),
    profilesRef.select().get(),
    firestore
      .collection(BLIND_MEETING_COLLECTIONS.replacementOffers)
      .where("meetingId", "==", meetingId)
      .where("offerStatus", "==", "offered")
      .limit(1)
      .get(),
  ]);
  const knownSeatIds = knownSeats.docs.map((doc) => doc.id).filter((id) => SAFE_ID.test(id));
  const knownProfileIds = knownProfiles.docs.map((doc) => doc.id).filter((id) => SAFE_ID.test(id));

  return firestore.runTransaction(async (tx) => {
    const meetingSnap = await tx.get(meetingRef);
    if (!meetingSnap.exists) return refused("meeting_missing");
    const meeting = readMeetingDoc(meetingId, meetingSnap.data());
    const rosterIds = [...new Set(meeting?.participantIds ?? [])].filter((id) => SAFE_ID.test(id));
    const seatIds = [...new Set([...knownSeatIds, ...rosterIds])];
    const refs = [
      ...seatIds.map((uid) => seatsRef.doc(uid)),
      ...rosterIds.map((uid) => applicationsRef.doc(uid)),
      ...rosterIds.map((uid) => firestore.collection("users").doc(uid)),
      reviewRef,
    ];
    const snaps = await tx.getAll(...refs);
    const seatSnaps = snaps.slice(0, seatIds.length);
    const applicationSnaps = snaps.slice(seatIds.length, seatIds.length + rosterIds.length);
    const userSnaps = snaps.slice(seatIds.length + rosterIds.length, seatIds.length + 2 * rosterIds.length);
    const reviewSnap = snaps[snaps.length - 1];

    const plan = planLegacyAcceptanceClosure({
      meetingId,
      meetingRaw: meetingSnap.data(),
      seats: new Map(seatSnaps.filter((snap) => snap.exists).map((snap) => [snap.id, snap.data()])),
      applications: new Map(
        applicationSnaps.filter((snap) => snap.exists).map((snap) => [snap.id, snap.data()])
      ),
      existingUserIds: new Set(userSnaps.filter((snap) => snap.exists).map((snap) => snap.id)),
      hasOpenReplacementOffer: !openOffers.empty,
    });
    if (plan.refusal !== null) return refused(plan.refusal);

    const profileIds = [...new Set([...plan.profileIds, ...knownProfileIds])];
    const result: LegacyAcceptanceClosureResult = {
      outcome: options.apply ? "closed" : "would_close",
      seatsCancelled: plan.seatsToCancel.length,
      applicationsClosed: plan.applicationsToClose.length,
      applicationsOfMissingAccounts: plan.applicationsToClose.filter((entry) => entry.withdrawn).length,
      rosterWithoutUsersDocument: plan.rosterWithoutUsersDocument,
      // The dry run counts the snapshots that exist now; the closure deletes by id.
      profilesDeleted: knownProfileIds.length,
    };
    if (!options.apply) return result;

    const now = FieldValue.serverTimestamp();
    tx.set(
      meetingRef,
      {
        status: MEETING_STATUS_TO_APP.cancelled,
        serverStatus: "cancelled",
        cancelledAt: now,
        cancelReason: LEGACY_ACCEPTANCE_CLOSE_REASON,
        legacyRepairRequired: false,
        // The reasons of an earlier build could name an application id (= a uid).
        legacyRepairReasons: FieldValue.delete(),
        legacyRepairResolvedAt: now,
        updatedAt: now,
      },
      { merge: true }
    );
    for (const userId of plan.seatsToCancel) {
      tx.set(
        seatsRef.doc(userId),
        {
          status: PARTICIPANT_STATUS_TO_APP.cancelled,
          serverStatus: "cancelled",
          cancelledAt: now,
          updatedAt: now,
        },
        { merge: true }
      );
    }
    for (const { userId, withdrawn } of plan.applicationsToClose) {
      tx.set(
        applicationsRef.doc(userId),
        withdrawn
          ? {
              // The fields the account deletion (and withdrawnApplicant.ts) writes.
              open: false,
              status: PARTICIPANT_STATUS_TO_APP.cancelled,
              serverStatus: "cancelled",
              stage: "cancelled",
              meetingId: null,
              requestedDateKeys: [],
              prefersAlcoholFree: FieldValue.delete(),
              waitlistOptIn: FieldValue.delete(),
              dnaApplicationCompleted: false,
              accountDeleted: true,
              closedReason: WITHDRAWN_APPLICATION_CLOSE_REASON,
              cancelledAt: now,
              updatedAt: now,
            }
          : {
              open: false,
              status: PARTICIPANT_STATUS_TO_APP.cancelled,
              serverStatus: "cancelled",
              stage: "cancelled",
              meetingId: null,
              closedReason: LEGACY_ACCEPTANCE_APPLICATION_CLOSE_REASON,
              cancelledAt: now,
              updatedAt: now,
            },
        { merge: true }
      );
      if (withdrawn) {
        // G13: the questionnaire of the account that is gone (users document
        // read as missing in this transaction).
        tx.delete(firestore.collection(BLIND_MEETING_COLLECTIONS.dna).doc(userId));
        tx.delete(firestore.collection(BLIND_MEETING_COLLECTIONS.dnaDrafts).doc(userId));
      }
    }
    for (const userId of profileIds) tx.delete(profilesRef.doc(userId));
    if (reviewSnap.exists) {
      // update: `detail` is replaced as a whole (its reasons could name a uid).
      tx.update(reviewRef, {
        status: "resolved",
        resolution: LEGACY_ACCEPTANCE_CLOSE_REASON,
        resolvedAt: now,
        detail: { reasons: [LEGACY_ACCEPTANCE_CLOSE_REASON] },
      });
    }
    return result;
  });
}
