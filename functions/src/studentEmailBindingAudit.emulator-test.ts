/**
 * FND-AUTHX-7 / FND-AUTHX-9 — the binding audit on the real Firestore engine.
 *
 * The audit reads the WHOLE `users` and `studentEmailBindings` collections,
 * so this suite needs an emulator session of its own:
 *   firebase emulators:exec --only firestore --project demo-authz-binding-audit \
 *     "node --test functions/<outDir>/studentEmailBindingAudit.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { initializeApp } from "firebase-admin/app";
import type { Auth } from "firebase-admin/auth";
import { getFirestore, Timestamp } from "firebase-admin/firestore";

process.env.SANCTION_IDENTITY_HMAC_KEY = "emulator-test-authz-audit-key-0123456789abcdef";
if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}

import {
  CURRENT_TERMS_VERSION,
  createCompletePrimaryStudentEmailAuthFunction,
} from "./primaryEmailAuth";
import { studentEmailBindingId } from "./studentEmailBinding";
import { auditStudentEmailBindings } from "./studentEmailBindingAudit";

initializeApp({ projectId: process.env.GCLOUD_PROJECT ?? "demo-authz-binding-audit" });
const db = getFirestore();

let seq = 0;
const T0 = Date.now().toString(36);
const fresh = (prefix: string) => `${prefix}_authzaudit_${T0}_${++seq}`;
const freshMailbox = () => `authzaudit${T0}x${++seq}@yonsei.ac.kr`;
const bindingRef = (email: string) =>
  db.collection("studentEmailBindings").doc(studentEmailBindingId(email));

async function holder(email: string, extra: Record<string, unknown> = {}): Promise<string> {
  const uid = fresh("holder");
  await db.collection("users").doc(uid).set({
    appUserId: uid,
    studentEmail: email,
    isStudentVerified: true,
    status: "active",
    isActive: true,
    ...extra,
  });
  return uid;
}

async function binding(email: string, appUserId: string, extra: Record<string, unknown> = {}) {
  await bindingRef(email).set({
    appUserId,
    emailHash: studentEmailBindingId(email),
    createdAt: Timestamp.fromMillis(Date.now() - 86_400_000),
    ...extra,
  });
}

async function allBindings(): Promise<Record<string, unknown>> {
  const snapshot = await db.collection("studentEmailBindings").get();
  return Object.fromEntries(snapshot.docs.map((doc) => [doc.id, doc.data()]));
}

async function complete(sessionUid: string, email: string) {
  const tokenId = fresh("ptok");
  const now = Date.now();
  await db.collection("emailLinkTokens").doc(tokenId).set({
    email,
    purpose: "primary_auth",
    createdAt: Timestamp.fromMillis(now),
    expiresAt: Timestamp.fromMillis(now + 30 * 60 * 1000),
    termsVersion: CURRENT_TERMS_VERSION,
    termsAcceptedAt: Timestamp.fromMillis(now),
    termsOptionalConsents: { marketing: false, push: false, email: false },
  });
  const auth = {
    async getUser(uid: string) {
      return { uid, email, emailVerified: true };
    },
    async createCustomToken(uid: string) {
      return `custom-token-for-${uid}`;
    },
  } as unknown as Auth;
  const fn = createCompletePrimaryStudentEmailAuthFunction(db, auth);
  return (await fn.run({
    data: { token: tokenId },
    auth: { uid: sessionUid, token: { email, email_verified: true } },
    rawRequest: {},
  } as never)) as { appUserId: string; isNewUser: boolean };
}

async function refusalDetail(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return (error as { details?: { detail?: unknown } }).details?.detail;
  }
  throw new Error("expected the call to be refused");
}

test("A1 dry run changes nothing; apply removes reservations and orphans, binds single legacy holders, leaves every ambiguous case; a rerun is a no-op", async () => {
  // FND-AUTHX-9: verified before bindings existed.
  const legacyMail = freshMailbox();
  const legacy = await holder(legacyMail);
  // Two accounts hold one mailbox: never decided here.
  const duplicateMail = freshMailbox();
  await holder(duplicateMail);
  await holder(duplicateMail);
  // FND-AUTHX-7: an expired reservation for a mailbox nobody holds ...
  const reservedMail = freshMailbox();
  const reserver = fresh("reserver");
  await db.collection("users").doc(reserver).set({ status: "active", isActive: true });
  await binding(reservedMail, reserver, {
    status: "pending",
    expiresAt: Timestamp.fromMillis(Date.now() - 3_600_000),
  });
  // ... one left by an account that has since been deleted ...
  const withdrawnReservationMail = freshMailbox();
  await binding(withdrawnReservationMail, fresh("deleted_account"), {
    status: "pending",
    expiresAt: Timestamp.fromMillis(Date.now() + 3_600_000),
  });
  // ... and one by a stranger for a mailbox a legacy account really holds.
  const reservedHeldMail = freshMailbox();
  const reservedHeld = await holder(reservedHeldMail);
  await binding(reservedHeldMail, reserver, {
    status: "pending",
    expiresAt: Timestamp.fromMillis(Date.now() + 3_600_000),
  });
  // A confirmed binding whose account is gone, mailbox held by nobody.
  const orphanMail = freshMailbox();
  await binding(orphanMail, fresh("deleted_account"), { status: "confirmed" });
  // The same, but another account holds the mailbox: reported only.
  const foreignMail = freshMailbox();
  await holder(foreignMail);
  await binding(foreignMail, fresh("deleted_account"), { status: "confirmed" });
  // A binding whose account holds a different mailbox: reported only.
  const mismatchedMail = freshMailbox();
  await binding(mismatchedMail, await holder(freshMailbox()), { status: "confirmed" });
  // Healthy: a confirmed binding and one written before `status` existed.
  const healthyMail = freshMailbox();
  await binding(healthyMail, await holder(healthyMail), { status: "confirmed" });
  const statuslessMail = freshMailbox();
  await binding(statuslessMail, await holder(statuslessMail));

  const before = await allBindings();
  const expected = {
    verifiedHolders: 8,
    bindings: 8,
    healthyBindings: 2,
    leftoverReservations: 3,
    orphanBindings: 1,
    // The legacy holder, the holder under the stranger's reservation and the
    // account whose own mailbox has no binding (it is named by another one).
    holdersWithoutBinding: 3,
    duplicateHolderMailboxes: 1,
    holdersUnderForeignBinding: 1,
    mismatchedBindings: 1,
  };

  const dryRun = await auditStudentEmailBindings(db);
  assert.deepEqual(dryRun, { applied: false, ...expected, changedDocuments: 0 });
  assert.deepEqual(await allBindings(), before, "a dry run writes nothing");
  // Until the repair, the orphan refuses its mailbox for ever.
  assert.equal(await refusalDetail(complete(fresh("session"), orphanMail)), "identity_conflict");

  const applied = await auditStudentEmailBindings(db, { apply: true });
  // 3 bindings written, 2 reservations and 1 orphan removed.
  assert.deepEqual(applied, { applied: true, ...expected, changedDocuments: 6 });

  const legacyBinding = (await bindingRef(legacyMail).get()).data();
  assert.equal(legacyBinding?.appUserId, legacy);
  assert.equal(legacyBinding?.status, "confirmed");
  const healed = (await bindingRef(reservedHeldMail).get()).data() ?? {};
  assert.equal(healed.appUserId, reservedHeld, "the holder, never the reserver");
  assert.equal(healed.status, "confirmed");
  assert.equal("expiresAt" in healed, false);
  for (const gone of [reservedMail, withdrawnReservationMail, orphanMail]) {
    assert.equal((await bindingRef(gone).get()).exists, false);
  }
  assert.equal((await bindingRef(duplicateMail).get()).exists, false, "duplicates are never bound");
  for (const untouched of [foreignMail, mismatchedMail, healthyMail, statuslessMail]) {
    assert.deepEqual(
      (await bindingRef(untouched).get()).data(),
      before[studentEmailBindingId(untouched)],
      "left exactly as it was"
    );
  }

  const rerun = await auditStudentEmailBindings(db, { apply: true });
  assert.deepEqual(rerun, {
    applied: true,
    verifiedHolders: 8,
    // 8 - 3 removed + 2 new ids (one reservation was confirmed in place).
    bindings: 7,
    healthyBindings: 5,
    leftoverReservations: 0,
    orphanBindings: 0,
    holdersWithoutBinding: 0,
    duplicateHolderMailboxes: 1,
    holdersUnderForeignBinding: 1,
    mismatchedBindings: 1,
    changedDocuments: 0,
  });

  // After the repair: the legacy holder signs in as itself, and the mailbox
  // the orphan locked can register again (the completion runs the safety
  // lifecycle for it like for any other mailbox).
  const returning = await complete(fresh("session"), legacyMail);
  assert.deepEqual([returning.appUserId, returning.isNewUser], [legacy, false]);
  const session = fresh("session");
  const registered = await complete(session, orphanMail);
  assert.deepEqual([registered.appUserId, registered.isNewUser], [session, true]);
});

test("A2 a binding confirmed between the scan and the write is not overwritten; a holder that changed is not bound", async () => {
  const mail = freshMailbox();
  const uid = await holder(mail);
  const other = freshMailbox();
  const moved = await holder(other);
  // What the transaction re-reads decides: simulate the interleaving by
  // changing the documents the scan would have seen through a wrapped db.
  let scanned = false;
  const racing = new Proxy(db, {
    get(target, property) {
      if (property === "runTransaction" && !scanned) {
        scanned = true;
        return async (...args: unknown[]) => {
          await bindingRef(mail).set({
            appUserId: uid,
            emailHash: studentEmailBindingId(mail),
            status: "confirmed",
            createdAt: Timestamp.fromMillis(1_700_000_000_000),
          });
          await db.collection("users").doc(moved).update({ isStudentVerified: false });
          return (target.runTransaction as (...a: unknown[]) => unknown)(...args);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const report = await auditStudentEmailBindings(racing as typeof db, { apply: true });
  assert.equal(report.holdersWithoutBinding >= 2, true);
  const kept = (await bindingRef(mail).get()).data();
  assert.equal((kept?.createdAt as Timestamp).toMillis(), 1_700_000_000_000, "not rewritten");
  assert.equal((await bindingRef(other).get()).exists, false, "no binding for an account that no longer holds it");
});
