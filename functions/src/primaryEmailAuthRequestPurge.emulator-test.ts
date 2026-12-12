/**
 * FND-AUTHX-7 — the purge of sign-in mail request residue, on the real send
 * handler and the real Firestore engine.
 *
 * The purge runs with a clock in the future and deletes by query over two
 * whole collections, so this suite needs an emulator session of its own (it
 * would delete the rate documents of any other suite that sends mail):
 *   firebase emulators:exec --only firestore --project demo-authz-request-purge \
 *     "node --test functions/<outDir>/primaryEmailAuthRequestPurge.emulator-test.js"
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error("FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec`.");
}
if (getApps().length === 0) {
  initializeApp({ projectId: process.env.GCLOUD_PROJECT ?? "demo-authz-request-purge" });
}

import {
  CURRENT_TERMS_VERSION,
  REQUIRED_TERMS_DOCUMENT_IDS,
  createSendPrimaryStudentEmailLinkFunction,
} from "./primaryEmailAuth";
import {
  PRIMARY_AUTH_RATE_LIMITS_COLLECTION,
  PRIMARY_AUTH_REQUESTS_COLLECTION,
  purgeExpiredPrimaryAuthRequests,
} from "./primaryEmailAuthRequestPurge";

const db = getFirestore();
const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = Date.now().toString(36);
let seq = 0;
const fresh = (prefix: string) => `${prefix}_authzpurge_${T0}_${++seq}`;
const freshMailbox = () => `authzpurge${T0}x${++seq}@yonsei.ac.kr`;
const sha = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

type Runnable = { run: (request: never) => Promise<unknown> };
let deliveries = 0;
const sendPrimary = createSendPrimaryStudentEmailLinkFunction({
  db,
  secrets: [],
  requireSender: () => ({ from: "noreply@example.test" }),
  readApiKey: () => "test-resend-key",
  generateActionLink: async () => "https://example.test/action-link",
  deliverEmail: async () => {
    deliveries += 1;
    return "stub-message";
  },
}) as unknown as Runnable;
const send = (email: string, requestId: string) =>
  sendPrimary.run({
    data: {
      email,
      requestId,
      termsAcceptance: { version: CURRENT_TERMS_VERSION, acceptedDocumentIds: [...REQUIRED_TERMS_DOCUMENT_IDS] },
    },
    rawRequest: {},
  } as never) as Promise<{ accepted: boolean; duplicate: boolean }>;

// The ids the send handler derives (identity contract §4.1).
const requestRef = (email: string, requestId: string) =>
  db.collection(PRIMARY_AUTH_REQUESTS_COLLECTION).doc(sha(`primary:${sha(email)}:${requestId}`));
const rateRef = (email: string) =>
  db.collection(PRIMARY_AUTH_RATE_LIMITS_COLLECTION).doc(sha(`email:${email}`));
const exists = async (ref: FirebaseFirestore.DocumentReference) => (await ref.get()).exists;
const at = (offsetMs: number) => new Date(Date.now() + offsetMs);

test("P1 nothing goes while it is in use; the rate document goes when its windows end, the reservation at its purgeAt; the mailbox then starts clean", async () => {
  const email = freshMailbox();
  const requestId = fresh("preq").padEnd(16, "0");
  assert.deepEqual(await send(email, requestId), { accepted: true, duplicate: false });
  assert.equal(await exists(requestRef(email, requestId)), true, "the handler wrote the reservation this test names");
  assert.equal(await exists(rateRef(email)), true, "the handler wrote the rate document this test names");

  // Now: both are in use.
  await purgeExpiredPrimaryAuthRequests(db);
  assert.equal(await exists(requestRef(email, requestId)), true);
  assert.equal(await exists(rateRef(email)), true);

  // Shortly before the day window ends: still counted against the mailbox.
  await purgeExpiredPrimaryAuthRequests(db, { now: at(DAY_MS - 5 * 60 * 1000) });
  assert.equal(await exists(rateRef(email)), true);

  // Both windows over: the rate document is gone, the reservation is not due.
  const afterWindows = await purgeExpiredPrimaryAuthRequests(db, { now: at(DAY_MS + 60 * 1000) });
  assert.equal(afterWindows.rateLimitsDeleted >= 1, true);
  assert.equal(await exists(rateRef(email)), false);
  assert.equal(await exists(requestRef(email, requestId)), true);

  // The day before the reservation's own purgeAt (31 days): kept.
  await purgeExpiredPrimaryAuthRequests(db, { now: at(30 * DAY_MS) });
  assert.equal(await exists(requestRef(email, requestId)), true);
  // Past it: gone.
  const afterTtl = await purgeExpiredPrimaryAuthRequests(db, { now: at(31 * DAY_MS + 1000) });
  assert.equal(afterTtl.requestsDeleted >= 1, true);
  assert.equal(await exists(requestRef(email, requestId)), false);

  // The same request id is a new request again (not a refused foreign reservation).
  const before = deliveries;
  assert.deepEqual(await send(email, requestId), { accepted: true, duplicate: false });
  assert.equal(deliveries - before, 1);
});

test("P2 a document renewed between the read and the delete is kept", async () => {
  const email = freshMailbox();
  const requestId = fresh("preq").padEnd(16, "0");
  await send(email, requestId);
  let renewed = false;
  const result = await purgeExpiredPrimaryAuthRequests(db, {
    now: at(DAY_MS + 60 * 1000),
    beforeDelete: async (collection) => {
      if (renewed || collection !== PRIMARY_AUTH_RATE_LIMITS_COLLECTION) return;
      renewed = true;
      // A new request of the same mailbox rewrites its rate document.
      await send(email, fresh("preq").padEnd(16, "0"));
    },
  });
  assert.equal(result.skipped >= 1, true);
  assert.equal(await exists(rateRef(email)), true, "the renewed rate document survived");
  const rate = (await rateRef(email).get()).data() ?? {};
  assert.equal(rate.minuteRequestCount, 2, "and still counts both requests");
});

test("P3 a document the purge cannot date is never deleted", async () => {
  const noPurgeAt = db.collection(PRIMARY_AUTH_REQUESTS_COLLECTION).doc(fresh("req"));
  const textPurgeAt = db.collection(PRIMARY_AUTH_REQUESTS_COLLECTION).doc(fresh("req"));
  const halfRate = db.collection(PRIMARY_AUTH_RATE_LIMITS_COLLECTION).doc(fresh("rate"));
  const liveMinute = db.collection(PRIMARY_AUTH_RATE_LIMITS_COLLECTION).doc(fresh("rate"));
  const farFuture = at(400 * DAY_MS);
  await Promise.all([
    noPurgeAt.set({ kind: "primary_auth", status: "sent" }),
    textPurgeAt.set({ kind: "primary_auth", purgeAt: "2020-01-01T00:00:00Z" }),
    // An old day window without a minute window.
    halfRate.set({ dayWindowStartedAt: Timestamp.fromMillis(Date.now() - 3 * DAY_MS), dayRequestCount: 1 }),
    // An old day window, but a minute window that is still running at `now`.
    liveMinute.set({
      dayWindowStartedAt: Timestamp.fromMillis(Date.now() - 3 * DAY_MS),
      dayRequestCount: 1,
      minuteWindowStartedAt: Timestamp.fromMillis(farFuture.getTime() - 1000),
      minuteRequestCount: 1,
    }),
  ]);
  await purgeExpiredPrimaryAuthRequests(db, { now: farFuture });
  for (const ref of [noPurgeAt, textPurgeAt, halfRate, liveMinute]) {
    assert.equal(await exists(ref), true);
  }
  await Promise.all([noPurgeAt, textPurgeAt, halfRate, liveMinute].map((ref) => ref.delete()));
});

test("P4 a run that ends on its work budget says so, and the next run finishes", async () => {
  const refs = Array.from({ length: 7 }, () => db.collection(PRIMARY_AUTH_REQUESTS_COLLECTION).doc(fresh("req")));
  const due = Timestamp.fromMillis(Date.now() - 1000);
  await Promise.all(refs.map((ref) => ref.set({ kind: "primary_auth", status: "sent", purgeAt: due })));
  const remaining = async () => (await Promise.all(refs.map(exists))).filter(Boolean).length;

  const first = await purgeExpiredPrimaryAuthRequests(db, { pageSize: 2, maxDocs: 4 });
  assert.equal(first.exhausted, false);
  assert.equal(first.requestsDeleted, 4);
  assert.equal(await remaining(), 3);

  const second = await purgeExpiredPrimaryAuthRequests(db, { pageSize: 2 });
  assert.equal(second.exhausted, true);
  assert.equal(second.requestsDeleted, 3);
  assert.equal(await remaining(), 0);
  assert.deepEqual(
    Object.keys(second).sort(),
    ["exhausted", "rateLimitsDeleted", "requestsDeleted", "skipped"],
    "the result is counts only"
  );
});
