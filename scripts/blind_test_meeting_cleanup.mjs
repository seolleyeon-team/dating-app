/**
 * One-off removal of ONE blind meeting that was a test application, with the
 * documents that belong only to it (owner decision 2026-12-22; the meeting
 * that the former `blindx_residue_correction --task legacy-acceptance-meetings`
 * left alone with `legacy_payment_record`. That task and the server code it
 * called were removed on 2026-12-23, after this tool had deleted the meeting).
 *
 * Input
 *   `--meeting-id <id>`: the one meeting, named explicitly. The script never
 *   selects a meeting by a rule of its own.
 *
 * Deleted (listed by collection and count)
 *   - blindMeetings/{id} and every document below it (seats, profile
 *     snapshots, votes, feedback, matching result, ...);
 *   - blindMeetingApplications/{uid} of a roster member that is still tied to
 *     this meeting (`meetingId == id`);
 *   - its group chat room (the meeting's `groupChatId` / `blind_{id}`) with
 *     its messages and every other document below it;
 *   - blindMeetingDeposits records of this meeting that are test records
 *     (sandbox, or the provider that never took a payment);
 *   - blindMeetingReplacementOffers, blindMeetingOpsReviews,
 *     blindMeetingSlotLocks and notificationDispatchLog records that name
 *     this meeting, and blindMeetingSafetyFlags/{id};
 *   - users/{uid}/notifications of roster members that name this meeting
 *     (`meetingId`, or a link to it written before that field existed);
 *   - blindMeetingHistory/{uid}/metUsers rows of roster members written for
 *     this meeting.
 *
 * Kept (counted)
 *   users documents; heartTransactions; applications that are not tied to
 *   this meeting; questionnaires (blindMeetingDna / blindMeetingDnaDrafts);
 *   blindMeetingStats and blindMeetingRestrictions; 1:1 rooms; every other
 *   meeting, the Play review meeting included.
 *
 * Refused as a whole (nothing is written) when
 *   - the meeting is a Play review fixture;
 *   - a roster member sits in another meeting that is not over (a document
 *     keyed by that member would be shared with it);
 *   - an application tied to the meeting carries a heart charge (a record of
 *     a real transaction: its charge counter names ledger entries that stay)
 *     or belongs to a friend party, or a friend party is matched to the
 *     meeting;
 *   - a deposit record of the meeting is not a test record;
 *   - the chat room names another meeting, is a review fixture, or another
 *     meeting points at it;
 *   - a document that would be deleted is a review fixture.
 *
 * What it never does: re-queue anybody, send a notification, move or refund
 * hearts, write a backup copy, write to a document it keeps.
 *
 * Safety
 * - Dry run by default: without `--apply` nothing is written.
 * - `--project` is required and must be in the allowlist; writing to
 *   production needs `--allow-production`; other projects only through the
 *   emulator.
 * - `--apply` needs `--expect-meetings 1`.
 * - Idempotent: the meeting document is deleted LAST, so a run that died is
 *   simply run again; once the meeting is gone a run reports
 *   `nothing_to_do` and writes nothing.
 * - Output is counts, collection names and reason names only. No uid, no
 *   e-mail, no document id, no content.
 *
 * Usage (repo root)
 *   node scripts/blind_test_meeting_cleanup.mjs --project seolleyeon-final \
 *     --meeting-id <id>
 *   node scripts/blind_test_meeting_cleanup.mjs --project seolleyeon-final \
 *     --meeting-id <id> --expect-meetings 1 --apply --allow-production
 * Emulator
 *   firebase emulators:exec --only firestore --project demo-blind-test-cleanup \
 *     "node --test scripts/blind_test_meeting_cleanup.emulator-test.mjs"
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

export const PRODUCTION_PROJECTS = new Set(["seolleyeon-final"]);
export const ALLOWED_PROJECTS = new Set([...PRODUCTION_PROJECTS, "demo-blind-test-cleanup"]);
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const BATCH = 400;

/** Meeting states after which a meeting is over (blindMeeting/types SETTLED_MEETING_STATUSES). */
const SETTLED_MEETING_STATUSES = new Set(["completed", "followup_open", "read_only", "archived", "cancelled"]);
const SETTLED_MEETING_APP_STATUSES = new Set(["completed", "followupOpen", "readOnly", "archived", "cancelled"]);
/** Deposit providers that never took a payment (the removed payments module). */
const TEST_DEPOSIT_PROVIDERS = new Set(["unconfigured", "sandbox"]);

/** An error whose message is written by this script (never a document path). */
export class UsageError extends Error {}

export function parseArgs(argv) {
  const options = { projectId: "", apply: false, allowProduction: false, meetingId: "", expectMeetings: null, help: false };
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
      case "--meeting-id": options.meetingId = value(); break;
      case "--expect-meetings": {
        const parsed = Number(value());
        if (!Number.isInteger(parsed) || parsed < 0) throw new UsageError("--expect-meetings must be an integer >= 0");
        options.expectMeetings = parsed;
        break;
      }
      default: throw new UsageError(`Unknown argument: ${arg}`);
    }
  }
  if (options.help) return options;
  if (!options.meetingId) throw new UsageError("--meeting-id is required (the meeting is never chosen by the script)");
  if (!SAFE_ID.test(options.meetingId)) throw new UsageError("--meeting-id must be one document id");
  if (options.apply && options.expectMeetings !== 1) throw new UsageError("--apply requires --expect-meetings 1");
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
  if (admin.apps.length === 0) admin.initializeApp({ projectId });
  if (admin.app().options.projectId !== projectId) {
    throw new UsageError("the default firebase-admin app belongs to another project");
  }
  return admin.firestore();
}

const isRecord = (v) => v != null && typeof v === "object" && !Array.isArray(v);
const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.length > 0) : []);
const trimmed = (v) => (typeof v === "string" && v.trim().length > 0 ? v.trim() : null);
const bump = (map, key, by = 1) => { map[key] = (map[key] ?? 0) + by; };
/** A Play review fixture document: never written, whatever else is true of it. */
export const isReviewFixture = (raw) => isRecord(raw) && (raw.reviewFixture === true || raw.dataPartition === "play_review");

/** Whether a meeting document is over. Anything this script does not know counts as running. */
export function isMeetingOver(raw) {
  if (!isRecord(raw)) return false;
  if (typeof raw.serverStatus === "string") return SETTLED_MEETING_STATUSES.has(raw.serverStatus);
  return typeof raw.status === "string" && SETTLED_MEETING_APP_STATUSES.has(raw.status);
}

/** Whether a legacy deposit record is a test record (no payment was ever taken through it). */
export function isTestDepositRecord(raw) {
  if (!isRecord(raw)) return false;
  return raw.sandbox === true || TEST_DEPOSIT_PROVIDERS.has(raw.provider);
}

// The collection of a document with every document id replaced by "*":
// a seat document is counted under "blindMeetings", "*", "participants".
function labelOf(ref) {
  return ref.parent.path.split("/").map((segment, index) => (index % 2 === 1 ? "*" : segment)).join("/");
}

/** `ref` and every document below it, deepest first. */
async function subtree(ref, out = []) {
  for (const collection of await ref.listCollections()) {
    for (const child of await collection.listDocuments()) await subtree(child, out);
  }
  out.push(ref);
  return out;
}

async function planCleanup(db, meetingId) {
  const refusals = {};
  const remove = [];
  const kept = {};
  const meetingRef = db.collection("blindMeetings").doc(meetingId);
  const meetingSnap = await meetingRef.get();
  if (!meetingSnap.exists) return { meetingsFound: 0, refusals, remove, kept };
  const meeting = meetingSnap.data() ?? {};
  if (isReviewFixture(meeting)) bump(refusals, "review_fixture");

  const seatDocs = await meetingRef.collection("participants").listDocuments();
  const roster = [...new Set([
    ...strings(meeting.participantIds), ...strings(meeting.teamAUserIds), ...strings(meeting.teamBUserIds),
    ...seatDocs.map((doc) => doc.id),
  ])].filter((uid) => SAFE_ID.test(uid));

  // A roster member in another meeting that is not over: the documents keyed
  // by that member are shared with it.
  for (const uid of roster) {
    const others = await db.collection("blindMeetings").where("participantIds", "array-contains", uid).get();
    for (const other of others.docs) {
      if (other.id === meetingId) continue;
      if (!isMeetingOver(other.data())) bump(refusals, "participant_in_other_live_meeting");
      else bump(kept, "blindMeetings (other meetings of roster members, over)");
    }
  }

  // Everything below the meeting; the meeting document itself goes last.
  const meetingTree = await subtree(meetingRef);
  meetingTree.pop();
  remove.push(...meetingTree);

  // Applications.
  const applications = roster.length > 0
    ? await db.getAll(...roster.map((uid) => db.collection("blindMeetingApplications").doc(uid)))
    : [];
  for (const snap of applications) {
    if (!snap.exists) continue;
    const raw = snap.data() ?? {};
    if (trimmed(raw.meetingId) !== meetingId) {
      bump(kept, "blindMeetingApplications (not tied to this meeting)");
      continue;
    }
    if (isReviewFixture(raw)) bump(refusals, "review_fixture");
    if (trimmed(raw.partyId) != null) bump(refusals, "party_bound");
    if (Math.floor(Number(raw.heartChargeCount) || 0) > 0 && Math.floor(Number(raw.heartCost) || 0) > 0) {
      bump(refusals, "application_heart_charge");
    }
    remove.push(snap.ref);
  }
  const parties = await db.collection("blindMeetingParties").where("meetingId", "==", meetingId).get();
  if (!parties.empty) bump(refusals, "party_bound", parties.size);

  // The group chat room.
  const roomIds = [...new Set([trimmed(meeting.groupChatId), `blind_${meetingId}`])].filter((id) => id != null && SAFE_ID.test(id));
  for (const roomId of roomIds) {
    const roomRef = db.collection("chat_rooms").doc(roomId);
    const roomSnap = await roomRef.get();
    const pointing = await db.collection("blindMeetings").where("groupChatId", "==", roomId).get();
    if (pointing.docs.some((doc) => doc.id !== meetingId)) bump(refusals, "room_of_another_meeting");
    if (!roomSnap.exists) {
      // Documents below a room that has no document of its own.
      const orphans = await subtree(roomRef);
      orphans.pop();
      remove.push(...orphans);
      continue;
    }
    const room = roomSnap.data() ?? {};
    if (isReviewFixture(room)) bump(refusals, "review_fixture");
    const roomMeetingId = trimmed(room.meetingId);
    if (roomMeetingId != null && roomMeetingId !== meetingId) bump(refusals, "room_of_another_meeting");
    remove.push(...await subtree(roomRef));
  }

  // Records that name the meeting.
  const deposits = await db.collection("blindMeetingDeposits").where("meetingId", "==", meetingId).get();
  for (const doc of deposits.docs) {
    if (!isTestDepositRecord(doc.data())) bump(refusals, "deposit_record_not_test");
    remove.push(doc.ref);
  }
  for (const name of ["blindMeetingReplacementOffers", "blindMeetingOpsReviews", "blindMeetingSlotLocks", "notificationDispatchLog"]) {
    const named = await db.collection(name).where("meetingId", "==", meetingId).get();
    for (const doc of named.docs) {
      if (isReviewFixture(doc.data())) bump(refusals, "review_fixture");
      remove.push(doc.ref);
    }
  }
  const flags = await db.collection("blindMeetingSafetyFlags").doc(meetingId).get();
  if (flags.exists) remove.push(flags.ref);

  // Documents below a roster member that name the meeting; the user document
  // and everything else below it stay.
  for (const uid of roster) {
    const userRef = db.collection("users").doc(uid);
    const [user, notifications, linked, met, hearts, dna, draft, stats, restriction] = await Promise.all([
      userRef.get(),
      userRef.collection("notifications").where("meetingId", "==", meetingId).get(),
      // Notifications written before `meetingId` was stored carry the meeting
      // only as their link target.
      userRef.collection("notifications").where("deeplinkId", "==", meetingId).get(),
      db.collection("blindMeetingHistory").doc(uid).collection("metUsers").where("meetingId", "==", meetingId).get(),
      db.collection("heartTransactions").where("uid", "==", uid).count().get(),
      db.collection("blindMeetingDna").doc(uid).get(),
      db.collection("blindMeetingDnaDrafts").doc(uid).get(),
      db.collection("blindMeetingStats").doc(uid).get(),
      db.collection("blindMeetingRestrictions").doc(uid).get(),
    ]);
    const linkedOnly = linked.docs.filter((doc) => {
      const named = trimmed(doc.data().meetingId);
      return named == null || named === meetingId;
    });
    remove.push(...notifications.docs.map((doc) => doc.ref), ...linkedOnly.map((doc) => doc.ref), ...met.docs.map((doc) => doc.ref));
    if (user.exists) bump(kept, "users");
    if (hearts.data().count > 0) bump(kept, "heartTransactions", hearts.data().count);
    if (dna.exists) bump(kept, "blindMeetingDna");
    if (draft.exists) bump(kept, "blindMeetingDnaDrafts");
    if (stats.exists) bump(kept, "blindMeetingStats");
    if (restriction.exists) bump(kept, "blindMeetingRestrictions");
  }

  const reviewMeetings = await db.collection("blindMeetings").where("reviewFixture", "==", true).count().get();
  if (reviewMeetings.data().count > 0) bump(kept, "blindMeetings (Play review fixtures)", reviewMeetings.data().count);

  // The meeting document last.
  remove.push(meetingRef);
  return { meetingsFound: 1, refusals, remove, kept };
}

export async function run(options, db = loadAdmin(options.projectId)) {
  const plan = await planCleanup(db, options.meetingId);
  const report = {
    project: options.projectId,
    mode: options.apply ? "apply" : "dry-run",
    meetingsFound: plan.meetingsFound,
    status: "",
    refusals: plan.refusals,
    documents: {},
    kept: plan.kept,
  };
  const unique = [...new Map(plan.remove.map((ref) => [ref.path, ref])).values()];
  for (const ref of unique) bump(report.documents, labelOf(ref));
  report.documentCount = unique.length;

  if (plan.meetingsFound === 0) {
    report.status = "nothing_to_do";
    return report;
  }
  if (options.expectMeetings != null && options.expectMeetings !== plan.meetingsFound) {
    throw new UsageError(`--expect-meetings ${options.expectMeetings} does not match the ${plan.meetingsFound} meeting found`);
  }
  if (Object.keys(plan.refusals).length > 0) {
    report.status = "refused";
    return report;
  }
  if (!options.apply) {
    report.status = "would_delete";
    return report;
  }
  // In the planned order: the meeting document is the last write, so a run
  // that stops half-way is repeated from the top.
  for (let i = 0; i < unique.length; i += BATCH) {
    const batch = db.batch();
    for (const ref of unique.slice(i, i + BATCH)) batch.delete(ref);
    await batch.commit();
  }
  report.status = "deleted";
  return report;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log("See the header of scripts/blind_test_meeting_cleanup.mjs");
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
    console.error(`blind_test_meeting_cleanup failed: ${error instanceof UsageError ? error.message : error?.code ?? "error"}`);
    process.exit(1);
  });
}
