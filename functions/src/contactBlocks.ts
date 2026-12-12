/**
 * AUD-05 — device-contact blocking that is not a membership / uid oracle.
 *
 * The client uploads SHA-256 hashes of the phone numbers in the device's
 * contact list. The server matches them against the verified-phone index
 * (KG Inicis identity verification) and writes a block in both directions.
 *
 * What the caller must never learn from this feature:
 *   - whether a phone number belongs to a registered account,
 *   - which uid a phone number belongs to.
 * What the other party must never learn: who holds their number.
 *
 * Therefore:
 *   - the response depends on the INPUT only (accepted / invalid counts);
 *   - nothing that names a matched uid is written to a document the caller can
 *     read: the per-hash document carries no match fields, and the block edges
 *     carry `source: "contacts"`, which Rules hide from clients;
 *   - the response is not sent before a floor that depends on the input size
 *     only, so the extra work of a match is not visible as latency;
 *   - input size, calls per day, hashes per day and stored hashes per account
 *     are bounded;
 *   - the pair is removed server-side from the daily recommendation documents
 *     that are already materialised, because the client can no longer filter
 *     them by reading its own block edges.
 *
 * A SHA-256 of a phone number is NOT protection: the number space is small
 * enough to enumerate. The value the client sends is therefore never stored:
 * every document id and field below is the keyed id of phoneHashKeyring.ts
 * (FND-AUTHX-4), and is still treated as personal data (server-only index,
 * deleted with the account).
 *
 * Never log a uid, a hash or a per-call match count together with a uid.
 */
import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";

import { buildDeterministicMatchId, buildDirectRoomId } from "./matchIdentity";
import {
  PhoneHashConfigError,
  phoneHashUnavailableError,
  readPhoneHashKeyring,
  storedPhoneHashId,
  storedPhoneHashIdCandidates,
  type PhoneHashKeyring,
} from "./phoneHashKeyring";
import { runWithConcurrency } from "./shared/boundedConcurrency";
import { kstDateKeyCompact } from "./shared/kstDate";

export const VERIFIED_PHONE_HASH_INDEX_COLLECTION = "verifiedPhoneHashIndex";
export const CONTACT_BLOCKED_HASH_INDEX_COLLECTION = "contactBlockedHashIndex";
export const CONTACT_BLOCKED_HASHES_SUBCOLLECTION = "contactBlockedHashes";

/** Entries accepted in one call. A longer array is refused as a whole. */
export const CONTACT_SYNC_MAX_HASHES_PER_CALL = 1000;
/** Calls per account and KST day. */
export const CONTACT_SYNC_MAX_CALLS_PER_DAY = 10;
/** Accepted hashes per account and KST day (re-submitted ones count too). */
export const CONTACT_SYNC_MAX_HASHES_PER_DAY = 10000;
/**
 * Stored hashes per account. Checked before a call; a call that starts below
 * the cap adds at most CONTACT_SYNC_MAX_HASHES_PER_CALL.
 */
export const CONTACT_SYNC_MAX_STORED_HASHES = 10000;

/**
 * The quota document lives inside the caller's own hash subcollection so that
 * account deletion (avatarCleanup lists that subcollection) removes it with
 * everything else. It holds the caller's own usage only.
 */
export const CONTACT_SYNC_QUOTA_DOC_ID = "_syncQuota";

/** `source` of a block edge created from a contact match. Rules key on it. */
export const CONTACT_BLOCK_SOURCE = "contacts";
export const CONTACT_BLOCK_REASON = "contact_block";

const HASH_PATTERN = /^[a-f0-9]{64}$/;
const WRITE_BATCH = 200;
const LOOKUP_CONCURRENCY = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

export type ParsedContactHashes = {
  /** Valid, de-duplicated hashes in submission order. */
  hashes: string[];
  invalidCount: number;
};

/**
 * Validates the request payload. Oversized input is refused as a whole so a
 * caller cannot make the server do unbounded work with one request.
 */
export function parseContactHashes(raw: unknown): ParsedContactHashes {
  if (!Array.isArray(raw)) {
    throw new HttpsError("invalid-argument", "contactHashes 배열이 필요합니다.");
  }
  if (raw.length > CONTACT_SYNC_MAX_HASHES_PER_CALL) {
    throw new HttpsError(
      "invalid-argument",
      "한 번에 보낼 수 있는 연락처 수를 넘었어요.",
      { detail: "contact_sync_too_large" }
    );
  }
  const seen = new Set<string>();
  let invalidCount = 0;
  for (const value of raw) {
    if (typeof value !== "string" || !HASH_PATTERN.test(value)) {
      invalidCount += 1;
      continue;
    }
    seen.add(value);
  }
  return { hashes: [...seen], invalidCount };
}

/**
 * Same eligibility as every other feature of the dating surface
 * (resolveAuthedAppUser): a student-verified account. The account-state gate
 * (suspended / banned / withdrawn / inactive) runs before this.
 */
export function assertContactBlockEligible(
  userData: Record<string, unknown>
): void {
  const studentEmail =
    typeof userData.studentEmail === "string"
      ? userData.studentEmail.trim().toLowerCase()
      : "";
  if (
    userData.isStudentVerified !== true ||
    !studentEmail.endsWith("@yonsei.ac.kr")
  ) {
    throw new HttpsError(
      "failed-precondition",
      "학생 인증이 완료된 계정으로 다시 로그인해주세요."
    );
  }
}

/**
 * The earliest moment the response may be sent, as a function of the input
 * size only. A match costs a few extra reads and writes; without the floor a
 * single-number call would answer measurably later for a registered number.
 */
export function contactSyncResponseFloorMs(acceptedHashCount: number): number {
  return 1500 + 3 * Math.max(0, Math.floor(acceptedHashCount));
}

export type ContactSyncQuotaState = {
  dayKey: string;
  callsToday: number;
  hashesToday: number;
};

export type ContactSyncQuotaDecision =
  | { allowed: true; next: ContactSyncQuotaState }
  | { allowed: false; reason: "calls_per_day" | "hashes_per_day" };

export function readContactSyncQuotaState(
  data: Record<string, unknown> | undefined
): ContactSyncQuotaState {
  const count = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value > 0
      ? Math.floor(value)
      : 0;
  return {
    dayKey: typeof data?.dayKey === "string" ? data.dayKey : "",
    callsToday: count(data?.callsToday),
    hashesToday: count(data?.hashesToday),
  };
}

export function decideContactSyncQuota(
  state: ContactSyncQuotaState,
  request: { dayKey: string; hashCount: number }
): ContactSyncQuotaDecision {
  const sameDay = state.dayKey === request.dayKey;
  const calls = (sameDay ? state.callsToday : 0) + 1;
  const hashes = (sameDay ? state.hashesToday : 0) + request.hashCount;
  if (calls > CONTACT_SYNC_MAX_CALLS_PER_DAY) {
    return { allowed: false, reason: "calls_per_day" };
  }
  if (hashes > CONTACT_SYNC_MAX_HASHES_PER_DAY) {
    return { allowed: false, reason: "hashes_per_day" };
  }
  return {
    allowed: true,
    next: { dayKey: request.dayKey, callsToday: calls, hashesToday: hashes },
  };
}

function quotaExceeded(): HttpsError {
  // One message for every limit: which limit was hit depends on the caller's
  // own usage only, but there is no reason to describe the limits either.
  return new HttpsError(
    "resource-exhausted",
    "오늘은 연락처를 더 동기화할 수 없어요. 내일 다시 시도해 주세요.",
    { detail: "contact_sync_quota" }
  );
}

function hashesOf(db: Firestore, uid: string) {
  return db
    .collection("users")
    .doc(uid)
    .collection(CONTACT_BLOCKED_HASHES_SUBCOLLECTION);
}

/**
 * Counts the call against the caller's daily quota and refuses it when the
 * account already stores the maximum number of hashes. Every refusal depends
 * on the caller's own history only. One document, one transaction, no query
 * inside it.
 */
export async function reserveContactSyncQuota(
  db: Firestore,
  uid: string,
  hashCount: number,
  now: Date = new Date()
): Promise<void> {
  const quotaRef = hashesOf(db, uid).doc(CONTACT_SYNC_QUOTA_DOC_ID);
  const dayKey = kstDateKeyCompact(now);
  await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(quotaRef);
    const decision = decideContactSyncQuota(
      readContactSyncQuotaState(
        snapshot.data() as Record<string, unknown> | undefined
      ),
      { dayKey, hashCount }
    );
    if (!decision.allowed) throw quotaExceeded();
    transaction.set(quotaRef, {
      kind: "sync_quota",
      ...decision.next,
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
  if (hashCount === 0) return;
  // The quota document itself is one of the counted documents.
  const stored = (await hashesOf(db, uid).count().get()).data().count - 1;
  if (stored >= CONTACT_SYNC_MAX_STORED_HASHES) throw quotaExceeded();
}

/**
 * Stores the caller's hashes: `users/{uid}/contactBlockedHashes/{hash}` (the
 * owner's list, used by account deletion) and
 * `contactBlockedHashIndex/{hash}/owners/{uid}` (reverse index for accounts
 * that verify a phone later). Neither document carries a match result.
 */
export async function storeContactHashes(
  db: Firestore,
  uid: string,
  /** Keyed ids (storedPhoneHashId), never the hashes the client sent. */
  hashes: readonly string[]
): Promise<void> {
  const now = FieldValue.serverTimestamp();
  for (let start = 0; start < hashes.length; start += WRITE_BATCH) {
    const batch = db.batch();
    for (const phoneHash of hashes.slice(start, start + WRITE_BATCH)) {
      batch.set(
        hashesOf(db, uid).doc(phoneHash),
        {
          phoneHash,
          source: "device_contacts",
          updatedAt: now,
          lastSeenInSyncAt: now,
        },
        { merge: true }
      );
      batch.set(
        db
          .collection(CONTACT_BLOCKED_HASH_INDEX_COLLECTION)
          .doc(phoneHash)
          .collection("owners")
          .doc(uid),
        { ownerUserId: uid, updatedAt: now },
        { merge: true }
      );
    }
    await batch.commit();
  }
}

function blockRef(db: Firestore, owner: string, target: string) {
  return db.collection("blocks").doc(owner).collection("targets").doc(target);
}

/**
 * Creates the missing direction(s) of a contact block. Both directions carry
 * the same neutral fields, so neither side's document says who holds whose
 * number, and an existing edge (a report block, a carried-over block) is never
 * overwritten. Returns whether anything was written.
 *
 * FND-AUTHX-6: the feature is "acquaintances are not recommended to each
 * other", and its screen promises that an existing match or chat stays as it
 * is. A block edge refuses new messages in a one-to-one room, so a pair that
 * already has a match or a direct room gets NO edge: there is nothing left to
 * keep out of the recommendations of two people who already matched. The two
 * documents have deterministic ids, so they are read by reference in the same
 * `getAll` (never a query inside a transaction). A block the user chose
 * (reportAndBlockUser) is not affected: it is written by its own callable.
 */
export async function ensureMutualContactBlock(
  db: Firestore,
  uidA: string,
  uidB: string
): Promise<boolean> {
  if (!uidA || !uidB || uidA === uidB) return false;
  const refAB = blockRef(db, uidA, uidB);
  const refBA = blockRef(db, uidB, uidA);
  const roomRef = db.collection("chat_rooms").doc(buildDirectRoomId(uidA, uidB));
  const matchRef = db
    .collection("matches")
    .doc(buildDeterministicMatchId(uidA, uidB));
  return db.runTransaction(async (transaction) => {
    const [snapAB, snapBA, room, match] = await transaction.getAll(
      refAB,
      refBA,
      roomRef,
      matchRef
    );
    if (snapAB.exists && snapBA.exists) return false;
    // An edge that exists in one direction is a block in force already
    // (every check is mutual); completing it changes nothing for the pair.
    if (!snapAB.exists && !snapBA.exists && (room.exists || match.exists)) {
      return false;
    }
    const createdAt = FieldValue.serverTimestamp();
    const edge = (from: string, to: string) => ({
      fromUserId: from,
      toUserId: to,
      reason: CONTACT_BLOCK_REASON,
      source: CONTACT_BLOCK_SOURCE,
      createdAt,
    });
    if (!snapAB.exists) transaction.set(refAB, edge(uidA, uidB));
    if (!snapBA.exists) transaction.set(refBA, edge(uidB, uidA));
    return true;
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Removes each side from the other's already-materialised daily
 * recommendation documents (today and yesterday, KST — the two the client
 * reads). The daily batch applies `blocks` when it writes the next day's
 * documents; this covers the time until then, because the client cannot read
 * a contact-sourced edge and so cannot filter the pair itself.
 *
 * Best effort: a document rewritten concurrently by the batch is left alone
 * (the batch has applied the block already). Returns the documents changed.
 */
export async function removePairFromDailyRecommendations(
  db: Firestore,
  uidA: string,
  uidB: string,
  now: Date = new Date()
): Promise<number> {
  const dateKeys = [
    kstDateKeyCompact(now),
    kstDateKeyCompact(new Date(now.getTime() - DAY_MS)),
  ];
  let changed = 0;
  for (const [owner, other] of [
    [uidA, uidB],
    [uidB, uidA],
  ]) {
    for (const dateKey of dateKeys) {
      const sources = await db
        .collection("modelRecs")
        .doc(owner)
        .collection("daily")
        .doc(dateKey)
        .collection("sources")
        .get();
      for (const doc of sources.docs) {
        const items = doc.get("items");
        if (!Array.isArray(items)) continue;
        const kept = items.filter(
          (item) =>
            !(
              isRecord(item) &&
              typeof item.uid === "string" &&
              item.uid.trim() === other
            )
        );
        if (kept.length === items.length) continue;
        try {
          await doc.ref.update(
            { items: kept },
            { lastUpdateTime: doc.updateTime }
          );
          changed += 1;
        } catch {
          // Rewritten since it was read.
        }
      }
    }
  }
  return changed;
}

async function blockPair(
  db: Firestore,
  uidA: string,
  uidB: string,
  now: Date
): Promise<boolean> {
  const created = await ensureMutualContactBlock(db, uidA, uidB);
  if (created) await removePairFromDailyRecommendations(db, uidA, uidB, now);
  return created;
}

/**
 * Matches the caller's numbers against the verified-phone index and blocks
 * every matched account in both directions. `hashes` are keyed ids: every
 * candidate id of every submitted number (one per key version). The result is
 * for an aggregate log line only; it must never reach the response.
 */
export async function matchAndBlockContactHashes(
  db: Firestore,
  uid: string,
  hashes: readonly string[],
  now: Date = new Date()
): Promise<{ newPairs: number }> {
  const matched = new Set<string>();
  await runWithConcurrency(hashes, LOOKUP_CONCURRENCY, async (phoneHash) => {
    const owners = await db
      .collection(VERIFIED_PHONE_HASH_INDEX_COLLECTION)
      .doc(phoneHash)
      .collection("owners")
      .limit(20)
      .get();
    for (const owner of owners.docs) {
      if (owner.id !== uid) matched.add(owner.id);
    }
  });
  let newPairs = 0;
  for (const matchedUid of matched) {
    if (await blockPair(db, uid, matchedUid, now)) newPairs += 1;
  }
  return { newPairs };
}

/**
 * The other direction of the same match: an account has just verified a phone
 * number, and accounts that uploaded that number earlier must be blocked with
 * it. Nothing is written to the uploader's per-hash document.
 */
export async function blockContactOwnersOfVerifiedPhone(
  db: Firestore,
  verifiedUid: string,
  /** Every keyed id of the verified number (storedPhoneHashIdCandidates). */
  phoneHashIds: readonly string[],
  now: Date = new Date()
): Promise<{ ownerCount: number }> {
  const ownerUids = new Set<string>();
  for (const phoneHashId of new Set(phoneHashIds)) {
    const owners = await db
      .collection(CONTACT_BLOCKED_HASH_INDEX_COLLECTION)
      .doc(phoneHashId)
      .collection("owners")
      .get();
    for (const owner of owners.docs) ownerUids.add(owner.id);
  }
  ownerUids.delete(verifiedUid);
  for (const ownerUid of ownerUids) {
    await blockPair(db, ownerUid, verifiedUid, now);
  }
  return { ownerCount: ownerUids.size };
}

export type ContactBlockSyncResponse = {
  /** Valid, de-duplicated hashes of this request. Input-derived. */
  acceptedHashCount: number;
  /** Entries of this request that were not a 64-hex hash. Input-derived. */
  invalidHashCount: number;
};

export type ContactBlockSyncDeps = {
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Test seam; the runtime reads PHONE_HASH_HMAC_KEY. */
  phoneHashKeyring?: PhoneHashKeyring;
  /** Aggregate, identifier-free operational log. */
  onCompleted?: (summary: {
    acceptedHashCount: number;
    invalidHashCount: number;
    newPairs: number;
  }) => void;
};

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The whole callable after authentication and the account gates. The caller
 * has been resolved to an active, eligible account.
 */
export async function runContactBlockSync(
  db: Firestore,
  params: { uid: string; rawHashes: unknown },
  deps: ContactBlockSyncDeps = {}
): Promise<ContactBlockSyncResponse> {
  const now = (deps.now ?? (() => new Date()))();
  const sleep = deps.sleep ?? defaultSleep;
  const { hashes, invalidCount } = parseContactHashes(params.rawHashes);
  const response: ContactBlockSyncResponse = {
    acceptedHashCount: hashes.length,
    invalidHashCount: invalidCount,
  };
  // FND-AUTHX-4: without the key nothing may be stored (an unkeyed hash is
  // the phone number). The refusal does not depend on the numbers sent.
  let keyring: PhoneHashKeyring;
  try {
    keyring = deps.phoneHashKeyring ?? readPhoneHashKeyring();
  } catch (error) {
    if (error instanceof PhoneHashConfigError) throw phoneHashUnavailableError();
    throw error;
  }
  await reserveContactSyncQuota(db, params.uid, hashes.length, now);
  if (hashes.length === 0) return response;
  const storedIds = hashes.map((hash) => storedPhoneHashId(keyring, hash));
  const lookupIds = [
    ...new Set(hashes.flatMap((hash) => storedPhoneHashIdCandidates(keyring, hash))),
  ];

  const floor = sleep(contactSyncResponseFloorMs(hashes.length));
  let newPairs = 0;
  try {
    await storeContactHashes(db, params.uid, storedIds);
    ({ newPairs } = await matchAndBlockContactHashes(
      db,
      params.uid,
      lookupIds,
      now
    ));
  } finally {
    // An error must not answer earlier or later than a success would.
    await floor;
  }
  deps.onCompleted?.({
    acceptedHashCount: hashes.length,
    invalidHashCount: invalidCount,
    newPairs,
  });
  return response;
}
