/**
 * RES-02 / B-11 — a sanctioned account cannot shed its sanction by deleting
 * itself and registering again with the same mailbox.
 *
 * Owner policy (2026-11): withdrawal stays available to a sanctioned account;
 * when a SANCTIONED account is deleted a protected hash of its mailbox is
 * kept and refuses re-registration; an ordinary withdrawal leaves nothing
 * behind and gets no re-join restriction.
 *
 * What an entry is — and is not
 *   `sanctionIdentityRegistry/{k<keyVersion>_<hmac>}` identifies a MAILBOX,
 *   not a person: it says "the account that held this mailbox was under a
 *   moderation sanction when it was deleted". It stores no uid, no e-mail
 *   address, no nickname and nothing else about the deleted account.
 *
 * The hash
 *   HMAC-SHA-256(key, "seolleyeon.sanction-identity.v1\n" + partition + "\n" +
 *   mailbox), hex. The key is the server-only secret
 *   SANCTION_IDENTITY_HMAC_KEY (Secret Manager). A plain SHA-256 of an e-mail
 *   address is reversible by dictionary and is deliberately not used.
 *
 *   Mailbox normalisation is exactly `normalizeYonseiEmail`: trim, lower-case,
 *   and the address must match `<local>@yonsei.ac.kr`. No provider-specific
 *   alias rule is applied (no `+tag` stripping, no dot removal): the product
 *   only ever binds the literal Yonsei address, so the literal address is
 *   the identity. A value that is not a Yonsei address has no entry and can
 *   never be bound by any sign-up path either.
 *
 * Key rotation
 *   The secret is either one key (key version 1) or a list
 *   `v<N>:<key>,v<M>:<key>,…` whose FIRST element is the current key. New
 *   entries are written with the current key; lookups compute one candidate
 *   id per configured key, so entries written with an older key keep
 *   blocking for as long as that key stays in the list.
 *
 * Retention
 *   SANCTION_IDENTITY_RETENTION_DAYS (plain env key, positive integer) is
 *   REQUIRED and has no default: the period is an owner / legal decision.
 *   `expiresAt` = deletion time + retention, capped at the sanction's own end
 *   time when it has one. An entry never blocks after `expiresAt`, with or
 *   without a Firestore TTL policy on that field. When the retention or the
 *   key is missing or malformed, deleting a SANCTIONED account fails with a
 *   retryable error (nothing is deleted, the record is not silently dropped);
 *   an ordinary deletion never needs either value.
 *
 * Sanction kinds
 *   permanent_ban  blocks until the entry expires.
 *   suspension     blocks until `sanctionEndsAt` when the sanction has one;
 *                  today's only suspension is indefinite and blocks until it
 *                  is lifted or the entry expires.
 *
 * Lift
 *   A deleted account cannot be restored. Lifting an entry therefore only
 *   means: this mailbox may register again — as a brand-new account. The
 *   entry is marked `status: "lifted"` (it stops blocking immediately) and
 *   still disappears at its `expiresAt`.
 *
 * Never log the mailbox or the hash. Logs from this module carry counts and
 * fixed labels only.
 */
import { createHmac } from "crypto";
import {
  Timestamp,
  type DocumentReference,
  type DocumentSnapshot,
  type Firestore,
  type Transaction,
} from "firebase-admin/firestore";
import { defineSecret } from "firebase-functions/params";
import { HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";

import { classifyAccountState } from "./accountStatePolicy";
import { normalizeYonseiEmail } from "./studentVerificationEmail";

export const SANCTION_IDENTITY_REGISTRY_COLLECTION = "sanctionIdentityRegistry";
export const SANCTION_IDENTITY_SCHEMA_VERSION = 1;
export const SANCTION_IDENTITY_HMAC_KEY_NAME = "SANCTION_IDENTITY_HMAC_KEY";
export const SANCTION_IDENTITY_RETENTION_DAYS_NAME =
  "SANCTION_IDENTITY_RETENTION_DAYS";

/**
 * Every function that records, checks or lifts an entry must list this in its
 * `secrets` option; the value is only present in those functions' runtime.
 */
// Literal name on one line: the deploy contract test scans for it.
export const SANCTION_IDENTITY_HMAC_KEY = defineSecret("SANCTION_IDENTITY_HMAC_KEY");

const HMAC_DOMAIN = "seolleyeon.sanction-identity.v1";
const MIN_KEY_LENGTH = 32;
const MAX_KEY_VERSION = 9999;
const MAX_RETENTION_DAYS = 36500;
const DAY_MS = 24 * 60 * 60 * 1000;
const ROTATION_ENTRY = /^v([1-9][0-9]{0,3}):(.+)$/;
const REGISTRY_DOC_ID = /^k[1-9][0-9]{0,3}_[0-9a-f]{64}$/;

export type SanctionKind = "suspension" | "permanent_ban";
export type SanctionIdentityPartition = "production" | "play_review";
export type SanctionIdentityStatus = "active" | "lifted";

export type SanctionIdentityKey = { version: number; key: string };
export type SanctionIdentityKeyring = {
  current: SanctionIdentityKey;
  all: SanctionIdentityKey[];
};

/** Configuration is missing or malformed. Never carries a value. */
export class SanctionIdentityConfigError extends Error {
  constructor(readonly configKey: string, readonly problem: string) {
    super(`sanction_identity_config_${problem}:${configKey}`);
    this.name = "SanctionIdentityConfigError";
  }
}

export function parseSanctionIdentityKeyring(
  raw: string | undefined | null
): SanctionIdentityKeyring {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) {
    throw new SanctionIdentityConfigError(
      SANCTION_IDENTITY_HMAC_KEY_NAME,
      "missing"
    );
  }
  const malformed = () =>
    new SanctionIdentityConfigError(
      SANCTION_IDENTITY_HMAC_KEY_NAME,
      "malformed"
    );
  let keys: SanctionIdentityKey[];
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

export function parseSanctionIdentityRetentionDays(
  raw: string | undefined | null
): number {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) {
    throw new SanctionIdentityConfigError(
      SANCTION_IDENTITY_RETENTION_DAYS_NAME,
      "missing"
    );
  }
  if (!/^[1-9][0-9]{0,4}$/.test(value) || Number(value) > MAX_RETENTION_DAYS) {
    throw new SanctionIdentityConfigError(
      SANCTION_IDENTITY_RETENTION_DAYS_NAME,
      "malformed"
    );
  }
  return Number(value);
}

function readKeyring(): SanctionIdentityKeyring {
  return parseSanctionIdentityKeyring(
    process.env[SANCTION_IDENTITY_HMAC_KEY_NAME]
  );
}

function readRetentionDays(): number {
  return parseSanctionIdentityRetentionDays(
    process.env[SANCTION_IDENTITY_RETENTION_DAYS_NAME]
  );
}

/**
 * The refusal a caller gets when the registry cannot be consulted or written.
 * Retryable; it says nothing about any mailbox.
 */
export function sanctionRegistryUnavailableError(): HttpsError {
  return new HttpsError(
    "unavailable",
    "잠시 후 다시 시도해주세요.",
    { detail: "sanction_registry_unavailable" }
  );
}

function rethrowConfigError(error: unknown, operation: string): never {
  if (error instanceof SanctionIdentityConfigError) {
    // Key NAME and problem only: no value, no mailbox, no hash.
    logger.error("sanction identity registry is not configured", {
      operation,
      configKey: error.configKey,
      problem: error.problem,
    });
    throw sanctionRegistryUnavailableError();
  }
  throw error;
}

export function sanctionIdentityPartitionOf(
  data: Record<string, unknown> | null | undefined
): SanctionIdentityPartition {
  return data?.dataPartition === "play_review" ? "play_review" : "production";
}

/** The ONE normalisation of a mailbox for this registry. */
export function normalizeSanctionIdentityMailbox(value: unknown): string | null {
  return normalizeYonseiEmail(value);
}

export function computeSanctionIdentityHmac(params: {
  key: string;
  partition: SanctionIdentityPartition;
  normalizedMailbox: string;
}): string {
  return createHmac("sha256", params.key)
    .update(
      `${HMAC_DOMAIN}\n${params.partition}\n${params.normalizedMailbox}`,
      "utf8"
    )
    .digest("hex");
}

export function sanctionIdentityDocId(keyVersion: number, hmac: string): string {
  const id = `k${keyVersion}_${hmac}`;
  if (!REGISTRY_DOC_ID.test(id)) {
    throw new Error("sanction_identity_doc_id_invalid");
  }
  return id;
}

type RegistryCandidate = {
  ref: DocumentReference;
  keyVersion: number;
  hmac: string;
  current: boolean;
};

function registryCandidates(
  db: Firestore,
  keyring: SanctionIdentityKeyring,
  normalizedMailbox: string,
  partition: SanctionIdentityPartition
): RegistryCandidate[] {
  return keyring.all.map((entry) => {
    const hmac = computeSanctionIdentityHmac({
      key: entry.key,
      partition,
      normalizedMailbox,
    });
    return {
      ref: db
        .collection(SANCTION_IDENTITY_REGISTRY_COLLECTION)
        .doc(sanctionIdentityDocId(entry.version, hmac)),
      keyVersion: entry.version,
      hmac,
      current: entry.version === keyring.current.version,
    };
  });
}

function toMillis(value: unknown): number | null {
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

/**
 * Whether a stored entry refuses a registration at `nowMs`. Fail closed on a
 * malformed entry that is neither lifted nor provably expired.
 */
export function isBlockingSanctionIdentity(
  data: Record<string, unknown> | null | undefined,
  nowMs: number
): boolean {
  if (!data) return false;
  if (data.status === "lifted") return false;
  const expiresAtMs = toMillis(data.expiresAt);
  if (expiresAtMs !== null && expiresAtMs <= nowMs) return false;
  if (data.sanctionKind === "suspension") {
    const endsAtMs = toMillis(data.sanctionEndsAt);
    if (endsAtMs !== null && endsAtMs <= nowMs) return false;
  }
  return true;
}

export type SanctionEvidence = {
  kind: SanctionKind;
  sanctionedAtMs: number | null;
  /** null = no end time (indefinite suspension, permanent ban). */
  endsAtMs: number | null;
};

const MODERATION_ACTION_KINDS: Record<string, SanctionKind> = {
  permanent_ban: "permanent_ban",
  indefinite_suspension: "suspension",
};

/**
 * Reads the moderation sanction an account is under from its users document.
 *
 *   - `classifyAccountState` says banned / suspended: that is the sanction.
 *   - The deletion lock overwrites `status` with "deleting" (state
 *     "withdrawn"). The lock therefore stamps what it observed in
 *     `deletionLockSanction` ("none" | "suspension" | "permanent_ban") in the
 *     same transaction, and a resumed deletion reads that back.
 *   - A withdrawn document WITHOUT the stamp (locked by a build that predates
 *     it) falls back to the moderation fields the lock leaves in place: a
 *     `moderationActionType` sanction that was not lifted afterwards
 *     (restoreCommunityAccount stamps `moderationRestoredAt`).
 *
 * An ordinary withdrawal, an inactive fixture, and a restored account yield
 * null.
 */
export const DELETION_LOCK_SANCTION_FIELD = "deletionLockSanction";

export function sanctionEvidenceFromUserData(
  data: Record<string, unknown> | null | undefined
): SanctionEvidence | null {
  if (!data) return null;
  const state = classifyAccountState(data);
  const actionType =
    typeof data.moderationActionType === "string"
      ? data.moderationActionType.trim().toLowerCase()
      : "";
  const sanctionedAtMs = toMillis(data.moderationActionedAt);
  // No writer sets an end time today; a future fixed-term suspension stores
  // it here and the entry stops blocking at that time.
  const endsAtMs = toMillis(data.suspensionEndsAt);

  if (state === "banned") {
    return { kind: "permanent_ban", sanctionedAtMs, endsAtMs: null };
  }
  if (state === "suspended") {
    return { kind: "suspension", sanctionedAtMs, endsAtMs };
  }
  if (state === "withdrawn") {
    const stamped = data[DELETION_LOCK_SANCTION_FIELD];
    if (stamped === "none") return null;
    if (stamped === "suspension" || stamped === "permanent_ban") {
      return {
        kind: stamped,
        sanctionedAtMs,
        endsAtMs: stamped === "suspension" ? endsAtMs : null,
      };
    }
    const kind = MODERATION_ACTION_KINDS[actionType];
    if (!kind) return null;
    const restoredAtMs = toMillis(data.moderationRestoredAt);
    if (
      restoredAtMs !== null &&
      (sanctionedAtMs === null || restoredAtMs >= sanctionedAtMs)
    ) {
      return null;
    }
    return {
      kind,
      sanctionedAtMs,
      endsAtMs: kind === "suspension" ? endsAtMs : null,
    };
  }
  return null;
}

export function buildSanctionIdentityEntry(params: {
  hmac: string;
  keyVersion: number;
  partition: SanctionIdentityPartition;
  evidence: SanctionEvidence;
  deletedAtMs: number;
  retentionDays: number;
  existing: Record<string, unknown> | null;
}): Record<string, unknown> {
  const { evidence, deletedAtMs } = params;
  let kind = evidence.kind;
  let sanctionedAtMs = evidence.sanctionedAtMs;
  let endsAtMs = evidence.endsAtMs;
  let expiresAtMs = deletedAtMs + params.retentionDays * DAY_MS;
  if (kind === "suspension" && endsAtMs !== null) {
    expiresAtMs = Math.min(expiresAtMs, endsAtMs);
  }
  // A still-blocking entry is never weakened by a later deletion of the same
  // mailbox: the stronger kind and the later expiry win. A lifted or expired
  // entry is simply replaced.
  const existing = params.existing;
  if (existing && isBlockingSanctionIdentity(existing, deletedAtMs)) {
    const existingExpiresAtMs = toMillis(existing.expiresAt);
    if (existing.sanctionKind === "permanent_ban" && kind !== "permanent_ban") {
      kind = "permanent_ban";
      sanctionedAtMs = toMillis(existing.sanctionedAt);
      endsAtMs = null;
      expiresAtMs = deletedAtMs + params.retentionDays * DAY_MS;
    }
    if (existingExpiresAtMs !== null && existingExpiresAtMs > expiresAtMs) {
      expiresAtMs = existingExpiresAtMs;
    }
  }
  return {
    schemaVersion: SANCTION_IDENTITY_SCHEMA_VERSION,
    identityHmac: params.hmac,
    keyVersion: params.keyVersion,
    dataPartition: params.partition,
    sanctionKind: kind,
    source: "moderation",
    status: "active" satisfies SanctionIdentityStatus,
    sanctionedAt:
      sanctionedAtMs === null ? null : Timestamp.fromMillis(sanctionedAtMs),
    sanctionEndsAt: endsAtMs === null ? null : Timestamp.fromMillis(endsAtMs),
    deletedAt: Timestamp.fromMillis(deletedAtMs),
    expiresAt: Timestamp.fromMillis(expiresAtMs),
    liftedAt: null,
    updatedAt: Timestamp.fromMillis(deletedAtMs),
  };
}

// ---------------------------------------------------------------------------
// Registration check
// ---------------------------------------------------------------------------

function anyBlocking(snapshots: DocumentSnapshot[], nowMs: number): boolean {
  return snapshots.some(
    (snapshot) =>
      snapshot.exists &&
      isBlockingSanctionIdentity(
        (snapshot.data() ?? {}) as Record<string, unknown>,
        nowMs
      )
  );
}

function checkCandidates(
  db: Firestore,
  mailbox: unknown,
  partition: SanctionIdentityPartition,
  operation: string
): RegistryCandidate[] {
  const normalized = normalizeSanctionIdentityMailbox(mailbox);
  if (!normalized) return [];
  try {
    return registryCandidates(db, readKeyring(), normalized, partition);
  } catch (error) {
    return rethrowConfigError(error, operation);
  }
}

/**
 * Registration check for use INSIDE the transaction that creates the account
 * or the mailbox binding (document reads by id only — never a query). Fails
 * closed (retryable `unavailable`) when the key is not configured.
 */
export async function isMailboxSanctionBlockedInTransaction(
  db: Firestore,
  transaction: Transaction,
  mailbox: unknown,
  options: { nowMs?: number; partition?: SanctionIdentityPartition } = {}
): Promise<boolean> {
  const candidates = checkCandidates(
    db,
    mailbox,
    options.partition ?? "production",
    "check_in_transaction"
  );
  if (candidates.length === 0) return false;
  const snapshots = await transaction.getAll(
    ...candidates.map((candidate) => candidate.ref)
  );
  return anyBlocking(snapshots, options.nowMs ?? Date.now());
}

/** Registration check outside a transaction (issuance paths). */
export async function isMailboxSanctionBlocked(
  db: Firestore,
  mailbox: unknown,
  options: { nowMs?: number; partition?: SanctionIdentityPartition } = {}
): Promise<boolean> {
  const candidates = checkCandidates(
    db,
    mailbox,
    options.partition ?? "production",
    "check"
  );
  if (candidates.length === 0) return false;
  const snapshots = await db.getAll(
    ...candidates.map((candidate) => candidate.ref)
  );
  return anyBlocking(snapshots, options.nowMs ?? Date.now());
}

/** Count-only server log for a refused registration. */
export function logSanctionedRegistrationRefused(path: string): void {
  logger.warn("registration refused: sanctioned mailbox", { path });
}

// ---------------------------------------------------------------------------
// Deletion capture
// ---------------------------------------------------------------------------

export type SanctionCaptureOutcome =
  | "user_missing"
  | "not_sanctioned"
  | "sanctioned_without_mailbox"
  | "recorded";

/**
 * Runs ONE transaction on `users/{uid}`: reads the document, and when the
 * account is under a sanction writes its registry entry, then applies
 * `mutate` (the deletion lock, or the final delete of the document) — all or
 * nothing. The sanction is therefore read before the lock can overwrite it,
 * and the entry is durable before anything is deleted.
 *
 * Idempotent: a resumed or duplicate cleanup writes the same entry again
 * (same id; the first `deletedAt` is kept).
 *
 * A sanctioned account with unusable configuration aborts the transaction
 * with a retryable `unavailable`; an ordinary account never reads the
 * configuration.
 */
export async function captureSanctionIdentityOnUserMutation(
  db: Firestore,
  uid: string,
  mutate: (
    transaction: Transaction,
    userRef: DocumentReference,
    /** The sanction observed in this transaction (null = none / no document). */
    sanction: SanctionKind | null
  ) => void,
  options: { nowMs?: number } = {}
): Promise<SanctionCaptureOutcome> {
  const userRef = db.collection("users").doc(uid);
  const outcome = await db.runTransaction(async (transaction) => {
    const userSnapshot = await transaction.get(userRef);
    if (!userSnapshot.exists) {
      mutate(transaction, userRef, null);
      return "user_missing" as const;
    }
    const userData = (userSnapshot.data() ?? {}) as Record<string, unknown>;
    const evidence = sanctionEvidenceFromUserData(userData);
    if (!evidence) {
      mutate(transaction, userRef, null);
      return "not_sanctioned" as const;
    }
    const normalized = normalizeSanctionIdentityMailbox(userData.studentEmail);
    if (!normalized) {
      // Never verified a mailbox: there is nothing a re-registration could be
      // matched on (a Kakao sign-in alone carries no mailbox).
      mutate(transaction, userRef, evidence.kind);
      return "sanctioned_without_mailbox" as const;
    }

    let keyring: SanctionIdentityKeyring;
    let retentionDays: number;
    try {
      keyring = readKeyring();
      retentionDays = readRetentionDays();
    } catch (error) {
      return rethrowConfigError(error, "record_on_deletion");
    }
    const partition = sanctionIdentityPartitionOf(userData);
    const current = registryCandidates(
      db,
      keyring,
      normalized,
      partition
    ).find((candidate) => candidate.current);
    if (!current) throw new Error("sanction_identity_current_key_missing");

    const existingSnapshot = await transaction.get(current.ref);
    const existing = existingSnapshot.exists
      ? ((existingSnapshot.data() ?? {}) as Record<string, unknown>)
      : null;
    const nowMs = options.nowMs ?? Date.now();
    // A resumed cleanup keeps the first recorded deletion time, so the
    // retention clock does not restart on every retry.
    const firstDeletedAtMs =
      existing && isBlockingSanctionIdentity(existing, nowMs)
        ? toMillis(existing.deletedAt)
        : null;
    transaction.set(
      current.ref,
      buildSanctionIdentityEntry({
        hmac: current.hmac,
        keyVersion: current.keyVersion,
        partition,
        evidence,
        deletedAtMs: firstDeletedAtMs ?? nowMs,
        retentionDays,
        existing,
      })
    );
    mutate(transaction, userRef, evidence.kind);
    return "recorded" as const;
  });
  if (outcome === "recorded" || outcome === "sanctioned_without_mailbox") {
    logger.info("sanctioned account deletion: registry capture", { outcome });
  }
  return outcome;
}

// ---------------------------------------------------------------------------
// Lift and retention
// ---------------------------------------------------------------------------

export type SanctionLiftResult = { lifted: number; skippedPermanentBan: number };

/**
 * Lifts the entries of one mailbox (moderation restore / appeal path). By
 * default only suspensions are lifted, matching restoreCommunityAccount,
 * which refuses to lift a permanent ban; the separate operator procedure for
 * a ban passes `includePermanentBan: true`.
 */
export async function liftSanctionIdentityForMailbox(
  db: Firestore,
  mailbox: unknown,
  options: {
    nowMs?: number;
    partition?: SanctionIdentityPartition;
    includePermanentBan?: boolean;
  } = {}
): Promise<SanctionLiftResult> {
  const candidates = checkCandidates(
    db,
    mailbox,
    options.partition ?? "production",
    "lift"
  );
  const result: SanctionLiftResult = { lifted: 0, skippedPermanentBan: 0 };
  if (candidates.length === 0) return result;
  const nowMs = options.nowMs ?? Date.now();
  await db.runTransaction(async (transaction) => {
    result.lifted = 0;
    result.skippedPermanentBan = 0;
    const snapshots = await transaction.getAll(
      ...candidates.map((candidate) => candidate.ref)
    );
    for (const snapshot of snapshots) {
      if (!snapshot.exists) continue;
      const data = (snapshot.data() ?? {}) as Record<string, unknown>;
      if (!isBlockingSanctionIdentity(data, nowMs)) continue;
      if (
        data.sanctionKind === "permanent_ban" &&
        options.includePermanentBan !== true
      ) {
        result.skippedPermanentBan += 1;
        continue;
      }
      transaction.set(
        snapshot.ref,
        {
          status: "lifted" satisfies SanctionIdentityStatus,
          liftedAt: Timestamp.fromMillis(nowMs),
          updatedAt: Timestamp.fromMillis(nowMs),
        },
        { merge: true }
      );
      result.lifted += 1;
    }
  });
  logger.info("sanction identity lift", { ...result });
  return result;
}

/**
 * Lifts the entries of the mailbox an EXISTING account holds (an account
 * whose deletion started but did not finish keeps its users document).
 */
export async function liftSanctionIdentityForUser(
  db: Firestore,
  uid: string,
  options: { nowMs?: number; includePermanentBan?: boolean } = {}
): Promise<SanctionLiftResult> {
  const snapshot = await db.collection("users").doc(uid).get();
  const data = (snapshot.data() ?? {}) as Record<string, unknown>;
  if (!snapshot.exists || !normalizeSanctionIdentityMailbox(data.studentEmail)) {
    return { lifted: 0, skippedPermanentBan: 0 };
  }
  return liftSanctionIdentityForMailbox(db, data.studentEmail, {
    ...options,
    partition: sanctionIdentityPartitionOf(data),
  });
}

/**
 * Deletes entries past their `expiresAt` (bounded batch). Retention does not
 * depend on it — an expired entry already stops blocking — but it is what
 * removes the data when no Firestore TTL policy exists on `expiresAt`.
 */
export async function purgeExpiredSanctionIdentities(
  db: Firestore,
  options: { nowMs?: number; limit?: number } = {}
): Promise<number> {
  const nowMs = options.nowMs ?? Date.now();
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 400);
  const expired = await db
    .collection(SANCTION_IDENTITY_REGISTRY_COLLECTION)
    .where("expiresAt", "<=", Timestamp.fromMillis(nowMs))
    .limit(limit)
    .get();
  if (expired.empty) return 0;
  const batch = db.batch();
  for (const doc of expired.docs) batch.delete(doc.ref);
  await batch.commit();
  return expired.size;
}
