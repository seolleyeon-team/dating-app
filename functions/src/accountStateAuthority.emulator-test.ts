/**
 * OWNER-Q-08 / T02 — the server's account-state answer is the authority.
 *
 * `refreshMyAccountState` decides "is a restriction in force NOW" on the
 * server clock and tells the client until when; the client never compares a
 * time itself. The boundary is exercised here as the SERVER sees it (the
 * instant is injected into the handler body; the callable takes no time from
 * a caller at all).
 *
 * Run (repo root, JDK 21):
 *   bash .tmp/lead-tools/bin/emu.sh firestore demo-rights \
 *     "node --test functions/.audit-lib-rights/accountStateAuthority.emulator-test.js"
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { getFirestore, Timestamp } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}

// index.ts performs initializeApp(); only import here.
import { refreshMyAccountState } from "./index";
import { decideAccountRestriction, refreshAccountStateOf } from "./accountStateRefresh";

type Runnable = { run: (request: unknown) => Promise<unknown> };
const db = getFirestore();
let seq = 0;
const fresh = (p: string) => `${p}_asauth_${Date.now().toString(36)}_${++seq}`;

const END = Date.UTC(2027, 0, 10, 3, 0, 0);

async function seedTimedSuspension(uid: string, endsAtMs: number, extra: Record<string, unknown> = {}) {
  await db.collection("users").doc(uid).set({
    kakaoUserId: uid,
    isStudentVerified: true,
    studentEmail: `${uid}@yonsei.ac.kr`,
    status: "suspended",
    loginDisabled: true,
    isActive: false,
    moderationActionType: "temporary_suspension",
    moderationCategoryCode: "policy_violation",
    suspensionEndsAt: Timestamp.fromMillis(endsAtMs),
    ...extra,
  });
}

test("T02 boundary: one second before the end the restriction is in force, with the server's end and remaining time", async () => {
  const uid = fresh("u");
  await seedTimedSuspension(uid, END);
  const answer = await refreshAccountStateOf(db, uid, { nowMs: END - 1000 });
  assert.equal(answer.serverNow, END - 1000);
  assert.equal(answer.state, "suspended");
  assert.equal(answer.normalised, false);
  assert.equal(answer.storedStatusActive, false);
  assert.deepEqual(answer.restriction, {
    inForce: true,
    kind: "timed_suspension",
    endsAtMs: END,
    remainingMs: 1000,
  });
  // Nothing was written: the stored document still says suspended.
  assert.equal((await db.collection("users").doc(uid).get()).get("status"), "suspended");
});

test("T02 boundary: at the end and one second after it the server lifts the suspension itself", async () => {
  for (const offset of [0, 1000]) {
    const uid = fresh("u");
    await seedTimedSuspension(uid, END);
    const answer = await refreshAccountStateOf(db, uid, { nowMs: END + offset });
    assert.equal(answer.state, "active", `offset ${offset}`);
    assert.equal(answer.normalised, true, `offset ${offset}`);
    assert.equal(answer.storedStatusActive, true, `offset ${offset}`);
    assert.deepEqual(answer.restriction, { inForce: false, kind: "none", endsAtMs: null, remainingMs: null });
    assert.equal(answer.sanction, null);
    const stored = (await db.collection("users").doc(uid).get()).data() ?? {};
    assert.equal(stored.status, "active");
    assert.equal(stored.loginDisabled, false);
    assert.equal("suspensionEndsAt" in stored, false);
  }
});

test("T02: the callable takes no time from the caller — a forged clock in the request changes nothing", async () => {
  const uid = fresh("u");
  // Ends far in the future of the real server clock.
  const future = Date.now() + 7 * 24 * 60 * 60 * 1000;
  await seedTimedSuspension(uid, future);
  const before = Date.now();
  const answer = (await (refreshMyAccountState as unknown as Runnable).run({
    auth: { uid, token: {} },
    data: { nowMs: future + 1000, now: future + 1000, serverNow: future + 1000, clientTime: new Date(future + 1000).toISOString() },
    rawRequest: {},
  })) as Awaited<ReturnType<typeof refreshAccountStateOf>>;
  assert.ok(answer.serverNow >= before && answer.serverNow <= Date.now(), "serverNow is the server's own clock");
  assert.equal(answer.state, "suspended");
  assert.equal(answer.restriction.inForce, true);
  assert.equal(answer.restriction.kind, "timed_suspension");
  assert.equal(answer.restriction.endsAtMs, future);
  assert.ok((answer.restriction.remainingMs ?? 0) > 6 * 24 * 60 * 60 * 1000);
  assert.equal((await db.collection("users").doc(uid).get()).get("status"), "suspended");
});

test("T02: every state that is not an existing, active, stored-active account is 'in force' (fail closed)", async () => {
  const now = END;
  const cases: Array<[string, Record<string, unknown> | null, string, number | null]> = [
    ["active", { status: "active", isActive: true }, "none", null],
    ["no status at all", { nickname: "x" }, "none", null],
    ["permanent ban", { status: "banned", loginDisabled: true, isActive: false, moderationActionType: "permanent_ban" }, "permanent_ban", null],
    ["indefinite suspension", { status: "suspended", loginDisabled: true, isActive: false, moderationActionType: "indefinite_suspension" }, "indefinite_suspension", null],
    // A timed type without a usable end is NOT ended and has no end to wait for.
    ["timed type, malformed end", { status: "suspended", moderationActionType: "temporary_suspension", suspensionEndsAt: "soon" }, "indefinite_suspension", null],
    ["investigation restriction", { status: "suspended", moderationActionType: "investigation_restriction", suspensionEndsAt: Timestamp.fromMillis(now + 60_000) }, "timed_suspension", now + 60_000],
    ["deletion in progress", { status: "deleting", isWithdrawn: true, loginDisabled: true }, "deletion_pending", null],
    ["inactive", { loginDisabled: true }, "inactive", null],
    ["legacy flag", { isSuspended: true }, "indefinite_suspension", null],
    // Ended on the server clock but another restriction survives on the document.
    ["ended suspension + deletion lock", { status: "suspended", moderationActionType: "temporary_suspension", suspensionEndsAt: Timestamp.fromMillis(now - 1), isWithdrawn: true }, "deletion_pending", null],
    ["no account document", null, "no_account", null],
  ];
  for (const [name, data, kind, endsAtMs] of cases) {
    const decision = decideAccountRestriction(data, now);
    assert.equal(decision.kind, kind, name);
    assert.equal(decision.inForce, kind !== "none", name);
    assert.equal(decision.endsAtMs, endsAtMs, name);
    assert.equal(decision.remainingMs, endsAtMs === null ? null : endsAtMs - now, name);
  }
  // Ended on the server clock, document not restored yet: still not usable
  // (the security rules read the stored status), and the client asks again.
  const pending = decideAccountRestriction(
    { status: "suspended", loginDisabled: true, isActive: false, moderationActionType: "temporary_suspension", suspensionEndsAt: Timestamp.fromMillis(now - 1) },
    now
  );
  assert.deepEqual(pending, { inForce: true, kind: "pending_restore", endsAtMs: null, remainingMs: null });
});

test("T02: a session without an account document is never answered 'usable'", async () => {
  const answer = await refreshAccountStateOf(db, fresh("ghost"), { nowMs: END });
  assert.equal(answer.storedStatusActive, false);
  assert.equal(answer.restriction.inForce, true);
  assert.equal(answer.restriction.kind, "no_account");
  assert.equal(answer.appeal, null);
});

test("T02: the answer names no time the client supplied and carries no operator text", async () => {
  const uid = fresh("u");
  await seedTimedSuspension(uid, END, {
    moderationActionReason: "operator free text that must never leave",
    moderationActionedBy: "operator_uid_x",
  });
  const answer = await refreshAccountStateOf(db, uid, { nowMs: END - 5000 });
  assert.deepEqual(Object.keys(answer).sort(), ["appeal", "normalised", "restriction", "sanction", "serverNow", "state", "storedStatusActive"]);
  const text = JSON.stringify(answer);
  assert.equal(text.includes("operator free text"), false);
  assert.equal(text.includes("operator_uid_x"), false);
});
