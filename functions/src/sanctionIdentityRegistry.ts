/**
 * RES-02 names, kept for the callers that still import them
 * (communityModeration.ts: restore / liftDeletedAccountSanction).
 *
 * The registry itself is gone: `sanctionIdentityRegistry` was never written in
 * production (its secret did not exist) and is replaced by the safety
 * lifecycle store — `safetyIdentities` / `safetySanctions` in
 * `functions/src/safety/` (09 §2). The hash, its domain string, the keyring
 * with rotation and the mailbox normalisation are unchanged and live in
 * `safety/identity.ts`; every retention period lives in
 * `safety/retentionPolicy.ts` (no environment key carries one).
 *
 * New code imports from `./safety/*` directly.
 */
import type { DocumentReference, Firestore, Transaction } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";

import {
  SAFETY_IDENTITY_COLLECTION,
  SAFETY_IDENTITY_HMAC_KEY,
  SAFETY_IDENTITY_HMAC_KEY_NAME,
  SafetyIdentityConfigError,
  computeSafetyIdentityHmac,
  identityCandidatesForMailbox,
  normalizeSafetyIdentityMailbox,
  parseSafetyIdentityKeyring,
  safetyIdentityDocId,
  safetyIdentityUnavailableError,
  safetyPartitionOf,
  type SafetyIdentityKey,
  type SafetyIdentityKeyring,
  type SafetyPartition,
} from "./safety/identity";
import { isSanctionInForce } from "./safety/retentionPolicy";
import {
  DELETION_LOCK_SANCTION_FIELD,
  captureSafetyIdentityOnUserMutation,
  liftSafetySanction,
  parseIdentityState,
  sanctionEvidenceFromUserData,
  verifiedMailboxOf,
  type LegacySanctionKind,
  type SanctionEvidence,
} from "./safety/store";

export const SANCTION_IDENTITY_REGISTRY_COLLECTION = SAFETY_IDENTITY_COLLECTION;
export const SANCTION_IDENTITY_HMAC_KEY_NAME = SAFETY_IDENTITY_HMAC_KEY_NAME;
export const SANCTION_IDENTITY_HMAC_KEY = SAFETY_IDENTITY_HMAC_KEY;

export type SanctionKind = LegacySanctionKind;
export type SanctionIdentityPartition = SafetyPartition;
export type SanctionIdentityKey = SafetyIdentityKey;
export type SanctionIdentityKeyring = SafetyIdentityKeyring;
export type { SanctionEvidence };

export {
  DELETION_LOCK_SANCTION_FIELD,
  SafetyIdentityConfigError as SanctionIdentityConfigError,
  computeSafetyIdentityHmac as computeSanctionIdentityHmac,
  normalizeSafetyIdentityMailbox as normalizeSanctionIdentityMailbox,
  parseSafetyIdentityKeyring as parseSanctionIdentityKeyring,
  safetyIdentityDocId as sanctionIdentityDocId,
  safetyIdentityUnavailableError as sanctionRegistryUnavailableError,
  safetyPartitionOf as sanctionIdentityPartitionOf,
  sanctionEvidenceFromUserData,
};

export type SanctionCaptureOutcome =
  | "user_missing"
  | "not_sanctioned"
  | "sanctioned_without_mailbox"
  | "recorded";

/**
 * The RES-02 outcome vocabulary on top of the safety capture: "recorded"
 * means a SANCTIONED account left its record (an ordinary withdrawal now
 * leaves its 30-day identity too and still reports "not_sanctioned").
 */
export async function captureSanctionIdentityOnUserMutation(
  db: Firestore,
  uid: string,
  mutate: (
    transaction: Transaction,
    userRef: DocumentReference,
    sanction: SanctionKind | null
  ) => void,
  options: { nowMs?: number } = {}
): Promise<SanctionCaptureOutcome> {
  const result = await captureSafetyIdentityOnUserMutation(db, uid, mutate, options);
  if (result.outcome === "user_missing") return "user_missing";
  if (result.outcome === "sanctioned_without_mailbox") return "sanctioned_without_mailbox";
  return result.sanction ? "recorded" : "not_sanctioned";
}

export type SanctionLiftResult = { lifted: number; skippedPermanentBan: number };

/**
 * Lifts the suspensions of one mailbox's identity (moderation restore /
 * appeal after deletion). A permanent ban is lifted only with
 * `includePermanentBan`; without it an identity under a ban is left
 * untouched and counted. Counts are identities, not sanctions.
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
  const candidates = identityCandidatesForMailbox(
    db,
    mailbox,
    options.partition ?? "production",
    "lift"
  );
  const result: SanctionLiftResult = { lifted: 0, skippedPermanentBan: 0 };
  if (candidates.length === 0) return result;
  const nowMs = options.nowMs ?? Date.now();
  const snapshots = await db.getAll(...candidates.map((candidate) => candidate.ref));
  for (const snapshot of snapshots) {
    if (!snapshot.exists) continue;
    const state = parseIdentityState((snapshot.data() ?? {}) as Record<string, unknown>, nowMs);
    const entries = Object.entries(state.sanctions);
    const bans = entries.filter(
      ([, summary]) => summary.kind === "permanent_ban" && summary.liftedAtMs === null
    );
    if (bans.length > 0 && options.includePermanentBan !== true) {
      result.skippedPermanentBan += 1;
      continue;
    }
    const suspensions = entries.filter(
      ([, summary]) => summary.kind === "suspension" && isSanctionInForce(summary, nowMs)
    );
    let liftedHere = false;
    for (const [sanctionId] of [...bans, ...suspensions]) {
      const lift = await liftSafetySanction(
        db,
        { sanctionId, disposition: "clemency" },
        { nowMs }
      );
      liftedHere = liftedHere || lift.lifted;
    }
    if (liftedHere) result.lifted += 1;
  }
  logger.info("sanction identity lift", { ...result });
  return result;
}

/**
 * Lifts the suspensions of the identity of the mailbox an EXISTING account
 * holds (an account whose deletion started but did not finish keeps its users
 * document).
 */
export async function liftSanctionIdentityForUser(
  db: Firestore,
  uid: string,
  options: { nowMs?: number; includePermanentBan?: boolean } = {}
): Promise<SanctionLiftResult> {
  const snapshot = await db.collection("users").doc(uid).get();
  const data = (snapshot.data() ?? {}) as Record<string, unknown>;
  const owner = snapshot.exists ? verifiedMailboxOf(data) : null;
  if (!owner) return { lifted: 0, skippedPermanentBan: 0 };
  return liftSanctionIdentityForMailbox(db, owner.mailbox, {
    ...options,
    partition: owner.partition,
  });
}
