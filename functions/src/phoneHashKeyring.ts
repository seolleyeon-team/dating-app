/**
 * FND-AUTHX-4/5 — the stored form of a phone-number hash.
 *
 * The client hashes the numbers of the device's contact list with SHA-256 and
 * sends only those hashes. A SHA-256 of a phone number is not protection: the
 * Korean mobile number space (about 10^8 values) is enumerated in seconds, so
 * a stored `sha256(number)` is the number for whoever can read the database -
 * including the numbers of people who never used the service.
 *
 * Nothing in Firestore therefore keeps that value. The server stores and looks
 * up `k<version>_<HMAC-SHA256(key, domain || sha256(number))>`:
 *
 *   users/{uid}/contactBlockedHashes/{id}      the uploader's own list
 *   contactBlockedHashIndex/{id}/owners/{uid}  its reverse index
 *   verifiedPhoneHashIndex/{id}/owners/{uid}   derived from the verified
 *                                              number (KG Inicis)
 *   userPrivateVerifications/{uid}.phoneHash   the id above, for clean-up
 *
 * Without the key a reader of the database cannot test a phone number against
 * these documents. The client contract does not change (it still sends the
 * device-side hash, never a raw number), so no notice text changes.
 *
 * The key is its own secret, PHONE_HASH_HMAC_KEY. It must never be the
 * sanction-identity key: the two stores must not become joinable, and a
 * configuration that reuses that key is refused. Format (same as the other
 * keyring): one key of at least 32 characters (version 1), or
 * `v2:<key>,v1:<key>` with the current key first. Old versions stay in the
 * keyring for as long as documents written under them should still match;
 * removing a version makes its documents inert (they are deleted with the
 * account that owns them).
 *
 * Never log a key, an id, a hash or a phone number.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

import { defineSecret } from "firebase-functions/params";
import { HttpsError } from "firebase-functions/v2/https";

export const PHONE_HASH_HMAC_KEY_NAME = "PHONE_HASH_HMAC_KEY";
/**
 * Every function that stores or looks up a phone-hash id must list this in
 * its `secrets` option.
 */
// Literal name on one line: the deploy contract scan looks for it.
export const PHONE_HASH_HMAC_KEY = defineSecret("PHONE_HASH_HMAC_KEY");

const HMAC_DOMAIN = "seolleyeon.phone-hash.v1";
const MIN_KEY_LENGTH = 32;
const MAX_KEY_VERSION = 9999;
const ROTATION_ENTRY = /^v([1-9][0-9]{0,3}):(.+)$/;
const CLIENT_PHONE_HASH = /^[a-f0-9]{64}$/;
const STORED_PHONE_HASH_ID = /^k[1-9][0-9]{0,3}_[0-9a-f]{64}$/;

export type PhoneHashKey = { version: number; key: string };
export type PhoneHashKeyring = { current: PhoneHashKey; all: PhoneHashKey[] };

/** Configuration is missing or malformed. Never carries a value. */
export class PhoneHashConfigError extends Error {
  constructor(readonly problem: "missing" | "malformed" | "shared_key") {
    super(`phone_hash_config_${problem}:${PHONE_HASH_HMAC_KEY_NAME}`);
    this.name = "PhoneHashConfigError";
  }
}

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * `otherSecret` is the raw value of the sanction-identity keyring when it is
 * present in this runtime; a phone-hash key that also appears in it is refused.
 */
export function parsePhoneHashKeyring(
  raw: string | undefined | null,
  otherSecret?: string | null
): PhoneHashKeyring {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) throw new PhoneHashConfigError("missing");
  let keys: PhoneHashKey[];
  if (ROTATION_ENTRY.test(value.split(",")[0].trim())) {
    keys = value.split(",").map((part) => {
      const match = ROTATION_ENTRY.exec(part.trim());
      if (!match) throw new PhoneHashConfigError("malformed");
      return { version: Number(match[1]), key: match[2].trim() };
    });
  } else if (/^v[0-9]+:/.test(value) || value.includes(",")) {
    // Looks like a rotation list but is not one: never guess.
    throw new PhoneHashConfigError("malformed");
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
      throw new PhoneHashConfigError("malformed");
    }
    versions.add(entry.version);
  }
  const other = typeof otherSecret === "string" ? otherSecret.trim() : "";
  if (other) {
    const otherKeys = other
      .split(",")
      .map((part) => part.trim().replace(/^v[1-9][0-9]{0,3}:/, "").trim())
      .concat(other);
    for (const entry of keys) {
      if (otherKeys.some((candidate) => sameSecret(candidate, entry.key))) {
        throw new PhoneHashConfigError("shared_key");
      }
    }
  }
  return { current: keys[0], all: keys };
}

export function readPhoneHashKeyring(): PhoneHashKeyring {
  return parsePhoneHashKeyring(
    process.env.PHONE_HASH_HMAC_KEY,
    process.env.SANCTION_IDENTITY_HMAC_KEY
  );
}

/**
 * The refusal of a caller-facing function when the keyring cannot be read.
 * Retryable, and independent of the input.
 */
export function phoneHashUnavailableError(): HttpsError {
  return new HttpsError("unavailable", "잠시 후 다시 시도해 주세요.", {
    detail: "phone_hash_unavailable",
  });
}

export function isClientPhoneHash(value: unknown): value is string {
  return typeof value === "string" && CLIENT_PHONE_HASH.test(value);
}

export function isStoredPhoneHashId(value: unknown): value is string {
  return typeof value === "string" && STORED_PHONE_HASH_ID.test(value);
}

function storedIdUnder(key: PhoneHashKey, clientPhoneHash: string): string {
  if (!CLIENT_PHONE_HASH.test(clientPhoneHash)) {
    throw new PhoneHashConfigError("malformed");
  }
  const mac = createHmac("sha256", key.key)
    .update(`${HMAC_DOMAIN}\n${clientPhoneHash}`)
    .digest("hex");
  return `k${key.version}_${mac}`;
}

/** The id new documents are written under (current key). */
export function storedPhoneHashId(
  keyring: PhoneHashKeyring,
  clientPhoneHash: string
): string {
  return storedIdUnder(keyring.current, clientPhoneHash);
}

/** Every id a document for this number may have been written under. */
export function storedPhoneHashIdCandidates(
  keyring: PhoneHashKeyring,
  clientPhoneHash: string
): string[] {
  return keyring.all.map((key) => storedIdUnder(key, clientPhoneHash));
}
