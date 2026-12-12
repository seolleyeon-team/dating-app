/**
 * FND-ZONE-10 — an open application whose applicant has no `users` document.
 *
 * How the state could persist: the application lifecycle only ever looked at
 * an open application through the matcher, and the matcher drops an applicant
 * it cannot hydrate (store.buildCandidate returns null without a users
 * document) without touching the application. Nothing else closes a waiting
 * application, so one left behind by an account that went away outside the
 * current deletion cleanup (an account removed before the cleanup closed
 * applications, or a cleanup that died between its load and its last
 * operation) stayed `open: true` for ever. Besides being a profile-less row in
 * the open pool, a single such document defeats the "nobody is waiting" short
 * cut of the matching tick (one `open == true limit 1` read), so every run
 * queried every date of the window.
 *
 * The fix is a bounded lifecycle step, not a new policy:
 *  - a friend-party application goes through the RES-10 dissolution
 *    (party.dissolveBlindMeetingPartyForWithdrawnMembers): the remaining
 *    members are refunded once by the existing ledger, the withdrawn member
 *    is not;
 *  - a solo application is closed with the fields the account-deletion
 *    cleanup writes (accountDeletionMeetingCleanup closeBlindMeetingApplication)
 *    behind the gate of the individual cancel (store.isApplicationCancellableRaw:
 *    applied / waitlisted and not bound to a meeting). No heart is refunded:
 *    the deletion contract gives the withdrawn account none, and
 *    store.applyHeartRefund writes nothing for an account without a users
 *    document anyway. No ledger entry is created or changed here.
 *  - G13: what the application refers to goes with it — the applicant's
 *    private questionnaire (`blindMeetingDna/{uid}`, `blindMeetingDnaDrafts/
 *    {uid}`), which the account deletion deletes outright
 *    (accountDeletionMeetingCleanup) and which nothing else would ever remove
 *    for an account that is already gone. Only these two documents of the
 *    very uid whose application is closed, and only while the users document
 *    is still missing in the transaction that deletes them.
 *
 * "Withdrawn" is deliberately narrow: the users document does not exist. An
 * account that is only locked for deletion still has its cleanup running,
 * which closes the application itself (and releases a seat, which this step
 * never does).
 */
import { FieldValue, type Firestore } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";

import { dissolveBlindMeetingPartyForWithdrawnMembers } from "./party";
import { db, isApplicationCancellableRaw } from "./store";
import {
  runPagedStep,
  type PagedStepResult,
  type TickBudget,
  type TickCheckpoints,
} from "./tickRuntime";
import { BLIND_MEETING_COLLECTIONS, asTrimmedOrNull } from "./types";

export const WITHDRAWN_APPLICANT_STEP = "withdrawnApplicants";

/** Open applications one run looks at; the rest waits for the next run. */
export const WITHDRAWN_APPLICANT_STEP_LIMITS = {
  pageSize: 50,
  maxApplications: 200,
  concurrency: 4,
} as const;

export const WITHDRAWN_APPLICANT_CLOSE_REASON = "applicant_account_missing";

export type WithdrawnApplicationOutcome =
  /** Closed here (solo application, no refund). */
  | "closed"
  /** Closed by the friend-party dissolution (RES-10). */
  | "party_dissolved"
  /** The applicant has a users document: nothing to do. */
  | "applicant_exists"
  /** No application, or it is no longer open. */
  | "not_open"
  /** Open but not in a state the individual cancel accepts (left for an operator). */
  | "not_cancellable";

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Closes the open application of `userId` when — and only when — the account
 * has no users document. Idempotent; every precondition is re-read in the
 * transaction that writes.
 */
export async function closeOpenApplicationOfWithdrawnApplicant(
  userId: string,
  firestore: Firestore = db()
): Promise<WithdrawnApplicationOutcome> {
  if (!SAFE_ID.test(userId)) return "not_open";
  const applicationRef = firestore
    .collection(BLIND_MEETING_COLLECTIONS.applications)
    .doc(userId);
  const userRef = firestore.collection("users").doc(userId);

  // The party side first: its own transaction detects the withdrawn member
  // from the users documents and cancels every member's application.
  const [applicationSnap, userSnap] = await firestore.getAll(applicationRef, userRef);
  if (!applicationSnap.exists || applicationSnap.data()?.open !== true) return "not_open";
  if (userSnap.exists) return "applicant_exists";
  const partyId = asTrimmedOrNull(applicationSnap.data()?.partyId);
  if (partyId != null && SAFE_ID.test(partyId)) {
    const dissolution = await dissolveBlindMeetingPartyForWithdrawnMembers(firestore, {
      partyId,
    });
    if (dissolution.outcome === "dissolved") {
      const after = await applicationRef.get();
      if (after.data()?.open !== true) {
        await deleteQuestionnaireOfMissingAccount(firestore, userId);
        return "party_dissolved";
      }
    }
    // not_found / already_cancelled / matched / holds, or the member's own
    // application was not part of what the dissolution closed: the solo
    // gate below decides.
  }

  return firestore.runTransaction(async (tx) => {
    const [application, user] = await tx.getAll(applicationRef, userRef);
    if (!application.exists || application.data()?.open !== true) return "not_open";
    if (user.exists) return "applicant_exists";
    const raw = (application.data() ?? {}) as Record<string, unknown>;
    if (!isApplicationCancellableRaw(raw)) return "not_cancellable";
    tx.set(
      applicationRef,
      {
        open: false,
        status: "cancelled",
        serverStatus: "cancelled",
        stage: "cancelled",
        meetingId: null,
        requestedDateKeys: [],
        prefersAlcoholFree: FieldValue.delete(),
        waitlistOptIn: FieldValue.delete(),
        dnaApplicationCompleted: false,
        accountDeleted: true,
        closedReason: WITHDRAWN_APPLICANT_CLOSE_REASON,
        cancelledAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    // G13: the questionnaire of the account that is gone (same transaction:
    // the users document was just read as missing).
    for (const ref of questionnaireRefs(firestore, userId)) tx.delete(ref);
    return "closed";
  });
}

function questionnaireRefs(firestore: Firestore, userId: string) {
  return [
    firestore.collection(BLIND_MEETING_COLLECTIONS.dna).doc(userId),
    firestore.collection(BLIND_MEETING_COLLECTIONS.dnaDrafts).doc(userId),
  ];
}

/**
 * Deletes `blindMeetingDna/{uid}` and `blindMeetingDnaDrafts/{uid}` when — and
 * only when — `users/{uid}` does not exist (re-read in the transaction).
 * Returns whether the account was missing. Idempotent. Also used by
 * scripts/blindx_residue_correction.mjs (task `orphan-questionnaires`).
 */
export async function deleteQuestionnaireOfMissingAccount(
  firestore: Firestore,
  userId: string
): Promise<boolean> {
  if (!SAFE_ID.test(userId)) return false;
  const userRef = firestore.collection("users").doc(userId);
  return firestore.runTransaction(async (tx) => {
    if ((await tx.get(userRef)).exists) return false;
    for (const ref of questionnaireRefs(firestore, userId)) tx.delete(ref);
    return true;
  });
}

export type WithdrawnApplicantStepResult = PagedStepResult & {
  closed: number;
  partyDissolved: number;
  notCancellable: number;
};

/**
 * The lifecycle step: pages the open applications by document id (equality
 * filter only, single-field index) with a per-run cap and a cursor, and
 * closes the ones whose applicant is gone. One users read per open
 * application per pass; an application that fails is logged by the paged
 * step and met again on a later pass.
 */
export async function closeWithdrawnApplicantApplications(params: {
  budget: TickBudget;
  checkpoints: TickCheckpoints;
  pageSize?: number;
  maxApplications?: number;
}): Promise<WithdrawnApplicantStepResult> {
  const firestore = db();
  const counts = { closed: 0, partyDissolved: 0, notCancellable: 0 };
  const paged = await runPagedStep({
    step: WITHDRAWN_APPLICANT_STEP,
    query: firestore
      .collection(BLIND_MEETING_COLLECTIONS.applications)
      .where("open", "==", true),
    pageSize: params.pageSize ?? WITHDRAWN_APPLICANT_STEP_LIMITS.pageSize,
    maxDocs: params.maxApplications ?? WITHDRAWN_APPLICANT_STEP_LIMITS.maxApplications,
    concurrency: WITHDRAWN_APPLICANT_STEP_LIMITS.concurrency,
    budget: params.budget,
    checkpoints: params.checkpoints,
    // An application id is the applicant's uid — here of an account that is gone.
    personalDocIds: true,
    handle: async (doc) => {
      // The usual case (the applicant is there) costs this one read.
      if ((await firestore.collection("users").doc(doc.id).get()).exists) return;
      const outcome = await closeOpenApplicationOfWithdrawnApplicant(doc.id, firestore);
      if (outcome === "closed") counts.closed += 1;
      else if (outcome === "party_dissolved") counts.partyDissolved += 1;
      else if (outcome === "not_cancellable") counts.notCancellable += 1;
    },
  });
  if (counts.closed + counts.partyDissolved + counts.notCancellable > 0) {
    // Counts only: an application id is the applicant's uid.
    logger.info("blindMeeting withdrawn-applicant applications handled", counts);
  }
  return { ...paged, ...counts };
}
