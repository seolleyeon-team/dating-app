/**
 * P0-1 (2026-10 production audit): one Yonsei mailbox ↔ at most one account.
 *
 * `studentEmailBindings/{sha256(normalized email)}` is the single server-owned
 * ownership record for a mailbox (identity contract §3; clients can neither
 * read nor write it). It has exactly ONE writer: `completePrimaryStudentEmailAuth`
 * (primaryEmailAuth.ts), which resolves the account, applies the safety
 * lifecycle (sanction / open reports / block carry-over) and writes
 * `users/{uid}.studentEmail` + the binding in one transaction, for a caller
 * whose Firebase session proves control of the mailbox.
 *
 * FND-SAFE-4 / FND-AUTHX-11 (2026-12-12): the legacy Kakao-shaped path is
 * gone — the issuance that RESERVED a binding (a `pending` status), the
 * hosted page that stamped `users/{uid}` through Rules, and the legacy
 * completion callable. Nothing creates a pending reservation any more. A
 * reservation left behind by an old build is never ownership: the completion
 * treats it as absent and overwrites it, and
 * `studentEmailBindingAuditCli` removes the residue.
 */
import { createHash } from "crypto";
import { FieldValue, type Firestore } from "firebase-admin/firestore";

export const STUDENT_EMAIL_BINDINGS_COLLECTION = "studentEmailBindings";

/** The ONE normalization every binding reader/writer uses. */
export function normalizeStudentEmailForBinding(email: string): string {
  return email.trim().toLowerCase();
}

/** Binding document id: sha256 hex of the normalized mailbox (never raw PII). */
export function studentEmailBindingId(email: string): string {
  return createHash("sha256")
    .update(normalizeStudentEmailForBinding(email), "utf8")
    .digest("hex");
}

/**
 * A binding is ownership unless it is a leftover `pending` reservation of the
 * removed legacy issuance. Missing `status` = written before reservations
 * existed = confirmed.
 */
export function isConfirmedStudentEmailBinding(
  data: Record<string, unknown> | null | undefined
): boolean {
  return !!data && data.status !== "pending";
}

/**
 * The binding document the completion writes. Always `confirmed`: merged over
 * a leftover reservation it also drops that reservation's `expiresAt`.
 */
export function buildStudentEmailBindingDoc(params: {
  appUserId: string;
  emailHash: string;
  resetCreatedAt: boolean;
}): Record<string, unknown> {
  return {
    appUserId: params.appUserId,
    emailHash: params.emailHash,
    status: "confirmed",
    expiresAt: FieldValue.delete(),
    updatedAt: FieldValue.serverTimestamp(),
    ...(params.resetCreatedAt
      ? { createdAt: FieldValue.serverTimestamp() }
      : {}),
  };
}

const LEGACY_HOLDER_LOOKUP_LIMIT = 5;

/**
 * Accounts verified before bindings existed hold their mailbox only on
 * `users/{uid}.studentEmail`. This finds them by QUERY and therefore must run
 * BEFORE the transaction (FND-sanction-4/5: a query inside a transaction takes
 * a range lock on the users collection). The ids are re-read by id inside the
 * transaction and trusted only for what those fresh snapshots say.
 *
 * Why the invariant stays atomic without the in-transaction query: an account
 * can START holding a mailbox in exactly one way — the completion callable,
 * which writes the binding document in its transaction. Clients cannot write
 * `studentEmail` (firestore.rules has no branch for it), so the set of holders
 * the binding does not point at cannot grow between the query and the
 * transaction; two completions of one mailbox serialise on the binding
 * document they both read by id.
 */
export async function findLegacyStudentEmailHolderIds(
  db: Firestore,
  email: string
): Promise<string[]> {
  const snapshot = await db
    .collection("users")
    .where("studentEmail", "==", normalizeStudentEmailForBinding(email))
    .limit(LEGACY_HOLDER_LOOKUP_LIMIT)
    .get();
  return snapshot.docs.map((doc) => doc.id);
}
