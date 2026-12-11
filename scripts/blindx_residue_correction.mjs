/**
 * One-off correction of rows written before the 2026-12 lifecycle fixes
 * (FND-ZONE-10, RES-21 residue, team groups without a campus-life zone).
 * The server code no longer produces any of them; this script only corrects
 * what already exists.
 *
 * Task `withdrawn-applications` (FND-ZONE-10)
 *   An open blindMeetingApplications/{uid} whose users/{uid} document does not
 *   exist. A SOLO application is closed with the lifecycle's own function
 *   (blindMeeting/withdrawnApplicant.closeOpenApplicationOfWithdrawnApplicant:
 *   no refund, no ledger entry, no users document). A PARTY application is
 *   only counted: dissolving the party refunds the remaining members through
 *   the refund-once ledger and that is left to the deployed matching tick.
 *   An application bound to a meeting is only counted.
 *
 * Task `participant-info` (RES-21)
 *   chat_rooms/{id}.participantInfo keys that are not in participantIds: the
 *   profile copy of somebody who is no longer in the room. Those keys are
 *   deleted; nothing else in the room changes (participantIds, messages and
 *   the entries of current participants are not touched). The neutral
 *   placeholder the account deletion writes on purpose
 *   ({nickname, avatarUrl: null, accountDeleted: true}) is kept and counted.
 *
 * Task `public-profiles` (RES-21)
 *   blindMeetings/{id}/publicProfiles/{uid} of a seat that was vacated
 *   (cancelled / replaced / no_show, by the server's own seat parser). The
 *   profile document is deleted. A profile without a seat document is only
 *   counted.
 *
 * Task `group-zones` (campus-life zone)
 *   meetingGroups/{id} whose stored zones differ from what the members' own
 *   documents say. Filled ONLY when unambiguous: the roster of the group, of
 *   its member snapshots and of its source eventTeamSetups document agree,
 *   every member has a users document that is not restricted and carries at
 *   least one canonical zone in users/{uid}.onboarding.campusLifeZones (the
 *   server's own reader), and the members share at least one zone. Then
 *   membersSnapshot[].campusLifeZones and sharedCampusLifeZones are written —
 *   no other field. Everything else is reported by reason and left alone.
 *
 * Safety
 * - Dry run by default: without `--apply` nothing is written.
 * - `--project` is required and must be in the allowlist; writing to
 *   production needs `--allow-production`; other projects only through the
 *   emulator.
 * - `--apply` needs an explicit `--task <name>|all`.
 * - Idempotent: a second run finds nothing. Every write re-reads the
 *   document(s) it depends on in a transaction and re-checks the condition.
 * - Output is counts, status names and reasons only. No uid, no document id,
 *   no content.
 * - The lifecycle predicates come from the compiled functions (`--lib`,
 *   default functions/lib): the script does not re-implement them.
 *
 * Usage
 *   (cd functions && npm run build)
 *   node scripts/blindx_residue_correction.mjs --project seolleyeon-final
 *   node scripts/blindx_residue_correction.mjs --project seolleyeon-final \
 *     --apply --task withdrawn-applications --allow-production
 * Emulator
 *   firebase emulators:exec --only firestore --project demo-blindx-corrections \
 *     "node --test scripts/blindx_residue_correction.emulator-test.mjs"
 */
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PRODUCTION_PROJECTS = new Set(["seolleyeon-final"]);
export const ALLOWED_PROJECTS = new Set([...PRODUCTION_PROJECTS, "demo-blindx-corrections"]);
export const TASK_NAMES = ["withdrawn-applications", "participant-info", "public-profiles", "group-zones"];
const TASKS = new Set([...TASK_NAMES, "all"]);
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** An error whose message is written by this script (never a document path). */
export class UsageError extends Error {}
const PAGE = 200;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function parseArgs(argv) {
  const options = { projectId: "", apply: false, allowProduction: false, task: "", maxScan: 20000, lib: "", help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new UsageError(`${arg} requires a value`);
      i += 1;
      return v;
    };
    switch (arg) {
      case "--help": case "-h": options.help = true; break;
      case "--dry-run": options.apply = false; break;
      case "--apply": options.apply = true; break;
      case "--allow-production": options.allowProduction = true; break;
      case "--project": options.projectId = value(); break;
      case "--task": options.task = value(); break;
      case "--lib": options.lib = value(); break;
      case "--max-scan": {
        const parsed = Number(value());
        if (!Number.isInteger(parsed) || parsed < 1) throw new UsageError("--max-scan must be an integer >= 1");
        options.maxScan = parsed;
        break;
      }
      default: throw new UsageError(`Unknown argument: ${arg}`);
    }
  }
  if (options.task && !TASKS.has(options.task)) throw new UsageError(`--task must be one of ${[...TASKS].join(", ")}`);
  if (options.apply && !options.task) throw new UsageError(`--apply requires --task ${[...TASKS].join("|")}`);
  return options;
}

export function assertRunnable(options, env = process.env) {
  if (!options.projectId) throw new UsageError("--project is required");
  if (!ALLOWED_PROJECTS.has(options.projectId)) {
    throw new UsageError(`--project ${options.projectId} is not in the allowlist`);
  }
  if (!options.apply) return;
  if (env.FIRESTORE_EMULATOR_HOST) return;
  if (PRODUCTION_PROJECTS.has(options.projectId) && !options.allowProduction) {
    throw new UsageError("refusing to write to production without --allow-production");
  }
  if (!PRODUCTION_PROJECTS.has(options.projectId)) {
    throw new UsageError("non-production projects may only be written through the emulator");
  }
}

const require = createRequire(import.meta.url);

function loadAdmin(projectId) {
  const admin = require("../functions/node_modules/firebase-admin");
  // The compiled functions use the default app (blindMeeting/store db()).
  if (admin.apps.length === 0) admin.initializeApp({ projectId });
  if (admin.app().options.projectId !== projectId) {
    throw new UsageError("the default firebase-admin app belongs to another project");
  }
  return { db: admin.firestore(), FieldPath: admin.firestore.FieldPath, FieldValue: admin.firestore.FieldValue };
}

function loadLib(options) {
  const dir = path.resolve(REPO_ROOT, options.lib || "functions/lib");
  const load = (rel) => {
    try {
      return require(path.join(dir, rel));
    } catch (error) {
      throw new UsageError(`compiled functions not found (${rel}): build them or pass --lib <dir> [${error?.code ?? "error"}]`);
    }
  };
  return {
    store: load("blindMeeting/store.js"),
    types: load("blindMeeting/types.js"),
    withdrawn: load("blindMeeting/withdrawnApplicant.js"),
    zones: load("campusLifeZoneEligibility.js"),
    account: load("accountStatePolicy.js"),
  };
}

const isRecord = (v) => v != null && typeof v === "object" && !Array.isArray(v);
const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.length > 0) : []);
const sameSet = (a, b) => a.length === b.length && new Set(a).size === a.length && a.every((x) => b.includes(x));
const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const bump = (map, key) => { map[key] = (map[key] ?? 0) + 1; };

/** Walks a collection by document id; `visit` returns false to stop. */
async function walk(db, FieldPath, baseQuery, maxScan, visit) {
  let cursor = null;
  let scanned = 0;
  for (;;) {
    let query = baseQuery.orderBy(FieldPath.documentId()).limit(PAGE);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    for (const doc of page.docs) {
      if (scanned >= maxScan) return { scanned, truncated: true };
      scanned += 1;
      await visit(doc);
    }
    if (page.size < PAGE) return { scanned, truncated: false };
    cursor = page.docs[page.docs.length - 1].id;
  }
}

// --- withdrawn-applications ---------------------------------------------------

async function withdrawnApplications(ctx) {
  const { db, FieldPath, lib, options } = ctx;
  const counts = {
    openScanned: 0, applicantExists: 0, withoutUsersDocument: 0,
    partyApplicationsLeftToLifecycle: 0, meetingBoundLeftAlone: 0,
    wouldClose: 0, closed: 0, changedMeanwhile: 0, failed: 0, truncated: false,
  };
  const applications = db.collection("blindMeetingApplications");
  const result = await walk(db, FieldPath, applications.where("open", "==", true), options.maxScan, async (doc) => {
    if (!SAFE_ID.test(doc.id)) return;
    if ((await db.collection("users").doc(doc.id).get()).exists) {
      counts.applicantExists += 1;
      return;
    }
    counts.withoutUsersDocument += 1;
    const raw = doc.data() ?? {};
    if (typeof raw.partyId === "string" && raw.partyId.trim().length > 0) {
      counts.partyApplicationsLeftToLifecycle += 1;
      return;
    }
    if (!lib.store.isApplicationCancellableRaw(raw)) {
      counts.meetingBoundLeftAlone += 1;
      return;
    }
    if (!options.apply) {
      counts.wouldClose += 1;
      return;
    }
    try {
      // Re-reads application + users document in its own transaction.
      const outcome = await lib.withdrawn.closeOpenApplicationOfWithdrawnApplicant(doc.id, db);
      if (outcome === "closed") counts.closed += 1;
      else counts.changedMeanwhile += 1;
    } catch {
      counts.failed += 1;
    }
  });
  counts.openScanned = result.scanned;
  counts.truncated = result.truncated;
  return counts;
}

// --- participant-info ---------------------------------------------------------

const PLACEHOLDER_KEYS = new Set(["nickname", "avatarUrl", "accountDeleted"]);
/** The entry the account deletion writes on purpose: no profile content. */
export function isAccountDeletionPlaceholder(entry) {
  return isRecord(entry) && entry.accountDeleted === true && (entry.avatarUrl ?? null) === null &&
    Object.keys(entry).every((key) => PLACEHOLDER_KEYS.has(key));
}

/** Keys of participantInfo that belong to nobody in participantIds. */
export function staleParticipantInfoKeys(room) {
  if (!isRecord(room) || !Array.isArray(room.participantIds) || !isRecord(room.participantInfo)) return null;
  const members = new Set(strings(room.participantIds));
  const stale = [];
  const placeholders = [];
  for (const [key, entry] of Object.entries(room.participantInfo)) {
    if (members.has(key)) continue;
    (isAccountDeletionPlaceholder(entry) ? placeholders : stale).push(key);
  }
  return { stale, placeholders };
}

async function participantInfo(ctx) {
  const { db, FieldPath, FieldValue, options } = ctx;
  const counts = {
    roomsScanned: 0, roomsWithoutParticipantIds: 0, roomsWithStaleKeys: 0, staleKeys: 0,
    placeholderKeysKept: 0, byRoomType: {}, roomsWouldFix: 0, roomsFixed: 0, keysRemoved: 0,
    changedMeanwhile: 0, failed: 0, truncated: false,
  };
  const result = await walk(db, FieldPath, db.collection("chat_rooms"), options.maxScan, async (doc) => {
    const room = doc.data() ?? {};
    const found = staleParticipantInfoKeys(room);
    if (found === null) {
      if (!Array.isArray(room.participantIds)) counts.roomsWithoutParticipantIds += 1;
      return;
    }
    counts.placeholderKeysKept += found.placeholders.length;
    if (found.stale.length === 0) return;
    counts.roomsWithStaleKeys += 1;
    counts.staleKeys += found.stale.length;
    bump(counts.byRoomType, typeof room.roomType === "string" ? room.roomType : "(none)");
    if (!options.apply) {
      counts.roomsWouldFix += 1;
      return;
    }
    try {
      const removed = await db.runTransaction(async (tx) => {
        const fresh = staleParticipantInfoKeys((await tx.get(doc.ref)).data());
        if (fresh === null || fresh.stale.length === 0) return 0;
        const args = fresh.stale.flatMap((key) => [new FieldPath("participantInfo", key), FieldValue.delete()]);
        tx.update(doc.ref, ...args);
        return fresh.stale.length;
      });
      if (removed > 0) {
        counts.roomsFixed += 1;
        counts.keysRemoved += removed;
      } else {
        counts.changedMeanwhile += 1;
      }
    } catch {
      counts.failed += 1;
    }
  });
  counts.roomsScanned = result.scanned;
  counts.truncated = result.truncated;
  return counts;
}

// --- public-profiles ----------------------------------------------------------

async function publicProfiles(ctx) {
  const { db, FieldPath, lib, options } = ctx;
  const counts = {
    meetingsScanned: 0, profiles: 0, profilesOfVacatedSeats: 0, profilesWithoutSeat: 0,
    byMeetingStatus: {}, wouldDelete: 0, deleted: 0, changedMeanwhile: 0, failed: 0, truncated: false,
  };
  const vacated = (uid, raw) => {
    const seat = lib.store.readParticipantDoc(uid, raw);
    // ParticipantDoc.status is the canonical server status (legacy values normalised).
    return seat != null && lib.types.hasVacatedSeat(seat.status);
  };
  const result = await walk(db, FieldPath, db.collection("blindMeetings"), options.maxScan, async (meeting) => {
    const profiles = await meeting.ref.collection("publicProfiles").select().get();
    if (profiles.empty) return;
    counts.profiles += profiles.size;
    const seats = new Map((await meeting.ref.collection("participants").get()).docs.map((d) => [d.id, d.data()]));
    for (const profile of profiles.docs) {
      if (!seats.has(profile.id)) {
        counts.profilesWithoutSeat += 1;
        continue;
      }
      if (!vacated(profile.id, seats.get(profile.id))) continue;
      counts.profilesOfVacatedSeats += 1;
      bump(counts.byMeetingStatus, String(meeting.get("serverStatus") ?? meeting.get("status") ?? "(none)"));
      if (!options.apply) {
        counts.wouldDelete += 1;
        continue;
      }
      try {
        const seatRef = meeting.ref.collection("participants").doc(profile.id);
        const done = await db.runTransaction(async (tx) => {
          const [seat, fresh] = await tx.getAll(seatRef, profile.ref);
          if (!fresh.exists || !seat.exists || !vacated(profile.id, seat.data())) return false;
          tx.delete(profile.ref);
          return true;
        });
        if (done) counts.deleted += 1;
        else counts.changedMeanwhile += 1;
      } catch {
        counts.failed += 1;
      }
    }
  });
  counts.meetingsScanned = result.scanned;
  counts.truncated = result.truncated;
  return counts;
}

// --- group-zones ----------------------------------------------------------------

/**
 * What the group's zones are according to the members' own documents, or the
 * reason they cannot be determined. Pure: used for the scan and again inside
 * the transaction.
 */
export function resolveGroupZones(lib, { group, setup, users }) {
  const memberUids = strings(group?.memberUids);
  if (memberUids.length === 0) return { reason: "noMembers" };
  const snapshot = Array.isArray(group.membersSnapshot) ? group.membersSnapshot : [];
  if (!snapshot.every(isRecord)) return { reason: "rosterMismatch" };
  const snapshotUids = snapshot.map((row) => (typeof row.uid === "string" ? row.uid : ""));
  if (!sameSet(snapshotUids, memberUids)) return { reason: "rosterMismatch" };
  if (!setup) return { reason: "sourceTeamMissing" };
  if (!sameSet(strings(setup.acceptedUserIds), memberUids)) return { reason: "rosterMismatch" };
  const zonesByUid = new Map();
  for (const uid of memberUids) {
    const user = users.get(uid);
    if (!user) return { reason: "memberWithoutUsersDocument" };
    if (lib.account.isRestrictedAccountData(user)) return { reason: "memberRestricted" };
    const zones = lib.zones.userCampusLifeZones(user);
    if (zones.length === 0) return { reason: "memberWithoutZone" };
    zonesByUid.set(uid, zones);
  }
  const shared = lib.zones.intersectCampusLifeZones([...zonesByUid.values()]);
  if (shared.length === 0) return { reason: "noCommonZone" };
  const upToDate =
    Array.isArray(group.sharedCampusLifeZones) && sameList(group.sharedCampusLifeZones, shared) &&
    snapshot.every((row) => Array.isArray(row.campusLifeZones) && sameList(row.campusLifeZones, zonesByUid.get(row.uid)));
  return {
    reason: null,
    upToDate,
    shared,
    membersSnapshot: snapshot.map((row) => ({ ...row, campusLifeZones: zonesByUid.get(row.uid) })),
  };
}

async function groupZones(ctx) {
  const { db, FieldPath, lib, options } = ctx;
  const counts = {
    groupsScanned: 0, groupsWithMembers: 0, withoutAnyZoneField: 0, upToDate: 0,
    notResolvable: {}, byStatus: {}, wouldFill: 0, filled: 0, changedMeanwhile: 0, failed: 0, truncated: false,
  };
  const refsOf = (groupRef, group) => {
    const sourceId = typeof group?.sourceSetupId === "string" && SAFE_ID.test(group.sourceSetupId) ? group.sourceSetupId : groupRef.id;
    const uids = strings(group?.memberUids).filter((uid) => SAFE_ID.test(uid));
    return { setupRef: db.collection("eventTeamSetups").doc(sourceId), uids, userRefs: uids.map((uid) => db.collection("users").doc(uid)) };
  };
  const inputOf = (group, setupSnap, uids, userSnaps) => ({
    group,
    setup: setupSnap.exists ? setupSnap.data() : null,
    users: new Map(uids.map((uid, i) => [uid, userSnaps[i].exists ? userSnaps[i].data() ?? {} : null])),
  });
  const result = await walk(db, FieldPath, db.collection("meetingGroups"), options.maxScan, async (doc) => {
    const group = doc.data() ?? {};
    if (strings(group.memberUids).length === 0) return;
    counts.groupsWithMembers += 1;
    const snapshot = Array.isArray(group.membersSnapshot) ? group.membersSnapshot.filter(isRecord) : [];
    if (group.sharedCampusLifeZones === undefined && snapshot.every((row) => row.campusLifeZones === undefined)) {
      counts.withoutAnyZoneField += 1;
    }
    const { setupRef, uids, userRefs } = refsOf(doc.ref, group);
    const [setupSnap, ...userSnaps] = await db.getAll(setupRef, ...userRefs);
    const resolved = resolveGroupZones(lib, inputOf(group, setupSnap, uids, userSnaps));
    if (resolved.reason) {
      bump(counts.notResolvable, resolved.reason);
      return;
    }
    if (resolved.upToDate) {
      counts.upToDate += 1;
      return;
    }
    bump(counts.byStatus, typeof group.status === "string" ? group.status : "(none)");
    if (!options.apply) {
      counts.wouldFill += 1;
      return;
    }
    try {
      const done = await db.runTransaction(async (tx) => {
        const freshGroup = await tx.get(doc.ref);
        if (!freshGroup.exists) return false;
        const fresh = refsOf(doc.ref, freshGroup.data());
        const [freshSetup, ...freshUsers] = await tx.getAll(fresh.setupRef, ...fresh.userRefs);
        const again = resolveGroupZones(lib, inputOf(freshGroup.data(), freshSetup, fresh.uids, freshUsers));
        if (again.reason || again.upToDate) return false;
        tx.update(doc.ref, { membersSnapshot: again.membersSnapshot, sharedCampusLifeZones: again.shared });
        return true;
      });
      if (done) counts.filled += 1;
      else counts.changedMeanwhile += 1;
    } catch {
      counts.failed += 1;
    }
  });
  counts.groupsScanned = result.scanned;
  counts.truncated = result.truncated;
  return counts;
}

const RUNNERS = {
  "withdrawn-applications": withdrawnApplications,
  "participant-info": participantInfo,
  "public-profiles": publicProfiles,
  "group-zones": groupZones,
};

export async function run(options) {
  const admin = loadAdmin(options.projectId);
  const ctx = { ...admin, lib: loadLib(options), options };
  const selected = !options.task || options.task === "all" ? TASK_NAMES : [options.task];
  const tasks = {};
  for (const name of selected) tasks[name] = await RUNNERS[name](ctx);
  return {
    project: options.projectId,
    mode: options.apply ? "apply" : "dry-run",
    tasks,
  };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log("See the header of scripts/blindx_residue_correction.mjs");
    return null;
  }
  assertRunnable(options, env);
  const report = await run(options);
  console.log(JSON.stringify(report, null, 2));
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    // Only this script's own messages are printed: a Firestore error text can
    // carry a document path.
    console.error(`blindx_residue_correction failed: ${error instanceof UsageError ? error.message : error?.code ?? "error"}`);
    process.exit(1);
  });
}
