import type { Firestore } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";

/**
 * Campus life zone (생활권) enforcement state.
 *
 * AUD-26 (owner decision, 2026-11): same-zone is a HARD ELIGIBILITY CONSTRAINT
 * of every matching path, not a rollout that can be switched on later. There
 * is no production switch that turns it off:
 *
 *   config document missing            -> enforced
 *   field missing / malformed / false  -> enforced
 *   config read failed                 -> enforced
 *
 * History: this module used to be a rollout flag (`recommendationConfig/current
 * .campusLifeZoneEnforced`, missing document = OFF). Production never had that
 * document, so the constraint was dormant on every path. The flag is no longer
 * consulted for the decision. The document is still read, for two reasons
 * only: the policy version (provenance shared with the Python pipeline) and to
 * log loudly when somebody writes `campusLifeZoneEnforced: false` expecting it
 * to disable the constraint — it does not.
 *
 * There is deliberately no test-only / emulator-only override either: an
 * override keyed on an environment variable is one misconfigured deploy away
 * from production. Test fixtures give their users a zone instead.
 *
 * The `"off"` and `"unknown"` members of [CampusLifeZoneActivationState] are
 * kept so that existing call sites that branch on them still compile; no
 * function in this module returns them any more.
 */
export const RECOMMENDATION_CONFIG_COLLECTION = "recommendationConfig";
export const RECOMMENDATION_CONFIG_DOC = "current";
export const CAMPUS_LIFE_ZONE_ENFORCED_FIELD = "campusLifeZoneEnforced";
export const CAMPUS_LIFE_ZONE_POLICY_VERSION_FIELD =
  "campusLifeZonePolicyVersion";

export type CampusLifeZoneActivationState = "off" | "enforced" | "unknown";

export type CampusLifeZoneActivation = {
  state: CampusLifeZoneActivationState;
  policyVersion: number;
  /** True when this call could not read the config document. */
  staleFallback: boolean;
};

/**
 * Enforcement state for a config document that was read successfully.
 *
 * Always `"enforced"`: the document cannot disable the constraint (see the
 * module comment). The parameter is kept for the call sites.
 */
export function campusLifeZoneActivationFromConfig(
  _config: Record<string, unknown> | null | undefined
): "enforced" {
  return "enforced";
}

/** Boolean form of [campusLifeZoneActivationFromConfig]. Always true. */
export function campusLifeZoneEnforcedFromConfig(
  config: Record<string, unknown> | null | undefined
): boolean {
  return campusLifeZoneActivationFromConfig(config) === "enforced";
}

/**
 * True when the config document carries a value that the retired rollout flag
 * would have read as "off" (`false`, `"false"`, `0`, ...). Such a value is
 * IGNORED; this only exists so the ignored request is visible in logs.
 */
export function campusLifeZoneDisableRequestIgnored(
  config: Record<string, unknown> | null | undefined
): boolean {
  if (config == null) return false;
  if (!(CAMPUS_LIFE_ZONE_ENFORCED_FIELD in config)) return false;
  return config[CAMPUS_LIFE_ZONE_ENFORCED_FIELD] !== true;
}

/** 정책 세대. 세 런타임이 같은 정책 epoch 를 쓰는지 확인할 때 쓴다. */
export function campusLifeZonePolicyVersionFromConfig(
  config: Record<string, unknown> | null | undefined
): number {
  if (config == null) return 0;
  const raw = config[CAMPUS_LIFE_ZONE_POLICY_VERSION_FIELD];
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) return 0;
  return raw;
}

/**
 * Reads the config document for the policy version and returns the
 * enforcement state.
 *
 * The state is `"enforced"` on every path, including a failed read and a cold
 * start with no previous value: an outage must never be what lets two zones
 * meet. Only `policyVersion` depends on the document (last known value, or 0,
 * when the read fails). The read is cached briefly so a matching run that
 * calls this several times costs one read.
 */
const CACHE_TTL_MS = 30_000;
let cachedState: "enforced" | null = null;
let cachedPolicyVersion = 0;
let cachedAtMs = 0;

export async function loadCampusLifeZoneActivation(
  db: Firestore,
  { now = Date.now() }: { now?: number } = {}
): Promise<CampusLifeZoneActivation> {
  if (cachedState !== null && now - cachedAtMs < CACHE_TTL_MS) {
    return {
      state: cachedState,
      policyVersion: cachedPolicyVersion,
      staleFallback: false,
    };
  }
  try {
    const snap = await db
      .collection(RECOMMENDATION_CONFIG_COLLECTION)
      .doc(RECOMMENDATION_CONFIG_DOC)
      .get();
    const data = (snap.data() ?? null) as Record<string, unknown> | null;
    if (campusLifeZoneDisableRequestIgnored(data)) {
      logger.warn("campus life zone disable request ignored", {
        code: "campusLifeZoneDisableRequestIgnored",
        campusLifeZoneActivationState: "enforced",
      });
    }
    cachedState = campusLifeZoneActivationFromConfig(data);
    cachedPolicyVersion = campusLifeZonePolicyVersionFromConfig(data);
    cachedAtMs = now;
    return {
      state: cachedState,
      policyVersion: cachedPolicyVersion,
      staleFallback: false,
    };
  } catch (error) {
    // The decision does not depend on the document, so a failed read changes
    // nothing about enforcement. It is not cached: the next call retries.
    logger.warn("campus life zone config read failed, constraint stays enforced", {
      code: "campusLifeZoneActivationReadFailure",
      campusLifeZoneActivationState: "enforced",
      staleFallback: true,
    });
    return {
      state: "enforced",
      policyVersion: cachedPolicyVersion,
      staleFallback: true,
    };
  }
}

/**
 * Boolean helper for call sites. Always resolves to true.
 *
 * `unknownAs` is kept for source compatibility with the rollout-era callers;
 * it no longer has any effect (there is no unknown state, and `"off"` cannot
 * disable the constraint).
 */
export async function loadCampusLifeZoneEnforced(
  db: Firestore,
  {
    now = Date.now(),
  }: { now?: number; unknownAs?: "off" | "enforced" } = {}
): Promise<boolean> {
  const activation = await loadCampusLifeZoneActivation(db, { now });
  return activation.state === "enforced";
}

/** Test only: clears the cache (reproduces a cold start). */
export function resetCampusLifeZoneActivationCache(): void {
  cachedState = null;
  cachedPolicyVersion = 0;
  cachedAtMs = 0;
}
