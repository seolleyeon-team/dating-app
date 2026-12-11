/**
 * FND-ZONE-10 — an open blind-meeting application whose applicant has no
 * `users` document is closed by the matching tick (Firestore Emulator).
 *
 * Before the fix nothing closed it: the matcher drops an applicant it cannot
 * hydrate and leaves the application `open: true`. The first test drives only
 * the tick body, so it also runs against a build from before the fix (and
 * fails there).
 *
 * The suite closes every other open application between tests and the tick
 * reads the whole open pool: give it an emulator session of its own.
 *
 * Run (repo root, JDK 21):
 *   npx tsc -p functions --outDir functions/.p02-lib
 *   firebase emulators:exec --only firestore --project demo-blindx-withdrawn \
 *     "node --test functions/.p02-lib/blindMeeting/withdrawnApplicant.emulator-test.js"
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import {
  applicationData,
  dateKeyInWindow,
  firestore,
  formParty,
  heartBalanceOf,
  heartTransactionsOf,
  isolate,
  partyData,
  payAndApply,
  refundsOf,
  seedApplicant,
  seedUser,
  tagGenerator,
} from "./testing/emulatorFixtures";
import * as scheduled from "./scheduled";

// Loaded dynamically so the file still loads against a build without it.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const withdrawn = (() => { try { return require("./withdrawnApplicant"); } catch { return null; } })();

const tagOf = tagGenerator("wa");
const userSnap = (uid: string) => firestore().collection("users").doc(uid).get();
const removeUser = (uid: string) => firestore().collection("users").doc(uid).delete();

beforeEach(async () => {
  await isolate();
  await firestore().recursiveDelete(firestore().collection("blindMeetingTickState"));
});

test("the tick closes a solo open application whose applicant has no users document; a present applicant's application stays open", async () => {
  const tag = tagOf();
  const gone = `${tag}_gone`;
  const present = `${tag}_here`;
  // The production row: applied long ago, its only date is past.
  await seedApplicant(gone, "male", ["2026-09-02"]);
  await seedApplicant(present, "female", [dateKeyInWindow(5)]);
  await removeUser(gone);

  const report = await scheduled.runBlindMeetingMatchingTick();
  assert.ok(report.ran.includes("matching"));

  const closed = await applicationData(gone);
  assert.equal(closed.open, false, "the withdrawn applicant's application is closed");
  assert.deepEqual([closed.status, closed.serverStatus, closed.stage], ["cancelled", "cancelled", "cancelled"]);
  assert.deepEqual(closed.requestedDateKeys, []);
  assert.equal(closed.accountDeleted, true);
  assert.equal(closed.closedReason, "applicant_account_missing");
  assert.equal((await userSnap(gone)).exists, false, "no users document is created for the withdrawn account");
  assert.deepEqual(await heartTransactionsOf(gone), [], "no ledger entry is written");

  const kept = await applicationData(present);
  assert.deepEqual([kept.open, kept.serverStatus], [true, "applied"], "an applicant with an account is untouched");
});

test("a paid application of a withdrawn applicant is closed without a refund (no ledger entry, no balance, no users document)", async () => {
  assert.ok(withdrawn, "withdrawnApplicant module");
  const uid = `${tagOf()}_paid`;
  await seedUser(uid, "male");
  await payAndApply(uid, [dateKeyInWindow(6)]);
  const spends = (await heartTransactionsOf(uid)).length;
  assert.ok(spends >= 1, "the application was paid for");
  await removeUser(uid);

  assert.equal(await withdrawn.closeOpenApplicationOfWithdrawnApplicant(uid), "closed");

  const application = await applicationData(uid);
  assert.equal(application.open, false);
  assert.equal(application.heartRefundedAmount, undefined, "no refund is recorded");
  assert.equal((await heartTransactionsOf(uid)).length, spends, "the ledger is unchanged");
  assert.deepEqual(await refundsOf(uid), []);
  assert.equal((await userSnap(uid)).exists, false);
  // Idempotent.
  assert.equal(await withdrawn.closeOpenApplicationOfWithdrawnApplicant(uid), "not_open");
});

test("preconditions are re-checked per document: an existing account, a closed application and a meeting-bound one are left alone", async () => {
  assert.ok(withdrawn, "withdrawnApplicant module");
  const tag = tagOf();
  const here = `${tag}_here`;
  await seedApplicant(here, "female", [dateKeyInWindow(4)]);
  assert.equal(await withdrawn.closeOpenApplicationOfWithdrawnApplicant(here), "applicant_exists");
  assert.equal((await applicationData(here)).open, true);

  assert.equal(await withdrawn.closeOpenApplicationOfWithdrawnApplicant(`${tag}_nobody`), "not_open");
  assert.equal(await withdrawn.closeOpenApplicationOfWithdrawnApplicant("../x"), "not_open");

  // Open but bound to a meeting: not a state the individual cancel accepts.
  const bound = `${tag}_bound`;
  await seedApplicant(bound, "male", [dateKeyInWindow(4)]);
  await firestore().collection("blindMeetingApplications").doc(bound).set({ meetingId: `${tag}_meeting` }, { merge: true });
  await removeUser(bound);
  assert.equal(await withdrawn.closeOpenApplicationOfWithdrawnApplicant(bound), "not_cancellable");
  const untouched = await applicationData(bound);
  assert.deepEqual([untouched.open, untouched.serverStatus, untouched.meetingId], [true, "applied", `${tag}_meeting`]);
});

test("a friend party that lost a member outside the deletion cleanup is dissolved by the tick; the remaining members are refunded exactly once", async () => {
  const tag = tagOf();
  const members = [`${tag}_a`, `${tag}_b`, `${tag}_c`];
  const partyId = await formParty(members, "male", "ready", [dateKeyInWindow(7)]);
  const [gone, ...remaining] = members;
  const balances = await Promise.all(remaining.map((uid) => heartBalanceOf(uid)));
  await removeUser(gone);

  await scheduled.runBlindMeetingMatchingTick();

  assert.equal((await partyData(partyId)).status, "cancelled");
  assert.equal((await applicationData(gone)).open, false);
  assert.deepEqual(await refundsOf(gone), [], "the withdrawn member is not refunded");
  assert.equal((await userSnap(gone)).exists, false);
  for (const [i, uid] of remaining.entries()) {
    assert.equal((await applicationData(uid)).open, false);
    assert.equal((await refundsOf(uid)).length, 1, `${uid}: one refund`);
    assert.ok((await heartBalanceOf(uid)) > balances[i], `${uid}: hearts returned`);
  }
  const after = await Promise.all(remaining.map((uid) => heartBalanceOf(uid)));

  // A second and a concurrent run change nothing.
  await Promise.all([scheduled.runBlindMeetingMatchingTick(), scheduled.runBlindMeetingMatchingTick()]);
  for (const [i, uid] of remaining.entries()) {
    assert.equal((await refundsOf(uid)).length, 1, `${uid}: still one refund`);
    assert.equal(await heartBalanceOf(uid), after[i]);
  }
});

test("bounded and resumable: one run handles at most its cap and the next run continues behind the cursor", async () => {
  assert.ok(withdrawn, "withdrawnApplicant module");
  const tag = tagOf();
  const ids = [1, 2, 3, 4, 5].map((i) => `${tag}_g${i}`);
  for (const uid of ids) {
    await seedApplicant(uid, "male", ["2026-09-02"]);
    await removeUser(uid);
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { TickCheckpoints, createTickBudget } = require("./tickRuntime");
  const checkpoints = TickCheckpoints.inMemory();
  const openCount = async () =>
    (await firestore().collection("blindMeetingApplications").where("open", "==", true).get()).size;

  const first = await withdrawn.closeWithdrawnApplicantApplications({
    budget: createTickBudget(60_000), checkpoints, pageSize: 2, maxApplications: 2,
  });
  assert.deepEqual([first.handled, first.closed, first.stoppedBy], [2, 2, "cap"]);
  assert.equal(await openCount(), 3);
  const second = await withdrawn.closeWithdrawnApplicantApplications({
    budget: createTickBudget(60_000), checkpoints, pageSize: 2, maxApplications: 10,
  });
  assert.deepEqual([second.closed, second.stoppedBy], [3, "end"]);
  assert.equal(await openCount(), 0, "nobody is waiting any more: the matcher's one-read short cut applies again");
});
