import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import {
  loadCampusLifeZoneActivation,
  resetCampusLifeZoneActivationCache,
} from "./campusLifeZoneActivation";

/**
 * AUD-26: there is no activation transition any more — same-zone is always
 * enforced. These tests used to pin the OFF -> ON / ON -> OFF (rollback)
 * timing of the retired rollout flag; they now pin that no write to, or
 * deletion of, `recommendationConfig/current` changes the state, on a warm or
 * a cold instance. The 30 s cache only bounds how often the document is read
 * for its policy version.
 */
const TTL_MS = 30_000;

type Stub = {
  collection: (name: string) => {
    doc: (id: string) => { get: () => Promise<{ data: () => unknown }> };
  };
};

function configDb(value: () => Record<string, unknown> | null): Stub {
  return {
    collection: () => ({
      doc: () => ({ get: async () => ({ data: () => value() }) }),
    }),
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const asDb = (stub: Stub) => stub as any;

describe("activation transition (fake clock)", () => {
  beforeEach(() => resetCampusLifeZoneActivationCache());

  it("an explicit false is enforced, before and after it is flipped to true", async () => {
    let enforced = false;
    const db = asDb(configDb(() => ({ campusLifeZoneEnforced: enforced })));

    const t0 = 1_000_000;
    assert.equal(
      (await loadCampusLifeZoneActivation(db, { now: t0 })).state,
      "enforced"
    );
    enforced = true;
    for (const offset of [10_000, TTL_MS - 1, TTL_MS + 1_000]) {
      assert.equal(
        (await loadCampusLifeZoneActivation(db, { now: t0 + offset })).state,
        "enforced"
      );
    }
  });

  it("a cold start instance is enforced immediately", async () => {
    const db = asDb(configDb(() => ({ campusLifeZoneEnforced: true })));
    resetCampusLifeZoneActivationCache();
    assert.equal(
      (await loadCampusLifeZoneActivation(db, { now: 5_000_000 })).state,
      "enforced"
    );
  });

  it("writing false (the retired kill switch) does not disable it", async () => {
    let enforced = true;
    const db = asDb(configDb(() => ({ campusLifeZoneEnforced: enforced })));

    const t0 = 2_000_000;
    assert.equal(
      (await loadCampusLifeZoneActivation(db, { now: t0 })).state,
      "enforced"
    );

    enforced = false;
    assert.equal(
      (await loadCampusLifeZoneActivation(db, { now: t0 + 10_000 })).state,
      "enforced"
    );
    assert.equal(
      (await loadCampusLifeZoneActivation(db, { now: t0 + TTL_MS + 1 })).state,
      "enforced",
      "there is no rollback to OFF through the config document"
    );
  });

  it("deleting the config document does not disable it", async () => {
    let present = true;
    const db = asDb(
      configDb(() => (present ? { campusLifeZoneEnforced: true } : null))
    );
    const t0 = 3_000_000;
    assert.equal(
      (await loadCampusLifeZoneActivation(db, { now: t0 })).state,
      "enforced"
    );
    present = false;
    assert.equal(
      (await loadCampusLifeZoneActivation(db, { now: t0 + TTL_MS + 1 })).state,
      "enforced"
    );
  });

  it("a failed read keeps it enforced (and reports the stale read)", async () => {
    let mode: "on" | "fail" = "on";
    const db = asDb({
      collection: () => ({
        doc: () => ({
          get: async () => {
            if (mode === "fail") throw new Error("deadline exceeded");
            return { data: () => ({ campusLifeZoneEnforced: true }) };
          },
        }),
      }),
    });

    const t0 = 4_000_000;
    assert.equal(
      (await loadCampusLifeZoneActivation(db, { now: t0 })).state,
      "enforced"
    );
    mode = "fail";
    const stale = await loadCampusLifeZoneActivation(db, {
      now: t0 + TTL_MS + 1,
    });
    assert.equal(stale.state, "enforced");
    assert.equal(stale.staleFallback, true);
  });

  it("the config document is re-read at most every 30 s", async () => {
    let reads = 0;
    const db = asDb({
      collection: () => ({
        doc: () => ({
          get: async () => {
            reads += 1;
            return { data: () => ({ campusLifeZoneEnforced: false }) };
          },
        }),
      }),
    });
    const t0 = 6_000_000;
    await loadCampusLifeZoneActivation(db, { now: t0 });
    await loadCampusLifeZoneActivation(db, { now: t0 + TTL_MS - 1 });
    assert.equal(reads, 1, "TTL 안에서는 재조회하지 않는다");
    await loadCampusLifeZoneActivation(db, { now: t0 + TTL_MS });
    assert.equal(reads, 2, "TTL 이 지나면 재조회한다");
  });
});
