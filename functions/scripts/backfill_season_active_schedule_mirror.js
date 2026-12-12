/**
 * Backfill of the client-readable season schedule mirror (derived data only).
 *
 *   source: eventThreeVsThreeMatches/{matchId}/serverState/schedule  (read)
 *   target: eventThreeVsThreeMatches/{matchId}.activeSchedule        (write)
 *
 * `onSeasonMeetingPromiseWritten` writes the mirror in the same transaction as
 * the lock, but only when a promise of the room is written. A match whose
 * promises were not touched since that deploy has a lock and no mirror, and
 * the client offers NO pending-replacement stamp for it (the client-side
 * schedule heuristic was removed 2026-12-12: an unknown mirror offers
 * nothing). Run this before the client without the heuristic ships. This
 * script copies the lock
 * into the mirror with the SAME function the trigger uses
 * (activeScheduleMirrorOf), inside a transaction that re-reads the lock, so it
 * cannot overwrite a newer state written by the trigger.
 *
 * A match without a lock gets `activeSchedule: null` ("the server holds no
 * active schedule"), which is what the trigger writes for it as well.
 *
 * Dry-run by default. Nothing is written without --apply.
 *
 *   cd functions && npx tsc -p . --outDir .audit-lib-residue
 *   node scripts/backfill_season_active_schedule_mirror.js --project <id> --lib ../.audit-lib-residue
 *   node scripts/backfill_season_active_schedule_mirror.js --project <id> --lib ../.audit-lib-residue --apply
 *
 * Options: --limit <n> (matches to visit), --lib <dir> (compiled functions of
 * the CURRENT source, relative to this directory — REQUIRED: functions/lib is
 * the developer's own output and may be stale, so there is no default).
 * Output is counts only — no match id, uid or schedule.
 */
const path = require("node:path");
const admin = require("firebase-admin");

const args = process.argv.slice(2);
const flag = (name) => args.includes("--" + name);
function option(name, fallback) {
  const index = args.indexOf("--" + name);
  if (index === -1 || index + 1 >= args.length) return fallback;
  return args[index + 1];
}

const PROJECT = option("project", process.env.GCLOUD_PROJECT);
const APPLY = flag("apply");
const LIMIT = Number.parseInt(option("limit", "0"), 10) || 0;
const LIB_OPTION = option("lib", "");
const LIB = path.resolve(__dirname, LIB_OPTION);
const PAGE = 200;

if (!PROJECT) {
  console.error("--project is required");
  process.exit(2);
}
if (!LIB_OPTION) {
  console.error(
    "--lib <compiled functions dir> is required: (cd functions && npx tsc -p . --outDir .audit-lib-residue) then --lib ../.audit-lib-residue"
  );
  process.exit(2);
}

function sameMirror(current, next) {
  if (next === null) return current === null;
  if (typeof current !== "object" || current === null) return false;
  return current.promiseId === next.promiseId &&
    current.meetupStartAtMs === next.meetupStartAtMs &&
    (current.pendingPromiseId ?? null) === next.pendingPromiseId;
}

async function main() {
  admin.initializeApp({ projectId: PROJECT });
  const db = admin.firestore();
  const {
    SEASON_ACTIVE_SCHEDULE_FIELD,
    activeScheduleMirrorOf,
  } = require(path.join(LIB, "seasonMeetingScheduleLock.js"));
  const matches = db.collection("eventThreeVsThreeMatches");
  const lockOf = (matchRef) => matchRef.collection("serverState").doc("schedule");

  const counts = { visited: 0, notSeason: 0, upToDate: 0, wouldWrite: 0, written: 0, withLock: 0, withoutLock: 0, failed: 0 };
  let cursor = null;
  for (;;) {
    let query = matches.orderBy(admin.firestore.FieldPath.documentId()).limit(PAGE);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    if (page.empty) break;
    for (const doc of page.docs) {
      if (LIMIT > 0 && counts.visited >= LIMIT) break;
      counts.visited += 1;
      if (doc.get("eventType") !== "season_meeting") {
        counts.notSeason += 1;
        continue;
      }
      try {
        const outcome = await db.runTransaction(async (tx) => {
          const [match, lock] = await tx.getAll(doc.ref, lockOf(doc.ref));
          if (!match.exists) return "upToDate";
          const mirror = activeScheduleMirrorOf(lock.exists ? lock.data() : null);
          const state = mirror === null ? "withoutLock" : "withLock";
          if (sameMirror(match.get(SEASON_ACTIVE_SCHEDULE_FIELD), mirror)) return "upToDate:" + state;
          if (APPLY) tx.update(doc.ref, { [SEASON_ACTIVE_SCHEDULE_FIELD]: mirror });
          return "write:" + state;
        });
        const [action, state] = outcome.split(":");
        if (state) counts[state] += 1;
        if (action === "upToDate") counts.upToDate += 1;
        else if (APPLY) counts.written += 1;
        else counts.wouldWrite += 1;
      } catch (error) {
        counts.failed += 1;
      }
    }
    cursor = page.docs[page.docs.length - 1];
    if (page.size < PAGE || (LIMIT > 0 && counts.visited >= LIMIT)) break;
  }
  console.log(JSON.stringify({ project: PROJECT, mode: APPLY ? "apply" : "dry-run", ...counts }));
  if (counts.failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error("backfill failed:", error && error.code ? error.code : "error");
  process.exit(1);
});
