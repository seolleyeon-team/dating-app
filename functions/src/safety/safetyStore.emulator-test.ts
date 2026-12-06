/**
 * Safety lifecycle store (09 §2) against the Firestore emulator — the typed
 * API the moderation console builds on, called DIRECTLY (the console's
 * callables belong to another module): sanctions confirmed for a live account
 * or for a withdrawn identity, lift, warnings, investigation restrictions,
 * identity resolution through prior uids, case history, case links, legal
 * hold, appeals and block carry-over.
 *
 * `withdraw` and `register` below are the two halves of the real flows
 * (account deletion: lock → block capture → final delete; verification
 * completion: the re-registration hook, then the account shell). The real
 * handlers are covered end to end by sanctionIdentityRegistry.emulator-test.
 *
 * Run (repo root, JDK 21); ids and mailboxes are unique per run:
 *   firebase emulators:exec --only firestore --project demo-safe-store "node --test functions/.audit-lib/safety/safetyStore.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec --only firestore`.");
}
const HMAC_KEY = "emulator-test-safety-store-key-0123456789abcdef";
process.env.SANCTION_IDENTITY_HMAC_KEY = HMAC_KEY;
if (getApps().length === 0) {
  initializeApp({ projectId: process.env.GCLOUD_PROJECT ?? "demo-safe-store" });
}

import { classifyAccountState } from "../accountStatePolicy";
import {
  decideSafetyAppeal,
  listSafetyAppeals,
  listSafetyAppealsOfIdentity,
  submitSafetyAppeal,
} from "./appeals";
import { applyPendingBlockCarryover, captureBlockCarryover } from "./blockCarryover";
import {
  SAFETY_APPEAL_COLLECTION,
  SAFETY_BLOCK_CARRYOVER_COLLECTION,
  SAFETY_IDENTITY_COLLECTION,
  SAFETY_SANCTION_COLLECTION,
  computeSafetyIdentityHmac,
  identityCandidatesForMailbox,
  safetyIdentityDocId,
  type SafetyPartition,
} from "./identity";
import { addYearsMs } from "./retentionPolicy";
import {
  DELETION_LOCK_SANCTION_FIELD,
  applyReRegistrationInTransaction,
  captureSafetyIdentityOnUserMutation,
  clearIdentityLegalHold,
  clearInvestigationRestriction,
  confirmSafetySanction,
  liftSafetySanction,
  linkOpenCaseToIdentity,
  listIdentityCaseHistory,
  recordSafetyWarning,
  releaseCaseFromIdentities,
  resolveSafetyIdentityForUid,
  setIdentityLegalHold,
  setInvestigationRestriction,
} from "./store";

const db = getFirestore();
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.now();
let seq = 0;
const fresh = (p: string) => `${p}_safestore_${T0.toString(36)}_${++seq}`;
const mailbox = (p: string) => `mbs${p}${T0.toString(36)}x${++seq}@yonsei.ac.kr`;

const idOf = (email: string, partition: SafetyPartition = "production") =>
  safetyIdentityDocId(
    1,
    computeSafetyIdentityHmac({ key: HMAC_KEY, partition, normalizedMailbox: email })
  );
const identityDoc = async (email: string, partition: SafetyPartition = "production") => {
  const snap = await db.collection(SAFETY_IDENTITY_COLLECTION).doc(idOf(email, partition)).get();
  return snap.exists ? ((snap.data() ?? {}) as Record<string, unknown>) : null;
};
const userDoc = async (uid: string) =>
  ((await db.collection("users").doc(uid).get()).data() ?? null) as Record<string, unknown> | null;
const sanctionDoc = async (id: string) =>
  ((await db.collection(SAFETY_SANCTION_COLLECTION).doc(id).get()).data() ?? null) as Record<string, unknown> | null;
const millis = (value: unknown) => (value instanceof Timestamp ? value.toMillis() : null);

async function seedAccount(uid: string, email: string | null, extra: Record<string, unknown> = {}) {
  await db.collection("users").doc(uid).set({
    nickname: `nick-${uid}`, status: "active", isActive: true,
    ...(email ? { studentEmail: email, isStudentVerified: true } : {}),
    ...extra,
  });
}

/** The deletion pipeline's safety steps: lock, block capture, block deletion, final delete. */
async function withdraw(uid: string, nowMs: number = Date.now()) {
  const locked = await captureSafetyIdentityOnUserMutation(
    db,
    uid,
    (transaction, userRef, sanction) => {
      transaction.set(
        userRef,
        { [DELETION_LOCK_SANCTION_FIELD]: sanction ?? "none", status: "deleting", isWithdrawn: true, loginDisabled: true },
        { merge: true }
      );
    },
    { stage: "lock", nowMs }
  );
  if (locked.identityRef) {
    await captureBlockCarryover(db, { uid, identityRef: locked.identityRef, nowMs });
  }
  const own = await db.collection("blocks").doc(uid).collection("targets").get();
  for (const doc of own.docs) {
    await db.collection("blocks").doc(doc.id).collection("targets").doc(uid).delete();
    await doc.ref.delete();
  }
  const final = await captureSafetyIdentityOnUserMutation(
    db,
    uid,
    (transaction, userRef) => {
      transaction.delete(userRef);
    },
    { stage: "final", nowMs }
  );
  return { locked, final };
}

/** A verification completion binding `email` to `uid` (a new or an existing account). */
async function register(
  email: string,
  uid: string,
  nowMs: number = Date.now(),
  partition: SafetyPartition = "production"
) {
  const result = await db.runTransaction(async (transaction) => {
    const userRef = db.collection("users").doc(uid);
    const snapshot = await transaction.get(userRef);
    const hook = await applyReRegistrationInTransaction(db, transaction, {
      mailbox: email,
      uid,
      mode: "bind",
      userData: snapshot.exists ? ((snapshot.data() ?? {}) as Record<string, unknown>) : null,
      partition,
      nowMs,
    });
    if (hook.refused) return hook;
    transaction.set(
      userRef,
      {
        nickname: `nick-${uid}`, studentEmail: email, isStudentVerified: true,
        ...(partition === "play_review" ? { dataPartition: "play_review" } : {}),
      },
      { merge: true }
    );
    return hook;
  });
  if (result.carryoverPending) {
    for (const candidate of identityCandidatesForMailbox(db, email, partition, "test")) {
      await applyPendingBlockCarryover(db, candidate.ref, { nowMs });
    }
  }
  return result;
}

const probe = (email: string, uid: string, nowMs: number = Date.now()) =>
  db.runTransaction((transaction) =>
    applyReRegistrationInTransaction(db, transaction, { mailbox: email, uid, mode: "probe", nowMs })
  );

async function refusal(run: Promise<unknown>): Promise<{ code: string; detail: unknown }> {
  try {
    await run;
  } catch (error) {
    assert.ok(error instanceof HttpsError, `expected HttpsError, got ${String(error)}`);
    return { code: error.code, detail: (error.details as { detail?: unknown } | undefined)?.detail ?? null };
  }
  assert.fail("expected a refusal");
}

async function block(from: string, to: string, source: string, reverseSource: string, blockedAtMs: number) {
  const doc = (a: string, b: string, s: string) =>
    db.collection("blocks").doc(a).collection("targets").doc(b).set({
      fromUserId: a, toUserId: b, reason: "user_report", source: s,
      dataPartition: "production", reviewFixture: false, createdAt: Timestamp.fromMillis(blockedAtMs),
    });
  await Promise.all([doc(from, to, source), doc(to, from, reverseSource)]);
}
const blockDoc = async (from: string, to: string) =>
  ((await db.collection("blocks").doc(from).collection("targets").doc(to).get()).data() ?? null) as Record<string, unknown> | null;

// ---- tests ------------------------------------------------------------------

test("sanction confirmed AFTER the withdrawal (warning / suspension / permanent ban): bound to the identity through the withdrawn uid, nothing restored, inherited by the next registration", async () => {
  for (const kind of ["warning", "suspension", "permanent_ban"] as const) {
    const uid = fresh(`u_after_${kind}`);
    const email = mailbox(`after${kind.replace("_", "")}`);
    await seedAccount(uid, email);
    const { final } = await withdraw(uid);
    assert.equal(final.outcome, "identity_recorded");
    assert.equal((await identityDoc(email))?.status, "none");

    // "Which identity does reported uid X belong to" — server-only.
    assert.deepEqual(await resolveSafetyIdentityForUid(db, uid), {
      identityId: idOf(email), isCurrentUid: false, currentUid: null,
    });
    const sanctionId = fresh("san");
    const endsAtMs = kind === "suspension" ? Date.now() + 7 * DAY : null;
    const confirmed = await confirmSafetySanction(db, {
      sanctionId, subject: { uid }, kind, categoryCode: "harassment",
      ...(endsAtMs ? { endsAtMs } : {}),
      sourceReportId: fresh("rep"), auditLogId: fresh("audit"),
    });
    assert.deepEqual(confirmed, {
      sanctionId, created: true, kind, endsAtMs, identityId: idOf(email), appliedToUid: null, enforcement: "none",
    });
    assert.equal(await userDoc(uid), null, "the deleted account is not restored");
    const record = await sanctionDoc(sanctionId);
    assert.equal(record?.identityId, idOf(email));
    assert.equal(record?.subjectUid, uid);
    assert.equal(record?.kind, kind);
    assert.equal(record?.source, "moderation");
    assert.equal(
      record?.retentionCategory,
      { warning: "confirmed_violation", suspension: "suspension_record", permanent_ban: "permanent_ban_guard" }[kind]
    );
    for (const field of ["retentionPurpose", "retentionStartedAt", "expiresAt", "reviewRequiredAt", "legalHold", "reviewStatus", "purgeStatus"]) {
      assert.ok(field in (record ?? {}), `sanction record carries ${field}`);
    }
    // Replay with the same id: nothing new.
    const replay = await confirmSafetySanction(db, { sanctionId, subject: { uid }, kind, categoryCode: "harassment", ...(endsAtMs ? { endsAtMs } : {}) });
    assert.equal(replay.created, false);
    assert.equal(Object.keys(((await identityDoc(email))?.sanctions ?? {}) as object).length, 1);

    const newUid = fresh("u_new");
    const hook = await register(email, newUid);
    if (kind === "permanent_ban") {
      assert.equal(hook.refused, true);
      assert.equal(await userDoc(newUid), null, "no account for a banned mailbox");
      assert.equal((await probe(email, newUid)).refused, true);
    } else if (kind === "suspension") {
      assert.equal(hook.refused, false);
      const data = await userDoc(newUid);
      assert.equal(classifyAccountState(data), "suspended");
      assert.equal(millis(data?.suspensionEndsAt), endsAtMs, "the original end time");
      assert.equal(data?.moderationSanctionId, sanctionId);
      assert.equal((await probe(email, fresh("u_probe"))).refused, true, "no reservation while the suspension is in force");
    } else {
      assert.equal(hook.refused, false);
      assert.equal(hook.restriction.state, "none", "a warning never restricts");
      assert.equal(classifyAccountState(await userDoc(newUid)), "active");
      const history = await listIdentityCaseHistory(db, { uid: newUid });
      assert.equal(history?.sanctions.length, 1);
      assert.equal(history?.sanctions[0].sanctionId, sanctionId);
      assert.equal(history?.sanctions[0].valid, true, "the valid warning follows the mailbox to the new uid");
      assert.equal(history?.sanctions[0].subjectUid, uid);
      assert.deepEqual(history?.priorUids, [uid]);
      assert.equal(history?.currentUid, newUid);
    }
  }
});

test("sanction confirmed after the mailbox registered again: the NEW account gets the restriction in the same transaction, with the Auth step named for the caller", async () => {
  const cases = [
    { kind: "permanent_ban" as const, endsIn: null, state: "banned", enforcement: "disable_sign_in" },
    { kind: "suspension" as const, endsIn: null, state: "suspended", enforcement: "disable_sign_in" },
    { kind: "suspension" as const, endsIn: 3 * DAY, state: "suspended", enforcement: "revoke_tokens" },
  ];
  for (const [index, entry] of cases.entries()) {
    const oldUid = fresh("u_old");
    const email = mailbox(`rereg${index}`);
    await seedAccount(oldUid, email);
    await withdraw(oldUid);
    const newUid = fresh("u_new");
    assert.equal((await register(email, newUid)).refused, false);
    assert.equal(classifyAccountState(await userDoc(newUid)), "active");

    const sanctionId = fresh("san");
    const endsAtMs = entry.endsIn === null ? null : Date.now() + entry.endsIn;
    // By the reported (withdrawn) uid for the first two, by identity id for the last.
    const subject = index === 2 ? { identityId: idOf(email) } : { uid: oldUid };
    const confirmed = await confirmSafetySanction(db, {
      sanctionId, subject, kind: entry.kind, categoryCode: "sexual_harassment", ...(endsAtMs ? { endsAtMs } : {}),
    });
    assert.equal(confirmed.appliedToUid, newUid);
    assert.equal(confirmed.enforcement, entry.enforcement);
    const data = await userDoc(newUid);
    assert.equal(classifyAccountState(data), entry.state);
    assert.equal(data?.moderationCategoryCode, "sexual_harassment");
    assert.equal(millis(data?.suspensionEndsAt), endsAtMs);
    assert.equal(JSON.stringify(data).includes(oldUid), false, "the user-readable document never names the prior uid");
    assert.equal(await userDoc(oldUid), null);
  }
});

test("a live account: confirm writes the restriction and the identity together; lift restores it; a legacy flag this store did not write is never removed", async () => {
  const uid = fresh("u_live");
  const email = mailbox("live");
  await seedAccount(uid, email);
  const sanctionId = fresh("san");
  const confirmed = await confirmSafetySanction(db, { sanctionId, subject: { uid }, kind: "suspension", categoryCode: "spam" });
  assert.deepEqual(confirmed, {
    sanctionId, created: true, kind: "suspension", endsAtMs: null, identityId: idOf(email), appliedToUid: uid, enforcement: "disable_sign_in",
  });
  const identity = await identityDoc(email);
  assert.equal(identity?.currentUid, uid);
  assert.deepEqual(identity?.priorUids, []);
  assert.equal(identity?.status, "active");
  assert.equal((await userDoc(uid))?.moderationActionType, "indefinite_suspension");

  const lifted = await liftSafetySanction(db, { sanctionId, disposition: "clemency" });
  assert.deepEqual(lifted, { lifted: true, kind: "suspension", restoredUid: uid, enforcement: "enable_sign_in" });
  assert.equal(classifyAccountState(await userDoc(uid)), "active");
  assert.equal((await identityDoc(email))?.status, "lifted");
  assert.deepEqual(await liftSafetySanction(db, { sanctionId, disposition: "clemency" }), { lifted: false, kind: "suspension", restoredUid: null, enforcement: "none" });
  assert.deepEqual(await liftSafetySanction(db, { sanctionId: fresh("unknown"), disposition: "clemency" }), { lifted: false, kind: null, restoredUid: null, enforcement: "none" });

  // A second sanction still in force keeps the account restricted when the first is lifted.
  const first = fresh("san");
  const second = fresh("san");
  await confirmSafetySanction(db, { sanctionId: first, subject: { uid }, kind: "suspension", categoryCode: "spam", endsAtMs: Date.now() + DAY });
  await confirmSafetySanction(db, { sanctionId: second, subject: { uid }, kind: "suspension", categoryCode: "harassment", endsAtMs: Date.now() + 5 * DAY });
  assert.equal((await userDoc(uid))?.moderationSanctionId, second, "the suspension that lasts longest is the one shown");
  const liftSecond = await liftSafetySanction(db, { sanctionId: second, disposition: "overturned" });
  assert.equal(liftSecond.restoredUid, null);
  assert.equal(classifyAccountState(await userDoc(uid)), "suspended");
  assert.equal((await userDoc(uid))?.moderationSanctionId, first);
  assert.equal((await sanctionDoc(second))?.retentionCategory, "unsubstantiated_report", "an overturned decision is not kept as a violation");

  // Another system's flag on the document survives a lift of ours.
  await db.collection("users").doc(uid).set({ isSuspended: true }, { merge: true });
  const liftFirst = await liftSafetySanction(db, { sanctionId: first, disposition: "clemency" });
  assert.equal(liftFirst.lifted, true);
  assert.equal(liftFirst.restoredUid, null);
  assert.equal(classifyAccountState(await userDoc(uid)), "suspended");
});

test("sanction-confirm racing the withdrawal: the sanction is never lost and the deleted account never comes back (6 rounds)", async () => {
  for (let round = 0; round < 6; round += 1) {
    const uid = fresh("u_race_sw");
    const email = mailbox(`racesw${round}`);
    await seedAccount(uid, email);
    const sanctionId = fresh("san");
    const [confirmed, withdrawn] = await Promise.allSettled([
      confirmSafetySanction(db, { sanctionId, subject: { uid }, kind: "permanent_ban", categoryCode: "violence" }),
      withdraw(uid),
    ]);
    assert.equal(withdrawn.status, "fulfilled", `round ${round}: the withdrawal completes`);
    assert.equal(confirmed.status, "fulfilled", `round ${round}: the confirmation completes`);
    assert.equal(await userDoc(uid), null);
    const identity = await identityDoc(email);
    assert.deepEqual(identity?.priorUids, [uid]);
    assert.equal(identity?.currentUid, null);
    assert.ok(millis(identity?.lastWithdrawnAt) !== null);
    const sanctions = (identity?.sanctions ?? {}) as Record<string, { kind: string }>;
    assert.ok(Object.values(sanctions).some((s) => s.kind === "permanent_ban"), `round ${round}: the ban is on the identity`);
    assert.equal((await sanctionDoc(sanctionId))?.identityId, idOf(email));
    assert.equal(identity?.retentionCategory, "permanent_ban_guard");
    assert.equal((await register(email, fresh("u_new"))).refused, true);
  }
});

test("re-registration racing sanction-confirm: there is never an unrestricted account under a ban (6 rounds)", async () => {
  for (let round = 0; round < 6; round += 1) {
    const oldUid = fresh("u_race_rs");
    const email = mailbox(`racers${round}`);
    await seedAccount(oldUid, email);
    await withdraw(oldUid);
    const newUid = fresh("u_new");
    const sanctionId = fresh("san");
    const [hook, confirmed] = await Promise.all([
      register(email, newUid),
      confirmSafetySanction(db, { sanctionId, subject: { identityId: idOf(email) }, kind: "permanent_ban", categoryCode: "violence" }),
    ]);
    const data = await userDoc(newUid);
    if (hook.refused) {
      assert.equal(data, null, `round ${round}: refused and nothing created`);
      assert.equal(confirmed.appliedToUid, null);
    } else {
      assert.equal(classifyAccountState(data), "banned", `round ${round}: the account that slipped in is banned`);
      assert.equal(confirmed.appliedToUid, newUid);
      assert.equal(confirmed.enforcement, "disable_sign_in");
      assert.equal((await identityDoc(email))?.currentUid, newUid);
    }
  }
});

test("report racing the withdrawal: whichever commits first, the report ends linked and keeps the identity; closing it releases the identity", async () => {
  for (let round = 0; round < 4; round += 1) {
    const uid = fresh("u_race_rw");
    const email = mailbox(`racerw${round}`);
    await seedAccount(uid, email);
    const reportRef = db.collection("reports").doc(fresh("rep"));
    await Promise.all([
      reportRef.set({ reporterId: fresh("r"), reportedId: uid, status: "pending", createdAt: Timestamp.now() }),
      withdraw(uid),
    ]);
    // The call the report intake makes for a target without a users document.
    const linked = await linkOpenCaseToIdentity(db, { reportId: reportRef.id, reportedUid: uid });
    assert.ok(linked === "linked" || linked === "already_linked", `round ${round}: ${linked}`);
    assert.equal(await linkOpenCaseToIdentity(db, { reportId: reportRef.id, reportedUid: uid }), "already_linked");
    const identity = await identityDoc(email);
    assert.deepEqual(identity?.openCaseIds, [reportRef.id]);
    assert.equal(identity?.retentionCategory, "open_case_evidence");
    assert.equal(identity?.expiresAt, null);
    assert.equal(identity?.status, "none", "a report is not a sanction");

    assert.equal(await releaseCaseFromIdentities(db, reportRef.id), 1);
    assert.equal(await releaseCaseFromIdentities(db, reportRef.id), 0);
    const released = await identityDoc(email);
    assert.deepEqual(released?.openCaseIds, []);
    assert.equal(released?.retentionCategory, "ordinary_withdrawal_identity");
    assert.equal(millis(released?.expiresAt), (millis(released?.lastWithdrawnAt) ?? 0) + 30 * DAY);
  }
  assert.equal(await linkOpenCaseToIdentity(db, { reportId: fresh("rep"), reportedUid: fresh("u_nobody") }), "no_identity");
});

test("a number of reports is never a sanction: no restriction on the account, on the identity or on the next registration", async () => {
  const uid = fresh("u_many");
  const email = mailbox("many");
  await seedAccount(uid, email);
  const before = await userDoc(uid);
  const reportIds: string[] = [];
  for (let i = 0; i < 12; i += 1) {
    const ref = db.collection("reports").doc(fresh("rep"));
    reportIds.push(ref.id);
    await ref.set({ reporterId: fresh("r"), reportedId: uid, status: i % 2 ? "pending" : "reviewing", createdAt: Timestamp.now() });
  }
  assert.deepEqual(await userDoc(uid), before, "nothing wrote to the account");
  await withdraw(uid);
  const identity = await identityDoc(email);
  assert.deepEqual([...(identity?.openCaseIds as string[])].sort(), [...reportIds].sort());
  assert.equal(identity?.status, "none");
  assert.deepEqual(identity?.sanctions, {});
  const newUid = fresh("u_new");
  const hook = await register(email, newUid);
  assert.equal(hook.refused, false);
  assert.equal(hook.restriction.state, "none");
  assert.equal(classifyAccountState(await userDoc(newUid)), "active");
  assert.equal((await probe(email, newUid)).refused, false);
});

test("withdrawal during an investigation: an operator-set restriction follows the mailbox until it is cleared; a registration-refusing one refuses", async () => {
  // suspend_account, set on a live account that then withdraws
  const uid = fresh("u_inv");
  const email = mailbox("inv");
  await seedAccount(uid, email);
  const restrictionId = fresh("san");
  const set = await setInvestigationRestriction(db, {
    sanctionId: restrictionId, subject: { uid }, categoryCode: "under_review",
    effect: "suspend_account", endConditionCode: "case_closed", sourceReportId: fresh("rep"),
  });
  assert.equal(set.appliedToUid, uid);
  assert.equal(set.enforcement, "revoke_tokens", "the sign-in stays possible so the user can read the notice and appeal");
  const restricted = await userDoc(uid);
  assert.equal(restricted?.moderationActionType, "investigation_restriction");
  assert.equal(classifyAccountState(restricted), "suspended");
  assert.equal((await sanctionDoc(restrictionId))?.retentionCategory, "open_case_evidence");
  assert.equal((await sanctionDoc(restrictionId))?.endConditionCode, "case_closed");

  await withdraw(uid);
  const newUid = fresh("u_new");
  const hook = await register(email, newUid);
  assert.equal(hook.refused, false);
  assert.equal((await userDoc(newUid))?.moderationActionType, "investigation_restriction");
  assert.equal(classifyAccountState(await userDoc(newUid)), "suspended");
  const cleared = await clearInvestigationRestriction(db, restrictionId);
  assert.deepEqual(cleared, { lifted: true, kind: "investigation_restriction", restoredUid: newUid, enforcement: "none" });
  assert.equal(classifyAccountState(await userDoc(newUid)), "active");

  // refuse_registration, set on a withdrawn identity
  const uid2 = fresh("u_inv2");
  const email2 = mailbox("inv2");
  await seedAccount(uid2, email2);
  await withdraw(uid2);
  const refuseId = fresh("san");
  const endsAtMs = Date.now() + 14 * DAY;
  await setInvestigationRestriction(db, {
    sanctionId: refuseId, subject: { uid: uid2 }, categoryCode: "under_review",
    effect: "refuse_registration", endConditionCode: "case_closed", endsAtMs,
  });
  assert.equal((await register(email2, fresh("u_new"))).refused, true);
  assert.equal((await probe(email2, fresh("u_new"))).refused, true);
  const history = await listIdentityCaseHistory(db, { uid: uid2 });
  assert.equal(history?.registrationRefused, true);
  assert.equal(history?.guardStatus, "active");
  // It ends by its own end time…
  assert.equal((await register(email2, fresh("u_late"), endsAtMs)).refused, false);
  // …or when the operator clears it.
  const uid3 = fresh("u_inv3");
  const email3 = mailbox("inv3");
  await seedAccount(uid3, email3);
  await withdraw(uid3);
  const openEnded = fresh("san");
  await setInvestigationRestriction(db, {
    sanctionId: openEnded, subject: { identityId: idOf(email3) }, categoryCode: "under_review",
    effect: "refuse_registration", endConditionCode: "case_closed",
  });
  assert.equal((await register(email3, fresh("u_new"))).refused, true);
  assert.equal((await clearInvestigationRestriction(db, openEnded)).lifted, true);
  assert.equal((await register(email3, fresh("u_new"))).refused, false);
});

test("warnings and confirmed violations: valid for one year, linked to every later uid of the mailbox, never a restriction", async () => {
  const uid = fresh("u_warn");
  const email = mailbox("warn");
  await seedAccount(uid, email);
  const warningId = fresh("san");
  const violationId = fresh("san");
  const warned = await recordSafetyWarning(db, { sanctionId: warningId, subject: { uid }, categoryCode: "rude_language" }, { nowMs: T0 });
  assert.deepEqual(warned, {
    sanctionId: warningId, created: true, kind: "warning", endsAtMs: null, identityId: idOf(email), appliedToUid: null, enforcement: "none",
  });
  await confirmSafetySanction(db, { sanctionId: violationId, subject: { uid }, kind: "confirmed_violation", categoryCode: "no_show" }, { nowMs: T0 + DAY });
  assert.equal(classifyAccountState(await userDoc(uid)), "active");
  assert.equal((await userDoc(uid))?.moderationSanctionId, undefined);

  await withdraw(uid, T0 + 2 * DAY);
  const second = fresh("u_warn2");
  assert.equal((await register(email, second, T0 + 3 * DAY)).restriction.state, "none");
  await withdraw(second, T0 + 4 * DAY);
  const third = fresh("u_warn3");
  await register(email, third, T0 + 5 * DAY);

  const history = await listIdentityCaseHistory(db, { uid: third }, { nowMs: T0 + 6 * DAY });
  assert.deepEqual(history?.priorUids, [uid, second], "repeated withdraw / re-register is visible to the operator");
  assert.equal(history?.withdrawalCount, 2);
  assert.equal(history?.currentUid, third);
  assert.deepEqual(history?.sanctions.map((s) => [s.sanctionId, s.valid, s.inForce]).sort(), [[violationId, true, false], [warningId, true, false]].sort());
  assert.equal(history?.restriction.state, "none");
  assert.equal(history?.registrationRefused, false);
  assert.equal(history?.retention?.retentionCategory, "confirmed_violation");
  assert.equal(history?.retention?.expiresAtMs, addYearsMs(T0 + DAY, 1), "kept until the LAST obligation ends");

  // The same history by a withdrawn uid and by the identity id.
  assert.equal((await listIdentityCaseHistory(db, { uid }))?.identityId, idOf(email));
  assert.equal((await listIdentityCaseHistory(db, { identityId: idOf(email) }))?.currentUid, third);
  assert.equal(await listIdentityCaseHistory(db, { uid: fresh("u_nobody") }), null);
  assert.equal(await listIdentityCaseHistory(db, { identityId: "not-an-identity" }), null);

  // One year on: exactly at the boundary the warning is no longer valid.
  const atBoundary = await listIdentityCaseHistory(db, { uid: third }, { nowMs: addYearsMs(T0, 1) });
  const byId = Object.fromEntries((atBoundary?.sanctions ?? []).map((s) => [s.sanctionId, s.valid]));
  assert.equal(byId[warningId], false);
  assert.equal(byId[violationId], true, "confirmed a day later: still valid for a day");
  const before = await listIdentityCaseHistory(db, { uid: third }, { nowMs: addYearsMs(T0, 1) - 1 });
  assert.equal(before?.sanctions.find((s) => s.sanctionId === warningId)?.valid, true);
});

test("a remaining suspension is inherited with its ORIGINAL end across two withdrawals; once ended, the next sign-in normalises the account", async () => {
  const first = fresh("u_s1");
  const email = mailbox("inherit");
  await seedAccount(first, email);
  const sanctionId = fresh("san");
  const endsAtMs = T0 + 10 * DAY;
  await confirmSafetySanction(db, { sanctionId, subject: { uid: first }, kind: "suspension", categoryCode: "harassment", endsAtMs }, { nowMs: T0 });
  assert.equal(classifyAccountState(await userDoc(first), T0 + DAY), "suspended");

  await withdraw(first, T0 + DAY);
  const second = fresh("u_s2");
  await register(email, second, T0 + 2 * DAY);
  assert.equal(millis((await userDoc(second))?.suspensionEndsAt), endsAtMs);
  await withdraw(second, T0 + 3 * DAY);
  const third = fresh("u_s3");
  const hook = await register(email, third, T0 + 4 * DAY);
  assert.equal(hook.restriction.state, "suspended");
  const data = await userDoc(third);
  assert.equal(millis(data?.suspensionEndsAt), endsAtMs, "withdrawing twice neither shortens nor restarts the suspension");
  assert.equal(data?.moderationActionType, "temporary_suspension");
  assert.equal(classifyAccountState(data, endsAtMs - 1), "suspended");
  assert.equal(classifyAccountState(data, endsAtMs), "active");
  const identity = await identityDoc(email);
  assert.deepEqual(identity?.priorUids, [first, second]);
  assert.equal(identity?.withdrawalCount, 2);
  assert.equal(identity?.retentionCategory, "suspension_record");
  assert.equal(millis(identity?.expiresAt), addYearsMs(endsAtMs, 1), "1 year after the suspension ENDS");

  // Sign-in after the end: the stored document is normalised, the record stays.
  const signIn = await register(email, third, endsAtMs);
  assert.equal(signIn.refused, false);
  assert.equal(signIn.restriction.state, "none");
  const normalised = await userDoc(third);
  assert.equal(normalised?.status, "active");
  assert.equal(normalised?.loginDisabled, false);
  assert.equal(normalised?.isActive, true);
  assert.equal(normalised?.suspensionEndsAt, undefined);
  assert.ok(await sanctionDoc(sanctionId));
  // A registration after the end gets nothing.
  await withdraw(third, endsAtMs + DAY);
  const fourth = fresh("u_s4");
  assert.equal((await register(email, fourth, endsAtMs + 2 * DAY)).restriction.state, "none");
  assert.equal(classifyAccountState(await userDoc(fourth), endsAtMs + 2 * DAY), "active");
});

test("appeals: stored once per day per subject, listed for the operator, rejected changes nothing, accepted lifts and restores", async () => {
  const text = "조치가 잘못되었다고 생각합니다. 다시 확인해 주세요.";
  // a live, suspended account
  const uid = fresh("u_ap");
  const email = mailbox("ap");
  await seedAccount(uid, email);
  const sanctionId = fresh("san");
  await confirmSafetySanction(db, { sanctionId, subject: { uid }, kind: "suspension", categoryCode: "harassment" }, { nowMs: T0 });
  const account = async () => ({
    proof: "account_session" as const, uid, userData: await userDoc(uid), mailbox: email, partition: "production" as const, text,
  });
  assert.equal(await submitSafetyAppeal(db, await account(), { nowMs: T0 }), "stored");
  assert.equal(await submitSafetyAppeal(db, await account(), { nowMs: T0 + 1000 }), "rate_limited");
  assert.equal(await submitSafetyAppeal(db, await account(), { nowMs: T0 + DAY }), "stored", "one per calendar day");
  const mine = await listSafetyAppealsOfIdentity(db, idOf(email));
  assert.equal(mine.length, 2);
  for (const appeal of mine) {
    assert.equal(appeal.status, "open");
    assert.equal(appeal.subjectKind, "suspension");
    assert.deepEqual(appeal.sanctionIds, [sanctionId]);
    assert.equal(appeal.uid, uid);
    assert.equal(appeal.text, text);
  }
  const queue = await listSafetyAppeals(db, { status: "open", limit: 100 });
  for (const appeal of mine) assert.ok(queue.appeals.some((entry) => entry.appealId === appeal.appealId), "in the operator queue");
  const stored = (await db.collection(SAFETY_APPEAL_COLLECTION).doc(mine[0].appealId).get()).data() ?? {};
  assert.equal(JSON.stringify(stored).includes(email.split("@")[0]), false, "no mailbox on the appeal");
  assert.equal(stored.retentionCategory, "open_case_evidence");

  const rejected = await decideSafetyAppeal(db, { appealId: mine[0].appealId, decision: "rejected", auditLogId: fresh("audit") });
  assert.deepEqual(rejected, { decided: true, status: "rejected", lifts: [] });
  assert.equal(classifyAccountState(await userDoc(uid)), "suspended");
  const accepted = await decideSafetyAppeal(db, { appealId: mine[1].appealId, decision: "accepted", liftDisposition: "overturned" });
  assert.equal(accepted.decided, true);
  assert.deepEqual(accepted.lifts, [{ sanctionId, lifted: true, kind: "suspension", restoredUid: uid, enforcement: "enable_sign_in" }]);
  assert.equal(classifyAccountState(await userDoc(uid)), "active");
  assert.equal((await sanctionDoc(sanctionId))?.retentionCategory, "unsubstantiated_report");
  const again = await decideSafetyAppeal(db, { appealId: mine[1].appealId, decision: "accepted" });
  assert.equal(again.decided, false);
  assert.equal(again.status, "accepted");
  assert.deepEqual(await decideSafetyAppeal(db, { appealId: fresh("ap_unknown"), decision: "accepted" }), { decided: false, status: null, lifts: [] });
  assert.equal(await submitSafetyAppeal(db, await account(), { nowMs: T0 + 2 * DAY }), "nothing_to_appeal", "nothing left to appeal");

  // a withdrawn, banned user proves the mailbox and appeals; clemency lets the mailbox register again
  const banned = fresh("u_apban");
  const bannedEmail = mailbox("apban");
  await seedAccount(banned, bannedEmail);
  const banId = fresh("san");
  await confirmSafetySanction(db, { sanctionId: banId, subject: { uid: banned }, kind: "permanent_ban", categoryCode: "violence" });
  await withdraw(banned);
  assert.equal((await register(bannedEmail, fresh("u_new"))).refused, true);
  const mailboxProof = { proof: "mailbox_session" as const, uid: null, userData: null, mailbox: bannedEmail, partition: "production" as const, text };
  assert.equal(await submitSafetyAppeal(db, mailboxProof), "stored");
  const [banAppeal] = await listSafetyAppealsOfIdentity(db, idOf(bannedEmail));
  assert.equal(banAppeal.subjectKind, "permanent_ban");
  assert.equal(banAppeal.uid, null);
  const lifted = await decideSafetyAppeal(db, { appealId: banAppeal.appealId, decision: "accepted" });
  assert.deepEqual(lifted.lifts, [{ sanctionId: banId, lifted: true, kind: "permanent_ban", restoredUid: null, enforcement: "none" }]);
  assert.equal(await userDoc(banned), null, "lifting a ban restores no deleted account");
  assert.equal((await register(bannedEmail, fresh("u_back"))).refused, false);
  assert.equal((await sanctionDoc(banId))?.retentionCategory, "confirmed_violation", "a ban lifted by clemency stays a confirmed violation for its year");

  // nothing on record
  assert.equal(await submitSafetyAppeal(db, { ...mailboxProof, mailbox: mailbox("apclean") }), "nothing_to_appeal");
});

test("block carry-over: a live blocker, a counterpart that also withdrew, and a counterpart that is gone for good", async () => {
  const a = fresh("u_bA");
  const b = fresh("u_bB");
  const c = fresh("u_bC");
  const gone = fresh("u_bGone");
  const emailA = mailbox("blocka");
  const emailB = mailbox("blockb");
  await seedAccount(a, emailA);
  await seedAccount(b, emailB);
  await seedAccount(c, mailbox("blockc"));
  await seedAccount(gone, null);
  const blockedAt = T0 - 20 * DAY;
  await block(a, b, "report", "report_mutual", blockedAt); // A reported B
  await block(c, a, "report", "report_mutual", blockedAt); // C reported A
  await block(a, gone, "contacts", "contacts", blockedAt);

  await withdraw(a);
  const edgesA = db.collection(SAFETY_BLOCK_CARRYOVER_COLLECTION).doc(idOf(emailA)).collection("edges");
  assert.deepEqual((await edgesA.get()).docs.map((d) => d.id).sort(), [`u_${b}`, `u_${c}`, `u_${gone}`].sort());
  const edgeText = JSON.stringify((await edgesA.get()).docs.map((d) => d.data()));
  assert.equal(edgeText.includes("nick-"), false, "an edge carries uids and block metadata only");
  assert.equal(await blockDoc(c, a), null);
  await db.collection("users").doc(gone).delete(); // removed without an identity

  await withdraw(b); // B's own block documents went with A's deletion
  const edgesB = db.collection(SAFETY_BLOCK_CARRYOVER_COLLECTION).doc(idOf(emailB)).collection("edges");
  assert.deepEqual((await edgesB.get()).docs.map((d) => d.id), [`i_${idOf(emailA)}`], "B's identity mirrors the edge");
  assert.ok((await edgesA.get()).docs.some((d) => d.id === `i_${idOf(emailB)}`), "A's edge now points at B's identity, not at a dead uid");
  assert.equal((await edgesA.get()).docs.some((d) => d.id === `u_${b}`), false);

  // A returns: blocked with C at once; the edge to B waits; the dead uid is dropped.
  const a2 = fresh("u_bA2");
  const hookA = await register(emailA, a2);
  assert.equal(hookA.carryoverPending, true);
  const fromC = await blockDoc(c, a2);
  assert.deepEqual([fromC?.fromUserId, fromC?.toUserId, fromC?.source], [c, a2, "report"]);
  assert.equal(millis(fromC?.createdAt), blockedAt, "the original block time");
  assert.equal((await blockDoc(a2, c))?.source, "report_mutual");
  assert.equal(await blockDoc(a2, gone), null);
  assert.deepEqual((await edgesA.get()).docs.map((d) => d.id), [`i_${idOf(emailB)}`]);
  assert.equal((await identityDoc(emailA))?.blockCarryoverPendingUid, null);
  assert.equal((await identityDoc(emailA))?.hasBlockCarryover, true);

  // B returns: the pair is blocked again, directions preserved, nothing left behind.
  const b2 = fresh("u_bB2");
  await register(emailB, b2);
  const forward = await blockDoc(a2, b2);
  const reverse = await blockDoc(b2, a2);
  assert.deepEqual([forward?.source, reverse?.source], ["report", "report_mutual"]);
  assert.deepEqual(Object.keys(forward ?? {}).sort(), ["createdAt", "dataPartition", "fromUserId", "reason", "reviewFixture", "source", "toUserId"]);
  for (const prior of [`"${a}"`, `"${b}"`]) {
    assert.equal(JSON.stringify([forward, reverse, fromC]).includes(prior), false, "no prior uid on a re-created block");
  }
  assert.equal((await edgesA.get()).size, 0);
  assert.equal((await edgesB.get()).size, 0);
  assert.equal((await identityDoc(emailB))?.hasBlockCarryover, false);
});

test("Play Review partition isolation: an identity, its sanctions and its lookups never cross into production", async () => {
  const email = mailbox("part");
  const reviewUid = fresh("u_rev");
  await seedAccount(reviewUid, email, { dataPartition: "play_review" });
  const banId = fresh("san");
  const confirmed = await confirmSafetySanction(db, { sanctionId: banId, subject: { uid: reviewUid }, kind: "permanent_ban", categoryCode: "review_fixture" });
  assert.equal(confirmed.identityId, idOf(email, "play_review"));
  assert.notEqual(idOf(email, "play_review"), idOf(email, "production"));
  assert.equal((await sanctionDoc(banId))?.dataPartition, "play_review");
  await withdraw(reviewUid);
  assert.equal((await identityDoc(email, "play_review"))?.dataPartition, "play_review");
  assert.equal(await identityDoc(email, "production"), null);

  const productionUid = fresh("u_prod");
  const hook = await register(email, productionUid);
  assert.equal(hook.refused, false);
  assert.equal(classifyAccountState(await userDoc(productionUid)), "active");
  assert.equal((await identityDoc(email, "play_review"))?.currentUid, null);
  assert.equal(await resolveSafetyIdentityForUid(db, productionUid), null, "a production account without history has no identity yet");
  assert.equal((await register(email, fresh("u_rev2"), Date.now(), "play_review")).refused, true, "the review partition still sees its own ban");

  // A production withdrawal of the same mailbox writes its own identity.
  await withdraw(productionUid);
  assert.equal((await identityDoc(email, "production"))?.dataPartition, "production");
  assert.deepEqual((await identityDoc(email, "production"))?.sanctions, {});
  assert.equal((await listIdentityCaseHistory(db, { uid: productionUid }))?.sanctions.length, 0);
});

test("reporter and reported stay isolated: neither identity names the other, and a filed report is not an obligation of the reporter", async () => {
  const reporter = fresh("u_reporter");
  const reported = fresh("u_reported");
  const reporterEmail = mailbox("reporter");
  const reportedEmail = mailbox("reportedx");
  await seedAccount(reporter, reporterEmail);
  await seedAccount(reported, reportedEmail);
  const reportRef = db.collection("reports").doc(fresh("rep"));
  await reportRef.set({ reporterId: reporter, reportedId: reported, status: "pending", createdAt: Timestamp.now() });

  await withdraw(reporter);
  await withdraw(reported);
  const reporterIdentity = await identityDoc(reporterEmail);
  const reportedIdentity = await identityDoc(reportedEmail);
  assert.deepEqual(reporterIdentity?.openCaseIds, [], "the reporter's identity is an ordinary 30-day one");
  assert.equal(reporterIdentity?.retentionCategory, "ordinary_withdrawal_identity");
  assert.deepEqual(reportedIdentity?.openCaseIds, [reportRef.id]);
  assert.equal(JSON.stringify(reporterIdentity).includes(reported), false);
  assert.equal(JSON.stringify(reporterIdentity).includes(idOf(reportedEmail)), false);
  assert.equal(JSON.stringify(reportedIdentity).includes(reporter), false);
  assert.equal(JSON.stringify(reportedIdentity).includes(idOf(reporterEmail)), false);
  const history = await listIdentityCaseHistory(db, { uid: reported });
  assert.equal(JSON.stringify(history).includes(reporter), false, "the case history of the reported names no reporter");
  // A sanction on the reported changes nothing for the reporter.
  await confirmSafetySanction(db, { sanctionId: fresh("san"), subject: { uid: reported }, kind: "permanent_ban", categoryCode: "harassment", sourceReportId: reportRef.id });
  assert.equal((await register(reporterEmail, fresh("u_new"))).refused, false);
  assert.equal((await register(reportedEmail, fresh("u_new"))).refused, true);
});

test("legal hold: set with a basis code, an owner and a review date; cleared explicitly; nothing free-text", async () => {
  const uid = fresh("u_hold");
  const email = mailbox("hold");
  await seedAccount(uid, email);
  await withdraw(uid);
  const identityId = idOf(email);
  const reviewAtMs = Date.now() + 90 * DAY;
  assert.equal(await setIdentityLegalHold(db, { identityId, basisCode: "police_request", ownerId: "owner_1", reviewAtMs }), true);
  const held = await identityDoc(email);
  assert.equal(held?.legalHold, true);
  assert.equal(held?.retentionCategory, "serious_incident_evidence");
  assert.equal(held?.purgeStatus, "blocked_legal_hold");
  assert.equal(held?.expiresAt, null);
  assert.equal(millis(held?.reviewRequiredAt), reviewAtMs);
  assert.equal((await listIdentityCaseHistory(db, { identityId }))?.legalHold, true);

  for (const bad of [
    { identityId, basisCode: "Police said: keep it", ownerId: "owner_1", reviewAtMs },
    { identityId, basisCode: "police_request", ownerId: "owner 1", reviewAtMs },
    { identityId, basisCode: "police_request", ownerId: "owner_1", reviewAtMs: Date.now() - 1 },
    { identityId: "k1_nothex", basisCode: "police_request", ownerId: "owner_1", reviewAtMs },
  ]) {
    assert.equal((await refusal(setIdentityLegalHold(db, bad))).code, "invalid-argument");
  }
  assert.equal(await clearIdentityLegalHold(db, identityId), true);
  assert.equal(await clearIdentityLegalHold(db, identityId), false);
  const cleared = await identityDoc(email);
  assert.equal(cleared?.legalHold, false);
  assert.equal(cleared?.retentionCategory, "ordinary_withdrawal_identity");
});

test("input rules: codes instead of free text, end times only where they apply, unknown subjects refused, an account without a mailbox is sanctioned without an identity", async () => {
  const uid = fresh("u_rules");
  const email = mailbox("rules");
  await seedAccount(uid, email);
  const base = { sanctionId: fresh("san"), subject: { uid }, kind: "suspension" as const, categoryCode: "harassment" };
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ sanctionId: "has space" }, "sanction_id_invalid"],
    [{ categoryCode: "He insulted me: details…" }, "category_code_invalid"],
    [{ kind: "shadow_ban" }, "sanction_kind_invalid"],
    [{ endsAtMs: Date.now() - 1 }, "ends_at_not_in_future"],
    [{ kind: "warning", endsAtMs: Date.now() + DAY }, "ends_at_not_applicable"],
    [{ kind: "permanent_ban", endsAtMs: Date.now() + DAY }, "ends_at_not_applicable"],
    [{ effect: "suspend_account" }, "restriction_fields_not_applicable"],
    [{ kind: "investigation_restriction" }, "restriction_effect_required"],
    [{ kind: "investigation_restriction", effect: "suspend_account" }, "restriction_end_condition_required"],
    [{ sourceReportId: "a/b" }, "reference_id_invalid"],
    [{ subject: { uid: "a/b" } }, "uid_invalid"],
    [{ subject: { identityId: "nope" } }, "identity_id_invalid"],
  ];
  for (const [patch, detail] of cases) {
    assert.deepEqual(
      await refusal(confirmSafetySanction(db, { ...base, ...patch } as never)),
      { code: "invalid-argument", detail },
      detail
    );
  }
  assert.deepEqual(
    await refusal(confirmSafetySanction(db, { ...base, subject: { uid: fresh("u_nobody") } })),
    { code: "not-found", detail: "safety_subject_not_found" }
  );
  assert.equal(classifyAccountState(await userDoc(uid)), "active", "no refused call wrote anything");
  assert.equal(await identityDoc(email), null);

  // No verified mailbox: the account is still sanctioned; there is no identity to follow it (stated limit).
  const bare = fresh("u_bare");
  await seedAccount(bare, null);
  const sanctionId = fresh("san");
  const confirmed = await confirmSafetySanction(db, { sanctionId, subject: { uid: bare }, kind: "permanent_ban", categoryCode: "violence" });
  assert.deepEqual(confirmed, {
    sanctionId, created: true, kind: "permanent_ban", endsAtMs: null, identityId: null, appliedToUid: bare, enforcement: "disable_sign_in",
  });
  assert.equal(classifyAccountState(await userDoc(bare)), "banned");
  assert.equal((await sanctionDoc(sanctionId))?.identityId, null);
  const { locked } = await withdraw(bare);
  assert.equal(locked.outcome, "sanctioned_without_mailbox");
  assert.equal(locked.identityRef, null);
});

test("key not configured: confirming for an account that has a mailbox fails closed and writes nothing; an identity id needs no key", async () => {
  const uid = fresh("u_nokey");
  const email = mailbox("nokey");
  await seedAccount(uid, email);
  const withdrawn = fresh("u_nokey_w");
  const withdrawnEmail = mailbox("nokeyw");
  await seedAccount(withdrawn, withdrawnEmail);
  await withdraw(withdrawn);
  delete process.env.SANCTION_IDENTITY_HMAC_KEY;
  try {
    assert.deepEqual(
      await refusal(confirmSafetySanction(db, { sanctionId: fresh("san"), subject: { uid }, kind: "permanent_ban", categoryCode: "violence" })),
      { code: "unavailable", detail: "sanction_registry_unavailable" }
    );
    assert.equal(classifyAccountState(await userDoc(uid)), "active");
    assert.equal((await db.collection(SAFETY_SANCTION_COLLECTION).where("subjectUid", "==", uid).get()).size, 0);
    // The operator can still act on a withdrawn identity it already resolved.
    const byIdentity = await confirmSafetySanction(db, { sanctionId: fresh("san"), subject: { uid: withdrawn }, kind: "permanent_ban", categoryCode: "violence" });
    assert.equal(byIdentity.identityId, idOf(withdrawnEmail));
  } finally {
    process.env.SANCTION_IDENTITY_HMAC_KEY = HMAC_KEY;
  }
});
