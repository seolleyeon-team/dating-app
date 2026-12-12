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
 *   no refund, no ledger entry, no users document; G13: the same transaction
 *   deletes that applicant's questionnaire, blindMeetingDna/{uid} and
 *   blindMeetingDnaDrafts/{uid}). A PARTY application is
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
 * Task `cancelled-profiles` (FND-BLINDX-7)
 *   blindMeetings/{id}/publicProfiles/* of a meeting whose canonical status
 *   is `cancelled` (the server's own meeting parser). The cancellation now
 *   deletes them itself; this removes what an earlier build, or a failed
 *   attempt, left. The meeting, its seats and its ledger are not touched.
 *
 * Task `orphan-questionnaires` (G13)
 *   blindMeetingDna/{uid} and blindMeetingDnaDrafts/{uid} whose users/{uid}
 *   document does not exist: the private questionnaire of an account that is
 *   gone (the account deletion deletes both outright). Deleted with the
 *   lifecycle's own function, which re-reads the users document in the
 *   transaction. Nothing of an existing account is touched.
 *
 * Task `dispatch-recipients` (FND-BLINDX-8)
 *   notificationDispatchLog records of the blind-meeting push types that still
 *   name somebody: a record whose ID lists the recipient uids (the key shape
 *   of the previous build) is MOVED to the uid-free id the server already
 *   honours for that key (shared/notify.redactedDispatchLogId), and every
 *   such record loses `userIds` / `relatedUserIds` (a `recipientCount` stays).
 *   Type and timestamps are kept, so de-duplication is unchanged; nothing is
 *   dropped and no expiry is added. Records of other push types are not
 *   touched (their keys are the lead's NL-1).
 *
 * Task `ghost-team-members`
 *   eventTeamSetups/{id} that still lists (accepted member, leader, pending
 *   invitee) an account without a users document. Each such uid is removed
 *   with the account deletion's own function
 *   (accountDeletionEventTeamCleanup.applyEventTeamMemberRemoval): the team
 *   keeps its other members; a team left without members becomes
 *   `purge_pending` and is purged by the existing 30-day retention. The
 *   meetingGroups mirror is NOT written here: the deployed
 *   onEventTeamSetupWritten trigger re-derives it from the team document.
 *   Mirror documents whose source team does not exist are only counted.
 *
 * Task `legacy-acceptance-meetings` (FND-BLINDX-4)
 *   blindMeetings/{id} still in the removed acceptance stage
 *   (`awaiting_acceptance`) that the lifecycle flagged `legacyRepairRequired`
 *   and that can never be confirmed: a roster seat is vacated or missing, or
 *   its account has no users document. The lifecycle never looks at such a
 *   document again, but the applications bound to it keep the remaining
 *   members from ever applying again. Closed with the server's own function
 *   (blindMeeting/legacyAcceptanceClosure.closeUnrecoverableLegacyAcceptanceMeeting,
 *   one transaction): meeting and open seats -> `cancelled`; the applications
 *   bound to it closed and unbound (not re-opened into the pool; the one of a
 *   missing account as the account deletion writes it, questionnaire
 *   deleted); the profile snapshots under it deleted; the repair flag and its
 *   reasons cleared, the operator review resolved. Nobody is notified, no
 *   heart moves. Left alone and reported by reason: a meeting that is not
 *   flagged, a flagged meeting whose roster is whole, one with a group room,
 *   a replacement in progress, a heart charge or a legacy deposit record on
 *   it, a friend-party application.
 *
 * Play review fixtures (`reviewFixture: true` / `dataPartition: play_review`)
 *   are skipped by every task that walks meetings, rooms or applications,
 *   before any other check, and counted as `reviewFixture...Skipped`.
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
 * - The lifecycle predicates come from the compiled functions: the script
 *   does not re-implement them. `--lib <dir>` is REQUIRED and must be a build
 *   of the CURRENT source. `functions/lib` is the developer's own output and
 *   may be stale (a stale build silently applies old predicates), so there is
 *   no default; a build that lacks a function this script needs is refused.
 *
 * Usage (repo root; the build directory lives inside functions/ so that the
 * compiled code resolves functions/node_modules — delete it afterwards)
 *   (cd functions && npx tsc -p . --outDir .audit-lib-residue)
 *   node scripts/blindx_residue_correction.mjs --project seolleyeon-final \
 *     --lib functions/.audit-lib-residue
 *   node scripts/blindx_residue_correction.mjs --project seolleyeon-final \
 *     --lib functions/.audit-lib-residue \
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
export const TASK_NAMES = [
  "withdrawn-applications", "participant-info", "public-profiles", "group-zones",
  "cancelled-profiles", "orphan-questionnaires", "dispatch-recipients", "ghost-team-members",
  "legacy-acceptance-meetings",
];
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

const BUILD_HINT =
  "build the current source and pass it: (cd functions && npx tsc -p . --outDir .audit-lib-residue) " +
  "then --lib functions/.audit-lib-residue";

/** Module -> the exports this script calls. A build without one of them is older than the script. */
const LIB_MODULES = {
  store: ["blindMeeting/store.js", ["isApplicationCancellableRaw", "readParticipantDoc", "readMeetingDoc", "CANCELLED_MEETING_PROFILE_PURGE_LIMIT"]],
  types: ["blindMeeting/types.js", ["hasVacatedSeat"]],
  withdrawn: ["blindMeeting/withdrawnApplicant.js", ["closeOpenApplicationOfWithdrawnApplicant", "deleteQuestionnaireOfMissingAccount"]],
  zones: ["campusLifeZoneEligibility.js", ["userCampusLifeZones", "intersectCampusLifeZones"]],
  account: ["accountStatePolicy.js", ["isRestrictedAccountData"]],
  notify: ["shared/notify.js", ["redactedDispatchLogId", "NOTIFICATION_DISPATCH_LOG_COLLECTION"]],
  eventTeam: ["accountDeletionEventTeamCleanup.js", ["applyEventTeamMemberRemoval"]],
  legacy: ["blindMeeting/legacyAcceptanceClosure.js", ["closeUnrecoverableLegacyAcceptanceMeeting"]],
};

function loadLib(options) {
  if (!options.lib) throw new UsageError(`--lib <compiled functions dir> is required: ${BUILD_HINT}`);
  const dir = path.resolve(REPO_ROOT, options.lib);
  const lib = {};
  for (const [name, [rel, exports]] of Object.entries(LIB_MODULES)) {
    let loaded;
    try {
      loaded = require(path.join(dir, rel));
    } catch (error) {
      throw new UsageError(`compiled functions not found (${rel}) [${error?.code ?? "error"}]: ${BUILD_HINT}`);
    }
    const missing = exports.filter((key) => loaded[key] === undefined);
    if (missing.length > 0) {
      throw new UsageError(`compiled functions are older than this script (${rel}: ${missing.join(", ")}): ${BUILD_HINT}`);
    }
    lib[name] = loaded;
  }
  return lib;
}

const isRecord = (v) => v != null && typeof v === "object" && !Array.isArray(v);
const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.length > 0) : []);
const sameSet = (a, b) => a.length === b.length && new Set(a).size === a.length && a.every((x) => b.includes(x));
const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const bump = (map, key) => { map[key] = (map[key] ?? 0) + 1; };
/** A Play review fixture document: never written, whatever else is true of it. */
export const isReviewFixture = (raw) => isRecord(raw) && (raw.reviewFixture === true || raw.dataPartition === "play_review");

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
    wouldClose: 0, questionnaireDocsOfClosable: 0, closed: 0, changedMeanwhile: 0, failed: 0,
    reviewFixtureApplicationsSkipped: 0, truncated: false,
  };
  const applications = db.collection("blindMeetingApplications");
  const result = await walk(db, FieldPath, applications.where("open", "==", true), options.maxScan, async (doc) => {
    if (!SAFE_ID.test(doc.id)) return;
    if (isReviewFixture(doc.data())) {
      counts.reviewFixtureApplicationsSkipped += 1;
      return;
    }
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
    // G13: the questionnaire the close deletes in the same transaction.
    const questionnaire = await db.getAll(db.collection("blindMeetingDna").doc(doc.id), db.collection("blindMeetingDnaDrafts").doc(doc.id));
    counts.questionnaireDocsOfClosable += questionnaire.filter((snap) => snap.exists).length;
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
    changedMeanwhile: 0, failed: 0, reviewFixtureRoomsSkipped: 0, truncated: false,
  };
  const result = await walk(db, FieldPath, db.collection("chat_rooms"), options.maxScan, async (doc) => {
    const room = doc.data() ?? {};
    if (isReviewFixture(room)) {
      counts.reviewFixtureRoomsSkipped += 1;
      return;
    }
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
        const freshRoom = (await tx.get(doc.ref)).data();
        const fresh = isReviewFixture(freshRoom) ? null : staleParticipantInfoKeys(freshRoom);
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
    byMeetingStatus: {}, wouldDelete: 0, deleted: 0, changedMeanwhile: 0, failed: 0,
    reviewFixtureMeetingsSkipped: 0, truncated: false,
  };
  const vacated = (uid, raw) => {
    const seat = lib.store.readParticipantDoc(uid, raw);
    // ParticipantDoc.status is the canonical server status (legacy values normalised).
    return seat != null && lib.types.hasVacatedSeat(seat.status);
  };
  const result = await walk(db, FieldPath, db.collection("blindMeetings"), options.maxScan, async (meeting) => {
    if (isReviewFixture(meeting.data())) {
      counts.reviewFixtureMeetingsSkipped += 1;
      return;
    }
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
          const [seat, fresh, parent] = await tx.getAll(seatRef, profile.ref, meeting.ref);
          if (!parent.exists || isReviewFixture(parent.data())) return false;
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

// --- cancelled-profiles ---------------------------------------------------------

async function cancelledProfiles(ctx) {
  const { db, FieldPath, lib, options } = ctx;
  const counts = {
    meetingsScanned: 0, cancelledMeetings: 0, cancelledMeetingsWithProfiles: 0, profiles: 0,
    wouldDelete: 0, deleted: 0, changedMeanwhile: 0, failed: 0, reviewFixtureMeetingsSkipped: 0, truncated: false,
  };
  const cancelled = (id, raw) => !isReviewFixture(raw) && lib.store.readMeetingDoc(id, raw)?.status === "cancelled";
  const limit = lib.store.CANCELLED_MEETING_PROFILE_PURGE_LIMIT;
  const result = await walk(db, FieldPath, db.collection("blindMeetings"), options.maxScan, async (meeting) => {
    if (isReviewFixture(meeting.data())) {
      counts.reviewFixtureMeetingsSkipped += 1;
      return;
    }
    if (!cancelled(meeting.id, meeting.data())) return;
    counts.cancelledMeetings += 1;
    const profiles = await meeting.ref.collection("publicProfiles").limit(limit).select().get();
    if (profiles.empty) return;
    counts.cancelledMeetingsWithProfiles += 1;
    counts.profiles += profiles.size;
    if (!options.apply) {
      counts.wouldDelete += profiles.size;
      return;
    }
    try {
      const done = await db.runTransaction(async (tx) => {
        const fresh = await tx.get(meeting.ref);
        if (!fresh.exists || !cancelled(fresh.id, fresh.data())) return 0;
        for (const profile of profiles.docs) tx.delete(profile.ref);
        return profiles.size;
      });
      if (done > 0) counts.deleted += done;
      else counts.changedMeanwhile += 1;
    } catch {
      counts.failed += 1;
    }
  });
  counts.meetingsScanned = result.scanned;
  counts.truncated = result.truncated;
  return counts;
}

// --- orphan-questionnaires ------------------------------------------------------

async function orphanQuestionnaires(ctx) {
  const { db, FieldPath, lib, options } = ctx;
  const counts = {
    dnaScanned: 0, dnaDraftsScanned: 0, accountExists: 0, documentsOfMissingAccounts: 0,
    wouldDelete: 0, accountsCleared: 0, changedMeanwhile: 0, failed: 0, truncated: false,
  };
  const cleared = new Set();
  for (const [name, counter] of [["blindMeetingDna", "dnaScanned"], ["blindMeetingDnaDrafts", "dnaDraftsScanned"]]) {
    const result = await walk(db, FieldPath, db.collection(name), options.maxScan, async (doc) => {
      if (!SAFE_ID.test(doc.id)) return;
      // One transaction clears both documents of an account: the second collection finds nothing.
      if (cleared.has(doc.id)) return;
      if ((await db.collection("users").doc(doc.id).get()).exists) {
        counts.accountExists += 1;
        return;
      }
      counts.documentsOfMissingAccounts += 1;
      if (!options.apply) {
        counts.wouldDelete += 1;
        return;
      }
      try {
        // Re-reads the users document in its own transaction.
        if (await lib.withdrawn.deleteQuestionnaireOfMissingAccount(db, doc.id)) {
          counts.accountsCleared += 1;
          cleared.add(doc.id);
        } else {
          counts.changedMeanwhile += 1;
        }
      } catch {
        counts.failed += 1;
      }
    });
    counts[counter] = result.scanned;
    counts.truncated = counts.truncated || result.truncated;
  }
  return counts;
}

// --- dispatch-recipients --------------------------------------------------------

const BLIND_DISPATCH_TYPE = /^blind_meeting_/;
const BLIND_DISPATCH_KEY = /^blind_meeting_(?:party_)?push_/;
/** The key shape of the current build: `…_r<32 hex>` (a digest, no uid). */
const BLIND_DISPATCH_UID_FREE_KEY = /_r[0-9a-f]{32}$/;

/**
 * What is wrong with a dispatch record of a blind-meeting push, or null.
 * `move`: the document id lists the recipients; `strip`: only the fields do.
 */
export function blindDispatchRecordIssue(id, record) {
  if (!isRecord(record) || typeof record.type !== "string" || !BLIND_DISPATCH_TYPE.test(record.type)) return null;
  if (BLIND_DISPATCH_KEY.test(id) && !BLIND_DISPATCH_UID_FREE_KEY.test(id)) return "move";
  return strings(record.userIds).length > 0 || record.relatedUserIds !== undefined ? "strip" : null;
}

async function dispatchRecipients(ctx) {
  const { db, FieldPath, FieldValue, lib, options } = ctx;
  const counts = {
    recordsScanned: 0, blindRecords: 0, idNamesRecipients: 0, fieldsNameRecipients: 0, recipientEntries: 0,
    wouldMove: 0, wouldStrip: 0, moved: 0, stripped: 0, changedMeanwhile: 0, failed: 0, truncated: false,
  };
  const log = db.collection(lib.notify.NOTIFICATION_DISPATCH_LOG_COLLECTION);
  const anonymous = (record) => {
    const { userIds, relatedUserIds, ...rest } = record;
    return {
      ...rest,
      userIds: [],
      recipientCount: typeof record.recipientCount === "number" ? record.recipientCount : strings(userIds).length,
      redactedAt: FieldValue.serverTimestamp(),
    };
  };
  const result = await walk(db, FieldPath, log, options.maxScan, async (doc) => {
    const record = doc.data() ?? {};
    if (typeof record.type === "string" && BLIND_DISPATCH_TYPE.test(record.type)) counts.blindRecords += 1;
    const issue = blindDispatchRecordIssue(doc.id, record);
    if (issue === null) return;
    counts[issue === "move" ? "idNamesRecipients" : "fieldsNameRecipients"] += 1;
    counts.recipientEntries += strings(record.userIds).length;
    if (!options.apply) {
      counts[issue === "move" ? "wouldMove" : "wouldStrip"] += 1;
      return;
    }
    try {
      const done = await db.runTransaction(async (tx) => {
        const fresh = await tx.get(doc.ref);
        const again = fresh.exists ? blindDispatchRecordIssue(fresh.id, fresh.data()) : null;
        if (again === null) return null;
        if (again === "strip") {
          tx.set(doc.ref, anonymous(fresh.data()));
          return "stripped";
        }
        // The id the server looks up for this very key (sendPushOnce legacyKeys):
        // the same record under an id that names nobody. set, not create: the
        // target is deterministic, a retried move finds the same document.
        const targetId = lib.notify.redactedDispatchLogId(doc.id);
        tx.set(log.doc(targetId), { ...anonymous(fresh.data()), key: targetId });
        tx.delete(doc.ref);
        return "moved";
      });
      if (done === null) counts.changedMeanwhile += 1;
      else counts[done] += 1;
    } catch {
      counts.failed += 1;
    }
  });
  counts.recordsScanned = result.scanned;
  counts.truncated = result.truncated;
  return counts;
}

// --- ghost-team-members ---------------------------------------------------------

async function ghostTeamMembers(ctx) {
  const { db, FieldPath, lib, options } = ctx;
  const counts = {
    teamsScanned: 0, teamsWithGhostMembers: 0, ghostEntries: 0, byTeamStatus: {},
    teamsThatWouldBeEmptied: 0, wouldRemove: 0, removed: 0, teamsEmptied: 0, changedMeanwhile: 0, failed: 0,
    mirrorGroupsScanned: 0, mirrorGroupsWithoutSourceTeam: 0, mirrorGroupsWithoutSourceTeamAndLiveMember: 0,
    truncated: false,
  };
  const exists = async (uids) => {
    if (uids.length === 0) return new Map();
    const snaps = await db.getAll(...uids.map((uid) => db.collection("users").doc(uid)));
    return new Map(uids.map((uid, i) => [uid, snaps[i].exists]));
  };
  const listed = (team) => [...new Set([
    ...strings(team.acceptedUserIds), ...strings(team.pendingInviteeIds),
    ...(typeof team.leaderUserId === "string" && team.leaderUserId ? [team.leaderUserId] : []),
  ])].filter((uid) => SAFE_ID.test(uid));
  const teams = await walk(db, FieldPath, db.collection("eventTeamSetups"), options.maxScan, async (doc) => {
    if (!SAFE_ID.test(doc.id)) return;
    const team = doc.data() ?? {};
    const present = await exists(listed(team));
    const ghosts = [...present.keys()].filter((uid) => !present.get(uid));
    if (ghosts.length === 0) return;
    counts.teamsWithGhostMembers += 1;
    counts.ghostEntries += ghosts.length;
    bump(counts.byTeamStatus, typeof team.status === "string" ? team.status : "(none)");
    const accepted = strings(team.acceptedUserIds);
    const emptied = accepted.length > 0 && accepted.every((uid) => ghosts.includes(uid));
    if (emptied) counts.teamsThatWouldBeEmptied += 1;
    if (!options.apply) {
      counts.wouldRemove += ghosts.length;
      return;
    }
    let lastPlan = null;
    for (const uid of ghosts) {
      try {
        // The account may have appeared meanwhile; the removal itself re-reads the team in a transaction.
        if ((await db.collection("users").doc(uid).get()).exists) {
          counts.changedMeanwhile += 1;
          continue;
        }
        lastPlan = await lib.eventTeam.applyEventTeamMemberRemoval(db, uid, doc.id);
        counts.removed += 1;
      } catch {
        counts.failed += 1;
      }
    }
    if (emptied && lastPlan?.empty === true) counts.teamsEmptied += 1;
  });
  counts.teamsScanned = teams.scanned;
  // The mirror is derived by the deployed trigger; here it is only measured.
  const groups = await walk(db, FieldPath, db.collection("meetingGroups"), options.maxScan, async (doc) => {
    const group = doc.data() ?? {};
    const sourceId = typeof group.sourceSetupId === "string" && SAFE_ID.test(group.sourceSetupId) ? group.sourceSetupId : doc.id;
    if (!SAFE_ID.test(sourceId) || (await db.collection("eventTeamSetups").doc(sourceId).get()).exists) return;
    counts.mirrorGroupsWithoutSourceTeam += 1;
    const present = await exists(strings(group.memberUids).filter((uid) => SAFE_ID.test(uid)));
    if (![...present.values()].some(Boolean)) counts.mirrorGroupsWithoutSourceTeamAndLiveMember += 1;
  });
  counts.mirrorGroupsScanned = groups.scanned;
  counts.truncated = teams.truncated || groups.truncated;
  return counts;
}

// --- legacy-acceptance-meetings -------------------------------------------------

async function legacyAcceptanceMeetings(ctx) {
  const { db, FieldPath, lib, options } = ctx;
  const counts = {
    meetingsScanned: 0, reviewFixtureMeetingsSkipped: 0, legacyAcceptanceMeetings: 0, leftAlone: {},
    rosterWithoutUsersDocument: 0, seatsToCancel: 0, applicationsToClose: 0, applicationsOfMissingAccounts: 0,
    profilesToDelete: 0, wouldClose: 0, closed: 0, seatsCancelled: 0, applicationsClosed: 0, profilesDeleted: 0,
    changedMeanwhile: 0, failed: 0, truncated: false,
  };
  const close = lib.legacy.closeUnrecoverableLegacyAcceptanceMeeting;
  const result = await walk(db, FieldPath, db.collection("blindMeetings"), options.maxScan, async (meeting) => {
    if (!SAFE_ID.test(meeting.id)) return;
    if (isReviewFixture(meeting.data())) {
      counts.reviewFixtureMeetingsSkipped += 1;
      return;
    }
    if (lib.store.readMeetingDoc(meeting.id, meeting.data())?.status !== "awaiting_acceptance") return;
    counts.legacyAcceptanceMeetings += 1;
    let decision;
    try {
      // The server's own decision, read-only (it re-reads every document it depends on).
      decision = await close(meeting.id, { apply: false }, db);
    } catch {
      counts.failed += 1;
      return;
    }
    if (decision.outcome !== "would_close") {
      bump(counts.leftAlone, decision.outcome);
      return;
    }
    counts.rosterWithoutUsersDocument += decision.rosterWithoutUsersDocument;
    counts.seatsToCancel += decision.seatsCancelled;
    counts.applicationsToClose += decision.applicationsClosed;
    counts.applicationsOfMissingAccounts += decision.applicationsOfMissingAccounts;
    counts.profilesToDelete += decision.profilesDeleted;
    if (!options.apply) {
      counts.wouldClose += 1;
      return;
    }
    try {
      // One transaction; decides again from what it reads there.
      const done = await close(meeting.id, { apply: true }, db);
      if (done.outcome === "closed") {
        counts.closed += 1;
        counts.seatsCancelled += done.seatsCancelled;
        counts.applicationsClosed += done.applicationsClosed;
        counts.profilesDeleted += done.profilesDeleted;
      } else {
        counts.changedMeanwhile += 1;
      }
    } catch {
      counts.failed += 1;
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
  "cancelled-profiles": cancelledProfiles,
  "orphan-questionnaires": orphanQuestionnaires,
  "dispatch-recipients": dispatchRecipients,
  "ghost-team-members": ghostTeamMembers,
  "legacy-acceptance-meetings": legacyAcceptanceMeetings,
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
