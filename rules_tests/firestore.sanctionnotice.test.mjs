/**
 * FND-MOD2-5 — what a sanctioned account can learn about its sanction.
 *
 * users/{uid} is readable by its owner only. The console writes on it a fixed
 * category code, the start, (for a timed sanction) the end and where to
 * appeal; the operator's free text lives on moderation_audit_logs, which no
 * client session can read. The notice fields are server-written: the owner can
 * neither forge nor clear them, whatever the account state.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  assertFails,
  assertSucceeds,
  anon,
  getTestEnv,
  kakaoSession,
  seedActiveUser,
  withClearedDb,
} from "./helpers.mjs";

import {
  Timestamp,
  collection,
  deleteField,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where,
} from "firebase/firestore";

const OWNER = "kakao_sanctioned_owner";
const OTHER = "kakao_other_user";
const REPORTER = "kakao_reporter_of_owner";
const OPERATOR = "kakao_operator_uid";
const WORDS = "reporter kakao_reporter_of_owner sent screenshots";
const NOTICE = {
  moderationActionType: "indefinite_suspension",
  moderationCategoryCode: "harassment",
  moderationAppealChannel: "in_app_appeal",
  moderationSanctionId: "audit_sanction_1",
};
const NOTICE_FIELDS = [
  "moderationActionType", "moderationCategoryCode", "moderationAppealChannel", "moderationSanctionId",
  "moderationActionedAt", "suspensionEndsAt", "moderationActionReason", "moderationRestoreReason",
];

async function seed(db) {
  await seedActiveUser(db, OWNER, {
    status: "suspended", loginDisabled: true, isActive: false, isStudentVerified: true,
    ...NOTICE, moderationActionedAt: Timestamp.fromMillis(Date.UTC(2026, 11, 1)),
  });
  await seedActiveUser(db, OTHER, { isStudentVerified: true });
  await seedActiveUser(db, REPORTER, { isStudentVerified: true });
  await setDoc(doc(db, "moderation_audit_logs", "audit_sanction_1"), {
    type: "indefinite_suspension", reportedId: OWNER, reportId: `account_${REPORTER}_${OWNER}`,
    reason: WORDS, categoryCode: "harassment", actorId: OPERATOR,
  });
  await setDoc(doc(db, "reports", `account_${REPORTER}_${OWNER}`), {
    reporterId: REPORTER, reportedId: OWNER, status: "actioned", actionReason: WORDS, actionCategoryCode: "harassment",
  });
}

test.after(async () => (await getTestEnv()).cleanup());

test("the owner reads the notice (code, start, appeal channel) and nothing that names the reporter, the operator or the operator's words", async () => {
  await withClearedDb(seed);
  const owner = await kakaoSession(OWNER);
  const snapshot = await assertSucceeds(getDoc(doc(owner, "users", OWNER)));
  const data = snapshot.data();
  assert.equal(data.moderationCategoryCode, "harassment");
  assert.equal(data.moderationAppealChannel, "in_app_appeal");
  assert.equal(data.moderationActionType, "indefinite_suspension");
  assert.ok(data.moderationActionedAt instanceof Timestamp);
  const stored = JSON.stringify(data);
  for (const secret of [REPORTER, OPERATOR, "screenshots"]) assert.ok(!stored.includes(secret), secret);
  for (const key of Object.keys(data)) assert.ok(!/reporter|reportId|operator|actor|ActionedBy|RestoredBy|Reason$/.test(key), key);

  // the detailed record is not reachable by the sanctioned account, by id or by query
  await assertFails(getDoc(doc(owner, "moderation_audit_logs", "audit_sanction_1")));
  await assertFails(getDocs(query(collection(owner, "moderation_audit_logs"), where("reportedId", "==", OWNER))));
  await assertFails(getDoc(doc(owner, "reports", `account_${REPORTER}_${OWNER}`)));
  await assertFails(getDocs(query(collection(owner, "reports"), where("reportedId", "==", OWNER))));
});

test("nobody else reads the notice: another user, the reporter, a signed-out client; no list", async () => {
  await withClearedDb(seed);
  for (const session of [await kakaoSession(OTHER), await kakaoSession(REPORTER), await anon()]) {
    await assertFails(getDoc(doc(session, "users", OWNER)));
    await assertFails(getDocs(query(collection(session, "users"), where("moderationCategoryCode", "==", "harassment"))));
    await assertFails(getDocs(query(collection(session, "users"), where("status", "==", "suspended"))));
  }
  await assertFails(getDocs(collection(await kakaoSession(OWNER), "users")));
});

test("the notice is server-written: the owner can neither forge nor clear any of its fields, sanctioned or active", async () => {
  for (const state of ["suspended", "active"]) {
    await withClearedDb(async (db) => {
      await seed(db);
      if (state === "active") {
        await setDoc(doc(db, "users", OWNER), { status: "active", loginDisabled: false, isActive: true }, { merge: true });
      }
    });
    const owner = await kakaoSession(OWNER);
    const ref = doc(owner, "users", OWNER);
    for (const field of NOTICE_FIELDS) {
      await assertFails(updateDoc(ref, { [field]: "forged", updatedAt: new Date() }), `${state}: set ${field}`);
    }
    // clearing a field that is there (deleting an absent one is not a change)
    for (const field of [...Object.keys(NOTICE), "moderationActionedAt"]) {
      await assertFails(updateDoc(ref, { [field]: deleteField(), privacySettings: {} }), `${state}: clear ${field}`);
    }
    await assertFails(updateDoc(ref, { suspensionEndsAt: Timestamp.fromMillis(1), updatedAt: new Date() }));
    if (state === "suspended") await assertFails(updateDoc(ref, { status: "active", loginDisabled: false, isActive: true }));
  }
});

test("legacy document: free text an older console build left is still only the owner's to read, and not the owner's to edit", async () => {
  await withClearedDb(async (db) => {
    await seed(db);
    await setDoc(doc(db, "users", OWNER), { moderationActionReason: "legacy operator words" }, { merge: true });
  });
  const owner = await kakaoSession(OWNER);
  // readable as before (the migration removes the text; rules cannot hide one field)
  await assertSucceeds(getDoc(doc(owner, "users", OWNER)));
  await assertFails(getDoc(doc(await kakaoSession(OTHER), "users", OWNER)));
  await assertFails(updateDoc(doc(owner, "users", OWNER), { moderationActionReason: deleteField() }));
});
