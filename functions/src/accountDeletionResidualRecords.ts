/**
 * FND-MEETB-1 / FND-MEETA-1 / round of 2026-12-22 — records that name an
 * account and that the account deletion did not reach.
 *
 * Called once by the account-deletion executor, with the uid it is deleting,
 * after every other clean-up step (next to the dispatch-log neutralisation).
 * Idempotent and resumable: a handled record no longer matches what found it.
 *
 * What happens to each record (retention design: ledger 09 §2.3 — an open
 * case keeps its evidence until the case is closed; everything else that is
 * about the account goes with it; the other participants' records stay):
 *
 *  3:3 season meeting  `eventThreeVsThreeMatches/{id}`
 *    team snapshot entry of the account      profile copy scrubbed in place
 *                                             (name -> "탈퇴한 사용자", every
 *                                             other profile field emptied)
 *    `acceptedByUserId` == account           removed
 *    `noShowInputs/st_*` about the account   destroyed — unless an OPEN
 *                                             no-show report about the account
 *                                             exists in that meeting: then it
 *                                             is evidence of that case and
 *                                             shares its fate
 *    `noShowReports/*` BY the account        the report stays (it is about
 *     (+ its `noShowInputs/rp_*`)             somebody else); `reporterUid` is
 *                                             removed
 *    `noShowReports/*` ABOUT the account     open: kept unchanged until the
 *     (+ its `noShowInputs/rp_*`)             case is closed (open-case
 *                                             evidence; the safety identity
 *                                             resolves the former uid for the
 *                                             same purpose). Not open: destroyed
 *    `leftMemberUids` / `rightMemberUids` /  NOT rewritten here — see below
 *    `participantUids`
 *
 *  blind meeting  `blindMeetings/{id}` (+ `blindMeetingSafetyFlags/{id}`)
 *    `noShowInputs/*` by the account         `reporterUserId` removed
 *    `noShowInputs/*` about the account      open: kept until the operator
 *                                             closes the seat's case
 *                                             (closeBlindMeetingNoShowReports);
 *                                             not open: destroyed
 *    `participants/{uid}.noShowInput`        removed — unless an open report
 *                                             about the seat exists
 *    `blockedPairs` entries with the account removed (the pair can no longer
 *                                             meet; nothing is left to protect)
 *  `blindMeetingOpsReviews/{meeting}_{uid}_{kind}`
 *    open                                    moved to an id without the uid,
 *                                             `userId` removed (the operator's
 *                                             queue entry stays)
 *    resolved                                destroyed
 *  `blindMeetingStats/{uid}/noShows/*`        destroyed. A legacy automatic
 *                                             record (nothing writes or reads
 *                                             it any more); the deletion
 *                                             removes the parent counters
 *                                             document and left these behind
 *
 *  `iapTestPurchaseDesignations/{uid}`       destroyed (a designation never
 *                                             outlives its account)
 *  `safetyRightsTickets` / `safetyAppealTickets` naming the uid
 *    consent_read / consent_change           destroyed
 *    account_withdrawal                      left to the withdrawal that is
 *                                             using it (30-minute expiry)
 *    every other purpose (appeal, ...)       `uid` removed; the identity
 *                                             binding and the expiry stay
 *
 * Deliberately NOT changed here:
 *  - The six membership slots of a season match and the seat documents of a
 *    blind meeting. They are the server's membership contract
 *    (seasonMeetingAuthority.resolveSeasonParticipants compares them with
 *    the room's `participantIds`; a mismatch refuses every later stamp,
 *    report and schedule action of the other five). The deletion pipeline
 *    keeps the same id in the shared room on purpose (P1-5). Rewriting one
 *    side only would break the meeting for the people who stay.
 *  - `iapTestTransactions`, `iapPurchaseHolds`, `testHeartTransactions`:
 *    purchase records, kept exactly like `iapTransactions` / `heartTransactions`.
 *  - `blindMeetingSafetyFlags.restrictedUserIds`, `blindMeetingRestrictions`:
 *    operator safety decisions.
 *  - inquiries (`app_inquiries`, `app_issue_reports`, privacy-rights
 *    inquiries): no decided period.
 *
 * This module never writes hearts, a sanction, a refund, a compensation or a
 * notification, and never logs: the uid it handles is a withdrawn account's.
 */
import { randomBytes } from "node:crypto";

import {
  FieldValue,
  type DocumentReference,
  type DocumentSnapshot,
  type Firestore,
  type Query,
} from "firebase-admin/firestore";

import { DELETED_USER_DISPLAY_NAME } from "./accountDeletionConstants";

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DEFAULT_BUDGET_MS = 60_000;
const MEETING_PAGE = 50;
const SUBCOLLECTION_LIMIT = 200;

const SEASON_MATCHES = "eventThreeVsThreeMatches";
const SEASON_NO_SHOW_REPORTS = "noShowReports";
const SEASON_NO_SHOW_INPUTS = "noShowInputs";
const BLIND_MEETINGS = "blindMeetings";
const BLIND_PARTICIPANTS = "participants";
const BLIND_NO_SHOW_INPUTS = "noShowInputs";
const BLIND_SAFETY_FLAGS = "blindMeetingSafetyFlags";
const BLIND_OPS_REVIEWS = "blindMeetingOpsReviews";
const BLIND_STATS = "blindMeetingStats";
const BLIND_LEGACY_NO_SHOWS = "noShows";
const TEST_PURCHASE_DESIGNATIONS = "iapTestPurchaseDesignations";
const RIGHTS_TICKETS = "safetyRightsTickets";
const APPEAL_TICKETS = "safetyAppealTickets";

/** States in which a no-show report is still an open case. */
const OPEN_REPORT_STATUSES: ReadonlySet<string> = new Set(["pending_review", "open", "in_review"]);
/** Ticket purposes that only make sense while the account exists. */
const ACCOUNT_ONLY_TICKET_PURPOSES: ReadonlySet<string> = new Set(["consent_read", "consent_change"]);
const WITHDRAWAL_TICKET_PURPOSE = "account_withdrawal";

export type ResidualRecordCounts = {
  seasonMeetings: number;
  seasonProfileCopiesScrubbed: number;
  seasonStampInputsDeleted: number;
  seasonReportsDeleted: number;
  seasonReporterRemoved: number;
  seasonOpenCasesKept: number;
  blindMeetings: number;
  blindReportsDeleted: number;
  blindReporterRemoved: number;
  blindOpenCasesKept: number;
  blindStampInputsCleared: number;
  blindSafetyPairsRemoved: number;
  blindOpsReviewsMoved: number;
  blindOpsReviewsDeleted: number;
  blindLegacyNoShowRecordsDeleted: number;
  testPurchaseDesignationsDeleted: number;
  ticketsDeleted: number;
  ticketsDetached: number;
  /** False when the time budget ended first: run it again. */
  complete: boolean;
};

export function emptyResidualRecordCounts(): ResidualRecordCounts {
  return {
    seasonMeetings: 0,
    seasonProfileCopiesScrubbed: 0,
    seasonStampInputsDeleted: 0,
    seasonReportsDeleted: 0,
    seasonReporterRemoved: 0,
    seasonOpenCasesKept: 0,
    blindMeetings: 0,
    blindReportsDeleted: 0,
    blindReporterRemoved: 0,
    blindOpenCasesKept: 0,
    blindStampInputsCleared: 0,
    blindSafetyPairsRemoved: 0,
    blindOpsReviewsMoved: 0,
    blindOpsReviewsDeleted: 0,
    blindLegacyNoShowRecordsDeleted: 0,
    testPurchaseDesignationsDeleted: 0,
    ticketsDeleted: 0,
    ticketsDetached: 0,
    complete: true,
  };
}

export class ResidualRecordsIncompleteError extends Error {
  constructor() {
    // Retryable by contract: the executor applies the request again.
    super("account_deletion_residual_records_incomplete");
    this.name = "ResidualRecordsIncompleteError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function isOpenReport(snapshot: DocumentSnapshot): boolean {
  return OPEN_REPORT_STATUSES.has(text(snapshot.get("status")));
}

/**
 * The team snapshot with the account's profile copy emptied. Returns null
 * when nothing changes (no such member, or already scrubbed). The entry and
 * its `uid` stay: the slot is part of the membership contract.
 */
export function scrubTeamSnapshotMember(snapshot: unknown, uid: string): Record<string, unknown> | null {
  if (!isRecord(snapshot) || !Array.isArray(snapshot.membersSnapshot)) return null;
  let changed = false;
  const members = snapshot.membersSnapshot.map((member) => {
    if (!isRecord(member) || member.uid !== uid || member.accountDeleted === true) return member;
    changed = true;
    return {
      uid,
      displayName: DELETED_USER_DISPLAY_NAME,
      photoUrl: null,
      universityId: null,
      universityName: null,
      mannerScore: null,
      isVerified: false,
      shortIntro: null,
      birthYear: null,
      major: null,
      campusLifeZones: [],
      accountDeleted: true,
    };
  });
  return changed ? { ...snapshot, membersSnapshot: members } : null;
}

/** `value` with every string equal to `uid` replaced (operator review details). */
export function withoutUidValues(value: unknown, uid: string): unknown {
  if (typeof value === "string") return value === uid ? "[deleted-account]" : value;
  if (Array.isArray(value)) return value.map((item) => withoutUidValues(item, uid));
  if (isRecord(value) && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key === uid ? "[deleted-account]" : key] = withoutUidValues(item, uid);
    }
    return out;
  }
  return value;
}

/**
 * Every document of `query`, page by page. The meetings an account was in
 * keep naming it (the membership slot stays), so a clean-up that only ever
 * read the first page would never reach the rest: the whole result is walked
 * (document-id order, cursor = the last snapshot; no extra index).
 */
async function allRefs(query: Query, pageSize: number): Promise<DocumentReference[]> {
  const refs: DocumentReference[] = [];
  let page = await query.limit(pageSize).select().get();
  for (;;) {
    for (const doc of page.docs) refs.push(doc.ref);
    if (page.size < pageSize) return refs;
    page = await query.startAfter(page.docs[page.docs.length - 1]).limit(pageSize).select().get();
  }
}

async function seasonMeetingRefs(
  firestore: Firestore,
  uid: string,
  pageSize: number
): Promise<DocumentReference[]> {
  const matches = firestore.collection(SEASON_MATCHES);
  // Three single-field array-contains queries (automatic indexes): a legacy
  // match may carry only the side arrays.
  const pages = await Promise.all(
    (["participantUids", "leftMemberUids", "rightMemberUids"] as const).map((field) =>
      allRefs(matches.where(field, "array-contains", uid), pageSize)
    )
  );
  const refs = new Map<string, DocumentReference>();
  for (const page of pages) for (const ref of page) refs.set(ref.id, ref);
  return [...refs.values()];
}

async function cleanSeasonMeeting(
  firestore: Firestore,
  matchRef: DocumentReference,
  uid: string,
  counts: ResidualRecordCounts
): Promise<void> {
  // Queries outside the transaction; every document is re-read by id inside.
  const [reportPage, inputPage] = await Promise.all([
    matchRef.collection(SEASON_NO_SHOW_REPORTS).limit(SUBCOLLECTION_LIMIT).select().get(),
    matchRef.collection(SEASON_NO_SHOW_INPUTS).limit(SUBCOLLECTION_LIMIT).select().get(),
  ]);
  const reportRefs = reportPage.docs.map((doc) => doc.ref);
  const inputRefs = inputPage.docs.map((doc) => doc.ref);
  const local = await firestore.runTransaction(async (tx) => {
    const delta = emptyResidualRecordCounts();
    const [match, ...rest] = await tx.getAll(matchRef, ...reportRefs, ...inputRefs);
    if (!match.exists) return delta;
    const reports = rest.slice(0, reportRefs.length).filter((snap) => snap.exists);
    const inputs = rest.slice(reportRefs.length).filter((snap) => snap.exists);

    const patch: Record<string, unknown> = {};
    for (const side of ["leftTeamSnapshot", "rightTeamSnapshot"] as const) {
      const scrubbed = scrubTeamSnapshotMember(match.get(side), uid);
      if (scrubbed) {
        patch[side] = scrubbed;
        delta.seasonProfileCopiesScrubbed += 1;
      }
    }
    if (match.get("acceptedByUserId") === uid) patch.acceptedByUserId = FieldValue.delete();
    if (Object.keys(patch).length > 0) tx.update(matchRef, patch);

    // Reports: what each one becomes, and what its input shares.
    const reportFate = new Map<string, "delete" | "reporter_removed" | "open_case">();
    for (const report of reports) {
      const about = report.get("accusedUid") === uid;
      const by = report.get("reporterUid") === uid;
      if (about) {
        if (isOpenReport(report)) {
          reportFate.set(report.id, "open_case");
          delta.seasonOpenCasesKept += 1;
        } else {
          tx.delete(report.ref);
          reportFate.set(report.id, "delete");
          delta.seasonReportsDeleted += 1;
        }
      } else if (by) {
        tx.update(report.ref, { reporterUid: FieldValue.delete(), reporterAccountDeleted: true });
        reportFate.set(report.id, "reporter_removed");
        delta.seasonReporterRemoved += 1;
      }
    }
    const openCaseAboutAccount = [...reportFate.values()].includes("open_case") ||
      // A report already handled by an earlier run (reporter removed) does not
      // count; one that is about the account and open does, whoever filed it.
      reports.some((report) => report.get("accusedUid") === uid && isOpenReport(report));

    for (const input of inputs) {
      const reportId = text(input.get("reportId"));
      if (reportId) {
        const fate = reportFate.get(reportId);
        const about = input.get("subjectUid") === uid;
        const by = input.get("reporterUid") === uid;
        if (fate === "delete" || (about && !fate && !openCaseAboutAccount)) {
          // The report is gone (now, or before this run): its input goes too.
          tx.delete(input.ref);
        } else if (by) {
          tx.update(input.ref, { reporterUid: FieldValue.delete(), reporterAccountDeleted: true });
        }
        continue;
      }
      // A stamp input (no report behind it).
      if (input.get("subjectUid") !== uid) continue;
      if (openCaseAboutAccount) continue;
      tx.delete(input.ref);
      delta.seasonStampInputsDeleted += 1;
    }
    return delta;
  });
  counts.seasonMeetings += 1;
  for (const key of [
    "seasonProfileCopiesScrubbed",
    "seasonStampInputsDeleted",
    "seasonReportsDeleted",
    "seasonReporterRemoved",
    "seasonOpenCasesKept",
  ] as const) {
    counts[key] += local[key];
  }
}

async function cleanBlindMeeting(
  firestore: Firestore,
  meetingId: string,
  uid: string,
  counts: ResidualRecordCounts
): Promise<void> {
  const meetingRef = firestore.collection(BLIND_MEETINGS).doc(meetingId);
  const seatRef = meetingRef.collection(BLIND_PARTICIPANTS).doc(uid);
  const flagsRef = firestore.collection(BLIND_SAFETY_FLAGS).doc(meetingId);
  const inputPage = await meetingRef.collection(BLIND_NO_SHOW_INPUTS).limit(SUBCOLLECTION_LIMIT).select().get();
  const inputRefs = inputPage.docs.map((doc) => doc.ref);
  const local = await firestore.runTransaction(async (tx) => {
    const delta = emptyResidualRecordCounts();
    const [seat, flags, ...inputSnaps] = await tx.getAll(seatRef, flagsRef, ...inputRefs);
    let openCaseAboutSeat = false;
    for (const input of inputSnaps) {
      if (!input.exists) continue;
      if (input.get("seatUserId") === uid) {
        if (isOpenReport(input)) {
          openCaseAboutSeat = true;
          delta.blindOpenCasesKept += 1;
        } else {
          tx.delete(input.ref);
          delta.blindReportsDeleted += 1;
        }
      } else if (input.get("reporterUserId") === uid) {
        tx.update(input.ref, { reporterUserId: FieldValue.delete(), reporterAccountDeleted: true });
        delta.blindReporterRemoved += 1;
      }
    }
    if (seat.exists && seat.get("noShowInput") != null && !openCaseAboutSeat) {
      tx.update(seatRef, { noShowInput: FieldValue.delete() });
      delta.blindStampInputsCleared += 1;
    }
    if (flags.exists && Array.isArray(flags.get("blockedPairs"))) {
      const pairs = (flags.get("blockedPairs") as unknown[]).filter(
        (pair): pair is string => typeof pair === "string"
      );
      const kept = pairs.filter((pair) => !pair.split("|").includes(uid));
      if (kept.length !== pairs.length) {
        tx.update(flagsRef, { blockedPairs: kept });
        delta.blindSafetyPairsRemoved += pairs.length - kept.length;
      }
    }
    return delta;
  });
  counts.blindMeetings += 1;
  for (const key of [
    "blindReportsDeleted",
    "blindReporterRemoved",
    "blindOpenCasesKept",
    "blindStampInputsCleared",
    "blindSafetyPairsRemoved",
  ] as const) {
    counts[key] += local[key];
  }
}

/** Moves (open) or deletes (resolved) one operator review that names the account. */
async function neutraliseOpsReview(
  firestore: Firestore,
  ref: DocumentReference,
  uid: string
): Promise<"moved" | "deleted" | "gone"> {
  const reviews = firestore.collection(BLIND_OPS_REVIEWS);
  return firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || snap.get("userId") !== uid) return "gone";
    if (text(snap.get("status")) !== "open") {
      tx.delete(ref);
      return "deleted";
    }
    const data = snap.data() ?? {};
    const meetingId = SAFE_ID.test(text(data.meetingId)) ? text(data.meetingId) : "meeting";
    const kind = SAFE_ID.test(text(data.kind)) ? text(data.kind) : "review";
    const record: Record<string, unknown> = {
      ...data,
      detail: withoutUidValues(data.detail ?? {}, uid),
      subjectAccountDeleted: true,
    };
    delete record.userId;
    // A random id: nothing derived from the uid is kept.
    tx.set(reviews.doc(`${meetingId}_wd${randomBytes(12).toString("hex")}_${kind}`), record);
    tx.delete(ref);
    return "moved";
  });
}

async function cleanTickets(
  firestore: Firestore,
  collection: string,
  uid: string,
  counts: ResidualRecordCounts
): Promise<void> {
  const page = await firestore.collection(collection).where("uid", "==", uid).limit(SUBCOLLECTION_LIMIT).get();
  if (page.empty) return;
  const batch = firestore.batch();
  let writes = 0;
  for (const doc of page.docs) {
    const purpose = text(doc.get("purpose"));
    if (purpose === WITHDRAWAL_TICKET_PURPOSE) continue;
    if (ACCOUNT_ONLY_TICKET_PURPOSES.has(purpose)) {
      batch.delete(doc.ref);
      counts.ticketsDeleted += 1;
    } else {
      // An appeal (and what belongs to it) survives the account through the
      // identity binding; only the account id goes.
      batch.update(doc.ref, { uid: null });
      counts.ticketsDetached += 1;
    }
    writes += 1;
  }
  if (writes > 0) await batch.commit();
}

export async function purgeResidualRecordsForDeletedUser(
  firestore: Firestore,
  uid: string,
  options: { budgetMs?: number; now?: () => number; pageSize?: number } = {}
): Promise<ResidualRecordCounts> {
  const counts = emptyResidualRecordCounts();
  if (!SAFE_ID.test(uid)) return counts;
  const now = options.now ?? Date.now;
  const deadline = now() + (options.budgetMs ?? DEFAULT_BUDGET_MS);
  const pageSize = Math.max(1, Math.min(options.pageSize ?? MEETING_PAGE, MEETING_PAGE));
  const outOfTime = () => {
    if (now() < deadline) return false;
    counts.complete = false;
    return true;
  };

  // 1. Season meetings. The membership slot stays, so the same meetings are
  //    found on every run; each one is idempotent.
  for (const matchRef of await seasonMeetingRefs(firestore, uid, pageSize)) {
    if (outOfTime()) return counts;
    await cleanSeasonMeeting(firestore, matchRef, uid, counts);
  }

  // 2. Blind meetings: the ones that still list the account, and the ones an
  //    operator review of the account points at (a released seat leaves the
  //    meeting's list).
  const [listed, reviews] = await Promise.all([
    allRefs(firestore.collection(BLIND_MEETINGS).where("userIds", "array-contains", uid), pageSize),
    firestore.collection(BLIND_OPS_REVIEWS).where("userId", "==", uid).limit(SUBCOLLECTION_LIMIT).get(),
  ]);
  const blindMeetingIds = new Set<string>(listed.map((ref) => ref.id));
  for (const review of reviews.docs) {
    const meetingId = text(review.get("meetingId"));
    if (SAFE_ID.test(meetingId)) blindMeetingIds.add(meetingId);
  }
  for (const meetingId of blindMeetingIds) {
    if (outOfTime()) return counts;
    await cleanBlindMeeting(firestore, meetingId, uid, counts);
  }
  for (const review of reviews.docs) {
    if (outOfTime()) return counts;
    const outcome = await neutraliseOpsReview(firestore, review.ref, uid);
    if (outcome === "moved") counts.blindOpsReviewsMoved += 1;
    else if (outcome === "deleted") counts.blindOpsReviewsDeleted += 1;
  }
  if (reviews.size >= SUBCOLLECTION_LIMIT) counts.complete = false;

  // The account's legacy no-show records (the parent counters document is
  // deleted by the meeting clean-up; a subcollection does not go with it).
  const legacy = await firestore
    .collection(BLIND_STATS)
    .doc(uid)
    .collection(BLIND_LEGACY_NO_SHOWS)
    .limit(SUBCOLLECTION_LIMIT)
    .select()
    .get();
  if (!legacy.empty) {
    const batch = firestore.batch();
    for (const doc of legacy.docs) batch.delete(doc.ref);
    await batch.commit();
    counts.blindLegacyNoShowRecordsDeleted += legacy.size;
    if (legacy.size >= SUBCOLLECTION_LIMIT) counts.complete = false;
  }

  // 3. Server-only records of this round.
  const designation = firestore.collection(TEST_PURCHASE_DESIGNATIONS).doc(uid);
  if ((await designation.get()).exists) {
    await designation.delete();
    counts.testPurchaseDesignationsDeleted += 1;
  }
  await cleanTickets(firestore, RIGHTS_TICKETS, uid, counts);
  await cleanTickets(firestore, APPEAL_TICKETS, uid, counts);
  return counts;
}

/**
 * The executor-facing form: throws while records are left, so the deletion
 * request is retried instead of completing with the records in place.
 */
export async function purgeResidualRecordsForDeletedUserOrThrow(
  firestore: Firestore,
  uid: string
): Promise<ResidualRecordCounts> {
  const counts = await purgeResidualRecordsForDeletedUser(firestore, uid);
  if (!counts.complete) throw new ResidualRecordsIncompleteError();
  return counts;
}
