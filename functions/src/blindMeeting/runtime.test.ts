import assert from "node:assert/strict";
import test from "node:test";

import { BLIND_MEETING_CALLABLE_OPTIONS } from "./runtime";

test("blind meeting callable dispatcher enforces App Check", () => {
  // blindMeetingAction covers acceptance/cancellation/safety-stamp/follow-up
  // actions; it must not be the one callable that skips App Check.
  assert.equal(BLIND_MEETING_CALLABLE_OPTIONS.enforceAppCheck, true);
});

// §17.2 (operator-log privacy): a paged step whose document ids are account
// ids logs a failure without the id and without the error text.
test("a tick step over account-keyed documents logs no document id and no error text on failure", () => {
  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  const { join } = require("node:path") as typeof import("node:path");
  const src = (name: string) =>
    readFileSync(join(__dirname, "..", "..", "src", "blindMeeting", name), "utf8");
  const runtime = src("tickRuntime.ts");
  const personalBranch = runtime.slice(
    runtime.indexOf("params.personalDocIds === true"),
    runtime.indexOf(": { step, docId: chunk[at].id, error: outcome.reason }")
  );
  assert.ok(personalBranch.length > 0, "the personal branch exists");
  assert.doesNotMatch(personalBranch, /docId|\.id\b|error:\s*outcome\.reason|message/);
  assert.match(personalBranch, /errorCode/);
  // The withdrawn-applicant step (application id = uid of an account that is gone) opts in.
  assert.match(src("withdrawnApplicant.ts"), /personalDocIds: true/);
});
