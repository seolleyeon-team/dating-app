/**
 * Safety identity (09 §2.2) — the keyed hash that anchors everything which
 * survives an account.
 *
 * `safetyIdentities/{k<keyVersion>_<hmac>}` identifies a (partition, verified
 * MAILBOX) pair, not a person. A different mailbox is a different identity;
 * that is a stated limit of this design, not something it hides. There is no
 * device fingerprint and no newly collected personal data.
 *
 * The hash
 *   HMAC-SHA-256(key, "seolleyeon.sanction-identity.v1\n" + partition + "\n" +
 *   mailbox), hex. The key is the server-only secret
 *   SANCTION_IDENTITY_HMAC_KEY (Secret Manager). A plain SHA-256 of an e-mail
 *   address is reversible by dictionary and is deliberately not used.
 *
 *   Mailbox normalisation is exactly `normalizeYonseiEmail`: trim, lower-case,
 *   and the address must match `<local>@yonsei.ac.kr`. No provider-specific
 *   alias rule is applied (no `+tag` stripping, no dot removal).
 *
 * Key rotation
 *   The secret is either one key (key version 1) or a list
 *   `v<N>:<key>,v<M>:<key>,…` whose FIRST element is the current key. A new
 *   identity is written with the current key; lookups compute one candidate
 *   id per configured key, and an identity keeps the id it was created with
 *   for as long as its key stays in the list (its sanctions, appeals and
 *   block carry-overs reference that id).
 *
 * Never log the mailbox, the hash, an identity id or a prior uid. Logs from
 * the safety modules carry counts and fixed labels only.
 */
import { createHmac } from "crypto";
import type { DocumentReference, Firestore } from "firebase-admin/firestore";
import { defineSecret } from "firebase-functions/params";
import { HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";

import { normalizeYonseiEmail } from "../studentVerificationEmail";

export const SAFETY_IDENTITY_COLLECTION = "safetyIdentities";
export const SAFETY_SANCTION_COLLECTION = "safetySanctions";
export const SAFETY_APPEAL_COLLECTION = "safetyAppeals";
export const SAFETY_BLOCK_CARRYOVER_COLLECTION = "safetyBlockCarryovers";
export const SAFETY_BLOCK_CARRYOVER_EDGES = "edges";
export const SAFETY_RETENTION_REVIEW_COLLECTION = "safetyRetentionReviews";
export const SAFETY_IDENTITY_SCHEMA_VERSION = 2;
export const SAFETY_IDENTITY_HMAC_KEY_NAME = "SANCTION_IDENTITY_HMAC_KEY";

/**
 * Every function that records, checks or lifts an identity must list this in
 * its `secrets` option; the value is only present in those functions' runtime.
 */
// Literal name on one line: the deploy contract test scans for it.
export const SAFETY_IDENTITY_HMAC_KEY = defineSecret("SANCTION_IDENTITY_HMAC_KEY");

const HMAC_DOMAIN = "seolleyeon.sanction-identity.v1";
const MIN_KEY_LENGTH = 32;
const MAX_KEY_VERSION = 9999;
const ROTATION_ENTRY = /^v([1-9][0-9]{0,3}):(.+)$/;
const IDENTITY_DOC_ID = /^k[1-9][0-9]{0,3}_[0-9a-f]{64}$/;

export type SafetyPartition = "production" | "play_review";
export type SafetyIdentityKey = { version: number; key: string };
export type SafetyIdentityKeyring = {
  current: SafetyIdentityKey;
  all: SafetyIdentityKey[];
};

/** Configuration is missing or malformed. Never carries a value. */
export class SafetyIdentityConfigError extends Error {
  constructor(readonly configKey: string, readonly problem: string) {
    super(`sanction_identity_config_${problem}:${configKey}`);
    this.name = "SanctionIdentityConfigError";
  }
}

export function parseSafetyIdentityKeyring(
  raw: string | undefined | null
): SafetyIdentityKeyring {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) {
    throw new SafetyIdentityConfigError(SAFETY_IDENTITY_HMAC_KEY_NAME, "missing");
  }
  const malformed = () =>
    new SafetyIdentityConfigError(SAFETY_IDENTITY_HMAC_KEY_NAME, "malformed");
  let keys: SafetyIdentityKey[];
  if (ROTATION_ENTRY.test(value.split(",")[0].trim())) {
    keys = value.split(",").map((part) => {
      const match = ROTATION_ENTRY.exec(part.trim());
      if (!match) throw malformed();
      return { version: Number(match[1]), key: match[2].trim() };
    });
  } else {
    keys = [{ version: 1, key: value }];
  }
  const versions = new Set<number>();
  for (const entry of keys) {
    if (
      !Number.isInteger(entry.version) ||
      entry.version < 1 ||
      entry.version > MAX_KEY_VERSION ||
      entry.key.length < MIN_KEY_LENGTH ||
      versions.has(entry.version)
    ) {
      throw malformed();
    }
    versions.add(entry.version);
  }
  return { current: keys[0], all: keys };
}

export function readSafetyIdentityKeyring(): SafetyIdentityKeyring {
  return parseSafetyIdentityKeyring(process.env.SANCTION_IDENTITY_HMAC_KEY);
}

/**
 * The refusal a caller gets when the identity store cannot be consulted or
 * written. Retryable; it says nothing about any mailbox.
 */
export function safetyIdentityUnavailableError(): HttpsError {
  return new HttpsError("unavailable", "잠시 후 다시 시도해주세요.", {
    detail: "sanction_registry_unavailable",
  });
}

export function rethrowSafetyConfigError(error: unknown, operation: string): never {
  if (error instanceof SafetyIdentityConfigError) {
    // Key NAME and problem only: no value, no mailbox, no hash.
    logger.error("safety identity store is not configured", {
      operation,
      configKey: error.configKey,
      problem: error.problem,
    });
    throw safetyIdentityUnavailableError();
  }
  throw error;
}

export function safetyPartitionOf(
  data: Record<string, unknown> | null | undefined
): SafetyPartition {
  return data?.dataPartition === "play_review" ? "play_review" : "production";
}

/** The ONE normalisation of a mailbox for the safety identity. */
export function normalizeSafetyIdentityMailbox(value: unknown): string | null {
  return normalizeYonseiEmail(value);
}

export function computeSafetyIdentityHmac(params: {
  key: string;
  partition: SafetyPartition;
  normalizedMailbox: string;
}): string {
  return createHmac("sha256", params.key)
    .update(`${HMAC_DOMAIN}\n${params.partition}\n${params.normalizedMailbox}`, "utf8")
    .digest("hex");
}

export function safetyIdentityDocId(keyVersion: number, hmac: string): string {
  const id = `k${keyVersion}_${hmac}`;
  if (!IDENTITY_DOC_ID.test(id)) {
    throw new Error("sanction_identity_doc_id_invalid");
  }
  return id;
}

export function isSafetyIdentityDocId(value: unknown): value is string {
  return typeof value === "string" && IDENTITY_DOC_ID.test(value);
}

export type IdentityCandidate = {
  ref: DocumentReference;
  keyVersion: number;
  hmac: string;
  current: boolean;
};

/** One candidate per configured key, the current key first. */
export function identityCandidates(
  db: Firestore,
  keyring: SafetyIdentityKeyring,
  normalizedMailbox: string,
  partition: SafetyPartition
): IdentityCandidate[] {
  return keyring.all.map((entry) => {
    const hmac = computeSafetyIdentityHmac({
      key: entry.key,
      partition,
      normalizedMailbox,
    });
    return {
      ref: db
        .collection(SAFETY_IDENTITY_COLLECTION)
        .doc(safetyIdentityDocId(entry.version, hmac)),
      keyVersion: entry.version,
      hmac,
      current: entry.version === keyring.current.version,
    };
  });
}

/**
 * Candidates of a mailbox, or [] when the value is not a Yonsei mailbox (it
 * has no identity and can never be bound by any sign-up path either). Fails
 * closed (retryable `unavailable`) when the key is not configured.
 */
export function identityCandidatesForMailbox(
  db: Firestore,
  mailbox: unknown,
  partition: SafetyPartition,
  operation: string
): IdentityCandidate[] {
  const normalized = normalizeSafetyIdentityMailbox(mailbox);
  if (!normalized) return [];
  try {
    return identityCandidates(db, readSafetyIdentityKeyring(), normalized, partition);
  } catch (error) {
    return rethrowSafetyConfigError(error, operation);
  }
}

export function toMillis(value: unknown): number | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.getTime();
  }
  if (value && typeof value === "object") {
    const maybe = value as { toMillis?: unknown };
    if (typeof maybe.toMillis === "function") {
      const ms = (maybe.toMillis as () => unknown)();
      return typeof ms === "number" && Number.isFinite(ms) ? ms : null;
    }
  }
  return null;
}
