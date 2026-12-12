/**
 * FND-BLINDX-4 — the decision behind the legacy acceptance-meeting closure
 * (pure part; the transaction is exercised on the emulator by
 * scripts/blindx_residue_correction.emulator-test.mjs).
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  planLegacyAcceptanceClosure,
  type LegacyAcceptanceClosureInput,
} from "./legacyAcceptanceClosure";

const SRC = join(__dirname, "..", "..", "src");
const MEETING_ID = "legacy_meeting";
const MALES = ["m1", "m2", "m3"];
const FEMALES = ["f1", "f2", "f3"];
const ROSTER = [...MALES, ...FEMALES];

/** The production shape: m1 `accepted` and f3 `cancelled` have no users document; f3 left no application. */
function productionShape(
  change: {
    meeting?: Record<string, unknown>;
    seat?: Record<string, Record<string, unknown>>;
    application?: Record<string, Record<string, unknown> | null>;
    existing?: string[];
    offer?: boolean;
  } = {}
): LegacyAcceptanceClosureInput {
  const seats = new Map<string, unknown>();
  const applications = new Map<string, unknown>();
  for (const uid of ROSTER) {
    const status = uid === "f3" ? "cancelled" : uid === "f2" ? "invited" : "accepted";
    seats.set(uid, { userId: uid, status, serverStatus: status, ...(change.seat?.[uid] ?? {}) });
    if (uid === "f3") continue;
    applications.set(uid, {
      open: false,
      status: uid === "f2" ? "invited" : "accepted",
      serverStatus: uid === "f2" ? "invited" : "accepted",
      meetingId: MEETING_ID,
    });
  }
  for (const [uid, raw] of Object.entries(change.application ?? {})) {
    if (raw === null) applications.delete(uid);
    else applications.set(uid, { ...(applications.get(uid) as object), ...raw });
  }
  return {
    meetingId: MEETING_ID,
    meetingRaw: {
      status: "awaitingAcceptance",
      serverStatus: "awaiting_acceptance",
      legacyRepairRequired: true,
      teamAUserIds: MALES,
      teamBUserIds: FEMALES,
      participantIds: ROSTER,
      ...(change.meeting ?? {}),
    },
    seats,
    applications,
    existingUserIds: new Set(change.existing ?? ["m2", "m3", "f1", "f2"]),
    hasOpenReplacementOffer: change.offer === true,
  };
}

const refusalOf = (input: LegacyAcceptanceClosureInput) => planLegacyAcceptanceClosure(input).refusal;

describe("FND-BLINDX-4: legacy acceptance-meeting closure decision", () => {
  it("closes the production shape: five open seats, five bound applications (one of a missing account), every snapshot", () => {
    const plan = planLegacyAcceptanceClosure(productionShape());
    assert.equal(plan.refusal, null);
    if (plan.refusal !== null) return;
    assert.deepEqual(plan.seatsToCancel.sort(), ["f1", "f2", "m1", "m2", "m3"]);
    assert.deepEqual(
      plan.applicationsToClose.sort((a, b) => a.userId.localeCompare(b.userId)),
      [
        { userId: "f1", withdrawn: false },
        { userId: "f2", withdrawn: false },
        { userId: "m1", withdrawn: true },
        { userId: "m2", withdrawn: false },
        { userId: "m3", withdrawn: false },
      ]
    );
    assert.deepEqual(plan.profileIds.sort(), [...ROSTER].sort());
    assert.equal(plan.rosterWithoutUsersDocument, 2);
  });

  it("reads the status in either notation and the legacy deposit-waiting status as the same stage", () => {
    assert.equal(refusalOf(productionShape({ meeting: { status: "awaiting_acceptance", serverStatus: undefined } })), null);
    assert.equal(refusalOf(productionShape({ meeting: { status: "awaiting_deposits" } })), null);
  });

  it("is refused for every meeting that is not provably beyond repair or that carries something to settle", () => {
    const everybody = { existing: ROSTER, seat: { f3: { status: "accepted", serverStatus: "accepted" } } };
    const cases: Array<[string, LegacyAcceptanceClosureInput]> = [
      ["meeting_missing", { ...productionShape(), meetingRaw: undefined }],
      ["not_legacy_acceptance", productionShape({ meeting: { status: "chat_open", serverStatus: "chat_open" } })],
      ["not_legacy_acceptance", productionShape({ meeting: { status: "cancelled", serverStatus: "cancelled" } })],
      ["not_legacy_acceptance", productionShape({ meeting: { status: "confirmed", serverStatus: "confirmed" } })],
      ["review_fixture", productionShape({ meeting: { reviewFixture: true } })],
      ["review_fixture", productionShape({ meeting: { dataPartition: "play_review" } })],
      ["not_flagged", productionShape({ meeting: { legacyRepairRequired: false } })],
      ["not_flagged", productionShape({ meeting: { legacyRepairRequired: undefined } })],
      ["has_group_room", productionShape({ meeting: { groupChatId: "room" } })],
      ["replacement_in_progress", productionShape({ meeting: { replacementSearchActive: true } })],
      ["replacement_in_progress", productionShape({ offer: true })],
      ["replacement_in_progress", productionShape({ seat: { m2: { serverStatus: "replacement_pending" } } })],
      ["replacement_in_progress", productionShape({ seat: { m2: { serverStatus: "cancel_requested" } } })],
      ["replacement_in_progress", productionShape({ seat: { f3: { replacementSearchActive: true } } })],
      ["roster_intact", productionShape(everybody)],
      ["legacy_payment_record", productionShape({ meeting: { depositIntentId: "intent" } })],
      ["legacy_payment_record", productionShape({ seat: { m2: { depositPaidAt: 1 } } })],
      ["legacy_payment_record", productionShape({ seat: { f1: { refundStatus: "pending" } } })],
      ["party_bound", productionShape({ application: { m2: { partyId: "party" } } })],
      ["heart_charge", productionShape({ application: { f1: { heartChargeCount: 1, heartCost: 30 } } })],
      ["application_not_closable", productionShape({ application: { m3: { status: "weird", serverStatus: "weird" } } })],
    ];
    for (const [expected, input] of cases) assert.equal(refusalOf(input), expected, expected);
  });

  it("a deposit status or deadline alone is not a payment; a zero charge is not a charge", () => {
    assert.equal(refusalOf(productionShape({ seat: { m2: { depositStatus: "pending", depositDeadline: 1 } } })), null);
    assert.equal(refusalOf(productionShape({ application: { f1: { heartChargeCount: 0, heartCost: 30 } } })), null);
    assert.equal(refusalOf(productionShape({ application: { f1: { heartChargeCount: 1, heartCost: 0 } } })), null);
  });

  it("beyond repair means: a missing account, a vacated seat or a roster member without a seat — each alone is enough", () => {
    const whole = { existing: ROSTER, seat: { f3: { status: "accepted", serverStatus: "accepted" } } };
    assert.equal(refusalOf(productionShape(whole)), "roster_intact");
    assert.equal(refusalOf(productionShape({ ...whole, existing: ROSTER.filter((uid) => uid !== "m1") })), null);
    assert.equal(refusalOf(productionShape({ existing: ROSTER })), null, "f3 is cancelled");
    const withoutSeat = productionShape(whole);
    (withoutSeat.seats as Map<string, unknown>).delete("f2");
    assert.equal(refusalOf(withoutSeat), null);
  });

  it("only an application bound to this very meeting is closed", () => {
    const plan = planLegacyAcceptanceClosure(
      productionShape({
        application: {
          m2: { meetingId: "another_meeting", status: "confirmed", serverStatus: "confirmed" },
          m3: { meetingId: null, open: true, status: "applied", serverStatus: "applied", heartChargeCount: 1, heartCost: 30 },
          f1: null,
        },
      })
    );
    assert.equal(plan.refusal, null);
    if (plan.refusal !== null) return;
    assert.deepEqual(plan.applicationsToClose.map((entry) => entry.userId).sort(), ["f2", "m1"]);
  });

  it("is an operator tool: no callable, trigger or scheduled step imports the closure", () => {
    const importers: string[] = [];
    const visit = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) visit(full);
        else if (
          name.endsWith(".ts") &&
          !name.endsWith(".test.ts") &&
          name !== "legacyAcceptanceClosure.ts" &&
          /from "[^"]*legacyAcceptanceClosure"/.test(readFileSync(full, "utf8"))
        ) {
          importers.push(name);
        }
      }
    };
    visit(SRC);
    assert.deepEqual(importers, []);
  });

  it("the lifecycle's repair reasons carry no application id (an application id is a uid)", () => {
    const source = readFileSync(join(SRC, "blindMeeting", "legacyAcceptance.ts"), "utf8");
    assert.doesNotMatch(source, /application_detached:/);
    assert.doesNotMatch(source, /reasons\.push\([^)]*snap\.id/);
  });
});
