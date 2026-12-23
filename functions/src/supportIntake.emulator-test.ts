/**
 * AUD-13 / T05 / T06 — support intake on the real Firestore engine, through
 * the real index exports (`submitInquiry`, `submitIssueReport`).
 *
 *   - one request id = one receipt: a retry, a double tap and a concurrent
 *     burst of the same request answer the SAME receipt and create one case,
 *     one room message and one counter step;
 *   - nothing is lost and nothing is duplicated with 0, 1 and 3 active
 *     operators (and with an operator whose profile is unusable);
 *   - the filer's own message is never the filer's unread; the operator is
 *     counted exactly once, also when the message trigger is delivered twice;
 *   - who may file and how often (account state, verification, daily bound).
 *
 * This suite owns the `admin` collection of its emulator project (it decides
 * how many operators are active): give it a project / session of its own.
 *
 * Run (repo root, JDK 21):
 *   bash .tmp/lead-tools/bin/emu.sh firestore demo-rights-support \
 *     "node --test functions/.audit-lib-rights/supportIntake.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { getFirestore } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}

// index.ts performs initializeApp(); only import here.
import { submitInquiry, submitIssueReport } from "./index";
import { accountMessageUnread } from "./chatUnread";
import {
  SUPPORT_DAILY_CASE_LIMIT,
  buildSupportRoomId,
  fileSupportCase,
  supportCaseId,
} from "./supportOperations";

type Runnable = { run: (request: unknown) => Promise<unknown> };
type Receipt = {
  caseId: string;
  receiptNumber: string;
  supportRoomId: string | null;
  duplicate: boolean;
  assignment: string;
};
const db = getFirestore();
let seq = 0;
const fresh = (p: string) => `${p}_supint_${Date.now().toString(36)}_${++seq}`;
const requestId = () => `req-${Date.now().toString(36)}-${(++seq).toString().padStart(8, "0")}`;

async function seedUser(uid: string, extra: Record<string, unknown> = {}) {
  await db.collection("users").doc(uid).set({
    kakaoUserId: uid,
    isStudentVerified: true,
    studentEmail: `${uid}@yonsei.ac.kr`,
    nickname: `nick_${uid.slice(-4)}`,
    status: "active",
    isActive: true,
    ...extra,
  });
}

/** Exactly these operators are active afterwards. */
async function setOperators(count: number, options: { usableProfile?: boolean } = {}): Promise<string[]> {
  const existing = await db.collection("admin").get();
  const batch = db.batch();
  for (const doc of existing.docs) batch.delete(doc.ref);
  await batch.commit();
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = fresh("op");
    ids.push(id);
    await db.collection("admin").doc(id).set({ active: true });
    await db.collection("users").doc(id).set({
      nickname: "운영팀",
      status: "active",
      isActive: true,
      ...(options.usableProfile === false ? {} : { accountType: "operations" }),
    });
  }
  // An inactive operator never counts.
  await db.collection("admin").doc(fresh("op_off")).set({ active: false });
  return ids;
}

function submit(
  callable: unknown,
  uid: string,
  data: Record<string, unknown>
): Promise<Receipt> {
  return (callable as Runnable).run({ data, auth: { uid, token: {} }, rawRequest: {} }) as Promise<Receipt>;
}

const inquiry = (clientRequestId: string, extra: Record<string, unknown> = {}) => ({
  clientRequestId,
  category: "계정",
  content: "문의 내용입니다",
  allowOperationsFollowUp: true,
  sourceScreen: "settings_inquiry",
  platform: "android",
  ...extra,
});

async function failure(promise: Promise<unknown>): Promise<{ code: string; detail: unknown }> {
  try {
    await promise;
  } catch (error) {
    const e = error as { code?: string; details?: { detail?: unknown } };
    return { code: String(e.code), detail: e.details?.detail ?? null };
  }
  return { code: "ok", detail: null };
}

const casesOf = async (collection: string, field: string, uid: string) =>
  (await db.collection(collection).where(field, "==", uid).get()).docs;
const messagesOf = async (roomId: string) =>
  (await db.collection("chat_rooms").doc(roomId).collection("messages").get()).docs;

test("T05: a retry of the same request answers the same receipt and creates nothing new", async () => {
  const [operator] = await setOperators(1);
  const uid = fresh("u");
  await seedUser(uid);
  const id = requestId();

  const first = await submit(submitInquiry, uid, inquiry(id));
  assert.equal(first.duplicate, false);
  assert.equal(first.assignment, "assigned");
  assert.equal(first.receiptNumber, first.caseId);
  assert.equal(first.caseId, supportCaseId({ kind: "inquiry", subjectKey: `uid:${uid}`, clientRequestId: id }));
  assert.equal(first.supportRoomId, buildSupportRoomId(operator, uid));

  // Lost response, second tap, restarted server: the same request again —
  // even with another text (the first write is the request).
  const again = await submit(submitInquiry, uid, inquiry(id));
  const changed = await submit(submitInquiry, uid, inquiry(id, { content: "다른 내용" }));
  for (const repeat of [again, changed]) {
    assert.equal(repeat.caseId, first.caseId);
    assert.equal(repeat.supportRoomId, first.supportRoomId);
    assert.equal(repeat.duplicate, true);
    assert.equal(repeat.assignment, "assigned");
  }

  const cases = await casesOf("app_inquiries", "inquirerId", uid);
  assert.equal(cases.length, 1);
  assert.equal(cases[0].id, first.caseId);
  assert.equal(cases[0].get("content"), "문의 내용입니다");
  assert.equal(cases[0].get("channel"), "app");
  assert.equal(cases[0].get("status"), "pending");
  const messages = await messagesOf(first.supportRoomId as string);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].id, `case_${first.caseId}`);
  assert.equal((await db.collection("users").doc(uid).get()).get("supportIntake.count"), 1);
  // The raw request id is not stored.
  assert.equal(JSON.stringify(cases[0].data()).includes(id), false);
});

test("T05: a concurrent burst of one request creates one case, one message, one counter step", async () => {
  await setOperators(1);
  const uid = fresh("u");
  await seedUser(uid);
  const id = requestId();
  const results = await Promise.all(
    Array.from({ length: 6 }, () => submit(submitInquiry, uid, inquiry(id)))
  );
  assert.equal(new Set(results.map((result) => result.caseId)).size, 1);
  assert.equal(results.filter((result) => !result.duplicate).length, 1, "exactly one request created the case");
  assert.equal((await casesOf("app_inquiries", "inquirerId", uid)).length, 1);
  assert.equal((await messagesOf(results[0].supportRoomId as string)).length, 1);
  assert.equal((await db.collection("users").doc(uid).get()).get("supportIntake.count"), 1);
});

test("T05: different requests are different receipts; an inquiry and an issue report never share one", async () => {
  await setOperators(1);
  const uid = fresh("u");
  await seedUser(uid);
  const shared = requestId();
  const a = await submit(submitInquiry, uid, inquiry(requestId()));
  const b = await submit(submitInquiry, uid, inquiry(requestId()));
  const c = await submit(submitInquiry, uid, inquiry(shared));
  const d = await submit(submitIssueReport, uid, inquiry(shared));
  assert.equal(new Set([a.caseId, b.caseId, c.caseId, d.caseId]).size, 4);
  assert.equal((await casesOf("app_inquiries", "inquirerId", uid)).length, 3);
  assert.equal((await casesOf("app_issue_reports", "reporterId", uid)).length, 1);
  assert.equal((await messagesOf(a.supportRoomId as string)).length, 4);
  // Another account sending the same request id gets its own receipt.
  const other = fresh("u");
  await seedUser(other);
  const e = await submit(submitInquiry, other, inquiry(shared));
  assert.notEqual(e.caseId, c.caseId);
  assert.equal(e.duplicate, false);
});

test("AUD-13: with NO active operator the case is stored (unassigned) and nothing else is created", async () => {
  await setOperators(0);
  const uid = fresh("u");
  await seedUser(uid);
  const id = requestId();
  const receipt = await submit(submitInquiry, uid, inquiry(id));
  assert.equal(receipt.assignment, "unassigned");
  assert.equal(receipt.supportRoomId, null);
  assert.equal(receipt.duplicate, false);
  const stored = await db.collection("app_inquiries").doc(receipt.caseId).get();
  assert.equal(stored.exists, true);
  assert.equal(stored.get("assignment"), "unassigned");
  assert.equal(stored.get("status"), "pending");
  assert.equal(stored.get("allowOperationsFollowUp"), true);
  // An operator who becomes active later finds it: it is one stored case.
  await setOperators(1);
  const visibleLater = await db.collection("app_inquiries").where("assignment", "==", "unassigned").get();
  assert.ok(visibleLater.docs.some((doc) => doc.id === receipt.caseId));
  // The retry after an operator appeared is still the same receipt, and does not open a room behind the user's back.
  const again = await submit(submitInquiry, uid, inquiry(id));
  assert.equal(again.caseId, receipt.caseId);
  assert.equal(again.duplicate, true);
  assert.equal(again.supportRoomId, null);
  assert.equal((await db.collection("chat_rooms").where("userId", "==", uid).get()).size, 0);
});

test("AUD-13: with THREE active operators the case is stored once, in no room (no fan-out, nothing lost)", async () => {
  const operators = await setOperators(3);
  const uid = fresh("u");
  await seedUser(uid);
  const id = requestId();
  const receipt = await submit(submitIssueReport, uid, inquiry(id));
  const again = await submit(submitIssueReport, uid, inquiry(id));
  assert.equal(receipt.assignment, "unassigned");
  assert.equal(receipt.supportRoomId, null);
  assert.equal(again.caseId, receipt.caseId);
  assert.equal((await casesOf("app_issue_reports", "reporterId", uid)).length, 1);
  for (const operator of operators) {
    assert.equal((await db.collection("chat_rooms").doc(buildSupportRoomId(operator, uid)).get()).exists, false);
  }
});

test("AUD-13: one operator whose profile is not usable does not lose the case", async () => {
  await setOperators(1, { usableProfile: false });
  const uid = fresh("u");
  await seedUser(uid);
  const receipt = await submit(submitInquiry, uid, inquiry(requestId()));
  assert.equal(receipt.assignment, "unassigned");
  assert.equal(receipt.supportRoomId, null);
  assert.equal((await db.collection("app_inquiries").doc(receipt.caseId).get()).exists, true);
});

test("AUD-13: no follow-up wanted stores the case and opens no room, whatever the operators", async () => {
  await setOperators(1);
  const uid = fresh("u");
  await seedUser(uid);
  const receipt = await submit(submitInquiry, uid, inquiry(requestId(), { allowOperationsFollowUp: false }));
  assert.equal(receipt.assignment, "unassigned");
  assert.equal(receipt.supportRoomId, null);
  assert.equal((await db.collection("app_inquiries").doc(receipt.caseId).get()).get("allowOperationsFollowUp"), false);
});

test("T06: the filer's own case is never the filer's unread; the operator is counted exactly once", async () => {
  const [operator] = await setOperators(1);
  const uid = fresh("u");
  await seedUser(uid);
  const id = requestId();
  const first = await submit(submitInquiry, uid, inquiry(id));
  const roomId = first.supportRoomId as string;
  const [message] = await messagesOf(roomId);
  assert.equal(message.get("senderId"), uid, "the case message is the filer's own message");
  assert.equal(message.get("supportCase.submittedBy"), uid);

  // The message trigger, delivered twice (at-least-once), plus the retry of the request.
  const delivered = await accountMessageUnread(db, { roomId, messageId: message.id });
  const redelivered = await accountMessageUnread(db, { roomId, messageId: message.id });
  await submit(submitInquiry, uid, inquiry(id));
  assert.deepEqual(delivered.recipients, [operator]);
  assert.equal(redelivered.reason, "already_accounted");

  let room = (await db.collection("chat_rooms").doc(roomId).get()).data() ?? {};
  assert.equal(room.unreadCounts?.[operator], 1);
  assert.equal(room.unreadCounts?.[uid] ?? 0, 0);
  assert.equal(Object.keys(room.unreadCounts ?? {}).includes(uid), false);

  // A second, different case: the operator goes to 2, the filer stays at 0.
  const second = await submit(submitIssueReport, uid, inquiry(requestId()));
  assert.equal(second.supportRoomId, roomId);
  for (const doc of await messagesOf(roomId)) {
    await accountMessageUnread(db, { roomId, messageId: doc.id });
    await accountMessageUnread(db, { roomId, messageId: doc.id });
  }
  room = (await db.collection("chat_rooms").doc(roomId).get()).data() ?? {};
  assert.equal(room.unreadCounts?.[operator], 2);
  assert.equal(room.unreadCounts?.[uid] ?? 0, 0);
  assert.equal((await messagesOf(roomId)).length, 2);
});

test("AUD-13 bound: a malformed or missing request id is refused before anything is written", async () => {
  await setOperators(1);
  const uid = fresh("u");
  await seedUser(uid);
  for (const bad of [undefined, "", "short", "has space in it 0123456789", "x".repeat(65), "../../etc/passwd_0123456", 12345678901234567890]) {
    const refused = await failure(submit(submitInquiry, uid, inquiry(bad as string)));
    assert.equal(refused.code, "invalid-argument", String(bad));
    assert.equal(refused.detail, "client_request_id_invalid", String(bad));
  }
  const empty = await failure(submit(submitInquiry, uid, inquiry(requestId(), { content: "   " })));
  assert.equal(empty.code, "invalid-argument");
  assert.equal((await casesOf("app_inquiries", "inquirerId", uid)).length, 0);
  assert.equal((await db.collection("users").doc(uid).get()).get("supportIntake"), undefined);
});

test("AUD-13 bound: who may file — a sanctioned, deletion-pending, unverified or unknown account is refused", async () => {
  await setOperators(1);
  const states: Array<[string, Record<string, unknown>, string]> = [
    ["suspended", { status: "suspended", loginDisabled: true, isActive: false }, "permission-denied"],
    ["banned", { status: "banned", loginDisabled: true, isActive: false }, "permission-denied"],
    ["deleting", { status: "deleting", isWithdrawn: true, loginDisabled: true }, "permission-denied"],
    ["unverified", { isStudentVerified: false }, "failed-precondition"],
    ["no mailbox", { studentEmail: "" }, "failed-precondition"],
  ];
  for (const [name, state, code] of states) {
    const uid = fresh("u");
    await seedUser(uid, state);
    const refused = await failure(submit(submitInquiry, uid, inquiry(requestId())));
    assert.equal(refused.code, code, name);
    assert.equal((await casesOf("app_inquiries", "inquirerId", uid)).length, 0, name);
  }
  const ghost = await failure(submit(submitInquiry, fresh("ghost"), inquiry(requestId())));
  assert.equal(ghost.code, "failed-precondition");
  const anonymous = await failure(
    (submitInquiry as unknown as Runnable).run({ data: inquiry(requestId()), auth: null, rawRequest: {} })
  );
  assert.equal(anonymous.code, "unauthenticated");
});

test("AUD-13 bound: the daily limit refuses the next NEW case and never a retry of a stored one", async () => {
  await setOperators(0);
  const uid = fresh("u");
  await seedUser(uid);
  const ids: string[] = [];
  for (let i = 0; i < SUPPORT_DAILY_CASE_LIMIT; i += 1) {
    const id = requestId();
    ids.push(id);
    // Both kinds share the bound.
    const receipt = await submit(i % 2 === 0 ? submitInquiry : submitIssueReport, uid, inquiry(id));
    assert.equal(receipt.duplicate, false);
  }
  const over = await failure(submit(submitInquiry, uid, inquiry(requestId())));
  assert.equal(over.code, "resource-exhausted");
  assert.equal(over.detail, "support_rate_limited");
  const overOtherKind = await failure(submit(submitIssueReport, uid, inquiry(requestId())));
  assert.equal(overOtherKind.code, "resource-exhausted");
  // A retry of a request that WAS received is answered, not counted.
  const retry = await submit(submitInquiry, uid, inquiry(ids[0]));
  assert.equal(retry.duplicate, true);
  const total =
    (await casesOf("app_inquiries", "inquirerId", uid)).length +
    (await casesOf("app_issue_reports", "reporterId", uid)).length;
  assert.equal(total, SUPPORT_DAILY_CASE_LIMIT);
  assert.equal((await db.collection("users").doc(uid).get()).get("supportIntake.count"), SUPPORT_DAILY_CASE_LIMIT);

  // The bound is per KST day: the next day's first case is accepted (server clock injected).
  const tomorrow = Date.now() + 24 * 60 * 60 * 1000;
  const next = await fileSupportCase(
    db,
    {
      kind: "inquiry",
      channel: "app",
      uid,
      clientRequestId: requestId(),
      category: "계정",
      content: "다음 날 문의",
      allowOperationsFollowUp: false,
    },
    { nowMs: tomorrow }
  );
  assert.equal(next.duplicate, false);
  assert.equal((await db.collection("users").doc(uid).get()).get("supportIntake.count"), 1);
});
