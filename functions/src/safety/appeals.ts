/**
 * Appeals (09 §2.5): `safetyAppeals/{appealId}` and the `submitSafetyAppeal`
 * callable.
 *
 * The callable is the narrow path a suspended / banned / restricted user, a
 * user whose re-registration was refused, and a user who has withdrawn can
 * use without the normal service surface (submitInquiry opens an operator
 * chat room and stays behind the active-account gate).
 *
 * Proof of who is appealing — never a free-form, unauthenticated request:
 *   account_session   the caller's own users/{uid} document exists: the
 *                     appeal concerns that account (in ANY account state);
 *   mailbox_session   no users document: the caller holds a Firebase session
 *                     whose Yonsei mailbox is verified (the same proof the
 *                     sign-in completion accepts, re-read from Firebase Auth
 *                     on the server). This is the session a refused
 *                     re-registration and a withdrawn user end up with.
 *
 * No existence oracle: after validation the callable answers
 * `{ accepted: true }` whether or not there is anything on record, and it
 * never returns a sanction, an identity id or a prior uid. An appeal is
 * STORED only when the caller's account or identity carries a sanction or a
 * restriction that is not lifted.
 *
 * Rate limit: one appeal per subject per KST day (deterministic document id).
 * The text is bounded and stored as written; nothing else about the caller is
 * copied (no mailbox, nickname or profile).
 *
 * Retention: an appeal is removed with the identity it belongs to (or, for
 * an account without a verified mailbox, with that account). The owner has
 * not decided a separate period for appeal texts; that is an open review
 * item.
 *
 * Operator handling (list / decide) is exported as store functions; the
 * operator callables belong to the moderation module.
 *
 * FND-SAFE-2 — appeal WITHOUT a session (`submitSafetyAppealWithTicket`).
 * A permanently banned or indefinitely suspended account has its Firebase
 * Auth user disabled, a suspended account is refused at sign-in and a refused
 * re-registration never gets an account: none of them can hold the session
 * `submitSafetyAppeal` needs. The sign-in completion, AFTER it has verified
 * control of the mailbox and refused the session, issues an appeal ticket:
 *   - 32 random bytes, returned once in the refusal's `details`; only its
 *     SHA-256 is stored (`safetyAppealTickets/{hash}`, server-only);
 *   - bound to the identity (and the live account, if one exists) — never to
 *     a mailbox string; single purpose, single use, 30 minutes;
 *   - useless for anything else: it is not a credential, mints no session
 *     and names no account to the caller.
 * The refusal (and therefore the ticket and the sanction notice next to it)
 * is only ever returned to a caller who proved control of the mailbox, so it
 * is not an oracle for a third party. The ticket callable answers
 * `{ accepted: true }` for every ticket — valid, used, expired or invented.
 */
import { createHash, randomBytes } from "crypto";
import type { Auth } from "firebase-admin/auth";
import {
  FieldPath,
  Timestamp,
  type DocumentReference,
  type DocumentSnapshot,
  type Firestore,
  type Transaction,
} from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";

import { classifyAccountState } from "../accountStatePolicy";
import { withAppCheck } from "../appCheckPolicy";
import { kstDateKeyCompact } from "../shared/kstDate";
import {
  SAFETY_APPEAL_COLLECTION,
  SAFETY_IDENTITY_COLLECTION,
  SAFETY_IDENTITY_HMAC_KEY,
  identityCandidatesForMailbox,
  isSafetyIdentityDocId,
  normalizeSafetyIdentityMailbox,
  safetyPartitionOf,
  toMillis,
  type SafetyPartition,
} from "./identity";
import { isSanctionInForce, isViolationValid } from "./retentionPolicy";
import {
  effectiveRestriction,
  liftSafetySanction,
  parseIdentityState,
  refusesRegistration,
  retentionFields,
  verifiedMailboxOf,
  type LiftSanctionResult,
  type SanctionSummary,
} from "./store";
import { openCaseRetention, type SanctionLiftDisposition } from "./retentionPolicy";

export const SAFETY_APPEAL_MIN_TEXT = 10;
export const SAFETY_APPEAL_MAX_TEXT = 1000;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export type SafetyAppealProof =
  | "account_session"
  | "mailbox_session"
  /** Mailbox control proven in a refused sign-in completion (ticket). */
  | "mailbox_ticket";
export type SafetyAppealSubjectKind =
  | "permanent_ban"
  | "suspension"
  | "investigation_restriction"
  | "registration_refused"
  | "warning";
export type SafetyAppealStatus = "open" | "accepted" | "rejected";

export type SubmitSafetyAppealInput = {
  proof: SafetyAppealProof;
  /** account_session: the caller's uid. mailbox_session: null. */
  uid: string | null;
  /** account_session: the caller's users document. */
  userData: Record<string, unknown> | null;
  /** The server-verified mailbox, if the caller has one. */
  mailbox: string | null;
  partition: SafetyPartition;
  text: string;
};

export function normalizeAppealText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // Control characters out, whitespace runs collapsed, bounded.
  const text = value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/[ \t]+/g, " ")
    .trim();
  if (text.length < SAFETY_APPEAL_MIN_TEXT || text.length > SAFETY_APPEAL_MAX_TEXT) {
    return null;
  }
  return text;
}

function appealableSanctionIds(
  sanctions: Record<string, SanctionSummary>,
  nowMs: number
): string[] {
  return Object.entries(sanctions)
    .filter(([, summary]) => {
      if (summary.liftedAtMs !== null) return false;
      if (summary.kind === "permanent_ban") return true;
      if (summary.kind === "suspension" || summary.kind === "investigation_restriction") {
        return isSanctionInForce(summary, nowMs);
      }
      return isViolationValid(summary, nowMs);
    })
    .map(([id]) => id)
    .sort();
}

function subjectKindOf(
  sanctions: Record<string, SanctionSummary>,
  ids: string[],
  userState: string | null,
  nowMs: number
): SafetyAppealSubjectKind | null {
  const restriction = effectiveRestriction(sanctions, nowMs);
  if (restriction.state === "banned" || userState === "banned") return "permanent_ban";
  if (refusesRegistration(sanctions, nowMs)) return "registration_refused";
  if (restriction.state === "suspended") {
    return restriction.actionType === "investigation_restriction"
      ? "investigation_restriction"
      : "suspension";
  }
  if (userState === "suspended") return "suspension";
  if (ids.some((id) => sanctions[id].kind === "investigation_restriction")) {
    return "investigation_restriction";
  }
  return ids.length > 0 ? "warning" : null;
}

export type SubmitSafetyAppealOutcome =
  | "stored"
  /** Today's appeal of this subject already exists (rate limit). */
  | "rate_limited"
  /** Nothing on record to appeal: nothing is stored. */
  | "nothing_to_appeal";

/**
 * Stores an appeal. The caller has already been identified (see the proofs
 * above). Reads the identity by document id; fails closed (retryable
 * `unavailable`) when the identity key is not configured for a caller that
 * has a mailbox.
 */
export async function submitSafetyAppeal(
  db: Firestore,
  input: SubmitSafetyAppealInput,
  options: { nowMs?: number } = {}
): Promise<SubmitSafetyAppealOutcome> {
  const nowMs = options.nowMs ?? Date.now();
  const candidates = input.mailbox
    ? identityCandidatesForMailbox(db, input.mailbox, input.partition, "appeal")
    : [];
  return db.runTransaction(async (transaction) => {
    const snapshots =
      candidates.length > 0
        ? await transaction.getAll(...candidates.map((candidate) => candidate.ref))
        : [];
    return storeAppealInTransaction(db, transaction, {
      identitySnapshots: snapshots,
      proof: input.proof,
      uid: input.uid,
      userData: input.userData,
      partition: input.partition,
      text: input.text,
      nowMs,
    });
  });
}

/**
 * The appeal write shared by the session path and the ticket path. Reads the
 * appeal document of the day (after every read the caller made), then writes.
 */
async function storeAppealInTransaction(
  db: Firestore,
  transaction: Transaction,
  params: {
    identitySnapshots: DocumentSnapshot[];
    proof: SafetyAppealProof;
    uid: string | null;
    userData: Record<string, unknown> | null;
    partition: SafetyPartition;
    text: string;
    nowMs: number;
  }
): Promise<SubmitSafetyAppealOutcome> {
  const { nowMs } = params;
  const userState = params.userData ? classifyAccountState(params.userData, nowMs) : null;
  const dayKey = kstDateKeyCompact(new Date(nowMs));
  const existing = params.identitySnapshots.filter((snapshot) => snapshot.exists);
  const sanctions: Record<string, SanctionSummary> = {};
  for (const snapshot of existing) {
    Object.assign(
      sanctions,
      parseIdentityState((snapshot.data() ?? {}) as Record<string, unknown>, nowMs).sanctions
    );
  }
  const identityRef: DocumentReference | null = existing[0]?.ref ?? null;
  const sanctionIds = appealableSanctionIds(sanctions, nowMs);
  const restrictedAccount = userState === "suspended" || userState === "banned";
  const subjectKind = subjectKindOf(
    sanctions,
    sanctionIds,
    restrictedAccount ? userState : null,
    nowMs
  );
  if (!subjectKind) return "nothing_to_appeal";
  // A doc-borne sanction of a live account that has no safety record yet.
  const accountSanctionId =
    restrictedAccount && typeof params.userData?.moderationSanctionId === "string" &&
    SAFE_ID.test(params.userData.moderationSanctionId)
      ? params.userData.moderationSanctionId
      : null;

  const subjectKey = identityRef ? `identity:${identityRef.id}` : `uid:${params.uid ?? ""}`;
  const appealId = `ap_${createHash("sha256")
    .update(subjectKey, "utf8")
    .digest("hex")
    .slice(0, 32)}_${dayKey}`;
  const appealRef = db.collection(SAFETY_APPEAL_COLLECTION).doc(appealId);
  const current = await transaction.get(appealRef);
  if (current.exists) return "rate_limited";
  transaction.create(appealRef, {
    schemaVersion: 1,
    appealId,
    identityId: identityRef?.id ?? null,
    // The account the appeal concerns (null when only the mailbox is known).
    uid: params.uid,
    proof: params.proof,
    dataPartition: params.partition,
    subjectKind,
    sanctionIds: [
      ...new Set([...sanctionIds, ...(accountSanctionId ? [accountSanctionId] : [])]),
    ],
    text: params.text,
    status: "open" satisfies SafetyAppealStatus,
    decision: null,
    decidedAt: null,
    // An open appeal is part of an open case; it is removed with its
    // identity (or account).
    ...retentionFields(openCaseRetention(nowMs)),
    createdAt: Timestamp.fromMillis(nowMs),
    updatedAt: Timestamp.fromMillis(nowMs),
  });
  return "stored";
}

const MAILBOX_PROOF_REFUSAL = () =>
  new HttpsError("failed-precondition", "연세 이메일 인증이 확인되지 않았어요.");

/**
 * `submitSafetyAppeal` — App Check, a Firebase session, and one of the two
 * proofs above. Deliberately NOT behind the active-account gate.
 */
export function createSubmitSafetyAppealFunction(db: Firestore, auth: Auth) {
  return onCall(
    withAppCheck({ secrets: [SAFETY_IDENTITY_HMAC_KEY], maxInstances: 3 }),
    async (request) => {
      const uid = typeof request.auth?.uid === "string" ? request.auth.uid : "";
      if (!uid) throw new HttpsError("unauthenticated", "로그인이 필요해요.");
      const data = (request.data ?? {}) as Record<string, unknown>;
      const text = normalizeAppealText(data.text);
      if (!text) {
        throw new HttpsError(
          "invalid-argument",
          `이의 신청 내용은 ${SAFETY_APPEAL_MIN_TEXT}자 이상 ${SAFETY_APPEAL_MAX_TEXT}자 이하로 입력해주세요.`
        );
      }
      const userSnapshot = await db.collection("users").doc(uid).get();
      let input: SubmitSafetyAppealInput;
      if (userSnapshot.exists) {
        const userData = (userSnapshot.data() ?? {}) as Record<string, unknown>;
        const owner = verifiedMailboxOf(userData);
        input = {
          proof: "account_session",
          uid,
          userData,
          mailbox: owner?.mailbox ?? null,
          partition: safetyPartitionOf(userData),
          text,
        };
      } else {
        // No account: the session itself must prove the mailbox, and the ID
        // token alone is not trusted for it.
        const token = request.auth?.token as Record<string, unknown> | undefined;
        const tokenMailbox = normalizeSafetyIdentityMailbox(token?.email);
        if (!tokenMailbox || token?.email_verified !== true) throw MAILBOX_PROOF_REFUSAL();
        const authUser = await auth.getUser(uid);
        if (
          !authUser.emailVerified ||
          normalizeSafetyIdentityMailbox(authUser.email) !== tokenMailbox
        ) {
          throw MAILBOX_PROOF_REFUSAL();
        }
        input = {
          proof: "mailbox_session",
          uid: null,
          userData: null,
          mailbox: tokenMailbox,
          partition: "production",
          text,
        };
      }
      const outcome = await submitSafetyAppeal(db, input);
      // Label only: no uid, no mailbox, no identity.
      logger.info("safety appeal submitted", { proof: input.proof, outcome });
      // One answer for every outcome: whether anything is on record is not
      // disclosed, and neither is the rate limit.
      return { accepted: true };
    }
  );
}

// ---------------------------------------------------------------------------
// Appeal ticket (FND-SAFE-2): appeal after a refused sign-in, without a session
// ---------------------------------------------------------------------------

export const SAFETY_APPEAL_TICKET_COLLECTION = "safetyAppealTickets";
export const SAFETY_APPEAL_TICKET_TTL_MS = 30 * 60 * 1000;
/** FND-MOD-13: unexpired tickets one subject can hold at a time. */
export const SAFETY_APPEAL_TICKET_MAX_LIVE = 3;
const APPEAL_TICKET_PURPOSE = "safety_appeal";
/** 32 random bytes, base64url. */
const APPEAL_TICKET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * OWNER-Q-01 — rights of a sanctioned account without a session.
 *
 * The refusal that carries the appeal ticket carries, next to it, one ticket
 * per further right the person keeps. They live in their own server-only
 * collection (`safetyRightsTickets/{hash}`; the appeal tickets and their cap
 * are untouched) and have the properties of the appeal ticket: 32 random
 * bytes, only a SHA-256 stored, 30 minutes, bound to the identity and / or
 * the live account — never to a mailbox string — and ONE purpose. The
 * purpose is part of the hashed document id, so a ticket presented for
 * another purpose does not even resolve:
 *
 *   appeal_result       read the state of the subject's own newest appeal
 *   privacy_inquiry     file one privacy / rights inquiry
 *   consent_read        read the account's consent state          (account)
 *   consent_change      change / withdraw optional consents       (account)
 *   account_withdrawal  delete the account (the normal pipeline)  (account)
 *
 * The last three need a live account and are only issued when the refusal
 * concerns one. A ticket is redeemed for its purpose only: the redeeming
 * callable names the purpose it serves and a ticket of any other purpose is
 * refused exactly like an unknown one. No ticket mints a session or opens any
 * other part of the service (rightsAccess.ts redeems them).
 */
export const RIGHTS_TICKET_PURPOSES = [
  "appeal_result",
  "privacy_inquiry",
  "consent_read",
  "consent_change",
  "account_withdrawal",
] as const;
export type RightsTicketPurpose = (typeof RIGHTS_TICKET_PURPOSES)[number];
/** Purposes that act on an account document: issued only with a live account. */
const ACCOUNT_BOUND_PURPOSES: ReadonlySet<RightsTicketPurpose> = new Set([
  "consent_read",
  "consent_change",
  "account_withdrawal",
]);
export type RightsTicketSet = Partial<Record<RightsTicketPurpose, string>>;
export const SAFETY_RIGHTS_TICKET_COLLECTION = "safetyRightsTickets";

function rightsTicketDocId(purpose: RightsTicketPurpose, ticket: string): string {
  return createHash("sha256")
    .update(`safety_rights_ticket_v1\u0000${purpose}\u0000${ticket}`, "utf8")
    .digest("hex");
}
const NOTICE_CODE = /^[a-z0-9_]{1,40}$/;
const DEFAULT_NOTICE_CATEGORY = "policy_violation";

/** What the refused caller is told about the sanction: codes and times only. */
export type SafetyRefusalNotice = {
  kind: Exclude<SafetyAppealSubjectKind, "warning">;
  categoryCode: string;
  endsAtMs: number | null;
};

export type SafetyAppealTicketGrant = {
  /** Returned to the caller once; never stored or logged. */
  ticket: string;
  expiresAtMs: number;
  notice: SafetyRefusalNotice;
  /** One ticket per further purpose (same expiry). Returned once, never stored or logged. */
  rights: RightsTicketSet;
};

function appealTicketDocId(ticket: string): string {
  return createHash("sha256").update(`safety_appeal_ticket_v1\u0000${ticket}`, "utf8").digest("hex");
}

function noticeCategory(value: unknown): string {
  return typeof value === "string" && NOTICE_CODE.test(value) ? value : DEFAULT_NOTICE_CATEGORY;
}

function noticeFromSanctions(
  sanctions: Record<string, SanctionSummary>,
  nowMs: number
): SafetyRefusalNotice | null {
  const restriction = effectiveRestriction(sanctions, nowMs);
  if (restriction.state === "banned") {
    return {
      kind: "permanent_ban",
      categoryCode: noticeCategory(restriction.categoryCode),
      endsAtMs: null,
    };
  }
  const refusing = Object.values(sanctions).find(
    (summary) =>
      summary.kind === "investigation_restriction" &&
      summary.effect === "refuse_registration" &&
      isSanctionInForce(summary, nowMs)
  );
  if (refusing) {
    return {
      kind: "registration_refused",
      categoryCode: noticeCategory(refusing.categoryCode),
      endsAtMs: refusing.endsAtMs,
    };
  }
  if (restriction.state === "suspended") {
    return {
      kind:
        restriction.actionType === "investigation_restriction"
          ? "investigation_restriction"
          : "suspension",
      categoryCode: noticeCategory(restriction.categoryCode),
      endsAtMs: restriction.endsAtMs,
    };
  }
  return null;
}

function noticeFromUserData(
  userData: Record<string, unknown>,
  nowMs: number
): SafetyRefusalNotice | null {
  const state = classifyAccountState(userData, nowMs);
  if (state === "banned") {
    return {
      kind: "permanent_ban",
      categoryCode: noticeCategory(userData.moderationCategoryCode),
      endsAtMs: null,
    };
  }
  if (state === "suspended") {
    return {
      kind:
        userData.moderationActionType === "investigation_restriction"
          ? "investigation_restriction"
          : "suspension",
      categoryCode: noticeCategory(userData.moderationCategoryCode),
      endsAtMs: toMillis(userData.suspensionEndsAt),
    };
  }
  return null;
}

/**
 * Issues an appeal ticket for a mailbox whose sign-in / registration was just
 * refused. ONLY call this after the server has verified that the caller
 * controls `mailbox` (a Firebase-verified session of that address in the
 * completion flow). Returns null when the refusal is not a sanction (e.g. an
 * account whose deletion is in progress): then nothing is issued.
 *
 * Queries and reads run outside any transaction; the ticket is one create.
 */
export async function issueSafetyAppealTicket(
  db: Firestore,
  params: { mailbox: unknown; partition?: SafetyPartition },
  options: { nowMs?: number } = {}
): Promise<SafetyAppealTicketGrant | null> {
  const nowMs = options.nowMs ?? Date.now();
  const mailbox = normalizeSafetyIdentityMailbox(params.mailbox);
  if (!mailbox) return null;
  const partition = params.partition ?? "production";

  let identityId: string | null = null;
  let currentUid: string | null = null;
  let notice: SafetyRefusalNotice | null = null;
  // Throws the retryable `unavailable` when the identity key is missing:
  // the caller keeps its plain refusal (see safetyRefusalWithAppealTicket).
  const candidates = identityCandidatesForMailbox(db, mailbox, partition, "appeal_ticket");
  if (candidates.length > 0) {
    const snapshots = await db.getAll(...candidates.map((candidate) => candidate.ref));
    const sanctions: Record<string, SanctionSummary> = {};
    for (const snapshot of snapshots) {
      if (!snapshot.exists) continue;
      const state = parseIdentityState((snapshot.data() ?? {}) as Record<string, unknown>, nowMs);
      Object.assign(sanctions, state.sanctions);
      identityId = identityId ?? snapshot.id;
      currentUid = currentUid ?? state.currentUid;
    }
    notice = noticeFromSanctions(sanctions, nowMs);
  }

  // The live account of this mailbox, if any: a sanction stored only on its
  // document (decided before the safety store, or an account whose identity
  // was not written) is appealable too.
  let liveUid: string | null = null;
  const liveDocs = currentUid
    ? [await db.collection("users").doc(currentUid).get()]
    : (await db.collection("users").where("studentEmail", "==", mailbox).limit(2).get()).docs;
  for (const doc of liveDocs) {
    if (!doc.exists) continue;
    const data = (doc.data() ?? {}) as Record<string, unknown>;
    if (safetyPartitionOf(data) !== partition) continue;
    const fromDocument = noticeFromUserData(data, nowMs);
    if (!fromDocument) continue;
    liveUid = doc.id;
    notice = notice ?? fromDocument;
    break;
  }
  if (!notice) return null;

  // FND-MOD-13: a refused completion can be repeated at will by whoever
  // controls the mailbox; each one used to add a ticket document. At most
  // SAFETY_APPEAL_TICKET_MAX_LIVE unexpired tickets exist per subject (the
  // identity, else the live account): beyond that the refusal is returned
  // without a new ticket — the tickets already issued stay valid, and one
  // appeal per subject and day is all they can ever store. Equality query on
  // one field (no composite index); a concurrent burst can exceed the cap by
  // its own width at most.
  const subjectField = identityId ? "identityId" : "uid";
  const subjectValue = identityId ?? liveUid;
  if (subjectValue) {
    const issued = await db
      .collection(SAFETY_APPEAL_TICKET_COLLECTION)
      .where(subjectField, "==", subjectValue)
      .limit(SAFETY_APPEAL_TICKET_MAX_LIVE * 4)
      .get();
    const expired = issued.docs.filter((doc) => (toMillis(doc.get("expiresAt")) ?? 0) <= nowMs);
    if (issued.size - expired.length >= SAFETY_APPEAL_TICKET_MAX_LIVE) {
      logger.info("safety appeal ticket: issuance limit reached");
      return null;
    }
    if (expired.length > 0) {
      // Expired tickets of this subject are useless: removed here so they
      // never crowd the page this check reads (the daily purge removes the rest).
      const batch = db.batch();
      for (const doc of expired) batch.delete(doc.ref);
      // …and the rights tickets issued with them.
      const rightsOfSubject = await db
        .collection(SAFETY_RIGHTS_TICKET_COLLECTION)
        .where(subjectField, "==", subjectValue)
        .limit(200)
        .get();
      for (const doc of rightsOfSubject.docs) {
        if ((toMillis(doc.get("expiresAt")) ?? 0) <= nowMs) batch.delete(doc.ref);
      }
      await batch.commit();
    }
  }

  const ticket = randomBytes(32).toString("base64url");
  const expiresAtMs = nowMs + SAFETY_APPEAL_TICKET_TTL_MS;
  const base = {
    schemaVersion: 1,
    identityId,
    uid: liveUid,
    dataPartition: partition,
    usedAt: null,
    createdAt: Timestamp.fromMillis(nowMs),
    expiresAt: Timestamp.fromMillis(expiresAtMs),
  };
  const rights: RightsTicketSet = {};
  // The appeal ticket and the purpose-bound rights tickets of this refusal
  // are created together or not at all. The cap above counts the appeal
  // tickets, i.e. refusals: the rights tickets are capped with them.
  const batch = db.batch();
  batch.create(
    db.collection(SAFETY_APPEAL_TICKET_COLLECTION).doc(appealTicketDocId(ticket)),
    { ...base, purpose: APPEAL_TICKET_PURPOSE }
  );
  for (const purpose of RIGHTS_TICKET_PURPOSES) {
    if (ACCOUNT_BOUND_PURPOSES.has(purpose) && !liveUid) continue;
    const value = randomBytes(32).toString("base64url");
    rights[purpose] = value;
    batch.create(
      db.collection(SAFETY_RIGHTS_TICKET_COLLECTION).doc(rightsTicketDocId(purpose, value)),
      { ...base, purpose }
    );
  }
  await batch.commit();
  return { ticket, expiresAtMs, notice, rights };
}

export type RightsTicketSubject = {
  ref: DocumentReference;
  /** Server-only. */
  identityId: string | null;
  uid: string | null;
  partition: SafetyPartition;
  expiresAtMs: number;
  /** null: not used yet. */
  usedAtMs: number | null;
  /** The digest of the request that used it (purposes with a safe retry). */
  usedRequestHash: string | null;
  completedAtMs: number | null;
  /** The stored outcome of the request that used it (never a secret). */
  result: Record<string, unknown> | null;
};

/** The ticket reference for a presented value and purpose; null when it is not ticket-shaped. */
export function rightsTicketRef(
  db: Firestore,
  purpose: RightsTicketPurpose,
  ticket: unknown
): DocumentReference | null {
  if (typeof ticket !== "string" || !APPEAL_TICKET_PATTERN.test(ticket)) return null;
  return db.collection(SAFETY_RIGHTS_TICKET_COLLECTION).doc(rightsTicketDocId(purpose, ticket));
}

/** The account-bound rights tickets of an account that no longer exists. */
export async function deleteAccountBoundRightsTickets(
  db: Firestore,
  uid: string,
  keep: DocumentReference | null = null
): Promise<number> {
  const page = await db.collection(SAFETY_RIGHTS_TICKET_COLLECTION).where("uid", "==", uid).limit(200).get();
  const gone = page.docs.filter(
    (doc) =>
      ACCOUNT_BOUND_PURPOSES.has(doc.get("purpose") as RightsTicketPurpose) &&
      (keep === null || doc.ref.path !== keep.path)
  );
  if (gone.length === 0) return 0;
  const batch = db.batch();
  for (const doc of gone) batch.delete(doc.ref);
  await batch.commit();
  return gone.length;
}

/**
 * Reads what a ticket document allows for ONE purpose. Null for anything that
 * is not an unexpired ticket of exactly that purpose (unknown, expired, or
 * issued for another purpose — the caller answers the same for all three).
 * Whether it was used already is reported, not decided here: a purpose with a
 * safe retry lets the SAME request through again.
 */
export function parseRightsTicket(
  snapshot: DocumentSnapshot,
  purpose: RightsTicketPurpose,
  nowMs: number
): RightsTicketSubject | null {
  if (!snapshot.exists) return null;
  const data = (snapshot.data() ?? {}) as Record<string, unknown>;
  const expiresAtMs = toMillis(data.expiresAt);
  if (data.purpose !== purpose || expiresAtMs === null || nowMs >= expiresAtMs) return null;
  const identityId = isSafetyIdentityDocId(data.identityId) ? data.identityId : null;
  const uid = typeof data.uid === "string" && SAFE_ID.test(data.uid) ? data.uid : null;
  if (ACCOUNT_BOUND_PURPOSES.has(purpose) && !uid && data.completedAt == null) return null;
  if (!identityId && !uid && data.completedAt == null) return null;
  return {
    ref: snapshot.ref,
    identityId,
    uid,
    partition: safetyPartitionOf(data),
    expiresAtMs,
    usedAtMs: toMillis(data.usedAt),
    usedRequestHash: typeof data.usedRequestHash === "string" ? data.usedRequestHash : null,
    completedAtMs: toMillis(data.completedAt),
    result:
      data.result && typeof data.result === "object" && !Array.isArray(data.result)
        ? (data.result as Record<string, unknown>)
        : null,
  };
}

/** The sanction notice of a ticket's subject (codes and times only). */
export async function safetyNoticeOfSubject(
  db: Firestore,
  subject: { identityId: string | null; uid: string | null },
  nowMs: number
): Promise<SafetyRefusalNotice | null> {
  const [identitySnapshot, userSnapshot] = await Promise.all([
    subject.identityId
      ? db.collection(SAFETY_IDENTITY_COLLECTION).doc(subject.identityId).get()
      : Promise.resolve(null),
    subject.uid ? db.collection("users").doc(subject.uid).get() : Promise.resolve(null),
  ]);
  const fromIdentity = identitySnapshot?.exists
    ? noticeFromSanctions(
        parseIdentityState((identitySnapshot.data() ?? {}) as Record<string, unknown>, nowMs).sanctions,
        nowMs
      )
    : null;
  if (fromIdentity) return fromIdentity;
  return userSnapshot?.exists
    ? noticeFromUserData((userSnapshot.data() ?? {}) as Record<string, unknown>, nowMs)
    : null;
}

const REFUSAL_DETAILS = new Set(["rejoin_restricted", "bound_to_other_account"]);

function isSanctionCandidateRefusal(error: unknown): error is HttpsError {
  if (!(error instanceof HttpsError)) return false;
  const details = error.details as { detail?: unknown } | null | undefined;
  return typeof details?.detail === "string" && REFUSAL_DETAILS.has(details.detail);
}

/**
 * Runs a sign-in completion step. When it refuses the session for a reason
 * that can be a sanction, the refusal is re-thrown with the sanction notice
 * and an appeal ticket in its `details`:
 *
 *   { detail: "rejoin_restricted",
 *     sanction: { kind, categoryCode, endsAtMs },
 *     appeal:   { ticket, expiresAtMs } }
 *
 * `verifiedMailbox` MUST be the address whose control the completion has
 * already verified for this caller; pass null to switch the behaviour off.
 * When the mailbox carries nothing appealable (the refusal is something
 * else), or issuing fails, the original error is thrown unchanged — the
 * refusal itself never depends on this step.
 */
export async function withAppealTicketOnRefusal<T>(
  db: Firestore,
  verifiedMailbox: string | null | undefined,
  run: () => Promise<T>
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!verifiedMailbox || !isSanctionCandidateRefusal(error)) throw error;
    let grant: SafetyAppealTicketGrant | null = null;
    try {
      grant = await issueSafetyAppealTicket(db, { mailbox: verifiedMailbox });
    } catch (issueError) {
      logger.warn("safety appeal ticket: not issued", {
        errorType: issueError instanceof Error ? issueError.name : typeof issueError,
      });
    }
    if (!grant) throw error;
    logger.info("safety appeal ticket issued", { kind: grant.notice.kind });
    throw new HttpsError("failed-precondition", "이 계정으로는 다시 가입할 수 없어요.", {
      detail: "rejoin_restricted",
      sanction: grant.notice,
      appeal: { ticket: grant.ticket, expiresAtMs: grant.expiresAtMs },
      // OWNER-Q-01: one purpose-bound, single-use ticket per further right.
      rights: { expiresAtMs: grant.expiresAtMs, tickets: grant.rights },
    });
  }
}

export type RedeemSafetyAppealTicketOutcome =
  | SubmitSafetyAppealOutcome
  /** Unknown, used, expired or foreign-purpose ticket. */
  | "ticket_invalid";

/**
 * Stores the appeal a ticket allows and consumes the ticket, in one
 * transaction (reads first: ticket, identity, live account, today's appeal).
 * A valid ticket is consumed whatever the outcome, so it can never be tried
 * twice.
 */
export async function redeemSafetyAppealTicket(
  db: Firestore,
  params: { ticket: unknown; text: string },
  options: { nowMs?: number } = {}
): Promise<RedeemSafetyAppealTicketOutcome> {
  const nowMs = options.nowMs ?? Date.now();
  if (typeof params.ticket !== "string" || !APPEAL_TICKET_PATTERN.test(params.ticket)) {
    return "ticket_invalid";
  }
  const ticketRef = db
    .collection(SAFETY_APPEAL_TICKET_COLLECTION)
    .doc(appealTicketDocId(params.ticket));
  return db.runTransaction(async (transaction) => {
    const ticketSnapshot = await transaction.get(ticketRef);
    if (!ticketSnapshot.exists) return "ticket_invalid" as const;
    const data = (ticketSnapshot.data() ?? {}) as Record<string, unknown>;
    const expiresAtMs = toMillis(data.expiresAt);
    if (
      data.purpose !== APPEAL_TICKET_PURPOSE ||
      data.usedAt != null ||
      expiresAtMs === null ||
      nowMs >= expiresAtMs
    ) {
      return "ticket_invalid" as const;
    }
    const identityRef = isSafetyIdentityDocId(data.identityId)
      ? db.collection(SAFETY_IDENTITY_COLLECTION).doc(data.identityId)
      : null;
    const uid = typeof data.uid === "string" && SAFE_ID.test(data.uid) ? data.uid : null;
    const userRef = uid ? db.collection("users").doc(uid) : null;
    const refs = [...(identityRef ? [identityRef] : []), ...(userRef ? [userRef] : [])];
    const snapshots = refs.length > 0 ? await transaction.getAll(...refs) : [];
    const identitySnapshot = identityRef ? snapshots[0] : null;
    const userSnapshot = userRef ? snapshots[identityRef ? 1 : 0] : null;
    const userData = userSnapshot?.exists
      ? ((userSnapshot.data() ?? {}) as Record<string, unknown>)
      : null;
    const outcome = await storeAppealInTransaction(db, transaction, {
      identitySnapshots: identitySnapshot ? [identitySnapshot] : [],
      proof: "mailbox_ticket",
      uid: userData ? uid : null,
      userData,
      partition: safetyPartitionOf(data),
      text: params.text,
      nowMs,
    });
    transaction.update(ticketRef, { usedAt: Timestamp.fromMillis(nowMs) });
    return outcome;
  });
}

/**
 * `submitSafetyAppealWithTicket` — App Check, NO Firebase session (the caller
 * cannot have one). The ticket is the proof. One answer for every outcome.
 */
export function createSubmitSafetyAppealWithTicketFunction(db: Firestore) {
  return onCall(withAppCheck({ maxInstances: 3 }), async (request) => {
    const data = (request.data ?? {}) as Record<string, unknown>;
    const text = normalizeAppealText(data.text);
    if (!text) {
      throw new HttpsError(
        "invalid-argument",
        `이의 신청 내용은 ${SAFETY_APPEAL_MIN_TEXT}자 이상 ${SAFETY_APPEAL_MAX_TEXT}자 이하로 입력해주세요.`
      );
    }
    const outcome = await redeemSafetyAppealTicket(db, { ticket: data.ticket, text });
    // Label only. Whether the ticket was valid is not disclosed to the caller.
    const proof: SafetyAppealProof = "mailbox_ticket";
    logger.info("safety appeal submitted", { proof, outcome });
    return { accepted: true };
  });
}

/** Removes expired rights tickets (used or not). Idempotent; bounded per run. */
export async function purgeSafetyRightsTickets(
  db: Firestore,
  options: { nowMs?: number; limit?: number } = {}
): Promise<number> {
  const nowMs = options.nowMs ?? Date.now();
  const page = await db
    .collection(SAFETY_RIGHTS_TICKET_COLLECTION)
    .where("expiresAt", "<=", Timestamp.fromMillis(nowMs))
    .limit(400)
    .get();
  if (page.empty) return 0;
  const batch = db.batch();
  for (const doc of page.docs) batch.delete(doc.ref);
  await batch.commit();
  return page.size;
}

/** Removes used and expired tickets (retention run; bounded, idempotent). */
export async function purgeSafetyAppealTickets(
  db: Firestore,
  options: { nowMs?: number; limit?: number } = {}
): Promise<number> {
  const nowMs = options.nowMs ?? Date.now();
  // The rights tickets of the same refusals expire with them. The number
  // returned stays the appeal tickets' (the retention summary reports it).
  await purgeSafetyRightsTickets(db, options);
  const page = await db
    .collection(SAFETY_APPEAL_TICKET_COLLECTION)
    .where("expiresAt", "<=", Timestamp.fromMillis(nowMs))
    .limit(Math.min(Math.max(options.limit ?? 300, 1), 400))
    .get();
  if (page.empty) return 0;
  const batch = db.batch();
  for (const doc of page.docs) batch.delete(doc.ref);
  await batch.commit();
  return page.size;
}

// ---------------------------------------------------------------------------
// Operator side (store functions for the moderation module)
// ---------------------------------------------------------------------------

export type SafetyAppealRecord = {
  appealId: string;
  /** Server-only. */
  identityId: string | null;
  uid: string | null;
  proof: SafetyAppealProof;
  dataPartition: SafetyPartition;
  subjectKind: SafetyAppealSubjectKind;
  sanctionIds: string[];
  text: string;
  status: SafetyAppealStatus;
  createdAtMs: number | null;
  decidedAtMs: number | null;
};

function appealRecord(id: string, data: Record<string, unknown>): SafetyAppealRecord {
  const ms = (value: unknown) =>
    value instanceof Timestamp ? value.toMillis() : null;
  return {
    appealId: id,
    identityId: isSafetyIdentityDocId(data.identityId) ? data.identityId : null,
    uid: typeof data.uid === "string" ? data.uid : null,
    proof:
      data.proof === "mailbox_session" || data.proof === "mailbox_ticket"
        ? data.proof
        : "account_session",
    dataPartition: safetyPartitionOf(data),
    subjectKind: data.subjectKind as SafetyAppealSubjectKind,
    sanctionIds: Array.isArray(data.sanctionIds)
      ? data.sanctionIds.filter((id): id is string => typeof id === "string" && SAFE_ID.test(id))
      : [],
    text: typeof data.text === "string" ? data.text : "",
    status:
      data.status === "accepted" || data.status === "rejected" ? data.status : "open",
    createdAtMs: ms(data.createdAt),
    decidedAtMs: ms(data.decidedAt),
  };
}

/** Appeals of one status, oldest id first, paged by document id. */
export async function listSafetyAppeals(
  db: Firestore,
  params: { status?: SafetyAppealStatus; limit?: number; startAfterId?: string | null } = {}
): Promise<{ appeals: SafetyAppealRecord[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(params.limit ?? 50, 1), 100);
  let query = db
    .collection(SAFETY_APPEAL_COLLECTION)
    .where("status", "==", params.status ?? "open")
    .orderBy(FieldPath.documentId())
    .limit(limit);
  if (params.startAfterId) query = query.startAfter(params.startAfterId);
  const page = await query.get();
  return {
    appeals: page.docs.map((doc) =>
      appealRecord(doc.id, (doc.data() ?? {}) as Record<string, unknown>)
    ),
    nextCursor: page.size === limit ? page.docs[page.docs.length - 1].id : null,
  };
}

/** The appeals of one identity (operator case history). */
export async function listSafetyAppealsOfIdentity(
  db: Firestore,
  identityId: string
): Promise<SafetyAppealRecord[]> {
  if (!isSafetyIdentityDocId(identityId)) return [];
  const found = await db
    .collection(SAFETY_APPEAL_COLLECTION)
    .where("identityId", "==", identityId)
    .limit(100)
    .get();
  return found.docs.map((doc) =>
    appealRecord(doc.id, (doc.data() ?? {}) as Record<string, unknown>)
  );
}

export type DecideSafetyAppealResult = {
  /** false = unknown appeal or already decided (idempotent). */
  decided: boolean;
  status: SafetyAppealStatus | null;
  /** One entry per sanction lifted by an accepted appeal. */
  lifts: Array<{ sanctionId: string } & LiftSanctionResult>;
};

/**
 * Decides an appeal. `accepted` lifts the sanctions the appeal names that
 * this store knows (`liftDisposition`: "overturned" when the decision was
 * wrong, "clemency" otherwise); each lift tells the caller whether Firebase
 * Auth has to be re-enabled. `rejected` changes nothing but the appeal. The
 * operator's free-text reason belongs in moderation_audit_logs, not here.
 */
export async function decideSafetyAppeal(
  db: Firestore,
  params: {
    appealId: string;
    decision: "accepted" | "rejected";
    liftDisposition?: Extract<SanctionLiftDisposition, "clemency" | "overturned">;
    auditLogId?: string | null;
  },
  options: { nowMs?: number } = {}
): Promise<DecideSafetyAppealResult> {
  const nowMs = options.nowMs ?? Date.now();
  if (!SAFE_ID.test(params.appealId)) {
    throw new HttpsError("invalid-argument", "요청을 확인해주세요.");
  }
  if (params.auditLogId != null && !SAFE_ID.test(params.auditLogId)) {
    throw new HttpsError("invalid-argument", "요청을 확인해주세요.");
  }
  const appealRef = db.collection(SAFETY_APPEAL_COLLECTION).doc(params.appealId);
  const claimed = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(appealRef);
    if (!snapshot.exists) return null;
    const record = appealRecord(snapshot.id, (snapshot.data() ?? {}) as Record<string, unknown>);
    if (record.status !== "open") return { record, fresh: false };
    transaction.set(
      appealRef,
      {
        status: params.decision,
        decision: {
          outcome: params.decision,
          liftDisposition:
            params.decision === "accepted" ? params.liftDisposition ?? "clemency" : null,
          auditLogId: params.auditLogId ?? null,
        },
        decidedAt: Timestamp.fromMillis(nowMs),
        updatedAt: Timestamp.fromMillis(nowMs),
      },
      { merge: true }
    );
    return { record: { ...record, status: params.decision }, fresh: true };
  });
  if (!claimed) return { decided: false, status: null, lifts: [] };
  const lifts: DecideSafetyAppealResult["lifts"] = [];
  // The lifts are idempotent: a decision whose lifts were interrupted is
  // finished by calling this again with the same arguments.
  if (claimed.record.status === "accepted" && params.decision === "accepted") {
    for (const sanctionId of claimed.record.sanctionIds) {
      const lift = await liftSafetySanction(
        db,
        { sanctionId, disposition: params.liftDisposition ?? "clemency" },
        { nowMs }
      );
      lifts.push({ sanctionId, ...lift });
    }
  }
  return { decided: claimed.fresh, status: claimed.record.status, lifts };
}

/** Removes the appeals of an identity whose retention ended (bounded). */
export async function purgeSafetyAppealsOfIdentity(
  db: Firestore,
  identityId: string
): Promise<number> {
  let deleted = 0;
  for (let round = 0; round < 10; round += 1) {
    const page = await db
      .collection(SAFETY_APPEAL_COLLECTION)
      .where("identityId", "==", identityId)
      .limit(200)
      .get();
    if (page.empty) break;
    const batch = db.batch();
    for (const doc of page.docs) batch.delete(doc.ref);
    await batch.commit();
    deleted += page.size;
    if (page.size < 200) break;
  }
  return deleted;
}
