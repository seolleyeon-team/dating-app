/**
 * Block carry-over (09 §2.1): `safetyBlockCarryovers/{identityId}/edges/*`.
 *
 * `blocks/{A}/targets/{B}` + `blocks/{B}/targets/{A}` are written together
 * (reportAndBlockUser, contact blocks) and account deletion removes both
 * directions (P1-5). Without this module a blocked person only had to delete
 * the account and register again to be recommended to — and able to contact —
 * the person who blocked them.
 *
 * When an account with a safety identity is deleted, every block edge it is
 * part of is recorded under its identity BEFORE the block documents are
 * deleted. When the mailbox registers again the edges are re-created for the
 * new uid as ordinary block documents (no marker, no prior uid).
 *
 *   edge `u_<uid>`         the counterpart is a live account
 *   edge `i_<identityId>`  the counterpart has withdrawn too; each side holds
 *                          a mirror edge and whoever returns later re-creates
 *                          the block when both are live again
 *
 * Lifetime: an edge lives exactly as long as its identity. The owner has not
 * decided a separate period for carried-over blocks; tying it to the identity
 * (30 days for an ordinary withdrawal) is the minimum, reported as an open
 * review item — nothing is kept indefinitely on this module's own authority.
 *
 * Server-only. Nothing here is returned to, or readable by, any client. Never
 * log a uid or an identity id.
 */
import {
  FieldPath,
  Timestamp,
  type DocumentReference,
  type Firestore,
} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";

import {
  SAFETY_BLOCK_CARRYOVER_COLLECTION,
  SAFETY_BLOCK_CARRYOVER_EDGES,
  SAFETY_IDENTITY_COLLECTION,
  isSafetyIdentityDocId,
} from "./identity";
import { parseIdentityState, serializeIdentityState } from "./store";

const UID = /^[A-Za-z0-9_-]{1,120}$/;
const WRITE_BATCH = 200;
const PAGE = 200;

type Direction = { reason: string; source: string };

function directionOf(data: Record<string, unknown> | undefined): Direction | null {
  if (!data) return null;
  return {
    reason: typeof data.reason === "string" ? data.reason.slice(0, 60) : "carried_block",
    source: typeof data.source === "string" ? data.source.slice(0, 60) : "block",
  };
}

function edgesOf(db: Firestore, identityId: string) {
  return db
    .collection(SAFETY_BLOCK_CARRYOVER_COLLECTION)
    .doc(identityId)
    .collection(SAFETY_BLOCK_CARRYOVER_EDGES);
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function setHasCarryover(
  db: Firestore,
  identityRef: DocumentReference,
  change: (state: ReturnType<typeof parseIdentityState>) => boolean,
  nowMs: number
): Promise<void> {
  await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(identityRef);
    if (!snapshot.exists) return;
    const state = parseIdentityState((snapshot.data() ?? {}) as Record<string, unknown>, nowMs);
    if (!change(state)) return;
    transaction.set(identityRef, serializeIdentityState(state, nowMs));
  });
}

/**
 * Records the block edges of `uid` under its identity. Call it after the
 * deletion lock committed (the identity exists) and before any block document
 * is deleted. Idempotent: deterministic edge ids, plain sets.
 */
export async function captureBlockCarryover(
  db: Firestore,
  params: { uid: string; identityRef: DocumentReference; nowMs?: number }
): Promise<{ captured: number; converted: number }> {
  const { uid, identityRef } = params;
  const nowMs = params.nowMs ?? Date.now();
  const identityId = identityRef.id;
  const own = await db.collection("blocks").doc(uid).collection("targets").get();
  const targets = own.docs.filter((doc) => UID.test(doc.id) && doc.id !== uid);
  const edges = edgesOf(db, identityId);
  let captured = 0;
  for (const group of chunk(targets, 100)) {
    const reverse = await db.getAll(
      ...group.map((doc) =>
        db.collection("blocks").doc(doc.id).collection("targets").doc(uid)
      )
    );
    const batch = db.batch();
    group.forEach((doc, index) => {
      const data = (doc.data() ?? {}) as Record<string, unknown>;
      const ownDirection = directionOf(data) as Direction;
      batch.set(edges.doc(`u_${doc.id}`), {
        schemaVersion: 1,
        counterpartUid: doc.id,
        counterpartIdentityId: null,
        own: ownDirection,
        reverse:
          directionOf(reverse[index].data() as Record<string, unknown> | undefined) ??
          ownDirection,
        dataPartition: data.dataPartition === "play_review" ? "play_review" : "production",
        blockedAt: data.createdAt instanceof Timestamp ? data.createdAt : null,
        capturedAt: Timestamp.fromMillis(nowMs),
      });
      captured += 1;
    });
    await batch.commit();
  }

  // Edges of accounts that withdrew EARLIER and name this uid as their live
  // counterpart: both sides are withdrawn now, so each holds a mirror edge
  // keyed by the other's identity.
  let converted = 0;
  const pointing = await db
    .collectionGroup(SAFETY_BLOCK_CARRYOVER_EDGES)
    .where("counterpartUid", "==", uid)
    .limit(500)
    .get();
  for (const group of chunk(pointing.docs, WRITE_BATCH)) {
    const batch = db.batch();
    for (const doc of group) {
      const otherIdentityId = doc.ref.parent.parent?.id ?? "";
      if (!isSafetyIdentityDocId(otherIdentityId) || otherIdentityId === identityId) continue;
      const data = (doc.data() ?? {}) as Record<string, unknown>;
      const theirOwn = directionOf(data.own as Record<string, unknown> | undefined);
      const theirReverse = directionOf(data.reverse as Record<string, unknown> | undefined);
      batch.delete(doc.ref);
      batch.set(edgesOf(db, otherIdentityId).doc(`i_${identityId}`), {
        ...data,
        counterpartUid: null,
        counterpartIdentityId: identityId,
      });
      batch.set(edges.doc(`i_${otherIdentityId}`), {
        schemaVersion: 1,
        counterpartUid: null,
        counterpartIdentityId: otherIdentityId,
        own: theirReverse ?? theirOwn,
        reverse: theirOwn ?? theirReverse,
        dataPartition: data.dataPartition === "play_review" ? "play_review" : "production",
        blockedAt: data.blockedAt instanceof Timestamp ? data.blockedAt : null,
        capturedAt: Timestamp.fromMillis(nowMs),
      });
      converted += 1;
    }
    await batch.commit();
  }

  if (captured + converted > 0) {
    await setHasCarryover(
      db,
      identityRef,
      (state) => {
        if (state.hasBlockCarryover) return false;
        state.hasBlockCarryover = true;
        return true;
      },
      nowMs
    );
  }
  logger.info("account deletion: block carry-over captured", { captured, converted });
  return { captured, converted };
}

function blockDocument(params: {
  fromUid: string;
  toUid: string;
  direction: Direction;
  partition: string;
  blockedAt: Timestamp | null;
  nowMs: number;
}): Record<string, unknown> {
  // The shape of an ordinary block document: nothing marks it as carried
  // over and nothing names a prior uid.
  return {
    fromUserId: params.fromUid,
    toUserId: params.toUid,
    reason: params.direction.reason,
    source: params.direction.source,
    dataPartition: params.partition,
    reviewFixture: params.partition === "play_review",
    createdAt: params.blockedAt ?? Timestamp.fromMillis(params.nowMs),
  };
}

export type BlockCarryoverApplyResult = {
  /** Block pairs re-created for the new uid. */
  applied: number;
  /** Edges removed because the counterpart no longer exists anywhere. */
  dropped: number;
  /** Edges that wait for a withdrawn counterpart to return. */
  waiting: number;
};

/**
 * Re-creates the carried-over blocks of an identity for the uid that
 * registered with its mailbox (`blockCarryoverPendingUid`). Run it after the
 * registration transaction committed; the daily retention run repeats it for
 * any identity whose marker is still set. Idempotent.
 */
export async function applyPendingBlockCarryover(
  db: Firestore,
  identityRef: DocumentReference,
  options: { nowMs?: number } = {}
): Promise<BlockCarryoverApplyResult> {
  const nowMs = options.nowMs ?? Date.now();
  const result: BlockCarryoverApplyResult = { applied: 0, dropped: 0, waiting: 0 };
  const identitySnapshot = await identityRef.get();
  if (!identitySnapshot.exists) return result;
  const identity = parseIdentityState(
    (identitySnapshot.data() ?? {}) as Record<string, unknown>,
    nowMs
  );
  const uid = identity.blockCarryoverPendingUid;
  if (!uid || identity.currentUid !== uid) {
    if (uid) {
      await setHasCarryover(
        db,
        identityRef,
        (state) => {
          if (state.blockCarryoverPendingUid !== uid || state.currentUid === uid) return false;
          state.blockCarryoverPendingUid = null;
          return true;
        },
        nowMs
      );
    }
    return result;
  }
  const edges = edgesOf(db, identityRef.id);
  let cursor: string | null = null;
  for (;;) {
    let query = edges.orderBy(FieldPath.documentId()).limit(PAGE);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    if (page.empty) break;
    cursor = page.docs[page.docs.length - 1].id;

    // Resolve the live uid of every counterpart of this page.
    const liveUidRefs: DocumentReference[] = [];
    const identityRefs: DocumentReference[] = [];
    for (const doc of page.docs) {
      const counterpartUid = doc.get("counterpartUid");
      const counterpartIdentityId = doc.get("counterpartIdentityId");
      if (typeof counterpartUid === "string" && UID.test(counterpartUid)) {
        liveUidRefs.push(db.collection("users").doc(counterpartUid));
      } else if (isSafetyIdentityDocId(counterpartIdentityId)) {
        identityRefs.push(db.collection(SAFETY_IDENTITY_COLLECTION).doc(counterpartIdentityId));
      }
    }
    const [userSnapshots, identitySnapshots] = await Promise.all([
      liveUidRefs.length > 0 ? db.getAll(...liveUidRefs) : Promise.resolve([]),
      identityRefs.length > 0 ? db.getAll(...identityRefs) : Promise.resolve([]),
    ]);
    const liveUsers = new Set(
      userSnapshots.filter((snapshot) => snapshot.exists).map((snapshot) => snapshot.id)
    );
    const identityCurrentUid = new Map<string, string | null>();
    for (const snapshot of identitySnapshots) {
      if (!snapshot.exists) continue;
      const current = snapshot.get("currentUid");
      identityCurrentUid.set(
        snapshot.id,
        typeof current === "string" && UID.test(current) ? current : null
      );
    }

    for (const group of chunk(page.docs, 100)) {
      const batch = db.batch();
      for (const doc of group) {
        const data = (doc.data() ?? {}) as Record<string, unknown>;
        const counterpartUid = data.counterpartUid;
        const counterpartIdentityId = data.counterpartIdentityId;
        let target: string | null = null;
        let mirror: DocumentReference | null = null;
        if (typeof counterpartUid === "string" && UID.test(counterpartUid)) {
          if (!liveUsers.has(counterpartUid)) {
            // Gone without an identity: nobody is left to protect.
            batch.delete(doc.ref);
            result.dropped += 1;
            continue;
          }
          target = counterpartUid;
        } else if (isSafetyIdentityDocId(counterpartIdentityId)) {
          if (!identityCurrentUid.has(counterpartIdentityId)) {
            batch.delete(doc.ref);
            result.dropped += 1;
            continue;
          }
          target = identityCurrentUid.get(counterpartIdentityId) ?? null;
          if (!target) {
            result.waiting += 1;
            continue;
          }
          mirror = edgesOf(db, counterpartIdentityId).doc(`i_${identityRef.id}`);
        } else {
          batch.delete(doc.ref);
          result.dropped += 1;
          continue;
        }
        if (target === uid) {
          batch.delete(doc.ref);
          result.dropped += 1;
          continue;
        }
        const own = directionOf(data.own as Record<string, unknown> | undefined) ?? {
          reason: "carried_block",
          source: "block",
        };
        const reverse =
          directionOf(data.reverse as Record<string, unknown> | undefined) ?? own;
        const partition = data.dataPartition === "play_review" ? "play_review" : "production";
        const blockedAt = data.blockedAt instanceof Timestamp ? data.blockedAt : null;
        batch.set(
          db.collection("blocks").doc(uid).collection("targets").doc(target),
          blockDocument({ fromUid: uid, toUid: target, direction: own, partition, blockedAt, nowMs })
        );
        batch.set(
          db.collection("blocks").doc(target).collection("targets").doc(uid),
          blockDocument({ fromUid: target, toUid: uid, direction: reverse, partition, blockedAt, nowMs })
        );
        // The pair is a live block again; a later deletion captures it anew.
        batch.delete(doc.ref);
        if (mirror) batch.delete(mirror);
        result.applied += 1;
      }
      await batch.commit();
    }
    if (page.size < PAGE) break;
  }
  await setHasCarryover(
    db,
    identityRef,
    (state) => {
      if (state.blockCarryoverPendingUid !== uid) return false;
      state.blockCarryoverPendingUid = null;
      state.hasBlockCarryover = result.waiting > 0;
      return true;
    },
    nowMs
  );
  logger.info("re-registration: block carry-over applied", { ...result });
  return result;
}

/**
 * Removes every carry-over edge of an identity whose retention ended, and the
 * mirror edges other identities hold for it. Bounded per call; returns
 * whether anything is left.
 */
export async function purgeBlockCarryover(
  db: Firestore,
  identityId: string,
  options: { maxEdges?: number } = {}
): Promise<{ deleted: number; complete: boolean }> {
  const maxEdges = Math.max(1, options.maxEdges ?? 2000);
  const edges = edgesOf(db, identityId);
  let deleted = 0;
  while (deleted < maxEdges) {
    const page = await edges.limit(Math.min(PAGE, maxEdges - deleted)).get();
    if (page.empty) return { deleted, complete: true };
    const batch = db.batch();
    for (const doc of page.docs) {
      batch.delete(doc.ref);
      const counterpartIdentityId = doc.get("counterpartIdentityId");
      if (isSafetyIdentityDocId(counterpartIdentityId)) {
        batch.delete(edgesOf(db, counterpartIdentityId).doc(`i_${identityId}`));
      }
    }
    await batch.commit();
    deleted += page.size;
  }
  const rest = await edges.limit(1).get();
  return { deleted, complete: rest.empty };
}
