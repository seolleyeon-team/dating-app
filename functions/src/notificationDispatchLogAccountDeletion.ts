/**
 * FND-SCHED2-3 — the deleted account's uid in `notificationDispatchLog`.
 *
 * The log is server-only, but nothing removed a uid from it: a record keeps
 * `userIds` (the recipients) for ever (no TTL is configured), and several key
 * shapes embed uids in the document id itself:
 *
 *   blind_meeting_push_<kind>_<meetingId>_<uid>-<uid>-...[_<suffix>]
 *   blind_meeting_party_push_<kind>_<partyId>_<uid>-...
 *   profile_like_<fromUid>_<toUid>
 *   chat_digest_<day>_<uid>, meeting_icebreaker_<session>_<uid>_<n>
 *
 * Called by the account-deletion executor with the uid it is deleting. For
 * every record that names the uid:
 *
 *  - the uid is removed from `userIds` / `relatedUserIds` (the id does not
 *    embed it): one field update, the record and its de-duplication stay
 *    exactly as they were;
 *  - the id embeds the uid: the record is MOVED to an id that does not —
 *    same type / timestamps / remaining recipients, plus `redactedAt`:
 *      - recipients remain  -> `redactedDispatchLogId(oldId)` (a digest of
 *        the old key). sendPushOnce looks that id up together with the key,
 *        so a re-run for the people who stay is still suppressed exactly
 *        once;
 *      - nobody remains     -> a random id. The only possible recipient of
 *        that key is the deleted account, so there is nothing left to
 *        de-duplicate, and no digest of a uid-bearing string is kept (for a
 *        legacy Bamboo key `…_<postId>_<commentId>_<authorUid>` such a digest
 *        would let whoever still knows the uid test authorship: P0-3).
 *
 * Nothing is dropped: a moved record is the same record under another id. No
 * TTL is involved.
 *
 * How records are found (no composite index, no scan of the log):
 *   `userIds array-contains uid`, `relatedUserIds array-contains uid`
 *   (automatic single-field indexes) and the document-id range
 *   `profile_like_<uid>_…` (the liker is not a recipient and that key
 *   predates `relatedUserIds`).
 * Not reached: a uid that appears only inside the de-dup suffix of a record
 * written before `relatedUserIds` existed (see the report: FND-BLINDX).
 *
 * Idempotent and resumable: a handled record no longer matches the query
 * that found it. The run is budgeted; `complete: false` means "call again".
 */
import { randomBytes } from "node:crypto";

import {
  FieldPath,
  FieldValue,
  type DocumentReference,
  type Firestore,
  type Query,
  type QueryDocumentSnapshot,
} from "firebase-admin/firestore";

import {
  NOTIFICATION_DISPATCH_LOG_COLLECTION,
  redactedDispatchLogId,
} from "./shared/notify";

const SAFE_UID = /^[A-Za-z0-9_-]{1,128}$/;
const PAGE_SIZE = 300;
const DEFAULT_BUDGET_MS = 60_000;

export type DispatchLogNeutralisationResult = {
  /** Records the uid was removed from in place. */
  recipientRemoved: number;
  /** Records moved to an id that does not embed the uid. */
  moved: number;
  /** False when the time budget ended first: run it again. */
  complete: boolean;
};

export class DispatchLogNeutralisationIncompleteError extends Error {
  constructor() {
    // Retryable by contract: the executor's request is applied again and the
    // run continues where this one stopped.
    super("notification_dispatch_log_neutralisation_incomplete");
    this.name = "DispatchLogNeutralisationIncompleteError";
  }
}

function withoutUid(value: unknown, uid: string): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item !== uid)
    : [];
}

/** Moves one record whose id embeds `uid`. Returns false when it is gone already. */
async function moveRecord(
  firestore: Firestore,
  ref: DocumentReference,
  uid: string
): Promise<boolean> {
  const log = firestore.collection(NOTIFICATION_DISPATCH_LOG_COLLECTION);
  return firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return false;
    const data = snap.data() ?? {};
    const recipients = withoutUid(data.userIds, uid);
    const related = withoutUid(data.relatedUserIds, uid);
    const targetId =
      recipients.length > 0
        ? redactedDispatchLogId(ref.id)
        : `rd_${randomBytes(24).toString("hex")}`;
    const record: Record<string, unknown> = {
      ...data,
      key: targetId,
      userIds: recipients,
      redactedAt: FieldValue.serverTimestamp(),
    };
    if (related.length > 0) record.relatedUserIds = related;
    else delete record.relatedUserIds;
    // set (not create): the digest id is deterministic, so a move that
    // committed but whose caller retried finds the same target.
    tx.set(log.doc(targetId), record);
    tx.delete(ref);
    return true;
  });
}

export async function neutraliseNotificationDispatchLogForDeletedUser(
  firestore: Firestore,
  uid: string,
  options: { budgetMs?: number; pageSize?: number; now?: () => number } = {}
): Promise<DispatchLogNeutralisationResult> {
  const result: DispatchLogNeutralisationResult = {
    recipientRemoved: 0,
    moved: 0,
    complete: true,
  };
  if (!SAFE_UID.test(uid)) return result;
  const now = options.now ?? Date.now;
  const deadline = now() + (options.budgetMs ?? DEFAULT_BUDGET_MS);
  const pageSize = Math.max(1, Math.floor(options.pageSize ?? PAGE_SIZE));
  const log = firestore.collection(NOTIFICATION_DISPATCH_LOG_COLLECTION);
  const likePrefix = `profile_like_${uid}_`;

  const handle = async (
    docs: QueryDocumentSnapshot[]
  ): Promise<number> => {
    const inPlace = docs.filter((doc) => !doc.id.includes(uid));
    const toMove = docs.filter((doc) => doc.id.includes(uid));
    for (let i = 0; i < inPlace.length; i += 400) {
      const chunk = inPlace.slice(i, i + 400);
      const batch = firestore.batch();
      for (const doc of chunk) {
        batch.update(doc.ref, {
          userIds: FieldValue.arrayRemove(uid),
          relatedUserIds: FieldValue.arrayRemove(uid),
        });
      }
      await batch.commit();
      result.recipientRemoved += chunk.length;
    }
    for (const doc of toMove) {
      if (await moveRecord(firestore, doc.ref, uid)) result.moved += 1;
    }
    return docs.length;
  };

  // 1 + 2: records that name the uid in a field. Every handled record leaves
  // the result set (the uid is removed from both fields, or the document
  // moves to an id that no longer carries it), so the same first page is
  // asked for until it comes back empty.
  for (const field of ["userIds", "relatedUserIds"] as const) {
    for (;;) {
      if (now() >= deadline) {
        result.complete = false;
        return result;
      }
      const snap = await log.where(field, "array-contains", uid).limit(pageSize).get();
      if (snap.empty) break;
      await handle(snap.docs);
    }
  }

  // 3: `profile_like_<liker>_<recipient>` written for a like BY this account.
  // A document-id range matches by prefix and a uid may itself contain "_",
  // so a record is accepted only when its id is exactly this account's key
  // for the recipient it stores; anything else in the range belongs to
  // another liker and is not touched. Paged by id: skipped records stay.
  let cursor: string | null = null;
  for (;;) {
    if (now() >= deadline) {
      result.complete = false;
      return result;
    }
    let query: Query = log
      .orderBy(FieldPath.documentId())
      .startAt(likePrefix)
      .endAt(`${likePrefix}\uf8ff`)
      .limit(pageSize);
    if (cursor != null) query = query.startAfter(cursor);
    const snap = await query.get();
    if (snap.empty) break;
    await handle(
      snap.docs.filter((doc) => {
        const recipients = withoutUid(doc.data().userIds, "");
        return recipients.length === 1 && doc.id === `${likePrefix}${recipients[0]}`;
      })
    );
    cursor = snap.docs[snap.docs.length - 1].id;
    if (snap.docs.length < pageSize) break;
  }
  return result;
}

/**
 * The executor-facing form: throws while records are left, so the deletion
 * request is retried instead of completing with the uid still in the log.
 */
export async function neutraliseNotificationDispatchLogOrThrow(
  firestore: Firestore,
  uid: string
): Promise<DispatchLogNeutralisationResult> {
  const result = await neutraliseNotificationDispatchLogForDeletedUser(firestore, uid);
  if (!result.complete) throw new DispatchLogNeutralisationIncompleteError();
  return result;
}
