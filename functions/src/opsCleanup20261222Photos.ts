/**
 * D2 — NEW-23: onboarding source photographs whose owner no longer exists
 * (ledger 11, task section 7.2 item 4).
 *
 * Input is a fixed list of `{ name, generation }` in ONE bucket. Per object,
 * on data read right before the delete:
 *   - the name is `users/{uid}/onboarding/photos/{file}` and nothing else;
 *   - the owner uid has neither an Auth record nor a `users` document, is not
 *     on the list's `protect` array and is not a Play review identity;
 *   - the object carries no hold and no unexpired retention;
 *   - its generation is still the listed one.
 * The delete itself carries `ifGenerationMatch`, so an object replaced
 * between the check and the delete is refused by the service.
 *
 * Documents of the same owners (avatar jobs, candidates, clean-up requests,
 * retention states, private media, device tokens, recommendation rows) are
 * only COUNTED here, never written: they belong to the deletion pipeline.
 * The bucket's soft-delete window is not touched.
 */
import { getAuth } from "firebase-admin/auth";
import { type Firestore } from "firebase-admin/firestore";

import { onboardingPhotoStoragePrefix } from "./onboardingPhotoRequirement";
import {
  OPS_SAFE_ID,
  OpsUsageError,
  assertExpectedCount,
  bump,
  isOpsRecord,
  opsErrorCode,
} from "./opsCleanup20261222Common";
import { isReviewFixedId } from "./opsCleanup20261222Accounts";

export type OrphanPhotoEntry = { name: string; generation: string };
export type OrphanPhotoList = { objects: OrphanPhotoEntry[]; protect: ReadonlySet<string> };

const LIST_KEYS = ["objects", "orphanPhotos"] as const;

/**
 * `{ "objects": [{ "name", "generation" }], "protect"?: [...] }`; the lead's
 * work file key `orphanPhotos` is accepted in place of `objects`. Other keys
 * of an entry (`created`, `size`) are ignored.
 */
export function parseOrphanPhotoList(raw: unknown): OrphanPhotoList {
  let entries: unknown;
  let rawProtect: unknown = [];
  if (Array.isArray(raw)) {
    entries = raw;
  } else if (isOpsRecord(raw)) {
    const present = LIST_KEYS.filter((key) => raw[key] !== undefined);
    if (present.length !== 1) {
      throw new OpsUsageError("the list file needs exactly one of `objects`, `orphanPhotos`");
    }
    entries = raw[present[0]];
    rawProtect = raw.protect === undefined ? [] : raw.protect;
  } else {
    throw new OpsUsageError("the list file must be a JSON object or array");
  }
  if (!Array.isArray(entries)) throw new OpsUsageError("the object list must be an array");
  if (!Array.isArray(rawProtect)) throw new OpsUsageError("`protect` must be an array");
  const seen = new Set<string>();
  const objects = entries.map((entry, index) => {
    if (!isOpsRecord(entry)) throw new OpsUsageError(`objects[${index}] is not an object`);
    const name = typeof entry.name === "string" ? entry.name : "";
    if (!name || name.length > 1024) throw new OpsUsageError(`objects[${index}].name is missing`);
    if (seen.has(name)) throw new OpsUsageError(`objects[${index}].name is listed twice`);
    seen.add(name);
    const generation =
      typeof entry.generation === "number" && Number.isSafeInteger(entry.generation)
        ? String(entry.generation)
        : typeof entry.generation === "string"
          ? entry.generation.trim()
          : "";
    if (!/^[1-9][0-9]{0,19}$/.test(generation)) {
      throw new OpsUsageError(`objects[${index}].generation must be a positive integer`);
    }
    return { name, generation };
  });
  const protect = new Set<string>();
  rawProtect.forEach((entry, index) => {
    const uid = typeof entry === "string" ? entry : isOpsRecord(entry) && typeof entry.uid === "string" ? entry.uid : "";
    if (!OPS_SAFE_ID.test(uid)) throw new OpsUsageError(`protect[${index}] is not one document id`);
    protect.add(uid);
  });
  return { objects, protect };
}

/** The owner uid of `users/{uid}/onboarding/photos/{file}`; null for any other name. */
export function onboardingPhotoOwner(name: string): string | null {
  const parts = name.split("/");
  if (parts.length !== 5) return null;
  const [root, uid, , , file] = parts;
  if (root !== "users" || !OPS_SAFE_ID.test(uid)) return null;
  if (!file || file === "." || file === "..") return null;
  return name === `${onboardingPhotoStoragePrefix(uid)}${file}` ? uid : null;
}

export type OrphanPhotoFacts = {
  listedGeneration: string;
  ownerUid: string | null;
  ownerProtected: boolean;
  ownerAuthExists: boolean;
  ownerUserDocExists: boolean;
  /** null: the object does not exist. */
  object: {
    generation: string;
    temporaryHold: boolean;
    eventBasedHold: boolean;
    /** ms; null when the object has no retention expiry. */
    retentionExpiresAtMs: number | null;
  } | null;
  nowMs: number;
};

export type OrphanPhotoDecision =
  | { action: "delete" }
  | { action: "gone" }
  | { action: "skip"; reason: string };

/** Pure: what to do with one listed object, given facts read just now. */
export function decideOrphanPhoto(facts: OrphanPhotoFacts): OrphanPhotoDecision {
  if (facts.ownerUid === null) return { action: "skip", reason: "NAME_NOT_ONBOARDING_PHOTO" };
  if (facts.ownerProtected) return { action: "skip", reason: "LIST_PROTECTED" };
  if (isReviewFixedId(facts.ownerUid)) return { action: "skip", reason: "REVIEW_FIXED_ID" };
  if (facts.ownerAuthExists) return { action: "skip", reason: "OWNER_AUTH_RECORD_EXISTS" };
  if (facts.ownerUserDocExists) return { action: "skip", reason: "OWNER_USER_DOC_EXISTS" };
  if (facts.object === null) return { action: "gone" };
  if (facts.object.temporaryHold || facts.object.eventBasedHold) {
    return { action: "skip", reason: "OBJECT_HOLD" };
  }
  if (facts.object.retentionExpiresAtMs !== null && facts.object.retentionExpiresAtMs > facts.nowMs) {
    return { action: "skip", reason: "OBJECT_RETENTION_NOT_EXPIRED" };
  }
  if (!/^[1-9][0-9]{0,19}$/.test(facts.object.generation)) {
    return { action: "skip", reason: "GENERATION_UNAVAILABLE" };
  }
  if (facts.object.generation !== facts.listedGeneration) {
    return { action: "skip", reason: "GENERATION_CHANGED" };
  }
  return { action: "delete" };
}

/** The Storage surface this tool uses (a `Bucket` of the Admin SDK satisfies it). */
export type OrphanPhotoBucket = {
  file(name: string): {
    getMetadata(): Promise<[Record<string, unknown>, ...unknown[]]>;
    delete(options: { ifGenerationMatch: number | string }): Promise<unknown>;
  };
};

export type OrphanPhotoOptions = {
  apply: boolean;
  expect: number | null;
  nowMs?: () => number;
  /** Test seam: called right before each delete; a throw is a failure injected there. */
  faultInjector?: (stage: string) => void | Promise<void>;
};

export type OrphanPhotoReport = {
  tool: "ops_cleanup_20261222/orphan_onboarding_photos";
  mode: "dry-run" | "apply";
  status: "nothing_to_do" | "would_delete" | "deleted" | "failed";
  listed: number;
  /** Distinct owner uids the listed names point at. */
  owners: number;
  outcome: { deleted: number; wouldDelete: number; alreadyGone: number; skipped: number; failed: number };
  bytes: { deleted: number; wouldDelete: number };
  skipReasons: Record<string, number>;
  failures: Record<string, number>;
  /** Documents of the listed owners, counted only (the pipeline owns them). */
  ownerResidue: Record<string, number>;
};

function httpStatusOf(error: unknown): number | null {
  if (!isOpsRecord(error)) return null;
  const code = error.code;
  if (typeof code === "number") return code;
  if (typeof code === "string" && /^[0-9]{3}$/.test(code)) return Number(code);
  return null;
}

async function authRecordExists(uid: string): Promise<boolean> {
  try {
    await getAuth().getUser(uid);
    return true;
  } catch (error) {
    if (isOpsRecord(error) && error.code === "auth/user-not-found") return false;
    throw error;
  }
}

async function countOwnerResidue(db: Firestore, uid: string, into: Record<string, number>): Promise<void> {
  for (const collection of ["avatarJobs", "avatarCandidates", "avatarSourceRetentionStates"]) {
    const size = (await db.collection(collection).where("uid", "==", uid).select().get()).size;
    if (size > 0) bump(into, collection, size);
  }
  const requests = await db.collection("avatarMediaCleanupRequests").where("uid", "==", uid).select("status").get();
  for (const doc of requests.docs) {
    const status = doc.get("status");
    bump(into, `avatarMediaCleanupRequests(${status === "completed" || status === "pending" ? status : "other"})`);
  }
  for (const collection of ["userPrivateMedia", "clipEmbeddings", "publicProfiles"]) {
    if ((await db.collection(collection).doc(uid).get()).exists) bump(into, collection);
  }
  for (const sub of await db.collection("users").doc(uid).listCollections()) {
    const size = (await sub.select().get()).size;
    if (size > 0) bump(into, `users/{uid}/${sub.id}`, size);
  }
  for (const root of ["modelRecs", "dailyRecs"]) {
    if ((await db.collection(root).doc(uid).listCollections()).length > 0) bump(into, `${root}/{uid}/**`);
  }
}

export async function runOrphanOnboardingPhotoCleanup(
  db: Firestore,
  bucket: OrphanPhotoBucket,
  list: OrphanPhotoList,
  options: OrphanPhotoOptions,
): Promise<OrphanPhotoReport> {
  assertExpectedCount(options, list.objects.length);
  const nowMs = options.nowMs ?? (() => Date.now());
  const report: OrphanPhotoReport = {
    tool: "ops_cleanup_20261222/orphan_onboarding_photos",
    mode: options.apply ? "apply" : "dry-run",
    status: "nothing_to_do",
    listed: list.objects.length,
    owners: 0,
    outcome: { deleted: 0, wouldDelete: 0, alreadyGone: 0, skipped: 0, failed: 0 },
    bytes: { deleted: 0, wouldDelete: 0 },
    skipReasons: {},
    failures: {},
    ownerResidue: {},
  };
  const owners = new Set<string>();

  for (const entry of list.objects) {
    let stage = "check";
    try {
      const ownerUid = onboardingPhotoOwner(entry.name);
      if (ownerUid) owners.add(ownerUid);
      // Owner and object are read again for EVERY object: two objects of one
      // owner never share a verdict taken earlier in the run.
      const [ownerAuthExists, ownerUserDocExists] = ownerUid
        ? await Promise.all([
            authRecordExists(ownerUid),
            db.collection("users").doc(ownerUid).get().then((snap) => snap.exists),
          ])
        : [false, false];
      const file = bucket.file(entry.name);
      let metadata: Record<string, unknown> | null = null;
      if (ownerUid) {
        try {
          [metadata] = await file.getMetadata();
        } catch (error) {
          if (httpStatusOf(error) !== 404) throw error;
        }
      }
      const retention =
        metadata && typeof metadata.retentionExpirationTime === "string"
          ? Date.parse(metadata.retentionExpirationTime)
          : NaN;
      const decision = decideOrphanPhoto({
        listedGeneration: entry.generation,
        ownerUid,
        ownerProtected: ownerUid !== null && list.protect.has(ownerUid),
        ownerAuthExists,
        ownerUserDocExists,
        object: metadata
          ? {
              generation: String(metadata.generation ?? ""),
              temporaryHold: metadata.temporaryHold === true,
              eventBasedHold: metadata.eventBasedHold === true,
              retentionExpiresAtMs: Number.isFinite(retention) ? retention : null,
            }
          : null,
        nowMs: nowMs(),
      });
      if (decision.action === "skip") {
        report.outcome.skipped += 1;
        bump(report.skipReasons, decision.reason);
        continue;
      }
      if (decision.action === "gone") {
        report.outcome.alreadyGone += 1;
        continue;
      }
      const size = Number(metadata?.size ?? 0);
      const bytes = Number.isFinite(size) && size > 0 ? size : 0;
      if (!options.apply) {
        report.outcome.wouldDelete += 1;
        report.bytes.wouldDelete += bytes;
        continue;
      }
      stage = "delete";
      if (options.faultInjector) await options.faultInjector("delete");
      try {
        await file.delete({ ifGenerationMatch: entry.generation });
      } catch (error) {
        const status = httpStatusOf(error);
        if (status === 412) {
          // Replaced between the check and the delete: the service refused.
          report.outcome.skipped += 1;
          bump(report.skipReasons, "GENERATION_CHANGED_AT_DELETE");
          continue;
        }
        if (status === 404) {
          report.outcome.alreadyGone += 1;
          continue;
        }
        throw error;
      }
      report.outcome.deleted += 1;
      report.bytes.deleted += bytes;
    } catch (error) {
      report.outcome.failed += 1;
      bump(report.failures, `${stage}:${opsErrorCode(error)}`);
    }
  }

  report.owners = owners.size;
  for (const uid of owners) await countOwnerResidue(db, uid, report.ownerResidue);
  report.ownerResidue = Object.fromEntries(
    Object.entries(report.ownerResidue).sort(([a], [b]) => a.localeCompare(b)),
  );
  report.status =
    report.outcome.failed > 0
      ? "failed"
      : report.outcome.deleted > 0
        ? "deleted"
        : report.outcome.wouldDelete > 0
          ? "would_delete"
          : "nothing_to_do";
  return report;
}
