/**
 * OWNER-Q-04 — the append-only log of optional-consent changes.
 *
 * `users/{uid}.termsAcceptance.optionalConsents` holds the CURRENT value of
 * each optional consent; `users/{uid}.optionalConsentEvents` is the history:
 * one entry per change, appended in the transaction that changes the value,
 * never edited and never removed while the account exists. Both are
 * server-owned (no client allow-list of firestore.rules names them) and both
 * go with the users document when the account is deleted.
 *
 * This module has no dependency on the sign-in or the rights modules so both
 * can use it.
 */
import { Timestamp } from "firebase-admin/firestore";

/** The optional consents the server stores. */
export const OPTIONAL_CONSENT_KEYS = ["marketing", "push", "email"] as const;
export type OptionalConsentKey = (typeof OPTIONAL_CONSENT_KEYS)[number];

/** Field of `users/{uid}`. */
export const OPTIONAL_CONSENT_EVENTS_FIELD = "optionalConsentEvents";

/**
 * session    the account's own session (settings)
 * ticket     a rights ticket (no session)
 * reconsent  the terms screen, when a NEW terms version was accepted
 */
export type ConsentChangeSource = "session" | "ticket" | "reconsent";

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** The stored current values. Anything that is not exactly `true` is "no". */
export function storedOptionalConsents(
  userData: Record<string, unknown> | null | undefined
): Record<OptionalConsentKey, boolean> {
  const stored = asRecord(asRecord(userData?.termsAcceptance).optionalConsents);
  return {
    marketing: stored.marketing === true,
    push: stored.push === true,
    email: stored.email === true,
  };
}

/** The stored log, exactly as stored (entries are never rewritten). */
export function rawOptionalConsentEvents(
  userData: Record<string, unknown> | null | undefined
): unknown[] {
  const raw = userData?.[OPTIONAL_CONSENT_EVENTS_FIELD];
  return Array.isArray(raw) ? raw : [];
}

/**
 * The log after `next` replaces the stored values: the stored entries,
 * untouched, followed by one new entry per key whose value changes. Null when
 * nothing changes (the caller writes no log field at all).
 */
export function appendOptionalConsentEvents(
  userData: Record<string, unknown> | null | undefined,
  next: Partial<Record<OptionalConsentKey, boolean>>,
  options: { source: ConsentChangeSource; termsVersion: string | null; nowMs: number }
): { events: unknown[]; changed: OptionalConsentKey[] } | null {
  const current = storedOptionalConsents(userData);
  const changed = OPTIONAL_CONSENT_KEYS.filter(
    (key) => next[key] !== undefined && next[key] !== current[key]
  );
  if (changed.length === 0) return null;
  const stored = rawOptionalConsentEvents(userData);
  const at = Timestamp.fromMillis(options.nowMs);
  return {
    changed,
    events: [
      ...stored,
      ...changed.map((key, index) => ({
        seq: stored.length + index + 1,
        key,
        granted: next[key] === true,
        at,
        source: options.source,
        termsVersion: options.termsVersion,
      })),
    ],
  };
}
