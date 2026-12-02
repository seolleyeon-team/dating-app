/**
 * RES-12 / RES-24 — the moderation console's records are server-only.
 *
 * `moderation_audit_logs` is the only place an operator's uid is stored,
 * `moderation_alerts` names reported accounts, and
 * `moderation_content_hide_jobs` names a sanctioned author. No client session
 * — signed out, an ordinary user, the reporter, the reported account, a Play
 * Review session or a session carrying an `admin` claim — may read, list or
 * write any of them, and `reports` stays closed as well.
 */
import test from "node:test";

import {
  appSession,
  assertFails,
  getTestEnv,
  kakaoSession,
  seedActiveUser,
  withClearedDb,
} from "./helpers.mjs";

import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where,
} from "firebase/firestore";

const REPORTER = "kakao_reporter";
const REPORTED = "kakao_reported";
const OPERATOR = "ops_operator";

const SERVER_ONLY = [
  ["moderation_audit_logs", "log_1", { type: "report_actioned", reportId: "r1", operatorId: OPERATOR, reportedId: REPORTED }],
  ["moderation_alerts", "r1_overdue_h03", { reportId: "r1", queue: "account", overdueBucket: "h03", reportedId: REPORTED }],
  ["moderation_content_hide_jobs", "hide_s1", { authorUid: REPORTED, phase: "posts", hiddenPosts: 3 }],
  ["reports", "r1", { reporterId: REPORTER, reportedId: REPORTED, reportKind: "account", status: "pending" }],
];

test.after(async () => {
  const env = await getTestEnv();
  await env.cleanup();
});

test("moderation records and reports are unreadable and unwritable for every client session", async () => {
  await withClearedDb(async (db) => {
    await seedActiveUser(db, REPORTER);
    await seedActiveUser(db, REPORTED);
    await seedActiveUser(db, OPERATOR);
    for (const [name, id, data] of SERVER_ONLY) {
      await setDoc(doc(db, name, id), data);
    }
  });
  const env = await getTestEnv();
  const sessions = [
    env.unauthenticatedContext().firestore(),
    await kakaoSession(REPORTER),
    await appSession(REPORTER),
    await appSession(REPORTED),
    env.authenticatedContext("play-reviewer-v1", { appSession: true, playReviewer: true, dataPartition: "play_review" }).firestore(),
    // A custom claim alone is not a way in: the console is a callable.
    env.authenticatedContext(OPERATOR, { admin: true, moderator: true, appSession: true }).firestore(),
  ];
  for (const session of sessions) {
    for (const [name, id] of SERVER_ONLY) {
      await assertFails(getDoc(doc(session, name, id)));
      await assertFails(getDocs(collection(session, name)));
      // A query narrowed to the caller's own uid is still a list on a closed collection.
      await assertFails(getDocs(query(collection(session, name), where("reportedId", "==", REPORTED))));
      await assertFails(getDocs(query(collection(session, name), where("reporterId", "==", REPORTER))));
      await assertFails(setDoc(doc(session, name, `${id}_new`), { status: "dismissed" }));
      await assertFails(updateDoc(doc(session, name, id), { status: "dismissed" }));
      await assertFails(deleteDoc(doc(session, name, id)));
    }
  }
});
