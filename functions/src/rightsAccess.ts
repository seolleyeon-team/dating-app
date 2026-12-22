/**
 * OWNER-Q-01 / OWNER-Q-04 — the rights every person keeps, whatever the state
 * of the account, and the consent state of an account.
 *
 * WHO is acting is proven in one of two ways, never by a request parameter:
 *
 *   session  the caller's own Firebase session (`request.auth.uid`) and the
 *            users document of that uid, in ANY account state. These
 *            callables are outside the active-account gate on purpose: a
 *            suspended or banned account whose ID token is still valid is
 *            exactly who needs them. They read and write the caller's own
 *            document only.
 *   ticket   no session. A purpose-bound, single-use, 30-minute ticket issued
 *            by the server after the person re-confirmed control of the
 *            school mailbox (safety/appeals.ts). The subject (account and / or
 *            safety identity) is taken from the ticket document and from
 *            nothing else; a request cannot name an account.
 *
 * Rights and where they live:
 *
 *   withdraw (delete the account)   session: cleanupAvatarMedia (unchanged)
 *                                   ticket:  rightsTicketAction account_withdrawal
 *                                   Both run the SAME deletion pipeline.
 *   consent state / optional change session: getMyConsentState,
 *                                            updateMyOptionalConsents
 *                                   ticket:  rightsTicketAction consent_state /
 *                                            consent_change
 *   appeal                          session: submitSafetyAppeal (unchanged)
 *                                   ticket:  submitSafetyAppealWithTicket (unchanged)
 *   own appeal result               session: refreshMyAccountState.appeal (unchanged)
 *                                   ticket:  rightsTicketAction appeal_result
 *   privacy / rights inquiry        session: submitPrivacyRightsInquiry
 *                                   ticket:  rightsTicketAction privacy_inquiry
 *
 * Nothing here returns a session, opens a chat room, or touches
 * recommendation, chat or posting. No ticket value, mailbox, uid or operator
 * text is logged or returned; log lines carry labels only.
 *
 * Re-confirming the mailbox without a session: `claimRightsTickets`. A banned
 * or indefinitely suspended account has its Firebase Auth user disabled, so
 * the mail link can no longer become a Firebase session and the sign-in
 * completion (which issues the tickets next to its refusal) is never reached.
 * The server token of the mail link is delivered to the mailbox only; holding
 * it proves control of the mailbox exactly as the link does. It is exchanged
 * here for the same tickets, and for nothing else.
 */
import { createHash } from "crypto";
import {
  Timestamp,
  type DocumentReference,
  type Firestore,
  type Transaction,
} from "firebase-admin/firestore";
import { HttpsError, onCall, type CallableRequest } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";

import { classifyAccountState } from "./accountStatePolicy";
import { withAppCheck } from "./appCheckPolicy";
import { handleCleanupAvatarMediaRequest } from "./avatarCleanup";
import {
  OPTIONAL_CONSENT_EVENTS_FIELD,
  OPTIONAL_CONSENT_KEYS,
  appendOptionalConsentEvents,
  rawOptionalConsentEvents,
  storedOptionalConsents,
  type ConsentChangeSource,
  type OptionalConsentKey,
} from "./optionalConsentLog";
import {
  CURRENT_TERMS_VERSION,
  REQUIRED_TERMS_DOCUMENT_IDS,
  SUPPORTED_TERMS_VERSIONS,
  evaluatePrimaryEmailLinkToken,
  termsAcceptancePatchForExistingAccount,
  type TermsOptionalConsents,
} from "./primaryEmailAuth";
import {
  deleteAccountBoundRightsTickets,
  issueSafetyAppealTicket,
  parseRightsTicket,
  rightsTicketRef,
  safetyNoticeOfSubject,
  type RightsTicketPurpose,
  type RightsTicketSubject,
  type SafetyRefusalNotice,
} from "./safety/appeals";
import {
  SAFETY_APPEAL_COLLECTION,
  SAFETY_IDENTITY_HMAC_KEY,
  toMillis,
} from "./safety/identity";
import { kstDateKeyCompact } from "./shared/kstDate";
import { fileSupportCase, type SupportCaseChannel } from "./supportOperations";

const SAFE_UID = /^[A-Za-z0-9_-]{1,128}$/;
/** The client's id of ONE request (also valid for the deletion pipeline). */
export const RIGHTS_CLIENT_REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{15,63}$/;
const MAIL_LINK_TOKEN = /^[A-Za-z0-9_-]{16,128}$/;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// Consent state (OWNER-Q-04)
// ---------------------------------------------------------------------------

export {
  OPTIONAL_CONSENT_EVENTS_FIELD,
  OPTIONAL_CONSENT_KEYS,
  type ConsentChangeSource,
  type OptionalConsentKey,
};

/**
 * The optional consents the product actually asks for. `push` and `email`
 * are stored keys that no screen offers (they are always recorded false): a
 * value that is true can be withdrawn, but nothing here records a new
 * agreement to a text nobody was shown.
 */
const GRANTABLE_OPTIONAL_CONSENTS: ReadonlySet<OptionalConsentKey> = new Set(["marketing"]);
/** What each optional consent gates (documentation the client can show). */
const OPTIONAL_CONSENT_SCOPE: Record<OptionalConsentKey, string> = {
  marketing: "marketing_messages",
  push: "marketing_push",
  email: "marketing_email",
};

/** New agreements one account can record per KST day (a withdrawal is never limited). */
export const OPTIONAL_CONSENT_DAILY_GRANTS = 5;
/** Beyond this many events no new agreement is recorded; withdrawals still are. */
export const OPTIONAL_CONSENT_EVENT_CAP = 400;

export type ConsentItemState = {
  id: string;
  kind: "required" | "optional";
  /**
   * agreed        in force
   * not_agreed    optional, never agreed (or no change on record)
   * withdrawn     optional, agreed before and withdrawn
   * not_recorded  required, but the account carries no acceptance record
   */
  state: "agreed" | "not_agreed" | "withdrawn" | "not_recorded";
  /** The terms version the stored record belongs to. */
  version: string | null;
  /** Server time of the last change of this item. */
  changedAtMs: number | null;
  /** Optional items only: can be changed by updateMyOptionalConsents. */
  changeable: boolean;
  /** Optional items only: a new agreement can be recorded here. */
  canGrant: boolean;
  /** Optional items only: what the consent gates. */
  scope: string | null;
};

export type ConsentStateResponse = {
  serverNow: number;
  /** The version of the stored acceptance record (null: none). */
  termsVersion: string | null;
  /** The version in force. Reading the state never changes the stored one. */
  currentTermsVersion: string;
  /** The stored version is not a supported one: the re-consent screen applies. */
  reconsentRequired: boolean;
  items: ConsentItemState[];
  /** A required consent is withdrawn by withdrawing the account. */
  requiredWithdrawal: "account_withdrawal";
};

type StoredConsentEvent = {
  seq: number;
  key: OptionalConsentKey;
  granted: boolean;
  atMs: number | null;
  source: string;
};

function storedConsentEvents(userData: Record<string, unknown>): StoredConsentEvent[] {
  const raw = rawOptionalConsentEvents(userData);
  const events: StoredConsentEvent[] = [];
  for (const entry of raw) {
    const record = asRecord(entry);
    const key = OPTIONAL_CONSENT_KEYS.find((candidate) => candidate === record.key);
    if (!key || typeof record.granted !== "boolean") continue;
    events.push({
      seq: typeof record.seq === "number" ? record.seq : events.length + 1,
      key,
      granted: record.granted,
      atMs: toMillis(record.at),
      source: typeof record.source === "string" ? record.source : "",
    });
  }
  return events;
}

/**
 * The gate a sender of marketing messages reads. It reads the CURRENT stored
 * state on every call: a withdrawal stops the next message. Fail closed — an
 * absent record, a malformed value or a restricted account is "no".
 * (No marketing sender exists in this code base today; one that is added must
 * call this for every recipient.)
 */
export function isOptionalConsentGranted(
  userData: Record<string, unknown> | null | undefined,
  key: OptionalConsentKey
): boolean {
  if (!userData) return false;
  return storedOptionalConsents(userData)[key] === true;
}

export function marketingDeliveryAllowed(
  userData: Record<string, unknown> | null | undefined,
  channel: "any" | "push" | "email" = "any"
): boolean {
  if (!userData) return false;
  if (classifyAccountState(userData) !== "active") return false;
  if (!isOptionalConsentGranted(userData, "marketing")) return false;
  // The owner's own notification preference can only narrow the consent.
  if (asRecord(userData.notificationSettings).marketing === false) return false;
  if (channel === "any") return true;
  return isOptionalConsentGranted(userData, channel);
}

/** The consent state of one account, from its own document. Pure. */
export function readConsentState(
  userData: Record<string, unknown>,
  nowMs: number
): ConsentStateResponse {
  const record = asRecord(userData.termsAcceptance);
  const hasRecord = typeof record.version === "string" && record.version.trim().length > 0;
  const version = hasRecord ? (record.version as string).trim() : null;
  const acceptedAtMs = toMillis(record.acceptedAt);
  const optionalUpdatedAtMs = toMillis(record.optionalUpdatedAt) ?? acceptedAtMs;
  const requiredIds = Array.isArray(record.requiredDocumentIds)
    ? record.requiredDocumentIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  const items: ConsentItemState[] = [];
  for (const id of hasRecord && requiredIds.length > 0 ? requiredIds : REQUIRED_TERMS_DOCUMENT_IDS) {
    items.push({
      id,
      kind: "required",
      state: hasRecord && requiredIds.includes(id) ? "agreed" : "not_recorded",
      version,
      changedAtMs: hasRecord ? acceptedAtMs : null,
      changeable: false,
      canGrant: false,
      scope: null,
    });
  }
  const optional = storedOptionalConsents(userData);
  const events = storedConsentEvents(userData);
  for (const key of OPTIONAL_CONSENT_KEYS) {
    const own = events.filter((event) => event.key === key);
    const last = own.length > 0 ? own[own.length - 1] : null;
    // The last event of the key describes the stored value unless a later
    // re-consent replaced the record without one.
    const describedByEvent = last !== null && last.granted === optional[key];
    items.push({
      id: key,
      kind: "optional",
      // Not agreed with a change on record: the last change was a withdrawal.
      state: optional[key] ? "agreed" : own.length > 0 ? "withdrawn" : "not_agreed",
      version,
      changedAtMs: describedByEvent ? last.atMs : hasRecord ? optionalUpdatedAtMs : null,
      changeable: true,
      canGrant: GRANTABLE_OPTIONAL_CONSENTS.has(key),
      scope: OPTIONAL_CONSENT_SCOPE[key],
    });
  }
  return {
    serverNow: nowMs,
    termsVersion: version,
    currentTermsVersion: CURRENT_TERMS_VERSION,
    reconsentRequired: version === null || !SUPPORTED_TERMS_VERSIONS.includes(version),
    items,
    requiredWithdrawal: "account_withdrawal",
  };
}

export type OptionalConsentChanges = Partial<Record<OptionalConsentKey, boolean>>;

function consentError(
  code: "invalid-argument" | "failed-precondition" | "resource-exhausted",
  detail: string,
  message: string
): HttpsError {
  return new HttpsError(code, message, { detail });
}

/**
 * Validates the `changes` of a request. Strict booleans only; a required
 * consent is answered with the pointer to account withdrawal; an unknown key
 * is refused (never ignored — the caller must know nothing was recorded).
 */
export function parseOptionalConsentChanges(raw: unknown): OptionalConsentChanges {
  const record = asRecord(raw);
  const keys = Object.keys(record);
  if (keys.length === 0 || keys.length > OPTIONAL_CONSENT_KEYS.length) {
    throw consentError("invalid-argument", "consent_changes_invalid", "변경할 동의 항목을 확인해주세요.");
  }
  const changes: OptionalConsentChanges = {};
  for (const key of keys) {
    if (REQUIRED_TERMS_DOCUMENT_IDS.includes(key)) {
      throw consentError(
        "failed-precondition",
        "required_consent_needs_account_withdrawal",
        "필수 동의는 회원 탈퇴로만 철회할 수 있어요."
      );
    }
    const known = OPTIONAL_CONSENT_KEYS.find((candidate) => candidate === key);
    if (!known || typeof record[key] !== "boolean") {
      throw consentError("invalid-argument", "consent_changes_invalid", "변경할 동의 항목을 확인해주세요.");
    }
    changes[known] = record[key] as boolean;
  }
  return changes;
}

export type OptionalConsentChangeResult = {
  /** updated: at least one item changed. unchanged: every item already had the requested value. */
  status: "updated" | "unchanged";
  changed: OptionalConsentKey[];
  state: ConsentStateResponse;
};

/**
 * Decides and writes an optional-consent change inside the caller's
 * transaction (`userData` is the document that transaction read).
 *
 * Writes ONLY `termsAcceptance.optionalConsents.<key>`,
 * `termsAcceptance.optionalUpdatedAt` and the event log. The accepted terms
 * version, its acceptance time, its source and the required documents are
 * never touched: changing an optional consent is not a re-acceptance of
 * anything. An event is appended per changed item; existing events are
 * carried over unmodified. A request that changes nothing writes nothing.
 */
export function applyOptionalConsentChange(
  transaction: Transaction,
  userRef: DocumentReference,
  userData: Record<string, unknown>,
  changes: OptionalConsentChanges,
  options: { source: ConsentChangeSource; nowMs: number }
): OptionalConsentChangeResult {
  const { nowMs } = options;
  const record = asRecord(userData.termsAcceptance);
  const hasRecord = typeof record.version === "string" && record.version.trim().length > 0;
  const appended = appendOptionalConsentEvents(userData, changes, {
    source: options.source,
    termsVersion: hasRecord ? (record.version as string).trim() : null,
    nowMs,
  });
  if (!appended) {
    return { status: "unchanged", changed: [], state: readConsentState(userData, nowMs) };
  }
  const { changed, events } = appended;
  const granting = changed.filter((key) => changes[key] === true);
  if (granting.length > 0) {
    if (granting.some((key) => !GRANTABLE_OPTIONAL_CONSENTS.has(key))) {
      throw consentError("failed-precondition", "consent_not_offered", "지금은 동의할 수 없는 항목이에요.");
    }
    // An agreement belongs to an acceptance record; none is fabricated here.
    if (!hasRecord) {
      throw consentError("failed-precondition", "terms_acceptance_required", "약관 동의 후 다시 시도해주세요.");
    }
    // The bounds apply to new agreements only: a withdrawal is never refused.
    if (events.length > OPTIONAL_CONSENT_EVENT_CAP) {
      throw consentError("resource-exhausted", "consent_history_full", "고객센터로 문의해주세요.");
    }
    const dayKey = kstDateKeyCompact(new Date(nowMs));
    const grantedToday = storedConsentEvents(userData).filter(
      (event) => event.granted && event.atMs !== null && kstDateKeyCompact(new Date(event.atMs)) === dayKey
    ).length;
    if (grantedToday + granting.length > OPTIONAL_CONSENT_DAILY_GRANTS) {
      throw consentError("resource-exhausted", "consent_rate_limited", "잠시 후 다시 시도해주세요.");
    }
  }
  const at = Timestamp.fromMillis(nowMs);
  const nextOptional: Record<string, boolean> = {};
  for (const key of changed) nextOptional[key] = changes[key] === true;
  transaction.set(
    userRef,
    {
      termsAcceptance: { optionalConsents: nextOptional, optionalUpdatedAt: at },
      [OPTIONAL_CONSENT_EVENTS_FIELD]: events,
    },
    { merge: true }
  );
  const nextData: Record<string, unknown> = {
    ...userData,
    termsAcceptance: {
      ...record,
      optionalConsents: { ...asRecord(record.optionalConsents), ...nextOptional },
      optionalUpdatedAt: at,
    },
    [OPTIONAL_CONSENT_EVENTS_FIELD]: events,
  };
  return { status: "updated", changed, state: readConsentState(nextData, nowMs) };
}

/** The session path: the caller's own document, one transaction. */
export async function changeOptionalConsents(
  db: Firestore,
  uid: string,
  changes: OptionalConsentChanges,
  options: { source: ConsentChangeSource; nowMs?: number }
): Promise<OptionalConsentChangeResult> {
  const nowMs = options.nowMs ?? Date.now();
  const userRef = db.collection("users").doc(uid);
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(userRef);
    if (!snapshot.exists) throw accountMissingError();
    return applyOptionalConsentChange(
      transaction,
      userRef,
      (snapshot.data() ?? {}) as Record<string, unknown>,
      changes,
      { source: options.source, nowMs }
    );
  });
}

/** `recordTermsAcceptance`: one transaction on the caller's own document. */
export async function storeTermsReconsent(
  db: Firestore,
  uid: string,
  accepted: { version: string; optionalConsents: TermsOptionalConsents }
): Promise<{ written: boolean }> {
  const userRef = db.collection("users").doc(uid);
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(userRef);
    if (!snapshot.exists) throw accountMissingError();
    const patch = termsAcceptancePatchForExistingAccount(
      (snapshot.data() ?? {}) as Record<string, unknown>,
      { ...accepted, source: "authenticated_reconsent" },
      Date.now()
    );
    if (!patch) return { written: false };
    transaction.set(userRef, patch, { merge: true });
    return { written: true };
  });
}

// ---------------------------------------------------------------------------
// Session callables
// ---------------------------------------------------------------------------

function accountMissingError(): HttpsError {
  return new HttpsError("failed-precondition", "가입 정보를 찾을 수 없어요.", {
    detail: "account_not_found",
  });
}

function sessionUid(request: Pick<CallableRequest<unknown>, "auth">): string {
  const uid = typeof request.auth?.uid === "string" ? request.auth.uid : "";
  if (!uid || !SAFE_UID.test(uid)) throw new HttpsError("unauthenticated", "로그인이 필요해요.");
  return uid;
}

/** `getMyConsentState` — the caller's own consent state, in any account state. */
export function createGetMyConsentStateFunction(db: Firestore) {
  return onCall(withAppCheck({ maxInstances: 3 }), async (request) => {
    const uid = sessionUid(request);
    const snapshot = await db.collection("users").doc(uid).get();
    if (!snapshot.exists) throw accountMissingError();
    return readConsentState((snapshot.data() ?? {}) as Record<string, unknown>, Date.now());
  });
}

/** `updateMyOptionalConsents` — `{ changes: { marketing: false } }`, in any account state. */
export function createUpdateMyOptionalConsentsFunction(db: Firestore) {
  return onCall(withAppCheck({ maxInstances: 3 }), async (request) => {
    const uid = sessionUid(request);
    const changes = parseOptionalConsentChanges(asRecord(request.data).changes);
    const result = await changeOptionalConsents(db, uid, changes, { source: "session" });
    // Labels only.
    logger.info("optional consents changed", { source: "session", status: result.status, items: result.changed.length });
    return result;
  });
}

/** The fixed categories of a privacy / rights inquiry. */
export const PRIVACY_RIGHTS_CATEGORIES = [
  "privacy_access",
  "privacy_correction",
  "privacy_deletion",
  "privacy_processing_stop",
  "consent",
  "account_withdrawal",
  "sanction",
  "other_rights",
] as const;

function privacyInquiryInput(raw: unknown): {
  clientRequestId: string;
  category: string;
  content: string;
  platform: unknown;
} {
  const data = asRecord(raw);
  const clientRequestId = typeof data.clientRequestId === "string" ? data.clientRequestId : "";
  if (!RIGHTS_CLIENT_REQUEST_ID.test(clientRequestId)) {
    throw new HttpsError("invalid-argument", "요청 정보를 확인해주세요.", {
      detail: "client_request_id_invalid",
    });
  }
  const category = PRIVACY_RIGHTS_CATEGORIES.find((candidate) => candidate === data.category);
  const content = typeof data.content === "string" ? data.content.trim() : "";
  if (!category || content.length < 5 || content.length > 4000) {
    throw new HttpsError("invalid-argument", "문의 종류와 내용을 확인해주세요.", {
      detail: "privacy_inquiry_invalid",
    });
  }
  return { clientRequestId, category, content, platform: data.platform };
}

type PrivacyInquiryReceipt = {
  receiptNumber: string;
  /** true: this request had been received before; nothing was created now. */
  duplicate: boolean;
};

async function filePrivacyInquiry(
  db: Firestore,
  params: {
    channel: Extract<SupportCaseChannel, "rights_session" | "rights_ticket">;
    uid: string | null;
    identityId: string | null;
    input: ReturnType<typeof privacyInquiryInput>;
  }
): Promise<PrivacyInquiryReceipt> {
  // Stored for the operators only: no chat room, no message, no follow-up
  // surface. The answer goes out through the support channel of the policy.
  const receipt = await fileSupportCase(db, {
    kind: "inquiry",
    channel: params.channel,
    uid: params.uid,
    identityId: params.identityId,
    clientRequestId: params.input.clientRequestId,
    category: params.input.category,
    content: params.input.content,
    allowOperationsFollowUp: false,
    sourceScreen: "privacy_rights",
    platform: params.input.platform,
  });
  return { receiptNumber: receipt.receiptNumber, duplicate: receipt.duplicate };
}

/**
 * `submitPrivacyRightsInquiry` — the support channel that stays open for an
 * account in ANY state (the general inquiry is behind the active-account
 * gate). One request id = one receipt; bounded per account and day.
 */
export function createSubmitPrivacyRightsInquiryFunction(db: Firestore) {
  return onCall(withAppCheck({ maxInstances: 3 }), async (request) => {
    const uid = sessionUid(request);
    const input = privacyInquiryInput(request.data);
    const snapshot = await db.collection("users").doc(uid).get();
    if (!snapshot.exists) throw accountMissingError();
    const receipt = await filePrivacyInquiry(db, { channel: "rights_session", uid, identityId: null, input });
    logger.info("privacy rights inquiry received", { channel: "rights_session", duplicate: receipt.duplicate });
    return receipt;
  });
}

// ---------------------------------------------------------------------------
// Ticket callables (no session)
// ---------------------------------------------------------------------------

/** One answer for an unknown, expired, used or foreign-purpose ticket. */
export function rightsTicketInvalidError(): HttpsError {
  return new HttpsError(
    "permission-denied",
    "본인 확인이 만료되었거나 올바르지 않아요. 본인 확인을 다시 진행해주세요.",
    { detail: "rights_ticket_invalid" }
  );
}

export const ACCOUNT_WITHDRAWAL_CONFIRMATION = "DELETE_MY_ACCOUNT";

type AppealResult = {
  status: "open" | "accepted" | "rejected";
  submittedAtMs: number | null;
  decidedAtMs: number | null;
  submittedToday: boolean;
};

const APPEAL_STATUSES = ["open", "accepted", "rejected"] as const;

/** The newest appeal of the ticket's own subject: status and times only. */
async function newestAppealOfSubject(
  db: Firestore,
  subject: { identityId: string | null; uid: string | null },
  nowMs: number
): Promise<AppealResult | null> {
  // Equality on one field each (no composite index); sorted here.
  const pages = await Promise.all([
    subject.identityId
      ? db.collection(SAFETY_APPEAL_COLLECTION).where("identityId", "==", subject.identityId).limit(60).get()
      : Promise.resolve(null),
    subject.uid
      ? db.collection(SAFETY_APPEAL_COLLECTION).where("uid", "==", subject.uid).limit(60).get()
      : Promise.resolve(null),
  ]);
  let newest: Omit<AppealResult, "submittedToday"> | null = null;
  for (const page of pages) {
    for (const doc of page?.docs ?? []) {
      const stored: unknown = doc.get("status");
      const status = APPEAL_STATUSES.find((value) => value === stored) ?? "open";
      const submittedAtMs = toMillis(doc.get("createdAt"));
      if (newest === null || (submittedAtMs ?? 0) > (newest.submittedAtMs ?? 0)) {
        newest = { status, submittedAtMs, decidedAtMs: toMillis(doc.get("decidedAt")) };
      }
    }
  }
  if (newest === null) return null;
  return {
    ...newest,
    submittedToday:
      newest.submittedAtMs !== null &&
      kstDateKeyCompact(new Date(newest.submittedAtMs)) === kstDateKeyCompact(new Date(nowMs)),
  };
}

/**
 * Reads a ticket for one purpose inside a transaction and returns its
 * subject, or throws the one refusal. `sameRequestHash`: a ticket that was
 * already used is let through again only for the request that used it.
 */
async function requireTicketInTransaction(
  transaction: Transaction,
  ref: DocumentReference,
  purpose: RightsTicketPurpose,
  nowMs: number,
  sameRequestHash: string | null = null
): Promise<RightsTicketSubject> {
  const subject = parseRightsTicket(await transaction.get(ref), purpose, nowMs);
  if (!subject) throw rightsTicketInvalidError();
  if (subject.usedAtMs !== null) {
    if (sameRequestHash === null || subject.usedRequestHash !== sameRequestHash) {
      throw rightsTicketInvalidError();
    }
  }
  return subject;
}

function markUsed(
  transaction: Transaction,
  subject: RightsTicketSubject,
  nowMs: number,
  extra: Record<string, unknown> = {}
): void {
  if (subject.usedAtMs !== null) return;
  transaction.update(subject.ref, { usedAt: Timestamp.fromMillis(nowMs), ...extra });
}

export type RightsTicketActionDeps = {
  db: Firestore;
  /** The account deletion pipeline (the body of cleanupAvatarMedia). Injected for tests. */
  deleteAccount?: (uid: string, clientRequestId: string) => Promise<unknown>;
  nowMs?: () => number;
};

async function runDeletionPipeline(db: Firestore, uid: string, clientRequestId: string): Promise<unknown> {
  return handleCleanupAvatarMediaRequest(
    {
      firestore: db,
      // Only consent_withdrawal resolves a feature user; this request never is one.
      resolveUser: async () => {
        throw new HttpsError("permission-denied", "account_deletion_only");
      },
    },
    {
      // The owner of the deletion is the ticket's account and nothing else.
      auth: { uid, token: {} } as unknown as CallableRequest<unknown>["auth"],
      data: { clientRequestId, reason: "account_deletion" },
    }
  );
}

/** The body of `rightsTicketAction` (exported for tests; the callable adds App Check). */
export async function handleRightsTicketAction(
  deps: RightsTicketActionDeps,
  rawData: unknown
): Promise<Record<string, unknown>> {
  const { db } = deps;
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const data = asRecord(rawData);
  const action = typeof data.action === "string" ? data.action : "";
  // The purpose an action redeems is fixed here; a ticket of another purpose
  // does not resolve to a document at all.
  const ticketFor = (purpose: RightsTicketPurpose): DocumentReference => {
    const ref = rightsTicketRef(db, purpose, data.ticket);
    if (!ref) throw rightsTicketInvalidError();
    return ref;
  };

  switch (action) {
    case "consent_state": {
      const ticketRef = ticketFor("consent_read");
      return db.runTransaction(async (transaction) => {
        const subject = await requireTicketInTransaction(transaction, ticketRef, "consent_read", nowMs);
        const user = await transaction.get(db.collection("users").doc(subject.uid as string));
        if (!user.exists) throw rightsTicketInvalidError();
        markUsed(transaction, subject, nowMs);
        return readConsentState((user.data() ?? {}) as Record<string, unknown>, nowMs) as unknown as Record<string, unknown>;
      });
    }

    case "consent_change": {
      // The request is validated before the ticket is looked at: a malformed
      // request never spends it.
      const changes = parseOptionalConsentChanges(data.changes);
      const ticketRef = ticketFor("consent_change");
      const result = await db.runTransaction(async (transaction) => {
        const subject = await requireTicketInTransaction(transaction, ticketRef, "consent_change", nowMs);
        const userRef = db.collection("users").doc(subject.uid as string);
        const user = await transaction.get(userRef);
        if (!user.exists) throw rightsTicketInvalidError();
        // A refused change (rate bound, not offered) throws: the transaction
        // writes nothing and the ticket stays unspent.
        const applied = applyOptionalConsentChange(
          transaction,
          userRef,
          (user.data() ?? {}) as Record<string, unknown>,
          changes,
          { source: "ticket", nowMs }
        );
        markUsed(transaction, subject, nowMs);
        return applied;
      });
      logger.info("optional consents changed", { source: "ticket", status: result.status, items: result.changed.length });
      return result as unknown as Record<string, unknown>;
    }

    case "appeal_result": {
      const ticketRef = ticketFor("appeal_result");
      // What the ticket may read is collected first (queries stay outside the
      // transaction); it is returned only if the ticket is then spent.
      const before = parseRightsTicket(await ticketRef.get(), "appeal_result", nowMs);
      if (!before || before.usedAtMs !== null) throw rightsTicketInvalidError();
      const [appeal, sanction]: [AppealResult | null, SafetyRefusalNotice | null] = await Promise.all([
        newestAppealOfSubject(db, before, nowMs),
        safetyNoticeOfSubject(db, before, nowMs),
      ]);
      await db.runTransaction(async (transaction) => {
        const subject = await requireTicketInTransaction(transaction, ticketRef, "appeal_result", nowMs);
        if (subject.identityId !== before.identityId || subject.uid !== before.uid) {
          throw rightsTicketInvalidError();
        }
        markUsed(transaction, subject, nowMs);
      });
      return { serverNow: nowMs, sanction, appeal };
    }

    case "privacy_inquiry": {
      const input = privacyInquiryInput(data);
      const ticketRef = ticketFor("privacy_inquiry");
      const requestHash = sha256Hex(`privacy_inquiry\u0000${input.clientRequestId}`);
      // Spent by this request; the SAME request may come again (lost
      // response) until the ticket expires and is answered the same receipt.
      const subject = await db.runTransaction(async (transaction) => {
        const read = await requireTicketInTransaction(transaction, ticketRef, "privacy_inquiry", nowMs, requestHash);
        markUsed(transaction, read, nowMs, { usedRequestHash: requestHash });
        return read;
      });
      const accountExists = subject.uid
        ? (await db.collection("users").doc(subject.uid).get()).exists
        : false;
      if (!accountExists && !subject.identityId) throw rightsTicketInvalidError();
      const receipt = await filePrivacyInquiry(db, {
        channel: "rights_ticket",
        uid: accountExists ? subject.uid : null,
        identityId: accountExists ? null : subject.identityId,
        input,
      });
      logger.info("privacy rights inquiry received", { channel: "rights_ticket", duplicate: receipt.duplicate });
      return receipt;
    }

    case "account_withdrawal": {
      const clientRequestId = typeof data.clientRequestId === "string" ? data.clientRequestId : "";
      if (!RIGHTS_CLIENT_REQUEST_ID.test(clientRequestId)) {
        throw new HttpsError("invalid-argument", "요청 정보를 확인해주세요.", {
          detail: "client_request_id_invalid",
        });
      }
      // Explicit confirmation: nothing is deleted on an action name alone.
      if (data.confirm !== ACCOUNT_WITHDRAWAL_CONFIRMATION) {
        throw new HttpsError("failed-precondition", "탈퇴 확인이 필요해요.", {
          detail: "withdrawal_confirmation_required",
        });
      }
      const ticketRef = ticketFor("account_withdrawal");
      const requestHash = sha256Hex(`account_withdrawal\u0000${clientRequestId}`);
      const subject = await db.runTransaction(async (transaction) => {
        const read = await requireTicketInTransaction(transaction, ticketRef, "account_withdrawal", nowMs, requestHash);
        markUsed(transaction, read, nowMs, { usedRequestHash: requestHash });
        return read;
      });
      // The same request again after it finished: the same answer, nothing runs.
      if (subject.completedAtMs !== null) return { status: "deleted", repeated: true };
      const uid = subject.uid;
      if (!uid) throw rightsTicketInvalidError();
      // The normal pipeline, with the ticket's account as its owner. It is
      // idempotent per request id: an interrupted run is finished by sending
      // the same request again while the ticket lives.
      await (deps.deleteAccount ?? ((owner, requestId) => runDeletionPipeline(db, owner, requestId)))(
        uid,
        clientRequestId
      );
      // The account is gone: this ticket keeps the outcome for a retry and no
      // longer names the account; the other account-bound tickets go.
      await ticketRef.update({
        completedAt: Timestamp.fromMillis(Date.now()),
        uid: null,
        identityId: null,
      });
      await deleteAccountBoundRightsTickets(db, uid, ticketRef);
      logger.info("account deleted through a rights ticket");
      return { status: "deleted", repeated: false };
    }

    default:
      throw new HttpsError("invalid-argument", "요청을 확인해주세요.", { detail: "rights_action_invalid" });
  }
}

/**
 * `rightsTicketAction` — App Check, NO Firebase session. `{ action, ticket, … }`.
 * The options are those of the deletion callable (the pipeline records the
 * safety identity of the deleted mailbox before anything is deleted).
 */
export function createRightsTicketActionFunction(db: Firestore) {
  return onCall(
    withAppCheck({
      secrets: [SAFETY_IDENTITY_HMAC_KEY],
      timeoutSeconds: 120,
      memory: "512MiB",
      maxInstances: 3,
    }),
    (request) => handleRightsTicketAction({ db }, request.data)
  );
}

/**
 * `claimRightsTickets` — App Check, NO Firebase session. `{ token }` is the
 * server token of the sign-in mail link. Issues the appeal ticket and the
 * rights tickets of that mailbox when it carries a sanction; the token is
 * spent with them. Nothing is issued, and the token is left alone, for a
 * mailbox without a sanction (that link simply signs in).
 */
export async function claimRightsTicketsWithMailToken(
  db: Firestore,
  rawToken: unknown,
  options: { nowMs?: number } = {}
): Promise<Record<string, unknown>> {
  const nowMs = options.nowMs ?? Date.now();
  const refusal = () =>
    new HttpsError("failed-precondition", "인증 링크 정보를 확인할 수 없어요. 새 인증 링크를 요청해주세요.", {
      detail: "rights_claim_unavailable",
    });
  if (typeof rawToken !== "string" || !MAIL_LINK_TOKEN.test(rawToken)) throw refusal();
  const tokenRef = db.collection("emailLinkTokens").doc(rawToken);
  const snapshot = await tokenRef.get();
  const tokenData = snapshot.exists ? ((snapshot.data() ?? {}) as Record<string, unknown>) : null;
  // The same validation the sign-in completion applies to the token; the
  // mailbox is the one the token was mailed to.
  const decision = evaluatePrimaryEmailLinkToken({
    tokenData,
    authenticatedEmail: tokenData?.email,
    now: new Date(nowMs),
  });
  if (!decision.ok || decision.completedAppUserId) throw refusal();
  const grant = await issueSafetyAppealTicket(db, { mailbox: decision.email }, { nowMs });
  if (!grant) throw refusal();
  // Spent: the link that proved the mailbox cannot be used a second time.
  await tokenRef.delete();
  logger.info("rights tickets claimed with a mail link", { kind: grant.notice.kind });
  return {
    sanction: grant.notice,
    appeal: { ticket: grant.ticket, expiresAtMs: grant.expiresAtMs },
    rights: { expiresAtMs: grant.expiresAtMs, tickets: grant.rights },
  };
}

export function createClaimRightsTicketsFunction(db: Firestore) {
  return onCall(
    withAppCheck({ secrets: [SAFETY_IDENTITY_HMAC_KEY], maxInstances: 3 }),
    (request) => claimRightsTicketsWithMailToken(db, asRecord(request.data).token)
  );
}
