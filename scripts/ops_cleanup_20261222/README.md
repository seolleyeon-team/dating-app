# One-off production clean-ups of 2026-12-22 (ledger 11, task section 7)

Three command lines. Each prints **counts and reason codes only** (never an id, a path, an address or a
token), is a **dry run unless `--apply` is given**, and can be run again at any time: a second run finds
nothing to do. None of them takes a backup copy of what it destroys, sends a notification, moves hearts or
makes a refund.

| Tool | What it does | Writes |
|---|---|---|
| `test_accounts.mjs` | removes the listed test accounts through the account-deletion pipeline | yes, with `--apply` |
| `orphan_onboarding_photos.mjs` | deletes the listed onboarding photographs whose owner no longer exists (NEW-23) | yes, with `--apply` |
| `followup_checks.mjs` | counts the emptied event teams that wait for the 30-day purge | never |

The logic is in `functions/src/opsCleanup20261222{Common,Accounts,Photos,FollowUp,Cli}.ts`; the `.mjs` files
only load the compiled module.

## 0. Before any run

```bash
# A build of the commit that is being run. There is no default: a stale build would run an old pipeline.
(cd functions && npx tsc -p . --outDir .ops-cleanup-lib)
# ... run the tools with  --lib functions/.ops-cleanup-lib  ...
rm -rf functions/.ops-cleanup-lib
```

- Production needs application-default credentials of an operator who may read and write Firestore, Auth
  and the five buckets, and **no** emulator variable in the shell
  (`FIRESTORE_EMULATOR_HOST`, `FIREBASE_AUTH_EMULATOR_HOST`, `FIREBASE_STORAGE_EMULATOR_HOST`). A process
  with only some of them set is refused; `seolleyeon-final` on the emulators is refused; any project other
  than `seolleyeon-final` runs only on the emulators and must be named `demo-…`.
- A production write needs `--apply --expect <number of listed entries> --allow-production`.
- Exit code: 0 done, 1 a target failed (run again), 2 the command line or the list file was refused
  (nothing was read or written).

### Required order

1. `scripts/blind_test_meeting_cleanup.mjs` for the test meeting of 2026-08-31 (its own tool, its own
   review). **First**: while a listed account is still a member of a meeting that is not over,
   `test_accounts.mjs` skips it (`LIVE_MEETING_MEMBER`).
2. `test_accounts.mjs` dry run → review the counts → apply → run again (must print `nothing_to_do`).
3. `orphan_onboarding_photos.mjs` dry run → apply → run again.
4. `followup_checks.mjs` and the recurrence checks of section 4 (read-only, any time).

## 1. Test accounts — `test_accounts.mjs`

```bash
# Dry run
node scripts/ops_cleanup_20261222/test_accounts.mjs --lib functions/.ops-cleanup-lib \
  --project seolleyeon-final --bucket <default bucket of the project> \
  --targets <list.json> --inventory-at <instant of the inventory, e.g. 2026-12-22T17:00:00+09:00>

# Apply (same arguments, plus)
  --expect <number of entries in targets[]> --apply --allow-production

# After the apply: what is left of the removed accounts, by collection (read-only addition to any run)
  --reach-scan
```

`--bucket` is the bucket the onboarding photographs are in (the project's default bucket). The other four
buckets are the ones the deployed pipeline uses: `SOURCE_PHOTO_BUCKET`, `AVATAR_TEMP_BUCKET`,
`APPROVED_AVATAR_BUCKET`, `CHAT_PROFILE_PHOTO_BUCKET` from the environment, else the defaults compiled into
`avatarCleanup.ts`. An account that holds a verified school mailbox additionally needs
`SANCTION_IDENTITY_HMAC_KEY` in the environment (the pipeline records the safety identity of such an
account); without it that account is skipped (`SAFETY_IDENTITY_KEY_MISSING`).

### List file

```json
{
  "targets": [
    { "uid": "<id>", "kind": "auth_only" },
    { "uid": "<id>", "kind": "doc_only_fixture" },
    { "uid": "<id>", "kind": "account", "confirmedBinding": false }
  ],
  "protect": [ { "uid": "<id>", "why": "<free text, not read>" } ],
  "inventoryAt": "2026-12-22T17:00:00+09:00"
}
```

- `kind`: `auth_only` (an Auth record without a `users` document), `doc_only_fixture` (a `users` document
  without an Auth record), `account` (both).
- `confirmedBinding` (default `false`): the inventory saw a school-mailbox binding owned by this account.
  When the fresh read disagrees the account is skipped.
- `protect` (optional): ids that are never touched, also when they are in `targets`.
- `inventoryAt` (optional when `--inventory-at` is given; **one of them is required for `--apply`**): an
  account with a sign-in, a token refresh, a creation or a `users` write after that instant is skipped.
- Other keys (`decidedAt`, `group`, …) are ignored. A malformed entry or an id listed twice refuses the
  whole run.

### Protection predicates (re-read per target, right before it is handled)

| Reason code | The target is skipped when |
|---|---|
| `LIST_PROTECTED` | its id is in the list's `protect` array |
| `REVIEW_FIXED_ID` | its id is a Play review identity (`play-reviewer-…`, `play-fixture-…`) |
| `REVIEW_PARTITION` | its `users` or `publicProfiles` document carries a review account type, a data partition other than production, or a review flag |
| `OPERATIONS_ACCOUNT` | account type `operations`, or the Auth claim `operations` |
| `CUSTOM_CLAIM` | the Auth record carries any other custom claim |
| `DEVELOPER_DESIGNATION` | `iapTestPurchaseDesignations/{uid}` exists (any status) |
| `REAL_PURCHASE` | an `iapTransactions` record, a refund debt, a purchase / store-refund entry in the hearts ledger, or a ledger too long to read whole |
| `TEST_PURCHASE_RECORD` | an `iapTestTransactions`, `iapPurchaseHolds` or `testHeartTransactions` record |
| `SAFETY_OPEN_REPORT` | an open report against it or by it |
| `SAFETY_SANCTION_RECORD` | a sanction record, sanction evidence on the `users` document, or a meeting restriction |
| `SAFETY_IDENTITY_RECORD` | a safety identity names it (before the first run for this target) |
| `SAFETY_APPEAL_OR_RIGHTS_TICKET` | an appeal or a rights ticket of it exists |
| `LEGAL_HOLD` | `users.legalHold` is set |
| `LIVE_MEETING_MEMBER` | it is a member of, or its application is bound to, a meeting that is not over |
| `MEETING_SEAT_CONFIRMED` | it holds a confirmed seat (releasing it would start a replacement search and a push) |
| `FRIEND_PARTY_MEMBER` | it is in a friend party (dissolving it refunds the other members) |
| `EVENT_TEAM_MEMBER` | it is a member or invitee of an event team |
| `MAILBOX_BOUND_TO_OTHER_ACCOUNT` / `MAILBOX_IN_USE_BY_OTHER_ACCOUNT` | the address of its Auth record is bound to, or verified on, a different account |
| `MAILBOX_BINDING_MISMATCH` | a binding exists that the list does not name, or the named one is missing |
| `SAFETY_IDENTITY_KEY_MISSING` | it holds a verified mailbox and the key is not configured |
| `KIND_MISMATCH_USER_DOC_PRESENT` / `…_AUTH_RECORD_PRESENT` / `…_AUTH_RECORD_MISSING` / `…_USER_DOC_MISSING` | what exists differs from the listed `kind` (e.g. a sign-up finished since) |
| `AUTH_ACTIVITY_AFTER_INVENTORY` / `USER_DOC_CHANGED_AFTER_INVENTORY` | it was used or written after `inventoryAt` |
| `CLEANUP_REQUEST_CONFLICT` / `CLEANUP_REQUEST_COMPLETED_ACCOUNT_PRESENT` | a clean-up request of another kind exists, or the request is complete but an account is there again |
| `PIPELINE_OPERATION_NOT_ALLOWED` | the pipeline's plan for it contains a seat release, a party dissolution, a team change or an operation this tool does not know |

### What happens to a target that passes

1. 1:1 chat rooms in which **every** other participant is a listed target that passes right now, or no
   longer exists at all: the room and everything below it is deleted. A room shared with an account that
   stays is **not** deleted (the pipeline closes it, replaces the target's name by the neutral
   placeholder and marks the target's messages; the other side's messages are untouched). A group room is
   never deleted.
2. The account-deletion pipeline (`executeAvatarCleanup`, reason `account_deletion`, the request id of the
   daily purge), unchanged: Storage objects the account's documents reference, candidates and private
   media cleaned in place, active avatar jobs cancelled, recognition vector, device tokens,
   notifications, phone / contact / block / exclusion / friend rows, mailbox binding, public profile,
   `users` document, Auth record. `avatarJobs` documents — with `generationCostLedger` — are **kept**.
3. `modelRecs/{uid}/**`, `dailyRecs/{uid}/**` and whatever is left below `users/{uid}`.
4. Objects under the account's own Storage prefixes that no document referenced are **counted**
   (`storage.unreferencedLeft`); they are deleted only with `--sweep-unreferenced-objects`.

Left on purpose: cleaned `userPrivateMedia` / `avatarCandidates` / `avatarJobs` documents and the clean-up
request + audit record (what every withdrawal leaves), `avatarSourceRetentionStates` (its own schedule),
group rooms, other users' recommendation lists that name the account (rebuilt daily).

## 2. Orphan onboarding photographs — `orphan_onboarding_photos.mjs`

```bash
# Dry run
node scripts/ops_cleanup_20261222/orphan_onboarding_photos.mjs --lib functions/.ops-cleanup-lib \
  --project seolleyeon-final --bucket <bucket the listed objects are in> --targets <list.json>

# Apply (same arguments, plus)
  --expect <number of listed objects> --apply --allow-production
```

List file: `{ "objects": [ { "name": "users/<uid>/onboarding/photos/<file>", "generation": "<digits>" } ],
"protect": ["<uid>"] }`. The key `orphanPhotos` is accepted in place of `objects`; other keys of the file
and of an entry are ignored.

Per object, on data read right before the delete:

| Reason code | The object is skipped when |
|---|---|
| `NAME_NOT_ONBOARDING_PHOTO` | the name is not exactly `users/{uid}/onboarding/photos/{file}` |
| `LIST_PROTECTED` / `REVIEW_FIXED_ID` | the owner is in `protect`, or is a Play review identity |
| `OWNER_AUTH_RECORD_EXISTS` / `OWNER_USER_DOC_EXISTS` | the owner exists (again) |
| `OBJECT_HOLD` / `OBJECT_RETENTION_NOT_EXPIRED` | the object carries a hold or an unexpired retention |
| `GENERATION_UNAVAILABLE` / `GENERATION_CHANGED` | the generation cannot be read or is not the listed one |
| `GENERATION_CHANGED_AT_DELETE` | the object was replaced between the check and the delete (the delete carries `ifGenerationMatch`) |

An object that is already gone is counted as `alreadyGone`. The bucket's soft-delete setting is not
touched. `ownerResidue` in the report counts the documents the listed owners still have (avatar jobs,
candidates, clean-up requests by status, retention states, private media, device tokens, recommendation
rows): this tool never writes a document.

## 3. Emptied event teams — `followup_checks.mjs`

```bash
node scripts/ops_cleanup_20261222/followup_checks.mjs --lib functions/.ops-cleanup-lib --project seolleyeon-final
```

Prints, for `eventTeamSetups`: total, by status, how many wait in `purge_pending`, the earliest and latest
`purgeAfter` (and the first 04:30 Asia/Seoul purge run at or after each), `notYetDue`,
`pastDueStillPresent` (the purge's own predicate says it would take them: **must be 0 on the day after the
latest date**), and `pendingButNotPurgeable` by reason (`no_purge_after`, `legal_hold`, `has_members`).
Also `meetingGroups` by status. It accepts no `--apply`.

## 4. Recurrence checks of the clean-ups of 2026-12-13 (existing tools, dry run = default)

All from the repository root; none of these lines writes. Expected result after 2026-12-13: nothing to do.

```bash
(cd functions && npx tsc -p . --outDir .ops-cleanup-lib)
LIB=functions/.ops-cleanup-lib

# Operator uid on public / user documents; account reports without a kind
node scripts/moderation_operator_id_migration.mjs --project seolleyeon-final
# Hidden-content timestamps; operator free text on users documents
node scripts/moderation_notice_migration.mjs --project seolleyeon-final
# Open legacy account reports nobody can act on
node scripts/moderation_legacy_report_cleanup.mjs --project seolleyeon-final --lib $LIB
# Promises without a reminder task
node scripts/promise_reminder_backfill.mjs --project seolleyeon-final --lib $LIB
# Blind-meeting residue: every task in one dry run (withdrawn-applications, participant-info,
# public-profiles, cancelled-profiles, orphan-questionnaires, dispatch-recipients, ghost-team-members,
# legacy-acceptance-meetings, group-zones)
node scripts/blindx_residue_correction.mjs --project seolleyeon-final --lib $LIB
# Profile copies of people who left a chat room
(cd functions && node .ops-cleanup-lib/chatRoomParticipantInfoResidueCli.js --project seolleyeon-final --audit)
# School-mailbox bindings; verified-phone index (the index check needs PHONE_HASH_HMAC_KEY in the
# environment, exactly as the functions receive it — never on the command line)
(cd functions && node .ops-cleanup-lib/studentEmailBindingAuditCli.js --project seolleyeon-final)
(cd functions && node .ops-cleanup-lib/verifiedPhoneHashIndexRepairCli.js --project seolleyeon-final)
# Emptied teams waiting for the purge
node scripts/ops_cleanup_20261222/followup_checks.mjs --lib $LIB --project seolleyeon-final

rm -rf functions/.ops-cleanup-lib
```

## 5. Tests

```bash
cd functions && npx tsc -p . --outDir .audit-lib-data
node --test .audit-lib-data/opsCleanup20261222.test.js
cd .. && firebase emulators:exec --only firestore,auth,storage --project demo-data-ops \
  "node --test --test-concurrency=1 functions/.audit-lib-data/opsCleanup20261222Accounts.emulator-test.js functions/.audit-lib-data/opsCleanup20261222Photos.emulator-test.js functions/.audit-lib-data/opsCleanup20261222FollowUp.emulator-test.js"
```

The emulators need JDK 21. The suites write only ids that carry their own run tag and compare the whole
emulator before and after a run, so they need a project of their own (`demo-…`) and no parallel suite.
