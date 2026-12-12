/**
 * FND-AUTHX-7 / FND-AUTHX-9 — audit and repair of `studentEmailBindings`.
 *
 * The completion callable is the only writer of a binding and heals the
 * account that signs in. What it cannot reach is fixed here, once:
 *
 *   FND-AUTHX-7  leftover `pending` reservations of the removed legacy
 *                issuance (expired or not: nothing can confirm one any more),
 *                including the ones a since-deleted account left for a
 *                mailbox it never owned; and a confirmed binding whose account
 *                document no longer exists while nobody holds the mailbox (the
 *                completion refuses such a mailbox for ever).
 *   FND-AUTHX-9  accounts verified before bindings existed, which hold their
 *                mailbox only on `users/{uid}.studentEmail`: the binding is
 *                written for them, so ownership no longer depends on a query.
 *
 * Never decided here (reported as counts, left untouched): two accounts that
 * hold one mailbox, an account that holds a mailbox bound to another account,
 * a binding whose account holds a different mailbox.
 *
 * Dry run unless `apply`; idempotent; every write re-reads its documents by
 * id in a transaction (never a query inside one). The report is counts only:
 * never log or return a uid, a mailbox or a hash.
 */
import { FieldPath, type Firestore } from "firebase-admin/firestore";

import {
  STUDENT_EMAIL_BINDINGS_COLLECTION,
  buildStudentEmailBindingDoc,
  isConfirmedStudentEmailBinding,
  normalizeStudentEmailForBinding,
  studentEmailBindingId,
} from "./studentEmailBinding";

const PAGE = 200;

export type StudentEmailBindingAuditReport = {
  applied: boolean;
  /** Accounts with `isStudentVerified == true` and a stored mailbox. */
  verifiedHolders: number;
  bindings: number;
  /** Confirmed, and the named account holds that mailbox. */
  healthyBindings: number;
  /** FND-AUTHX-7: `pending` reservations (removed, or confirmed for the one holder). */
  leftoverReservations: number;
  /** FND-AUTHX-7: confirmed, account document missing, nobody holds the mailbox (removed). */
  orphanBindings: number;
  /** FND-AUTHX-9: a single verified holder without a confirmed binding (binding written). */
  holdersWithoutBinding: number;
  /** Reported only: mailboxes held by two or more accounts without a confirmed binding. */
  duplicateHolderMailboxes: number;
  /** Reported only: holders of a mailbox whose confirmed binding names another account. */
  holdersUnderForeignBinding: number;
  /** Reported only: confirmed bindings whose existing account does not hold that mailbox. */
  mismatchedBindings: number;
  /** Documents written or deleted (apply only). */
  changedDocuments: number;
};

function holderBindingId(data: Record<string, unknown> | undefined): string | null {
  if (!data || data.isStudentVerified !== true) return null;
  const email =
    typeof data.studentEmail === "string"
      ? normalizeStudentEmailForBinding(data.studentEmail)
      : "";
  return email ? studentEmailBindingId(email) : null;
}

function storedMailboxBindingId(data: Record<string, unknown> | undefined): string | null {
  const email =
    typeof data?.studentEmail === "string"
      ? normalizeStudentEmailForBinding(data.studentEmail)
      : "";
  return email ? studentEmailBindingId(email) : null;
}

export async function auditStudentEmailBindings(
  db: Firestore,
  options: { apply: boolean } = { apply: false }
): Promise<StudentEmailBindingAuditReport> {
  const apply = options.apply === true;
  const report: StudentEmailBindingAuditReport = {
    applied: apply,
    verifiedHolders: 0,
    bindings: 0,
    healthyBindings: 0,
    leftoverReservations: 0,
    orphanBindings: 0,
    holdersWithoutBinding: 0,
    duplicateHolderMailboxes: 0,
    holdersUnderForeignBinding: 0,
    mismatchedBindings: 0,
    changedDocuments: 0,
  };
  const bindings = db.collection(STUDENT_EMAIL_BINDINGS_COLLECTION);
  const users = db.collection("users");

  // 1. Who holds which mailbox, according to the account documents.
  const holdersByBindingId = new Map<string, string[]>();
  let cursor: string | null = null;
  for (;;) {
    let query = users
      .where("isStudentVerified", "==", true)
      .orderBy(FieldPath.documentId())
      .limit(PAGE);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    if (page.empty) break;
    cursor = page.docs[page.docs.length - 1].id;
    for (const doc of page.docs) {
      const id = holderBindingId(doc.data());
      if (!id) continue;
      report.verifiedHolders += 1;
      holdersByBindingId.set(id, [...(holdersByBindingId.get(id) ?? []), doc.id]);
    }
    if (page.size < PAGE) break;
  }

  /** Binding ids to remove when they are still what was seen here. */
  const removals: Array<{ id: string; kind: "reservation" | "orphan" }> = [];
  /** Mailboxes whose single holder gets the confirmed binding. */
  const confirmations = new Map<string, string>();
  const confirmedIds = new Set<string>();

  // 2. Every binding document.
  cursor = null;
  for (;;) {
    let query = bindings.orderBy(FieldPath.documentId()).limit(PAGE);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    if (page.empty) break;
    cursor = page.docs[page.docs.length - 1].id;
    const named = page.docs.map((doc) => {
      const appUserId = doc.get("appUserId");
      return typeof appUserId === "string" && appUserId && !appUserId.includes("/")
        ? appUserId
        : null;
    });
    const ownerIds = [...new Set(named.filter((id): id is string => id !== null))];
    const ownerSnapshots =
      ownerIds.length > 0
        ? await db.getAll(...ownerIds.map((id) => users.doc(id)))
        : [];
    const ownerById = new Map(ownerSnapshots.map((snapshot) => [snapshot.id, snapshot]));
    page.docs.forEach((doc, index) => {
      report.bindings += 1;
      const holders = holdersByBindingId.get(doc.id) ?? [];
      if (!isConfirmedStudentEmailBinding(doc.data())) {
        report.leftoverReservations += 1;
        // A reservation is never ownership. The one account that really
        // holds the mailbox gets the binding (step 3); otherwise it goes.
        if (holders.length !== 1) removals.push({ id: doc.id, kind: "reservation" });
        return;
      }
      confirmedIds.add(doc.id);
      const ownerId = named[index];
      const owner = ownerId ? ownerById.get(ownerId) : undefined;
      if (!owner?.exists) {
        if (holders.length === 0) {
          report.orphanBindings += 1;
          removals.push({ id: doc.id, kind: "orphan" });
        } else {
          report.holdersUnderForeignBinding += holders.length;
        }
        return;
      }
      if (storedMailboxBindingId(owner.data()) === doc.id) {
        report.healthyBindings += 1;
      } else {
        report.mismatchedBindings += 1;
      }
      report.holdersUnderForeignBinding += holders.filter((uid) => uid !== ownerId).length;
    });
    if (page.size < PAGE) break;
  }

  // 3. Holders the confirmed bindings do not cover.
  for (const [id, holders] of holdersByBindingId) {
    if (confirmedIds.has(id)) continue;
    if (holders.length === 1) {
      report.holdersWithoutBinding += 1;
      confirmations.set(id, holders[0]);
    } else {
      report.duplicateHolderMailboxes += 1;
    }
  }

  if (!apply) return report;

  for (const [id, uid] of confirmations) {
    const written = await db.runTransaction(async (transaction) => {
      const [binding, user] = await transaction.getAll(bindings.doc(id), users.doc(uid));
      // Decided again on this transaction's snapshots: a completion may have
      // confirmed the binding, or the account may have gone, in the meantime.
      if (isConfirmedStudentEmailBinding(binding.exists ? binding.data() : null)) return false;
      if (!user.exists || holderBindingId(user.data()) !== id) return false;
      transaction.set(
        bindings.doc(id),
        buildStudentEmailBindingDoc({ appUserId: uid, emailHash: id, resetCreatedAt: true }),
        { merge: true }
      );
      return true;
    });
    if (written) report.changedDocuments += 1;
  }
  for (const removal of removals) {
    const removed = await db.runTransaction(async (transaction) => {
      const binding = await transaction.get(bindings.doc(removal.id));
      if (!binding.exists) return false;
      const confirmed = isConfirmedStudentEmailBinding(binding.data());
      if (removal.kind === "reservation") {
        if (confirmed) return false;
      } else {
        const appUserId = binding.get("appUserId");
        if (!confirmed) return false;
        if (typeof appUserId === "string" && appUserId && !appUserId.includes("/")) {
          const owner = await transaction.get(users.doc(appUserId));
          if (owner.exists) return false;
        }
      }
      transaction.delete(binding.ref);
      return true;
    });
    if (removed) report.changedDocuments += 1;
  }
  return report;
}
