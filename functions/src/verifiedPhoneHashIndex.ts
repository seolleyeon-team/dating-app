/**
 * FND-AUTHX-4/5 — the verified-phone index and its repair.
 *
 * `verifiedPhoneHashIndex/{id}/owners/{uid}` is derived from the phone number
 * of a completed adult verification (`userPrivateVerifications/{uid}`); `id`
 * is the keyed id of phoneHashKeyring.ts and is also kept on the verification
 * record as `phoneHash`, which is how account deletion finds the entry.
 *
 * Why production had no entry although verifications existed (2026-12-12,
 * read-only counts): every verification was recorded by a revision that was
 * deployed before the index was written at all, the next revision went live
 * after the last verification, and the repair below had never run. The index
 * is only written at verification time, so nothing created it afterwards.
 *
 * `repairVerifiedPhoneHashIndex` is that repair and the clean-up of everything
 * a phone hash may have left behind. Dry run unless `apply`; idempotent; the
 * report is counts only. Never log or return a uid, an id, a hash or a number.
 *
 * A contact an account uploaded before the key existed is stored under the
 * plain SHA-256 the device sent. That value is exactly the input of the keyed
 * id, so the upload is RE-KEYED (keyed document + reverse-index entry written,
 * unkeyed ones deleted), not thrown away: the account was told its contacts
 * are kept out of its recommendations, and because the verified index was
 * empty none of those uploads has ever been matched. After the re-keying they
 * are matched against the repaired index like a fresh upload. Nothing new is
 * kept: the same upload of the same account, under an id that no longer is
 * the phone number.
 */
import { createHash } from "node:crypto";

import { FieldPath, FieldValue, type Firestore } from "firebase-admin/firestore";

import {
  CONTACT_BLOCKED_HASH_INDEX_COLLECTION,
  CONTACT_BLOCKED_HASHES_SUBCOLLECTION,
  CONTACT_SYNC_QUOTA_DOC_ID,
  VERIFIED_PHONE_HASH_INDEX_COLLECTION,
  blockContactOwnersOfVerifiedPhone,
  matchAndBlockContactHashes,
} from "./contactBlocks";
import {
  isClientPhoneHash,
  isStoredPhoneHashId,
  storedPhoneHashId,
  storedPhoneHashIdCandidates,
  type PhoneHashKeyring,
} from "./phoneHashKeyring";

export const ADULT_VERIFICATION_COLLECTION = "userPrivateVerifications";
const LEGACY_KAKAO_PHONE_HASH_INDEX = "phoneHashIndex";
const LEGACY_KAKAO_PRIVATE_COLLECTION = "userPrivate";
const PAGE = 200;
const WRITE_BATCH = 200;

export function normalizeKoreanPhone(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const hasPlus = trimmed.startsWith("+");
  const digits = trimmed.replace(/[^\d]/g, "");
  if (digits.length < 7) return null;

  if ((hasPlus || !digits.startsWith("0")) && digits.startsWith("82")) {
    const local = digits.substring(2);
    if (local.startsWith("10") && local.length >= 9 && local.length <= 11) {
      return `+82${local}`;
    }
    if (local.startsWith("0") && local.length >= 10 && local.length <= 12) {
      return `+82${local.substring(1)}`;
    }
    return null;
  }
  if (digits.startsWith("0")) {
    if (digits.length >= 10 && digits.length <= 11) {
      return `+82${digits.substring(1)}`;
    }
    return null;
  }
  return null;
}

/**
 * The hash the CLIENT computes on the device for a contact's number. The
 * server computes the same value for a verified number only to derive the
 * keyed id from it; this value itself is never stored.
 */
export function hashPhoneNumber(normalized: string): string {
  return createHash("sha256").update(normalized).digest("hex");
}

export function verifiedPhoneHashIndexOwnerRef(
  db: Firestore,
  phoneHashId: string,
  uid: string
) {
  return db
    .collection(VERIFIED_PHONE_HASH_INDEX_COLLECTION)
    .doc(phoneHashId)
    .collection("owners")
    .doc(uid);
}

/** The keyed id of an adult verification record, or null when it has none. */
export function expectedVerifiedPhoneHashId(
  keyring: PhoneHashKeyring,
  verification: Record<string, unknown> | undefined
): string | null {
  if (!verification || verification.verificationStatus !== "adult_verified") {
    return null;
  }
  const phoneNumber =
    typeof verification.phoneNumber === "string" ? verification.phoneNumber : "";
  const normalized = phoneNumber ? normalizeKoreanPhone(phoneNumber) : null;
  return normalized ? storedPhoneHashId(keyring, hashPhoneNumber(normalized)) : null;
}

export type VerifiedPhoneHashRepairReport = {
  applied: boolean;
  verificationRecords: number;
  adultVerifiedRecords: number;
  /** Adult records whose stored number cannot be normalised. */
  unusablePhoneRecords: number;
  /** Records whose `phoneHash` and index entry are already right. */
  indexedRecords: number;
  /** Records that need (or got) the keyed `phoneHash` and index entry. */
  recordsToIndex: number;
  /** `phoneHash` on a record that must not have one, or an old id. */
  staleRecordHashes: number;
  /** Index entries that no verification record backs (stale, duplicate, unkeyed). */
  staleVerifiedIndexOwners: number;
  /** Contact reverse-index entries without the uploader's own document, or unkeyed. */
  staleContactIndexOwners: number;
  /** Uploaded contact documents stored under an unkeyed (plain SHA-256) id. */
  unkeyedContactHashes: number;
  /** Of those, the ones re-keyed (the rest have a malformed id and are deleted). */
  rekeyedContactHashes: number;
  /** Legacy Kakao-derived index documents. */
  legacyKakaoIndexDocuments: number;
  /** Legacy Kakao-derived `userPrivate.phoneHash` fields. */
  legacyKakaoPrivateHashes: number;
  /** Uploaders matched with a newly indexed number (apply only). */
  contactOwnersReconciled: number;
};

type PendingWrite = (batch: FirebaseFirestore.WriteBatch) => void;

async function flush(db: Firestore, writes: PendingWrite[]): Promise<void> {
  for (let start = 0; start < writes.length; start += WRITE_BATCH) {
    const batch = db.batch();
    for (const write of writes.slice(start, start + WRITE_BATCH)) write(batch);
    await batch.commit();
  }
}

export async function repairVerifiedPhoneHashIndex(
  db: Firestore,
  keyring: PhoneHashKeyring,
  options: { apply: boolean; now?: Date } = { apply: false }
): Promise<VerifiedPhoneHashRepairReport> {
  const apply = options.apply === true;
  const now = options.now ?? new Date();
  const report: VerifiedPhoneHashRepairReport = {
    applied: apply,
    verificationRecords: 0,
    adultVerifiedRecords: 0,
    unusablePhoneRecords: 0,
    indexedRecords: 0,
    recordsToIndex: 0,
    staleRecordHashes: 0,
    staleVerifiedIndexOwners: 0,
    staleContactIndexOwners: 0,
    unkeyedContactHashes: 0,
    rekeyedContactHashes: 0,
    legacyKakaoIndexDocuments: 0,
    legacyKakaoPrivateHashes: 0,
    contactOwnersReconciled: 0,
  };
  const writes: PendingWrite[] = [];
  /** uid -> the id its index entry must have. */
  const expectedByUid = new Map<string, string>();
  const reconcile: Array<{ uid: string; candidates: string[] }> = [];
  /** uploader uid -> every candidate id of its re-keyed uploads. */
  const rekeyedByUploader = new Map<string, Set<string>>();

  // 1. Verification records: the source of truth of the index.
  let cursor: string | null = null;
  for (;;) {
    let query = db
      .collection(ADULT_VERIFICATION_COLLECTION)
      .orderBy(FieldPath.documentId())
      .limit(PAGE);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    if (page.empty) break;
    cursor = page.docs[page.docs.length - 1].id;
    const owners = await db.getAll(
      ...page.docs.map((doc) => {
        const expected = expectedVerifiedPhoneHashId(keyring, doc.data());
        // A placeholder id keeps the positions aligned for records without one.
        return verifiedPhoneHashIndexOwnerRef(db, expected ?? "k1_none", doc.id);
      })
    );
    page.docs.forEach((doc, index) => {
      report.verificationRecords += 1;
      const data = doc.data() as Record<string, unknown>;
      const adult = data.verificationStatus === "adult_verified";
      if (adult) report.adultVerifiedRecords += 1;
      const expected = expectedVerifiedPhoneHashId(keyring, data);
      const stored = typeof data.phoneHash === "string" ? data.phoneHash : "";
      if (!expected) {
        if (adult) report.unusablePhoneRecords += 1;
        if (stored) {
          report.staleRecordHashes += 1;
          writes.push((batch) => batch.update(doc.ref, { phoneHash: FieldValue.delete() }));
        }
        return;
      }
      expectedByUid.set(doc.id, expected);
      if (stored === expected && owners[index].exists) {
        report.indexedRecords += 1;
        return;
      }
      report.recordsToIndex += 1;
      if (stored && stored !== expected) report.staleRecordHashes += 1;
      writes.push((batch) => {
        batch.set(
          doc.ref,
          { phoneHash: expected, phoneHashUpdatedAt: FieldValue.serverTimestamp() },
          { merge: true }
        );
        batch.set(
          verifiedPhoneHashIndexOwnerRef(db, expected, doc.id),
          { userId: doc.id, updatedAt: FieldValue.serverTimestamp() },
          { merge: true }
        );
      });
      const normalized = normalizeKoreanPhone(String(data.phoneNumber));
      if (normalized) {
        reconcile.push({
          uid: doc.id,
          candidates: storedPhoneHashIdCandidates(keyring, hashPhoneNumber(normalized)),
        });
      }
    });
    if (page.size < PAGE) break;
  }

  // 2. Index entries no record backs: a deleted or re-verified account, a
  //    second owner, an entry under an unkeyed id.
  for (const parent of await db
    .collection(VERIFIED_PHONE_HASH_INDEX_COLLECTION)
    .listDocuments()) {
    const owners = await parent.collection("owners").get();
    for (const owner of owners.docs) {
      if (expectedByUid.get(owner.id) === parent.id) continue;
      report.staleVerifiedIndexOwners += 1;
      writes.push((batch) => batch.delete(owner.ref));
    }
  }

  // 3. The contact reverse index: every entry needs the uploader's own
  //    document under the same keyed id.
  for (const parent of await db
    .collection(CONTACT_BLOCKED_HASH_INDEX_COLLECTION)
    .listDocuments()) {
    const owners = await parent.collection("owners").get();
    if (owners.empty) continue;
    const own = isStoredPhoneHashId(parent.id)
      ? await db.getAll(
          ...owners.docs.map((owner) =>
            db
              .collection("users")
              .doc(owner.id)
              .collection(CONTACT_BLOCKED_HASHES_SUBCOLLECTION)
              .doc(parent.id)
          )
        )
      : [];
    owners.docs.forEach((owner, index) => {
      if (own[index]?.exists) return;
      report.staleContactIndexOwners += 1;
      writes.push((batch) => batch.delete(owner.ref));
    });
  }
  const uploaded = await db.collectionGroup(CONTACT_BLOCKED_HASHES_SUBCOLLECTION).get();
  for (const doc of uploaded.docs) {
    if (doc.id === CONTACT_SYNC_QUOTA_DOC_ID || isStoredPhoneHashId(doc.id)) continue;
    // Only documents of the form users/{uid}/contactBlockedHashes/{id}.
    if (doc.ref.parent.parent?.parent.id !== "users") continue;
    report.unkeyedContactHashes += 1;
    const uploaderUid = doc.ref.parent.parent.id;
    if (isClientPhoneHash(doc.id)) {
      report.rekeyedContactHashes += 1;
      const keyedId = storedPhoneHashId(keyring, doc.id);
      const lookupIds = rekeyedByUploader.get(uploaderUid) ?? new Set<string>();
      for (const id of storedPhoneHashIdCandidates(keyring, doc.id)) lookupIds.add(id);
      rekeyedByUploader.set(uploaderUid, lookupIds);
      const lastSeenInSyncAt = doc.get("lastSeenInSyncAt");
      // The shape storeContactHashes writes; nothing else of the old document
      // is carried over. One write per closure: the keyed documents first, so
      // an interrupted run never loses the upload.
      writes.push((batch) =>
        batch.set(
          doc.ref.parent.doc(keyedId),
          {
            phoneHash: keyedId,
            source: "device_contacts",
            updatedAt: FieldValue.serverTimestamp(),
            ...(lastSeenInSyncAt === undefined ? {} : { lastSeenInSyncAt }),
          },
          { merge: true }
        )
      );
      writes.push((batch) =>
        batch.set(
          db
            .collection(CONTACT_BLOCKED_HASH_INDEX_COLLECTION)
            .doc(keyedId)
            .collection("owners")
            .doc(uploaderUid),
          { ownerUserId: uploaderUid, updatedAt: FieldValue.serverTimestamp() },
          { merge: true }
        )
      );
    }
    writes.push((batch) => batch.delete(doc.ref));
  }

  // 4. Legacy Kakao-derived hashes (no writer since the Kakao phone scope was
  //    dropped).
  const legacyIndex = await db.collection(LEGACY_KAKAO_PHONE_HASH_INDEX).get();
  for (const doc of legacyIndex.docs) {
    report.legacyKakaoIndexDocuments += 1;
    writes.push((batch) => batch.delete(doc.ref));
  }
  const legacyPrivate = await db
    .collection(LEGACY_KAKAO_PRIVATE_COLLECTION)
    .where("phoneHash", ">=", "")
    .get();
  for (const doc of legacyPrivate.docs) {
    report.legacyKakaoPrivateHashes += 1;
    writes.push((batch) => batch.update(doc.ref, { phoneHash: FieldValue.delete() }));
  }

  if (!apply) return report;
  await flush(db, writes);
  // The other half of a match: accounts that uploaded the number earlier.
  for (const entry of reconcile) {
    const { ownerCount } = await blockContactOwnersOfVerifiedPhone(
      db,
      entry.uid,
      entry.candidates,
      now
    );
    report.contactOwnersReconciled += ownerCount;
  }
  // Re-keyed uploads against the numbers that were indexed already.
  for (const [uploaderUid, lookupIds] of rekeyedByUploader) {
    await matchAndBlockContactHashes(db, uploaderUid, [...lookupIds], now);
  }
  return report;
}
