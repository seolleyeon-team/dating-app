# 08 — Confirmed policies, partial items and RES-01 … RES-24 (2026-11-23 → 2026-12-02)

Branch `security/res-policy-remediation-20261123`, created from
`security/integration` `491e943a` (PR #158 and PR #159 merged).
Previous record: `07-residual-remediation.md`.

**Source state and production state are different things in this document.**
"Source" means the working tree of this branch, verified locally (unit tests,
emulators, Flutter tests). "Production" means `seolleyeon-final`.
The only production change made in this round is the deployment of two
Firestore composite indexes (§7). No function, rule, hosting, secret, env or
data change was made in production.

Status vocabulary: `FIXED_AND_VERIFIED` (repo-only item, nothing to deploy),
`SOURCE_FIXED_DEPLOY_PENDING` (fixed and verified locally, needs a server
deploy or a client release), `PRODUCTION_VERIFIED`, `PARTIALLY_FIXED`,
`REQUIRES_EXTERNAL_VERIFICATION` (device / Xcode / store),
`REQUIRES_ADDITIONAL_APPROVAL`, `BLOCKED`, `CONFIRMED_OPEN`.

## 1. Confirmed product policies

| Policy | Implementation | State |
|---|---|---|
| AUD-26 — only users of the same campus life zone may match | Server: `campusLifeZoneActivation.ts` always answers `enforced` (no config, env or missing-document path can turn it off); new `campusLifeZoneEligibility.ts`; applied to 1:1 mutual matches on both paths (`onRecEventCreated`, `onInteractionCreated`), the 3:3 roulette (re-applied on the users re-read inside the committing transaction), accepted team meeting requests, blind-meeting applications (apply-time refusal, §4 RES-21) and the Python recommender / exports (always ENFORCED). A user with no zone is matched with nobody. Client: `CampusLifeZoneActivation.enforced` without reading config. Rules: `campusLifeZones` on `users` is a list of at most two of `sinchon` / `songdo`, no duplicates | SOURCE_FIXED_DEPLOY_PENDING |
| B-11 / RES-02 — a sanctioned account cannot evade by withdrawing and re-registering | `sanctionIdentityRegistry.ts`: when an account is deleted while suspended or permanently banned, a keyed hash (HMAC-SHA-256, server secret `SANCTION_IDENTITY_HMAC_KEY`, rotation-ready) of its mailbox is written to the server-only `sanctionIdentityRegistry`. Issuance, completion and binding of student e-mail verification refuse that mailbox. Withdrawal itself stays allowed. An ordinary withdrawal writes nothing. Missing key or retention setting fails closed for sanctioned accounts only | SOURCE_FIXED_DEPLOY_PENDING — blocked on the secret and the retention value |
| RES-03 — account reports are handled in the moderation console | List (`queue: "account"`), detail with history (`getCommunityModerationReport`), reviewing, dismiss, uphold + sanction, close; every transition audited in the same transaction; no automatic closing | SOURCE_FIXED_DEPLOY_PENDING |
| RES-06 — a re-request keeps the confirmed schedule's lock | The lock stays `ACTIVE` with a `pending` proposal; rejected → kept; new schedule confirmed → replaced atomically; no-show reports and arrival stamps follow the lock's active time | SOURCE_FIXED_DEPLOY_PENDING |
| RES-10 — a friend party that cannot hold after a withdrawal is dissolved, members refunded by the existing ledger | §4 RES-10 | see §4 |
| RES-11 — overdue alerts hourly for 24 h, then daily | `moderationOverdueBucket`: `h00…h23`, then `d1, d2, …`; 34 overdue alerts for a report 10 days overdue instead of 240 | SOURCE_FIXED_DEPLOY_PENDING |
| RES-15 — iOS background Bluetooth as an auxiliary aid, promise time ± 10 minutes | `UIBackgroundModes: bluetooth-peripheral`; background advertising only inside the window; no background scanning; never a condition for attendance | SOURCE_FIXED_DEPLOY_PENDING + REQUIRES_EXTERNAL_VERIFICATION (device) |
| RES-24 — only moderation-sanctioned accounts are restored by moderation restore | Restore needs `status == suspended`, `moderationActionType == indefinite_suspension` and the sanction's audit record with no later lift | SOURCE_FIXED_DEPLOY_PENDING |

Not decided by the owner and therefore configurable, not chosen here: the
retention period of a sanction-registry entry (`SANCTION_IDENTITY_RETENTION_DAYS`,
required, no default). The registry is neither kept forever by default nor
claimed to be legally sufficient; see §9.

## 2. Partial items of the previous record

| Item | Result | State |
|---|---|---|
| AUD-12 — remaining schedulers | `purgeAccountDeletionRetention` (RES-07), `meetingIcebreakerReconcileTick` (RES-09), `blindMeetingMatchingTick` / `blindMeetingLifecycleTick` (RES-08) | see §4 |
| AUD-24 — eight onboarding screens | All eleven step screens use `OnboardingStepSaveGuard`, track a baseline (an unchanged "back" writes nothing) and stay on the screen with a dialog when the save fails (RES-22). `keyword`, `profile_qa`, `lifestyle` brought to the same contract | SOURCE_FIXED_DEPLOY_PENDING (client release) |
| AUD-25 — no-op schedule `sendUpcomingPromiseReminderPushes` | Export removed from source. Production still runs it every 15 minutes (function ACTIVE, job ENABLED); removal is a deploy step (§8) | SOURCE_FIXED_DEPLOY_PENDING |
| AUD-25 — `notificationDispatchLog` retention | Policy draft in §6. No TTL policy was enabled and no record deleted | REQUIRES_ADDITIONAL_APPROVAL |
| B-15 — image decode sizes | `SizedNetworkImage` / `sizedNetworkImageProvider` on 26 sites in 22 files. Deliberately full resolution: `ai_preference_screen.dart`, the avatar candidate `Image.memory`; the protected `random_mathcing_screen.dart` untouched | SOURCE_FIXED_DEPLOY_PENDING (client release) |
| B-16 — `StreamBuilder`s created in `build()` | 10 screens hoisted (`KeyedStream` / `SourceFuture`); listeners per screen 6–12 → 1 (team setup 2) | SOURCE_FIXED_DEPLOY_PENDING (client release) |
| AUD-01 — missing indexes | `events(eventType, targetUserId, userId)` and `reports(source, status, createdAt)` deployed and READY; both probe queries answer (were `FAILED_PRECONDITION`) | PRODUCTION_VERIFIED at query level; the like → match flow was not exercised end to end |
| DEPLOY-READINESS | §8 | BLOCKED on owner inputs |

## 3. Verification summary

Exact counts are in §5. Every number there was observed on the final tree of
this branch in the integration run, not taken from a per-area report.

## 4. RES-01 … RES-24

Each entry: ROOT CAUSE / IMPLEMENTATION / REGRESSION TESTS / INTEGRATION TESTS /
PRODUCTION IMPACT / FINAL STATUS.

### RES-01 — promise reminders beyond the Cloud Tasks horizon
- ROOT CAUSE: the trigger enqueued one task with `dateTime − 1 h − now`; Cloud Tasks refuses a schedule time more than 30 days ahead, the enqueue threw, no token was stored and the trigger is not retried. The picker allows 180 days.
- IMPLEMENTATION: `promiseReminder.ts` — `planPromiseReminderTask` (final task when ≤ 29 days away, otherwise a 29-day hop), deterministic task ids (room, promise, token, hop), `schedulePromiseReminderForWrite` (enqueue first, token second, 3 attempts), `runPromiseReminderTask` (one `tx.getAll` on promise + room, then send / next hop / skip). `dispatchPromiseReminder` lets rejections propagate (retry 3 → 8 attempts). A changed time mints a new token (old chain skips `stale_generation`); cancelled or deleted sends nothing; the final send sets `oneHourReminderSentAt` in the deciding transaction; tasks already queued by the old code still send. The picker is unchanged.
- REGRESSION TESTS: `promiseReminder.test.ts` (9).
- INTEGRATION TESTS: `promiseReminder.emulator-test.ts` (18): 1 h, 1 h 10 min, 29, 30, 60, 180 days (1 / 2 / 3 / 7 tasks, no delay above 29 days), time moved, cancelled then re-confirmed, deleted, triple concurrent hop delivery, final delivered twice, enqueue failure then retry, late delivery, legacy payload.
- PRODUCTION IMPACT: `schedulePromiseReminderTask`, `dispatchPromiseReminder` (queue retry config changes on deploy). Not exercised against real Cloud Tasks. Promises already confirmed more than 30 days ahead with no stored token stay unscheduled until their document is written again; they could not be counted (no index for the count query) and no backfill was run.
- FINAL STATUS: SOURCE_FIXED_DEPLOY_PENDING.

### RES-02 — sanctioned account deletes itself and re-registers (B-11)
- ROOT CAUSE: deletion released the student-mailbox binding with no trace of the sanction; verification had nothing to check.
- IMPLEMENTATION: §1. Collection `sanctionIdentityRegistry/{k<keyVersion>_<hmac>}`; fields `schemaVersion, identityHmac, keyVersion, dataPartition, sanctionKind, source, status, sanctionedAt, sanctionEndsAt, deletedAt, expiresAt, liftedAt, updatedAt` — no address, no uid. The refusal is indistinguishable on the wire from "bound to another account" (issuance sends no mail; completion answers `rejoin_restricted`). Lift: `liftSanctionIdentityForUser` (moderation restore), `liftSanctionIdentityForMailbox` (operator appeal, `liftDeletedAccountSanction`). Expiry: `purgeExpiredSanctionIdentities`, run as a stage of `purgeAccountDeletionRetention`.
- REGRESSION TESTS: `sanctionIdentityRegistry.test.ts` (17).
- INTEGRATION TESTS: `sanctionIdentityRegistry.emulator-test.ts` (19, Firestore + Auth + Storage); rules `firestore.accountstate.test.mjs` (registry closed to every client session).
- PRODUCTION IMPACT: needs secret `SANCTION_IDENTITY_HMAC_KEY` (does not exist; checked 2026-12-02) and env `SANCTION_IDENTITY_RETENTION_DAYS` (no value decided). Production today: 0 suspended or banned accounts, 0 registry documents. Open: a reported user who starts withdrawing before the operator decides can no longer be sanctioned, so no entry is written (FND-MOD2-3, owner decision).
- FINAL STATUS: SOURCE_FIXED_DEPLOY_PENDING; deploy BLOCKED on the secret and the retention value.

### RES-03 — account reports had no operator workflow
- ROOT CAUSE: the console recognised a report only by `source ∈ {bamboo_post, bamboo_comment}`; an account report could be neither reviewed nor closed, and with the duplicate tracker an open one blocked the pair from filing another.
- IMPLEMENTATION: `communityModeration.ts` — two queues derived from the stored document (`moderationQueueOf`), `getCommunityModerationReport` (detail + history from `moderation_audit_logs`), `setCommunityReportReviewing` / `decideCommunityReport` accept both kinds; the sanction transaction reads report + account with one `getAll` and re-checks status; an account-report view never reads content snapshots; no double sanction; a sanction on a withdrawing account is refused; a dismissal no longer needs the reported account. `reportAndBlock.ts` exports `isAccountReportData` so "can block a pair" and "can be closed" are the same predicate.
- REGRESSION TESTS: `communityModeration.test.ts`; M5 in `communityModeration.emulator-test.ts` rewritten (its old assertion was the defect).
- INTEGRATION TESTS: `communityModerationAccountReports.emulator-test.ts` (8): end to end, refusals (ordinary user, reporter, claim-only, sanctioned operator), partition isolation, duplicate tracker, ten rounds of concurrent decisions with one winner, no double sanction, audit, Bamboo separation.
- PRODUCTION IMPACT: `listCommunityModerationReports`, `setCommunityReportReviewing`, `decideCommunityReport`, `reportAndBlockUser`; new callable `getCommunityModerationReport`; new index `reports(reportKind, status, createdAt)` (in `firestore.indexes.json`, not deployed). Production holds 3 legacy account reports (2026-05, `pending`, no `reportKind`); the backfill `scripts/moderation_operator_id_migration.mjs --task report-kind` is prepared, dry-run only. The admin app is not in this repository: its use of `queue` and of the new callable is untested.
- FINAL STATUS: SOURCE_FIXED_DEPLOY_PENDING.

### RES-04 — three live functions with no source
- ROOT CAUSE: left deployed after their source was removed (`saveUserPhoneHash`, `onUserPhoneHashUpsert`, `onFestivalChatMessageCreated`).
- IMPLEMENTATION: none in source (there is none). Proof of disuse, not from recency alone: 0 requests in 42 days (Monitoring), 0 log lines in 30 days (log retention), trigger collections `userPrivate` and `festivalChatRooms` hold 0 documents, no writer and no caller in `lib/`, `functions/src`, `scripts/`. Rollback material: the three source archives (identical sha256 `d67e3fde…`, 303 entries) and redacted `describe` output are saved under `.backend-deploy/res04-orphan-function-archives-20261123/` (untracked operator directory).
- REGRESSION TESTS: `deploymentDriftRegression` / `callableAccountStatePolicy` guard enumerate real exports; none of the three exists in source.
- INTEGRATION TESTS: n/a.
- PRODUCTION IMPACT: the three functions are still deployed. Deletion is an infrastructure change that is not trivially reversible (redeploy from the archive needs the old runtime config); prepared in §8, not executed.
- FINAL STATUS: REQUIRES_ADDITIONAL_APPROVAL (deletion); evidence complete.

### RES-05 — account-state check in Rules for likes and asks
- ROOT CAUSE: only chat writes were gated; a sanctioned account kept its direct Firestore writes until the ID token expired (≤ 1 h).
- IMPLEMENTATION: `firestore.rules` helpers `accountStatusIsRestricted`, `accountDataIsActive`, `callerAccountIsActive`, `callerMayWriteDatingContent` on like / super_like creation, ask creation and the ask read-mark. Mirrors `classifyAccountState`. Play Review sessions are exempt (their fixtures carry `loginDisabled`). Deliberately narrow: nope / view / message interactions are not gated.
- REGRESSION TESTS: `rules_tests/firestore.accountstate.test.mjs` (27).
- INTEGRATION TESTS: the full `rules_tests` suite and the attack suite (§5).
- PRODUCTION IMPACT: Firestore rules release. Each gated write costs one extra `get` of the caller's `users` document. Not gated (FND-sanction-1/2): Bamboo likes and other direct writes.
- FINAL STATUS: SOURCE_FIXED_DEPLOY_PENDING.

### RES-06 — season schedule lock released by a same-day re-request
- ROOT CAUSE: a re-request moved the promise out of `confirmed`, the trigger released the lock, the cancel window read `after_match_before_schedule` and no-show reports became impossible.
- IMPLEMENTATION: `seasonMeetingScheduleLock.ts` keeps the lock `ACTIVE` and records `pending {promiseId, proposedStartAtMs, observedAt}`; rejected → kept; confirmed → atomic replace; an outright cancel of a confirmed promise still releases (FND-ZONE-7, owner decision). `seasonMeetingAuthority.ts` `evaluateSchedule` reads the lock's schedule. `safetyStamp.ts` `resolveSafetyStampSchedule` accepts an arrival stamp in a season room while the promise is requested / rejected / cancelled and the lock names it. Client: arrival-stamp entry in that state (`safety_stamp_season_pending.dart`), server decides.
- REGRESSION TESTS: schedule-lock unit cases R1–R8; `safety_stamp_season_pending_test.dart` (18), `safety_stamp_pending_replacement_screen_test.dart` (9).
- INTEGRATION TESTS: `seasonMeetingScheduleLock.emulator-test.ts`, `seasonMeetingSecurity.emulator-test.ts` (RQ1–RQ3), `safetyStamp.emulator-test.ts` (5 season cases).
- PRODUCTION IMPACT: `onSeasonMeetingPromiseWritten`, the season callables, `submitSafetyStamp`; client release. The client cannot read the lock (`serverState/**` is default-deny), so it shows the arrival action from what it has seen (a confirmed mirror in this session, `isEdited`, a server-written stamp marker) and lets the server answer. A readable mirror of the active schedule on the match document would replace the heuristic; not done (needs a trigger write on a document other triggers watch).
- FINAL STATUS: SOURCE_FIXED_DEPLOY_PENDING (server); client PARTIALLY_FIXED (heuristic) + REQUIRES_EXTERNAL_VERIFICATION.

### RES-07 — `purgeAccountDeletionRetention`
- ROOT CAUSE: fixed first-N windows that rows which legitimately keep their state fill up (`limit(100)` teams; the media scan restarted from the first id, stopped at 5,000 ids, one Firestore get and one Auth lookup per owner in sequence) under a 60 s timeout.
- IMPLEMENTATION: `shared/scanCheckpoint.ts` (cursor + retry ids under `schedulerCheckpoints/<name>`); teams walked in id pages to the end or a budget (20,000 docs / 120 s), each due team in its own re-checking transaction, 8 in flight, failures isolated and retried first; avatar media: resumable scan, 100 owners per page, batch lookups that can only skip, "missing" decided only by the same single `getUser` → `auth/user-not-found` as before, purge cap 25 unchanged; `timeoutSeconds: 540`, `secrets: [SANCTION_IDENTITY_HMAC_KEY]`, new isolated stage `sanctionIdentities`. No retention period and no deletion target changed.
- REGRESSION TESTS: `accountDeletionAvatarMediaPurgeScale.test.ts` (10), `accountDeletionRetentionPurge.test.ts` (8), `accountDeletionAvatarMediaPurge.test.ts`.
- INTEGRATION TESTS: `accountDeletionRetentionScale.emulator-test.ts` (8, Firestore + Auth): 150 not-due + 20 legal-hold teams in front of 60 due ones (old shape 0 purged in 3 runs, new shape 60 in one), 1,200 due teams, overlapping runs, nothing purged 1 ms before `purgeAfter` or on legal hold, 1,050 owners on the Auth emulator.
- PRODUCTION IMPACT: `purgeAccountDeletionRetention` (timeout 60 → 540 s, secret binding). Fails to deploy until the secret exists. The `messages` stage was not reviewed for the same pattern.
- FINAL STATUS: SOURCE_FIXED_DEPLOY_PENDING; deploy BLOCKED on the secret.

### RES-08 — blind-meeting ticks
See §4a (filled from the blind-meeting work).

### RES-09 — `meetingIcebreakerReconcileTick`
- ROOT CAUSE: one fixed window of 200 rows ordered by `nextPromptAt`; unparseable rows, rows whose `sessionId` differs from their path and opted-out rows still `isActive` never left it; one get and one transaction per row in sequence; 60 s.
- IMPLEMENTATION: `meetingIcebreaker/reconcile.ts` pages the same query to the end or a budget (2,000 rows / 200 s), 8 in flight, addresses rows by path, quarantines malformed rows in a re-checking transaction (`isActive:false`, `reconcileQuarantineReason`), normalises opted-out rows to the regular opted-out state, isolates failures; `reschedulePrompt` gains `onlyIfNextPromptAtOrBeforeMs` so overlapping runs do not stack tasks; `timeoutSeconds: 300`.
- REGRESSION TESTS: `meetingIcebreakerReconcile.test.ts` (3).
- INTEGRATION TESTS: `meetingIcebreakerReconcile.emulator-test.ts` (7): 210 stuck rows starve 5 valid ones under the old shape for 3 ticks; new shape quarantines 140, normalises 70, re-schedules 5; 450 valid rows; overlapping runs give exactly 120 tasks for 120 rows.
- PRODUCTION IMPACT: `meetingIcebreakerReconcileTick`. Production probe: 0 overdue active rows today.
- FINAL STATUS: SOURCE_FIXED_DEPLOY_PENDING.

### RES-10 — friend party after a member withdraws
See §4a.

### RES-11 — overdue report alerts without bound
- ROOT CAUSE: the alert id was keyed on the wall-clock hour, with no cadence.
- IMPLEMENTATION: `moderationOverdueBucket` (hourly `h00…h23` for the first 24 h after the deadline, then one per 24 h `d1, d2, …`; the instant deadline + 24 h belongs to `d1` alone); ids `<reportId>_overdue_h07` / `_d3`, create-only, missed buckets not back-filled. Transition: an alert the old code created inside a bucket counts as that bucket's alert. The sweep also covers account reports.
- REGRESSION TESTS: `communityModeration.test.ts` (boundaries, partition property, the 34 count, old-id windows).
- INTEGRATION TESTS: `communityModerationDeadlines.emulator-test.ts` (16): 1 h, 23 h, exactly 24 h, 25 h, 48 h, 72 h with repeats; overlapping runs across the boundary; closed mid-way; a 10-day run at 15-minute steps (981 sweeps → 34 + 2 documents).
- PRODUCTION IMPACT: `checkCommunityModerationDeadlines`; index of RES-03. After deploy and backfill, the 3 legacy reports each receive one daily alert until an operator closes them. No alert channel outside the console exists (NEW-11, deferred by the owner).
- FINAL STATUS: SOURCE_FIXED_DEPLOY_PENDING.

### RES-12 — operator uid on client-readable documents
- ROOT CAUSE: audit data written onto the subject documents — `moderationActionedBy` on public Bamboo posts / comments, and `moderationActionedBy` / `moderationRestoredBy` on `users/{uid}` (owner-readable).
- IMPLEMENTATION: hidden public documents receive exactly `isDeleted, moderationHidden, moderationActionedAt, updatedAt`; `users/{uid}` no longer receives the operator fields and a sanction or restore deletes leftovers; the operator is on the audit record of every transition and reaches the console through `getCommunityModerationReport.history`. `moderationReportId` is no longer written on public documents either (FND-MOD2-1: a report id is derivable by the reporter, so the field was an authorship oracle). Rules: `moderation_audit_logs`, `moderation_alerts`, `moderation_content_hide_jobs` closed explicitly.
- REGRESSION TESTS: `communityModeration.test.ts` "RES-12"; `rules_tests/firestore.moderationserveronly.test.mjs`.
- INTEGRATION TESTS: H7 in `communityModerationHardening.emulator-test.ts`; `scripts/moderation_operator_id_migration.emulator-test.mjs` (2); `bambooPrivacy.emulator-test.ts`.
- PRODUCTION IMPACT: `decideCommunityReport`, `restoreCommunityAccount`. Production dry run (counts only): public posts 0, public comments 0, users 1 (both fields). The `strip` migration is prepared, not executed (it modifies production data).
- FINAL STATUS: SOURCE_FIXED_DEPLOY_PENDING; migration REQUIRES_ADDITIONAL_APPROVAL.

### RES-13 — dotenv in the Functions source archives
- ROOT CAUSE: `firebase.json` `functions.ignore` did not exclude dotenv files, so the operator's `functions/.env.seolleyeon-final` (and two more) was zipped into every source archive in `gcf-v2-sources-810450765203-asia-northeast3`.
- IMPLEMENTATION: `ignore` now lists `.env` and `.env.*`. With the CLI's own directory walk: dotenv files packaged 3 → 0, files 1,263 → 1,260. The runtime never reads a file (values come from the service configuration); the guarded deploy still reads the file locally.
- REGRESSION TESTS: `tests/test_functions_upload_excludes_dotenv.py` (3).
- INTEGRATION TESTS: none possible without a deploy; the first guarded deploy's post-deploy env guard is the check.
- PRODUCTION IMPACT: existing archives still contain the file. Bucket IAM (read-only): legacy project owner / editor / viewer bindings only; two human owners; service accounts with project-wide storage roles (default compute [editor], `firebase-adminsdk-fbsvc` [storage.admin], `seolleyeon-recs-sa` [storage.objectAdmin], `firebase-app-hosting-compute` [storage.objectViewer]); uniform bucket-level access on; public access prevention "inherited". Proposed and not executed: set public access prevention to enforced; narrow the two project-wide grants that do not need this bucket; delete old archives after the next successful deploy.
- FINAL STATUS: SOURCE_FIXED_DEPLOY_PENDING; IAM narrowing and archive deletion REQUIRES_ADDITIONAL_APPROVAL.

### RES-14 — iOS backups of personal data
- ROOT CAUSE: `SharedPreferences` on iOS is the user-defaults plist, which is part of iCloud / Finder backups and cannot be excluded per key; it held the stamp location log (coordinates, counterpart's name), the student e-mail, the onboarding draft, the adult-verification result and the friend-invite token.
- IMPLEMENTATION: `lib/services/protected_local_store.dart` (iOS: MethodChannel `com.seolleyeon.app/protected_storage` → one file per key under `Application Support/SeolleyeonProtected`, directory marked excluded from backup; other platforms unchanged); one-time, idempotent migration that removes the old key; the stamp log has no fallback to user defaults. `ios/Runner/AppDelegate.swift` (+140 lines): creates the directory, sets `isExcludedFromBackup`, refuses to store if the exclusion fails, applies the flag defensively to `Application Support/firestore`. The Keychain (sign-in persistence) is untouched. Classification table of every key in `test/ios_backup_exclusion_contract_test.dart` — a new key must be classified for the test to pass.
- REGRESSION TESTS: `test/protected_local_store_test.dart` (22), `test/ios_backup_exclusion_contract_test.dart` (10), `test/android_backup_contract_test.dart` (6), `test/storage_app_user_id_test.dart` (6).
- INTEGRATION TESTS: none.
- PRODUCTION IMPACT: client release. **The Swift code was not compiled** (no macOS / Xcode here) and **no backup / restore was performed**. Backups already taken keep the old values.
- FINAL STATUS: PARTIALLY_FIXED — REQUIRES_EXTERNAL_VERIFICATION (Xcode build, device, backup / restore).

### RES-15 — iOS background Bluetooth
- ROOT CAUSE: no `bluetooth-peripheral` background mode; `SafetyStampPresence` did not know the promise time.
- IMPLEMENTATION: `Info.plist` gains `bluetooth-peripheral` (no `bluetooth-central`, no location mode; usage strings unchanged). `safety_stamp_background_window.dart`: window `[T − 10 min, T + 10 min]` on the promise instant (time-zone independent). iOS only: entering the background outside the window stops the radio; inside it keeps advertising and arms a timer for the window end; every lifecycle callback re-checks the clock; resume checks hold expiry → permission → Bluetooth state, never prompts. Android is deliberately unchanged (no foreground service). Advertised payload: promise-scoped UUID from `sha1(promiseId::userId)` and `SYN` + 7 hex characters — no user id, promise id or stable personal identifier.
- REGRESSION TESTS: `safety_stamp_background_window_test.dart` (28: −11 / −10 / 0 / +10 / +11 min, background inside / outside, suspended then resumed after the window, Bluetooth off, permission denied, two fake devices, clock and time-zone change), `safety_stamp_presence_lifecycle_test.dart` (15), `test/ios_background_bluetooth_contract_test.dart` (5).
- INTEGRATION TESTS: none (fakes only).
- PRODUCTION IMPACT: iOS release; App Store review will ask for the background-mode justification. OS limits, stated plainly: a suspended app runs no code, so the stop at the window end is best-effort (an app suspended inside the window may keep advertising until iOS ends it or the user returns); background advertising drops the local name and moves the UUID to the overflow area, so only an iOS device scanning for that UUID in the foreground finds it and an Android scanner may not. Background success is never a condition for attendance and changes no server decision.
- FINAL STATUS: PARTIALLY_FIXED — logic verified with fakes; REQUIRES_EXTERNAL_VERIFICATION (device).

### RES-16 — `account_setup_flow` swallowed a read failure
- ROOT CAUSE: `resolveCurrentState` turned a failed read of the users document into `emailVerificationPending`.
- IMPLEMENTATION: `AccountSetupRead` / `AccountSetupResolution` / `AccountSetupReadException` (`lib/models/account_setup_state.dart`); `AccountSetupFlow.resolve()` reports the failure; the four gate screens show a retry; the push-tap gate holds the pending open and retries after 3 s / 10 s / 30 s.
- REGRESSION TESTS: `test/account_setup_flow_read_failure_test.dart` (29), `test/push_setup_gate_read_failure_test.dart` (6).
- INTEGRATION TESTS: full Flutter suite (§5).
- PRODUCTION IMPACT: client release; three new failure messages (§10).
- FINAL STATUS: SOURCE_FIXED_DEPLOY_PENDING (client release).

### RES-17 — diagnostic build scripts passing ignored defines to a release build
- ROOT CAUSE: two scripts built `--release` with debug switches the release build ignores.
- IMPLEMENTATION: both removed; `scripts/build_android_app_check_debug_provider_profile.sh` builds `--profile --flavor production`, reads the debug token without echo and refuses `--release` / `--debug`.
- REGRESSION TESTS: `test/release_build_guards_contract_test.dart` ("no build script passes a debug switch to a release build").
- INTEGRATION TESTS: n/a (the profile APK was not built with a real token).
- PRODUCTION IMPACT: none.
- FINAL STATUS: FIXED_AND_VERIFIED.

### RES-18 — `chat_rooms` update rule near the expression limit
- ROOT CAUSE: one `allow update` per update kind; a denied update evaluated all of them.
- IMPLEMENTATION: a single `allow update: if isChatRoomParticipant() && chatRoomUpdateAllowed();`. Expression-limit warnings in the rules suite 47 → 1 (a deliberate probe); headroom for a 1:1 update 305 → 492 expressions.
- REGRESSION TESTS: `rules_tests/firestore.chatroomupdate.test.mjs` (9).
- INTEGRATION TESTS: full `rules_tests`, attack suite, `chatSendMessage` / group read suites (§5).
- PRODUCTION IMPACT: rules release.
- FINAL STATUS: SOURCE_FIXED_DEPLOY_PENDING.

### RES-19 — twelve App Check debug tokens
- ROOT CAUSE: tokens accumulated; the API reports no last-used time.
- IMPLEMENTATION: inventory by display name and creation date only (no token value read or recorded): Android production 5, Android staging 1, iOS staging 1, iOS production 3, Web 2. Ownership of several cannot be established from the names.
- REGRESSION / INTEGRATION TESTS: n/a.
- PRODUCTION IMPACT: none made. Revoking a token is irreversible for whoever uses it; nothing was revoked.
- FINAL STATUS: REQUIRES_ADDITIONAL_APPROVAL (the owner's keep-list).

### RES-20 — local Hosting headers on Windows; tracked reject file
- ROOT CAUSE: `firebase serve` on Windows matches header globs against backslash paths (tool behaviour); `lib/main.dart.rej` was a tracked leftover.
- IMPLEMENTATION: `lib/main.dart.rej` deleted. Headers are verified from `firebase.json` by the existing contract test and must be checked with `curl -I` after the Hosting deploy.
- FINAL STATUS: FIXED_AND_VERIFIED (file); header check on the deployed site pending the Hosting deploy.

### RES-21 — `participantInfo` after leave / replacement; roulette re-check
- Part 2 (roulette): the committing transaction re-reads the users with `tx.getAll` and applies `evaluateTeamPairAtCommit` (zone and shared-member checks). `seasonRouletteZone.emulator-test.ts` (22). SOURCE_FIXED_DEPLOY_PENDING.
- Part 1 (`participantInfo`): see §4a.

### RES-22 — eight onboarding screens with the `_isSavingOnExit` pattern
- ROOT CAUSE: the exit path saved without a bound and left the step even when the save failed.
- IMPLEMENTATION: §2 AUD-24; helper `lib/features/onboarding/widgets/onboarding_save_failure.dart`.
- REGRESSION TESTS: `test/onboarding_step_exit_contract_test.dart` (165), `test/onboarding_step_save_guard_test.dart` (12).
- PRODUCTION IMPACT: client release; new dialog strings (§10).
- FINAL STATUS: SOURCE_FIXED_DEPLOY_PENDING (client release).

### RES-23 — `StreamBuilder`s created in `build()`
- IMPLEMENTATION: §2 B-16.
- REGRESSION TESTS: `blind_meeting_stream_lifecycle_test.dart` (5), `event_stream_lifecycle_test.dart` (6), `test/stream_builder_hoist_contract_test.dart` (2).
- FINAL STATUS: SOURCE_FIXED_DEPLOY_PENDING (client release).

### RES-24 — moderation console hardening
- ROOT CAUSE: one report count across partitions and kinds; content hiding was four unbounded queries rewritten before the sanction transaction; restore lifted any account that was not banned or withdrawn.
- IMPLEMENTATION: counts per partition / queue / status (projected, capped at 200); `communityContentHideJob.ts` — the sanction transaction only creates `moderation_content_hide_jobs/hide_<sanctionId>`, each page (≤ 200) is one transaction advancing phase, cursor and counters together, driven inline (20 s), by a repeated decision and by the 15-minute schedule; restore requires moderation provenance (§1) and commits the account update with the `suspension_lifted` record; Auth re-enable and the registry lift are repeatable follow-up steps; operator-only `liftDeletedAccountSanction` for appeals of deleted accounts (the audit record holds no address).
- REGRESSION TESTS: `communityModeration.test.ts`.
- INTEGRATION TESTS: `communityModerationHardening.emulator-test.ts` (7): mixed partitions, 1,230 documents with an injected failure on page 6 and exact counters, three concurrent runners, nine refusal states, six rounds of five concurrent restores, registry lift, missing key → `unavailable`.
- PRODUCTION IMPACT: `decideCommunityReport`, `restoreCommunityAccount`, `listCommunityModerationReports`, `checkCommunityModerationDeadlines`; new callable `liftDeletedAccountSanction`; both restore callables bind the secret. Restore does not un-hide content (as before).
- FINAL STATUS: SOURCE_FIXED_DEPLOY_PENDING; deploy BLOCKED on the secret.

## 4a. Blind-meeting items (RES-08, RES-10, RES-21 part 1, apply-time zone gate)

### RES-08 — blind-meeting ticks
- ROOT CAUSE: 60 s timeout; unbounded status queries; the matcher scanned every open application; sequential per-meeting work; several steps had no per-meeting error isolation; `settleCancellation` called twice for an already-settled participant incremented the no-show statistics again (reproduced on the pre-fix build: `noShowCount` 2).
- IMPLEMENTATION: `blindMeeting/tickRuntime.ts` (`TickBudget`, `TickCheckpoints` in the server-only collection `blindMeetingTickState`, `runPagedStep`); `scheduled.ts` rewritten into windowed / paged steps with a budget and per-meeting isolation (`runBlindMeetingLifecycleTick`, `runBlindMeetingMatchingTick`); `runtime.ts` tick limits and `timeoutSeconds` 300 (lifecycle) / 540 (matching); `orchestrator.ts` — matching enumerates the calendar window per date with checkpoints instead of scanning every open application, `markStage` chunked, `finalizeExpiredScheduleVotes` paged, `settleCancellation` exactly-once (`claimSettlementStats` on the participant document), the five-person vote opened once, `applyChatLifecycle` writes nothing when nothing changes; `store.ts` — paged loaders, `recordNoShow` create-once; `automaticReplacement.ts` — paged searches, candidates by the staying members' dates through the existing index; `.limit` on the two legacy repair scans.
- REGRESSION TESTS: functions unit suite (§5).
- INTEGRATION TESTS: `blindMeeting/scheduledTicks.emulator-test.ts` (7). Pre-fix build: 7 tests, 1 pass, 6 fail. Existing suites re-run: replacement search, FSM and refunds, no-deposit happy path, account-deletion seat, gender balance (§5).
- PRODUCTION IMPACT: `blindMeetingLifecycleTick`, `blindMeetingMatchingTick` (timeouts 60 → 300 / 540 s), and every callable that shares `orchestrator.ts` / `store.ts`. No new index (the five the paged queries use are READY in production, read-only check). New server-only documents under `blindMeetingTickState`. Measured on the emulator only (lifecycle steady state 598 reads / 6 writes / 2.9 s; two concurrent matching runs over 240 applications and 8 dates → 40 meetings); not measured in production.
- FINAL STATUS: SOURCE_FIXED_DEPLOY_PENDING.

### RES-10 — friend party after a member withdraws
- ROOT CAUSE: a party roster only grows and is then frozen; there is no member-removal transition, and both the matcher and the replacement fill take a party only as its complete roster. A party that lost a member to account deletion could never be matched again until a remaining member cancelled it by hand.
- IMPLEMENTATION: `party.ts` — `cancelPartyInTransaction` is now the single body of the manual cancel and of the new `dissolveBlindMeetingPartyForWithdrawnMembers`; one `tx.getAll` for applications, memberships and users, every read before the first write. "Cannot hold" = not matched yet (`forming` / `locked` / `ready`) and a declared member's account is missing or deletion-locked. The remaining members get exactly the manual-cancel refund through the existing ledger (`readHeartRefundContexts` / `applyHeartRefund`, deterministic ledger id, so a retry or a concurrent manual cancel cannot refund twice); the withdrawn member gets none (the deletion contract). A `matched` party is untouched — the seat release and the replacement lifecycle (NEW-19) own that side — and if its meeting is later cancelled and the party handed back to `ready`, `orchestrator.cancelMeeting` runs the same check. `accountDeletionMeetingCleanup.ts` dissolves before it scrubs the member. No new refund amount or rule was introduced; no money moves outside the heart ledger.
- REGRESSION TESTS: `accountDeletionMeetingCleanup.test.ts`.
- INTEGRATION TESTS: `blindMeeting/partyDissolution.emulator-test.ts` (9).
- PRODUCTION IMPACT: account deletion path and `cancelBlindMeetingParty`. Remaining members receive no notification that their party was dissolved (there is no existing party-cancel notification kind; the copy is an owner decision).
- FINAL STATUS: SOURCE_FIXED_DEPLOY_PENDING.

### RES-21 part 1 — `participantInfo` after leave / replacement
- ROOT CAUSE: the room was updated with a merge of a map that merely lacked the departed member's key, which does not delete it.
- IMPLEMENTATION: `seatRelease.ts` and the replacement fill write `participantInfo: { [uid]: FieldValue.delete() }` under set-merge; the client renders a sender without an entry as "참여자".
- INTEGRATION TESTS: `blindMeeting/participantInfoRelease.emulator-test.ts` (6).
- PRODUCTION IMPACT: rooms written before the fix keep the leftover entry (a backfill is neither written nor run). `syncGroupChatMembership` (legacy cancel / no-show) still rewrites `participantIds` only. After a replacement the departed member's `publicProfiles/{uid}` stays under the meeting, and the deletion loader cannot find that meeting by `participantIds` (open finding).
- FINAL STATUS: SOURCE_FIXED_DEPLOY_PENDING; old rooms PARTIALLY_FIXED.

### Apply-time zone gate (AUD-26, FND-ZONE-4)
- IMPLEMENTATION: `store.ts` `blindMeetingZoneRefusal` in `startPaidBlindMeetingDna` and `createPaidBlindMeetingApplication` before any write or charge; party members' users documents are re-read in the transaction; a party whose members share no zone is refused as well.
- TESTS: `blindMeeting/zoneGate.test.ts` (5), `blindMeeting/zoneGate.emulator-test.ts` (5); `blindMeetingFsm.emulator-test.ts` fixtures now carry a zone.
- FINAL STATUS: SOURCE_FIXED_DEPLOY_PENDING.

## 5. Verification on the final tree

Local, 2026-12-02, Windows 11, JDK 21, Node 24, Flutter 3.47.2.

GitHub CI (added 2026-12-04; PR #160, head `58f3a4cf`, run of 2026-12-02):
12 of 13 jobs green. The red job is "Flutter analyze/test": format and analyze
clean, 1,705 tests passed, 11 failed — the same 11 golden comparisons as the
local run (3 `heart_cost`, 1 `profile_edit_mbti_selector`, 7 `requested_ui`).
Their analysis is in `09-safety-lifecycle-production-rollout.md`.

| Check | Result |
|---|---|
| `npx tsc --noEmit -p functions` | clean |
| Functions unit suite (`node --test "**/*.test.js"`) | 1,310 / 1,310 |
| Operator script unit tests | 26 / 26 |
| Every `security-emulators` step of `ci.yml`, each in its own emulator session | 38 steps, 540 / 540 tests, 0 failed steps |
| `rules_tests` (Firestore) | 413 / 413; 1 expression-limit warning (the deliberate probe) |
| `rules_tests` (Storage) | 8 / 8 |
| Rules attack suite (`test/firestore_rules`) | 209 / 209 |
| `build_p03_transition_rules.mjs --check` | in sync |
| `dart format --set-exit-if-changed lib test` | clean |
| `flutter analyze` | no issues |
| `flutter test` (whole suite) | 1,704 passed, 12 failed: the 11 known golden differences (heart cost 3, profile edit showcase 1, requested UI changes 7 — not regenerated) and 1 source-scan test caught by this run and fixed afterwards; the three test files around that fix re-run 40 / 40. The whole suite was not run a third time |
| `pytest tests recsys/tests` | 2,430 passed, 17 skipped |
| `flutter build web --release` | built |
| `flutter build apk --debug --flavor production` | built |

Every `*.emulator-test.ts` / `*.emulator-test.mjs` in the repository is named
in a CI step (checked by listing the files against `ci.yml`).

Two things this integration run caught that the per-area runs had not:

- `rules_tests/firestore.indexcontract.test.mjs` pinned "exactly one composite
  index on `reports`" and the old query text. RES-03 adds the `reportKind`
  index and selects the kind before the shared chain; the contract now pins
  both selectors, both readers and both index definitions.
- `test/privacy_log_redaction_test.dart` (a whole-`lib/` scan) refused a log
  line that interpolated the caught exception variable; the line now logs the
  read outcome's name through a local.

Not verified here: staging-flavor APK, a release AAB (upload key pending), any
iOS build (no macOS), real devices, Cloud Tasks / Secret Manager / TTL
behaviour in production, the admin console against the new callables, and
everything listed as REQUIRES_EXTERNAL_VERIFICATION in §4.

The blind-meeting work (§4a) was written by a delegated run that was cut off
before it reported; its code was reviewed and all of its suites were run
again here (steps 11–13, 26, 27, 35–38 above).

## 6. `notificationDispatchLog` retention — policy draft (not activated)

- Stored per push: `key`, `type`, `userIds`, `createdAt`, `expireAt` (+90 days). No title, body, payload or device token. Personal data is pseudonymous uids (recipients, and uids embedded in some keys).
- Readers: `sendPushOnce` (point lookup, existence only) and `listBlindMeetingNotificationDispatches` (newest 200).
- Why 90 days is enough for de-duplication: a record is needed only while the same key can be produced again — event redelivery (seconds to 24 h), task retries, tick re-runs during a meeting (hours to days), the same KST day for the chat digest.
- The one behaviour a TTL changes: `profile_like_<from>_<to>` has no time component, so that push could go out again after 90 days, and only if the in-app notification document was also removed.
- Production (2026-11-23): 3 records, 30–90 days old, none with `expireAt`; no TTL policy exists. A TTL would never delete those three.
- Open for the owner: the retention number itself; whether account deletion should also remove a deleted user's records (FND-SCHED2-3) instead of waiting for the TTL; the 3 legacy records.
- Command, NOT run: `gcloud firestore fields ttls update expireAt --collection-group=notificationDispatchLog --enable-ttl --project=seolleyeon-final --database="(default)"`.
- Tests that pin the stored shape: `notificationDispatchLogRetention.test.ts` (5), `notificationDispatchLogRetention.emulator-test.ts` (3).

## 7. Production changes made in this round

| Change | When | Check |
|---|---|---|
| Index `events(eventType, targetUserId, userId)` COLLECTION_GROUP | 2026-11-23 | READY; probe query answers |
| Index `reports(source, status, createdAt)` | 2026-11-23 | READY; probe query answers |

Nothing else. Live Firestore ruleset `19d95b64-8291-4102-bf6a-79417faabde3`
(2026-11-10); 103 functions, newest update 2026-11-11.

## 8. Deployment plan and what blocks it

Order: PR / CI → indexes → env and secrets → rules → functions (guarded,
batched) → hosting → smoke → client release validation.

Blocking inputs (none of them may be guessed or generated):

1. `KAKAO_APP_ID` — required plain key in the env manifest since PR #159; no authoritative value exists in the repository or in the live service configuration. `scripts/deploy_functions_guarded.sh` refuses every deploy without it (`ENV_KEY_MANIFEST_MISMATCH … missing: KAKAO_APP_ID`, dry run).
2. `SANCTION_IDENTITY_RETENTION_DAYS` — the owner has not decided the number.
3. Secret `SANCTION_IDENTITY_HMAC_KEY` — does not exist. Creating it adds a secret (it does not replace or revoke one) but binds the registry to that key from the first entry on; created only together with (2).

Prepared, not executed:

- Index `reports(reportKind, status, createdAt)` (RES-03 / RES-11) — additive; deploy before the moderation functions.
- Rules release (RES-05, RES-18, zone value rule, explicit moderation denies). Changes user access policy for sanctioned accounts (likes / asks refused) — REQUIRES_ADDITIONAL_APPROVAL under the task's safety boundary.
- Functions, in guarded batches with drift recomputation before each batch and the previous revision recorded for rollback. New: `getCommunityModerationReport`, `liftDeletedAccountSanction`. Removed from source: `sendUpcomingPromiseReminderPushes` (delete with `firebase functions:delete … --force`, then confirm the scheduler job is gone).
- RES-04: delete the three source-less functions (archives saved).
- Hosting: security headers from PR #159; verify with `curl -I`.
- Data: `scripts/moderation_operator_id_migration.mjs --task strip` (1 users document) and `--task report-kind` (3 reports).
- Python recommender image: rebuild so the always-ENFORCED zone policy runs in the batch job.

## 9. Open decisions and approvals

- Sanction-registry retention period, its privacy-policy wording and legal review; TTL / purge schedule follows from the number.
- FND-MOD2-3: a reported account that starts withdrawing before the decision cannot be sanctioned any more, so nothing is recorded.
- FND-ZONE-7: an outright cancel of a confirmed season promise on the day still releases the lock.
- Goodbye dead end while a replacement request is never answered.
- FND-C3-1: in group rooms the arrival check now passes when at least one other participant is nearby (it could not pass at all before, read from code); one argument removes it.
- RES-19 keep-list; RES-04 deletion; RES-13 bucket IAM; `notificationDispatchLog` TTL; the two prepared migrations.
- Golden baselines (11 images) — not regenerated.
- New user-visible strings (§10).

## 10. New user-visible strings

Onboarding exit dialog: "지금 나가면 이 화면에서 바꾼 내용이 저장되지 않아요.", "다시 시도", "계속 입력하기", "저장하지 않고 나가기". Account-read failure: three messages and a retry action on the four gate screens.

Arrival stamp while a replacement is pending: "새 일정이 확정되기 전까지는 이전에 확정된 일정이 유지돼요. 약속 장소에 도착했다면 만남 도장을 찍어주세요." / "… 만남 도장은 이전 약속 10분 전부터 약속 후 1시간까지 찍을 수 있어요." / "일정 변경이 아직 확정되지 않아, 이전에 확정된 일정으로 만남 도장을 기록해요." / "이전에 확정된 약속 시간 10분 전부터 만남 도장을 찍을 수 있어요." / "이전에 확정된 약속의 만남 도장을 찍을 수 있는 시간이 지났어요." / "지금은 도장을 찍을 수 없어요" — "유지되고 있는 이전 확정 일정이 없어요. 새 일정이 확정되면 다시 시도해주세요."

Moderation console: "운영 콘솔에서 처리하는 신고가 아니에요.", "탈퇴 처리 중인 계정에는 제재를 적용할 수 없어요.", "운영 제재로 정지된 계정이 아니에요.", "정지 상태가 아닌 계정이에요.", "다른 제재가 남아 있는 계정이에요.", "정지는 해제됐지만 로그인 복구 또는 재가입 제한 해제를 완료하지 못했어요. 같은 처리를 다시 시도해주세요.", "연세 메일 주소를 확인해주세요."

Zone refusal: `CAMPUS_LIFE_ZONE_REQUIRED_MESSAGE` (contains "생활권").

## 11. Findings outside the item list

| ID | Finding | State |
|---|---|---|
| FND-MOD2-1 | `moderationReportId` on public Bamboo documents was an authorship oracle | fixed here |
| FND-MOD2-2 | Hidden Bamboo documents stay client-readable and share commit timestamps per page | open — rules / client decision |
| FND-MOD2-4 | `reportAndBlockUser` writes no "new" alert for an account report; the first alert is the 20 h one | open |
| FND-MOD2-5 | Operator free-text reasons remain on owner-readable `users/{uid}` | open |
| FND-sanction-1/2 | Bamboo likes and other direct writes are not account-state gated in Rules | open |
| FND-sanction-3 | Mailbox binding keys are plain SHA-256 | open |
| FND-sanction-4/5, FND-ZONE-9 | Queries inside transactions in `claimStudentEmailBinding`, `completePrimaryStudentEmailAuth`, team-request accept (pre-existing) | open |
| FND-ZONE-10 | One open blind application whose applicant has no users document | open |
| FND-SCHED2-1 | The blind-meeting ops view filters the newest 200 dispatch records in memory | open |
| FND-SCHED2-2/3 | Dispatch-log keys embed Bamboo owner uids; account deletion leaves uids in the log | open — owner decision |
| FND-SCHED2-4 | `purgeEmptyEventTeams` queries by `status` only | open (possibly unreachable) |
| FND-C3-2 | Unhandled `TickerCanceled` when the stamp screen closes mid-animation | fixed here |
| FND-C3-3 | The BLE plugin creates its peripheral manager at launch, so the iOS Bluetooth prompt may appear on first run | open — device check |
| FND-C3-4 | `student_verification_token_<uid>` accessors are dead code | open |
