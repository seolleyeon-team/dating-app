# 11 — Release-readiness execution (2026-12-22 round)

Follow-up of `10-final-backend-convergence.md`. Persistent progress ledger of the round: what the
owner decided, what the evidence is, what changed, what was verified, what reached production,
what is left. States are only what was observed; "not run" is written as such.

The owner's task text and decision record are kept outside Git (work tree only); this file
paraphrases each decision in one line and never quotes the record.

State vocabulary of this ledger: `OK_ALREADY` (existing behaviour confirmed), `FIXED_VERIFIED`
(changed and verified), `DEPLOYED_NOT_EXERCISED` (deployed, real behaviour not exercised),
`OWNER_HOLD`, `POLICY_DECISION_NEEDED`, `EXTERNAL_CONDITION`, `EXPIRY_OBSERVATION_PENDING`,
`EVIDENCE_MISSING`, `FAILED`, `IN_PROGRESS`, `NOT_STARTED`. Implementation, integrated
verification, merge, production deploy and real-behaviour verification are separate columns.

## 0. Checkpoint log (newest last)

| Date (KST) | Event |
|---|---|
| 2026-12-22 | Baseline: work tree on `19f0318d` with the owner's WIP intact (label, build 35, icons, `.backend-deploy/`, dotenv backup); PR #163 open, 1 file, 13 / 13 checks green on its head, base unchanged. Production re-read: 117 functions (55 updated 2026-12-12 UTC, 55 on 2026-12-06, 7 older), Rules `86537756`, Storage Rules `bc7c8aa0`, 11 `recs-*` jobs, avatar workers in `asia-southeast1`, no `severity>=ERROR` entry on any Cloud Run revision since 2026-12-13. Tooling: no Android device attached, no Xcode on this machine (Windows), default JDK 17 (emulators use the JDK 21 wrapper), Node 24, Flutter 3.47.2. |
| 2026-12-22 | PR #163 merged (`c3f22e66`). Branch `release/readiness-execution-20261222` cut from it. Tally of ledger 10 §3.1 corrected here (§2). |
| 2026-12-22 | Wave 1 started (three agents with disjoint files: rights / inquiry / sign-up + Rules; blind meeting; season meeting, promise, stamp). Lead: read-only production inventory for the approved clean-ups (§6) and the deploy-recovery facts (§10). No production write yet. |
| 2026-12-22 | Owner answered the one open question of the inventory: the nine ambiguous accounts are kept; the fixed deletion list is 48, the protected list 20 (§6.1). |
| 2026-12-22 | Season / team meeting, schedule-change and stamp package reported finished by its agent (not yet re-verified by the lead on the integrated tree; nothing committed). Test-purchase package started. |
| 2026-12-22 | ~19:15 KST: network failure (DNS) stopped the three running agents and 62 of the read-only archive downloads. No production write was in flight; the emulator lock was free afterwards; work files and progress notes intact. |
| 2026-12-23 | ~01:30 KST: the three agents resumed from their progress notes (rights / inquiry / sign-up + Rules; blind meeting; test purchases). The archive check was rewritten as a resumable run. |
| 2026-12-23 | Wave 1 committed (`88843221`, 99 files) and verified on a separate checkout of exactly that commit: type check clean, unit 1428 / 1428, Rules 531 / 531, Storage Rules 8 / 8, attack suite 215 / 215, Python 2438 passed / 17 skipped; emulator sweep 80 steps: 75 passed, 2 failed because of the lead's own change (stamp fixtures without the verified mailbox the new gate requires — fixed in `fbd96695`, fixture only), 1 failed with a transaction error in the chat-unread suite (re-run pending; not yet classified). Usage limit stopped the three running agents (~04:50 KST); resumed 06:20 KST. |
| 2026-12-23 | Clean-up tools committed (`b720ed77`). **First production write of this round, 06:24 KST: the 2026-08-31 test meeting and its own dependants deleted (§6.2).** The five staging accounts that are the participants of the image-evaluation set were found on the deletion list and put on hold (§6.3). |

| 2026-12-23 | `b720ed77` verified on its own checkout: type check clean, unit 1450 / 1450; the three suites that failed in the wave-1 sweep pass (chat unread 35 / 35 → the earlier failure was a load flake, stamp 14 / 14, stamp proximity 9 / 9); clean-up tools 12 / 12. |
| 2026-12-23 | Wave 2 committed (`e67c4cae`): server-side friend exclusion with closed reads, zone gate on questions, paged suspension sweep, retention / log hygiene, residual records on account deletion (called from the deletion executor), 6 new CI steps (87 emulator steps). |
| 2026-12-23 | **Production writes 2–5 (06:39–06:50 KST):** 34 test accounts deleted, 14 held (§6.3, §6.4); 10 ownerless onboarding photographs deleted (§6.5); 24 unreferenced avatar files of the deleted accounts deleted (§6.4); TTL policy on the dispatch log requested (§6.6). |
| 2026-12-23 | GitHub run of `88843221` failed in two places. (1) Season schedule-lock suite, first test: the two season suites of one CI step built document ids from the millisecond clock plus a per-process counter and collided — fixed in `be807c78` (id namespaces only). (2) One Flutter test of the sanction monitor that already failed on the two commits before this round; it is in the client package's files (in progress). Full verification of `be807c78` started. |
| 2026-12-23 | Final verification of `879c6dc3` on its own checkout: all green (unit 1488 / 1488, Rules 534 / 534, attack 215 / 215, Python 2450 passed, emulator sweep 85 / 85; the mail-request contention step that had failed under load passed 24 / 24). PR #164 CI 26 / 26 (one re-run of the AAB job: dependency host answered 429). Merged: `security/integration` `f2685ccc`, tree identical to the verified commit. |
| 2026-12-23 | **Production rollout (02:42Z–04:02Z):** 61 functions in 25 guarded batches (11 new), every post check passed; Firestore Rules `1208d243`; pair-count scrub (2); 49 source archives with an env file deleted. Held: `submitInquiry`, `submitIssueReport`. Details §7, state §8. |

## 1. Holds and partial deferrals (they stay in this ledger until the owner closes them)

| ID | Held part | Reason | Resume condition | Needed input | Reach |
|---|---|---|---|---|---|
| OWNER-LEGAL-01 | final wording of notice, terms, guides, store texts | owner's manual review | owner confirms the wording | reviewed texts | public pages, store listing |
| OWNER-LEGAL-02 | legal judgement on retention, destruction, rights | legal review | review result | legal opinion | retention engine parameters |
| OWNER-LEGAL-04 | separate notice / renewed consent for existing users; consent history | legal review | decision on notice and consent | decision | terms gate, consent records |
| OWNER-LEGAL-05 | long-term sanction review procedure and owner | owner decision | named reviewer and schedule | procedure | permanent bans, indefinite suspensions |
| NEW-11 | alert owner and channel, connection, test alert, avatar monitoring policies | owner decides later | named owner and channel | e-mail or chat channel | Cloud Monitoring policies |
| RES-19 | keep / revoke App Check debug registrations | owner decides later | per-registration decision | owner, device, purpose, end date | App Check debug tokens |
| G9·G10 | beta rollout of the newest app, update check on beta devices, release | owner decides later | release decision | signed build, beta track | every client change of rounds 10 and 11 |
| OWNER-Q-11 (part) | automatic handling when a zone is missing | owner adds it later | after the sign-up check of this round | chosen behaviour | sign-up, matching eligibility |
| AUD-02 / AUD-04 (part) | no-show compensation and penalty: targets, amounts, formulas, periods, exceptions | owner decides later | policy text | amount table and exceptions | hearts ledger, sanctions |
| AUD-13 (part) | joint inquiry-handling page, screens, assignment policy | owner plans it later | page plan | plan and roles | operator tooling |
| OWNER-Q-09 (part) | final legal approval of 30 / 90 days | legal review | approval | approved periods | log bucket, dispatch log |

## 2. Correction of the earlier summary (ledger 10 §3.1)

Ledger 10 §3.1 has 84 rows and is right as written. The summary given in chat on 2026-12-13
("46 fixed") was wrong. Recount by the FIRST state of each row:

| First state | Rows | Note |
|---|---|---|
| `CONFIRMED_FIXED` | 38 | fixed in round 10; several carry a second state (client unreleased, owner item, blind pushes only, no dedicated test) |
| `DATA_CLEANUP_VERIFIED` | 1 | FND-MOD2-5: data clean-up only, no code fix of round 10 |
| `ALREADY_FIXED_AND_VERIFIED` | 24 |  |
| `ALREADY_FIXED` (source re-read, no dedicated test) | 1 | FND-C3-2 → T11 |
| `NOT_REPRODUCED_WITH_EVIDENCE` | 12 | 11 ids without any text (→ T14, to be re-labelled `EVIDENCE_MISSING` unless a text is found) + FND-sanction-3 (has evidence; kept apart) |
| `CONFIRMED_OPEN` | 5 | FND-HIDE-5, -6, -7, FND-MOD-9, FND-BLINDX-4 |
| `CONFIRMED_OPEN by design` | 1 | FND-STAMP-4 |
| `OWNER_REVIEW_PENDING` | 1 | FND-SAFE-10 |
| `REQUIRES_DEVICE_VERIFICATION` | 1 | FND-C3-3 |

Sum 84. Second states and limits stay in the state column of ledger 10.

## 3. Items of the decision record (48 rows)

Columns: decision (paraphrased) · scope now / excluded · package · implementation · integrated
verification · merge · production · real behaviour · residual / next.

| ID | Category | Owner input | Decision | Scope now / excluded | Package | Implementation | Verification | Merge | Production | Real behaviour | Residual / next |
|---|---|---|---|---|---|---|---|---|---|---|---|
| OWNER-Q-01 | ops decision | decided | Sessionless sanctioned account: purpose-bound one-use tickets for withdrawal, consent change, appeal result; general restriction stays | implement server + client; web / mail support stays | RIGHTS, CLIENT | server done (`88843221`): purpose-bound one-use tickets `rightsTicketAction` / `claimRightsTickets`; client in progress (CLIENT); ; client done (`f4379107`, review fixes `9bce0af1`): rights without a session (inquiry, withdrawal, appeal) on memory-only tickets; the device never decides a ticket is spent | committed tree: rights-access emulator suite 15 / 15 in the sweep; unit 1428 / 1428; ; lead: flutter analyze clean, flutter test 2141 / 2141 | merged `f2685ccc` (PR #164) | deployed 2026-12-23: `rightsTicketAction`, `claimRightsTickets` (new, key bound), `refreshMyAccountState` | 401 unauthenticated only; needs the new client on a device | client release; device check |
| OWNER-Q-02 | ops decision | decided | The 2026-08-31 meeting is a test application: delete its records | delete exactly that meeting and its own dependants; nobody re-queued, no notification, no heart, no refund; Play review meeting kept | LEAD-DATA, MEET | tool `scripts/blind_test_meeting_cleanup.mjs` (`88843221`) | emulator 16 / 16 on the committed tree | merged `f2685ccc` (PR #164) | applied 2026-12-23 06:24 KST: 31 documents deleted, re-run `nothing_to_do` (§6.2) | read-only count after the apply: only the store-review meeting is left; `users` 23 unchanged | none |
| OWNER-Q-03 | ops decision | decided | Recommendation must already respect the zone; a mutual choice without a shared zone opens no room; neutral message | audit every path, final-transaction re-check, wording without the other person's zones; existing rooms untouched | MATCH, CLIENT | server done (`e67c4cae`): every 1:1 path audited, one gap closed (`onAskCreated` had no zone check); final-transaction re-check already present (`88843221` stamp / match); ; client wording done (`f4379107`) | merged tree: full local run green (§8); agent: unit 1495 / 1496 (1 skip = wiring pin, now wired), zone pin 4 / 4, scale suite 0 violations at 100 / 1,000 / 10,000 | merged `f2685ccc` | deployed 2026-12-23 (`onAskCreated` and the feed functions) | not observed | FND-MATCH-3 |
| OWNER-Q-04 | ops decision | decided | Per-item optional-consent view / change in privacy settings; rights inquiry stays open under a sanction | implement; existing consent history not rewritten, terms version not bumped | RIGHTS, CLIENT | server done (`88843221`): `getMyConsentState`, `updateMyOptionalConsents`, `submitPrivacyRightsInquiry`; consent history not rewritten; client in progress; ; client done (`f4379107`): consent settings screen, privacy-rights inquiry | committed tree: emulator suites green in the sweep; ; lead: flutter test 2141 / 2141 | merged `f2685ccc` | deployed 2026-12-23: `getMyConsentState`, `updateMyOptionalConsents`, `submitPrivacyRightsInquiry` (new) | 401 unauthenticated only | client release; device check |
| OWNER-Q-05 | ops decision | decided | Old direct blocks are test data: no recovery | no back-fill, no bulk removal; new direct blocks shown, contact / unknown-origin never | RIGHTS (check), CLIENT | `OK_ALREADY` — no source change, one test added (`88843221`); no back-fill, no bulk removal | committed tree: suite green | merged `f2685ccc` (PR #164) | n/a (test only) | n/a | none (client list check done in `f4379107`) |
| OWNER-Q-06 | ops decision | decided | Friend exclusion on the server; the app never receives the friend's app uid | remove the client-readable dependency (ids, paths, fields, cache, responses) with Rules; exclusion kept | MATCH, CLIENT | server + Rules done (`e67c4cae`): exclusion applied by the server (3 triggers, callables prune before answering, paid-refresh replay filtered); targets closed to clients; pair counts neither stored nor returned; client in progress; ; client done (`f4379107`, `9bce0af1`): served feed, no `recommendationExclusions` read; a candidate excluded while the screen is open leaves it (unit of its own, 5 tests; the screen itself is not pumped in a test) | merged tree: full local run green (§8); agent: emulator 9 / 9, Rules 534 / 534, attack 215 / 215; ; lead: flutter test 2141 / 2141 | merged `f2685ccc` | deployed 2026-12-23: three exclusion triggers (new), feed callables, Rules `1208d243` (exclusion reads closed); pair-count scrub applied (2 → 0) | anonymous 403; the installed build's 1:1 feed fails closed until the new client ships | client release |
| OWNER-Q-07 | ops decision | decided | No verified mailbox → no completed sign-up; existing mail-less accounts are test accounts: delete, except developer accounts | harden the sign-up path; clean-up per §7 with protected sets | RIGHTS, LEAD-DATA | done (`88843221`): Rules + shared resolvers require the verified mailbox; four more callables gated by the lead (`participationGate.ts`); stamp fixtures `fbd96695` | committed tree: verified-mailbox suite 7 / 7; stamp suites 14 / 14 and proximity re-run on `b720ed77` | merged `f2685ccc` | functions deployed and Rules `1208d243` released 2026-12-23 (verified-mailbox gate); account clean-up applied 2026-12-23: 34 deleted, 14 held (§6.3, §6.4) | not verified (device sign-up → DEVICE-AUTH) | one kept account without a verified mailbox is refused normal activity — owner informed |
| OWNER-Q-08 | ops decision | decided | Keep the support path, control who files and how often; show "checking" until the server decides | implement (with AUD-13, T02, T05, T06) | RIGHTS, CLIENT | server done (`88843221`): server-decided restriction state, intake limits; client in progress; ; client done (`f4379107`): the server decides the account state, no device-clock decision | committed tree: support-intake / account-state suites green; ; GitHub CI Flutter job green on `f4379107` (Linux / UTC) — the test that had failed since 2026-12-20 passes | merged `f2685ccc` | deployed 2026-12-23 (`refreshMyAccountState`, moderation functions) | not observed with a restricted account | client release; device check |
| OWNER-Q-09 | ops decision | decided | Minimal uid allowed; operational logs 30 days, dispatch records 90 days as operating default; verify the automatic destruction | apply and verify; final period and legal review stay with the owner | RETAIN, LEAD-OPS | done in source (`e67c4cae`): `expireAt` = creation + 90 d (was present), back-fill tool for old records, push logs without recipient / notification id for community and blind-meeting types, no raw error text; log bucket already 30 d (§10) | merged tree: full local run green (§8); agent: back-fill emulator 6 / 6, log scans 9 + 3 | merged `f2685ccc` | TTL policy on the dispatch log ACTIVE since 2026-12-23 (§6.6); 3 existing records back-filled; retention functions deployed 2026-12-23 (§7) | `EXPIRY_OBSERVATION_PENDING` — automatic destruction not observed (policy ACTIVE + back-fill + 24–72 h) | observe the TTL deletion 2026-12-24 to 26; final legal approval of the periods stays with the owner |
| OWNER-Q-10 | ops decision | decided | Trace the raw phone number, plan the clean-up, count ownership gaps first | investigation + read-only aggregate + plan; no re-assignment, no bulk destruction | RETAIN | trace + plan delivered (work file `PHONE_NUMBER_PLAN.md`), `phoneLast4` neither written nor returned (`e67c4cae`), ownership tool read-only by default | merged tree: full local run green (§8); agent: 5 / 5, 4 / 4, emulator 4 / 4 | merged `f2685ccc` (PR #164) | read-only audit 2026-12-23: private records 7, expected owner documents 21, present 0, missing 21, owned by another account 0, stale 0, shared 0; keyless cross-check: 7 keyed ids, index entries 7 / 7 agree, 7 raw numbers and 7 last-four values still stored; nothing written | n/a | owner: apply the ownership back-fill (21 documents, 0 conflicts)? destroy the stored raw number / last-four values? |
| OWNER-Q-11 | ops decision | decided / part later | Zone-less accounts are test accounts: delete; check whether the zone is mandatory at sign-up | check + clean-up + unmatched exclusion + sweep limit test; automatic zone handling LATER | MATCH, LEAD-DATA | done in source (`e67c4cae`): sweep pages with a checkpoint (starvation reproduced on the old build); zone is NOT mandatory on the server at sign-up (reported, nothing assigned); automatic handling LATER (§1) | merged tree: full local run green (§8); agent: sweep emulator 9 / 9 | merged `f2685ccc` (PR #164) | functions deployed 2026-12-23 (§7); zone-less test accounts on the list deleted 2026-12-23 (§6.4) | not verified | deploy `checkCommunityModerationDeadlines`; backlog count tool (read-only) |
| OWNER-LEGAL-01 | privacy review | HOLD | — | excluded (final wording by the owner); technically wrong permission texts are corrected under T07 | — | `OWNER_HOLD` | — | — | — | — | see §1 |
| OWNER-LEGAL-02 | privacy review | HOLD | — | excluded (legal judgement) | — | `OWNER_HOLD` | — | — | — | — | see §1 |
| OWNER-LEGAL-03 | privacy review | decided | Per-category retention table: start event, expiry formula, exceptions, destruction check; serious-incident classification proposal | deliverable document; undecided figures kept apart from operating settings | RETAIN | deliverable in the repository: `12-retention-table.md` (one row per category: purpose, start event, expiry formula, exceptions, separate storage, who destroys, evidence; proposed serious-incident criteria; categories without expiry) | merged tree: full local run green (§8); agent: 6 / 6 | merged `f2685ccc` (PR #164) | n/a | n/a | six owner questions (Q-R1 … Q-R6, §4 of the table); the open periods are proposals, not settings |
| OWNER-LEGAL-04 | privacy review | HOLD | — | excluded (notice / renewed consent) | — | `OWNER_HOLD` | — | — | — | — | see §1 |
| OWNER-LEGAL-05 | privacy review | HOLD | — | excluded (long-term sanction review procedure); existing queue kept | — | `OWNER_HOLD` | — | — | — | — | see §1 |
| AUD-02 | meeting policy | decided / part later | After the chat room opens: no cancel, no leaving the room | implement the lock; no-show compensation LATER | MEET, CLIENT | server done (`88843221`): no cancel / leave / hide / delete after the room opens (blind, season, team); client in progress; ; client done (`f4379107`): no cancel / leave control after the room opens | committed tree: exit suites green (blind 6 / 6, season in the sweep) | merged `f2685ccc` | deployed 2026-12-23 (blind, season, team functions) | not observed | compensation LATER (§1) |
| AUD-03 | meeting policy | decided | Dissolve the friend party after end / cancel / no-show closure; eligibility before deduction | implement | MEET | done (`88843221`): party released at end / cancel / no-show closure; eligibility before the deduction | committed tree: party-release suite 7 / 7 (old build 4 / 7) | merged `f2685ccc` (PR #164) | deployed 2026-12-23 (§7) | not observed | deploy |
| AUD-04 | meeting policy | decided / part later | No-show = no stamp after the deadline or a no-show report; inputs of a procedure | record inputs, close overdue meetings, keep re-application possible; compensation and penalty LATER | MEET | done (`88843221`): no-show inputs after the attendance deadline (blind + season), overdue closure `closeOverdueSeasonMeetingAttendance`, re-application possible; no penalty / compensation written | committed tree: no-show suites green (blind 8 / 8) | merged `f2685ccc` (PR #164) | deployed 2026-12-23 (§7) | not observed | deploy; meetings older than 72 h (residual, MEET-A report); FND-RETAIN-5 season no-show reports have no closing path |
| AUD-10 | meeting policy | decided | Separate reporter protection from per-person sanction; refund by actual deduction minus refunds made | implement, verify, deploy | MEET, MONEY | done (`88843221`): a report restricts nobody collectively; refund = actual deduction minus refunds made | committed tree: refund suite 7 / 7 (old 3 / 7), reporter suite 3 / 3 (old 1 / 3) | merged `f2685ccc` (PR #164) | deployed 2026-12-23 (§7) | not observed | deploy |
| AUD-07 | meeting policy | decided | Either party proposes a schedule change; old schedule holds until accepted | implement | MEET, CLIENT | server done (`88843221`): `proposePromiseScheduleChange` / `respondPromiseScheduleChange`, old schedule holds until accepted; client in progress; ; client done (`f4379107`, `9bce0af1`): proposal card, account refusals are not shown as retryable | committed tree: schedule-change suite green | merged `f2685ccc` | deployed 2026-12-23: `proposePromiseScheduleChange`, `respondPromiseScheduleChange` (new) | 401 unauthenticated only | client release; device check |
| AUD-13 | meeting policy | decided / part later | A joint inquiry-handling page comes later | fix intake reliability and unread counts now; page and assignment policy LATER | RIGHTS | intake done (`88843221`): de-duplication by `clientRequestId`, own unread count; joint page LATER (§1) | committed tree: support-intake suite green | merged `f2685ccc` (PR #164) | the idempotent intake (`submitInquiry`, `submitIssueReport`) is HELD with T05; the operator-side functions are deployed | not verified | deploy together with the client (`clientRequestId` is required); operator account type = owner question |
| AUD-15 | meeting policy | decided | Test purchases only for server-designated developer / review accounts, on a separate test balance | implement, verify, deploy | MONEY | done (`88843221`): server designation list, separate test balance and ledgers, real ledger untouched; runtime refusal of `storekit_local` on a deployed revision | committed tree: settlement suite 36 / 36 (old build 8 / 34), designation tool green | merged `f2685ccc` (PR #164) | deployed 2026-12-23 (`grantPurchasedHearts` and the two store webhooks, §7); designation list empty (owner names accounts) | no purchase or refund was made | deploy; owner: designate the store-review account before the next submission |
| NEW-12 | ops approval | decided | Check the upload key and access; signed AAB update check on the existing internal test resource | check + allowed preparation; no key reset request beyond earlier approval | LEAD-OPS | local check done: keystore copies identical, properties complete, alias matches, files ignored by Git | keytool exit 0; fingerprint equals the one Play refused on 2026-08-31 | n/a | n/a | update install NOT verified | external: whether Play activated the upload-key reset is visible only in Play Console (owner) |
| NEW-11 | ops approval | HOLD | — | excluded (alert owner / channel); user push and reminder tests proceed | — | `OWNER_HOLD` | — | — | — | — | see §1 |
| RES-19 | ops approval | HOLD | — | excluded (debug registrations); normal App Check verification proceeds | — | `OWNER_HOLD` | — | — | — | — | see §1 |
| RES-13 | ops approval | decided | Confirm builds and rollback images first; reduce unneeded access; remove only archives not needed for recovery | investigate, then minimal change | LEAD-OPS | investigation done (§10): 248 archive versions read, 80 with an environment file before 2026-12-06 (8 live, 72 noncurrent), none after | reference check against the 117 functions: 7 live ones serve a function, 73 unreferenced | n/a | nothing deleted, no IAM change yet; ; 2026-12-23 after the deploys: 49 unreferenced archive generations with an env file deleted by exact generation, 0 failed, none left; 4 unchanged functions still built from such an archive | n/a | the 4 functions at their next deploy; project-level IAM membership not read (restricted in the session) |
| OPS-03 | ops approval | decided | Clean test accounts and their links after confirming test / review use | per §7 with protected sets | LEAD-DATA | tool `scripts/ops_cleanup_20261222/test_accounts.mjs` (`b720ed77`) | committed tree: unit 1450 / 1450 incl. 22 of the tools; emulator step in progress | merged `f2685ccc` (PR #164) | applied 2026-12-23 (§6.4): 34 accounts deleted, 14 held (list-protected), failed 0; 24 unreferenced avatar files of the deleted accounts removed; re-run `nothing_to_do` | read-only check after the apply: no account outside the list changed, the 14 held accounts present | owner: the 14 held calibration-participant accounts — keep or delete |
| NEW-23 | ops approval | decided | Confirm what is left and why; remove only the confirmed part | inventory, then generation-conditioned delete of confirmed objects | LEAD-DATA | tool `orphan_onboarding_photos.mjs` (`b720ed77`), generation precondition on every delete | emulator 12 / 12 on `b720ed77`; against the real service: all 10 deletes accepted with the recorded generation | merged `f2685ccc` (PR #164) | APPLIED 2026-12-23 06:41 KST: 10 deleted (7.2 MB), failed 0; re-run: nothing to do (§6.5) | verified by the re-run; soft-deleted copies expire 2026-12-30 | LEAD-5 documents of the same owners: observe the daily purge after 2026-12-24 04:30 KST |
| AUD-19 | ops approval | decided | Check tracking and history; move evidence to restricted storage; untrack | T10 (no history rewrite) | HYGIENE | review done 2026-12-23 (untracked work file of the lead; paths, kinds and counts only); scan allowlist narrowed to the two root scratch directories | lead re-checked the review's main results read-only | merged `f2685ccc` (allowlist change; CI secret scan green) | n/a | n/a | OWNER decision required before any tracking or history change — reported to the owner directly, details are not kept in this file |
| AUD-20 | ops approval | decided | Remove only confirmed generated files / duplicates | T09 | HYGIENE | done (`dc78566e`): 6,093 generated / cache / scratch index entries untracked, exact ignore rules; held: consent evidence, export CSV, a recorded backup, a fixture list a tool names; duplicates of fonts / design sources are a deletion decision, not done | count check 6,093; nothing reads the paths (source, tests, CI, firebase.json searched); CI of the commit pending; ; CI 26 / 26 on the merged head | merged `f2685ccc` | n/a | n/a | owner: the held groups and the duplicate design sources |
| AUD-21 | ops approval | decided | Remove only what is proven unused, with tests | T08 | HYGIENE | done (`11d03a1b`): four proven-unused season helpers and their two test blocks removed; no export removed | lead: full run of the merged tree green (unit 1488 / 1488, sweep 85 / 85) | merged `f2685ccc` | deployed 2026-12-23 with the season batch | n/a | reported, not removed: two callables nothing can reach (`refundSeasonMeetingDeposit`, `claimSeasonMeetingReplacementSeat`), test-only exports, FND-HYGIENE-1 |
| P1-9 | ops approval | decided | Compare quality and upload time on consented test material | measure if permitted material exists; otherwise recorded as not measured | LEAD-OPS | measured locally 2026-12-23 (synthetic images only, the real server normaliser + the picker's algorithm mirrored; no cloud call, no tracked file changed): work file `p19/FINAL_REPORT.md` | payload at 2048 vs none: 12 MP 2.0 MB → 0.68 MB, 24 MP 5.6x smaller, 49.9 MP from refused (40 MP limit) to accepted; orientation upright and metadata stripped in 333 / 333 outputs, all 8 EXIF orientations; 2048 is the lowest tested cap that keeps the 512 px face window at SSIM ≥ 0.99 for a face of 15 % of the width; 2560 / 3072 add 0.0025 / 0.0032 SSIM for 1.41x / 1.80x payload | n/a (no source change) | n/a | `EVIDENCE_MISSING` for real photographs, real devices, iOS, HEIC, avatar result quality and cost (paid generation — needs a cost approval) | recommendation: keep 2048 on the stored object. Reported, not fixed: on Android the picker's own downscale is nearest-neighbour (local approximation: clearly worse than the server's resampling at the same size — confirm on a device before changing where the downscale runs); frames above 40 MP are refused when a client does not downsize; PNG stays PNG on the client |
| PR #163 | dev / verify | to do | Fix the tally, re-check CI, merge | done 2026-12-22 (§2) | LEAD | `OK_ALREADY` (ledger rows right; summary corrected in §2) | 13 / 13 checks on `19f0318d` | `c3f22e66` | docs only | — | — |
| G9·G10 | dev / verify | HOLD | — | excluded (beta rollout, release) | — | `OWNER_HOLD` | — | — | — | — | see §1 |
| DEVICE-AUTH | dev / verify | to do | Real-device sign-up and recovery | needs device + dedicated mailbox | LEAD-OPS | `EXTERNAL_CONDITION` — no source change needed for the check itself; the server side of sign-up and recovery is deployed | emulator and unit suites of the auth path are green on the merged tree (§8); the mail round trip, deep link, adult verification, Kakao link and App Check on a real device were NOT run | n/a | n/a | not verified (no device, no dedicated mailbox in this session) | procedure: dedicated school mailbox → request mail → open link on the device → duplicate sign-up → adult verification → Kakao link → sign out / in; record message id and timestamps, no address in the record |
| G1·G11 | dev / verify | to do | Sanction and block across withdrawal on the new production version | controlled dedicated accounts | LEAD-OPS | `EXTERNAL_CONDITION` — server behaviour deployed earlier and unchanged in substance; the carry-over and sanction suites run in the sweep | emulator suites green on the merged tree; no run with controlled accounts in production | n/a | n/a | not verified | two dedicated accounts on the new client: block → withdraw → re-join → the block and the sanction are still applied; never on a member's account |
| G4·RES-15 | dev / verify | to do | Stamp and BLE device matrix | needs devices of both platforms | LEAD-OPS | `EXTERNAL_CONDITION` — stamp functions of this round deployed (§7) | stamp and proximity suites green (14 / 14, 9 / 9 and the sweep); radio behaviour, iOS background and permission prompts NOT run | n/a | deployed 2026-12-23 | not verified (needs two Android and two iOS devices) | matrix of the decision record: Android–Android, iOS–iOS, cross; same team only refused; one opposite member accepted; permission refusal and retry |
| SETTLEMENT | dev / verify | to do | Purchase → join → cancel → refund end to end | store test environment; no real charge or refund | MONEY, LEAD-OPS | `EXTERNAL_CONDITION` — test-purchase separation implemented and deployed (`grantPurchasedHearts`, two store webhooks) | unit and emulator suites of the purchase path green; no receipt of a store test environment was sent | merged `f2685ccc` | deployed 2026-12-23 | not verified; no real charge or refund was made (not approved) | owner names the test-purchase accounts (AUD-15), then: licence-tester purchase → replay → spend → refund notification → ledger comparison |
| iOS·RES-14 | dev / verify | to do | iOS build, backup exclusion, symbol upload | needs macOS / Xcode | LEAD-OPS | `EXTERNAL_CONDITION` — three iOS usage strings corrected (T07) | the contract test pins the strings; Swift compile, Archive, backup exclusion and symbol upload NOT run (no macOS in this session) | merged `f2685ccc` | n/a | not verified | on a Mac: signed Archive, install, backup / restore of the local data, app links, dSYM upload and one test crash |
| RECS·G8 | dev / verify | to do | Re-verify recommendation and matching with enough candidates | synthetic 100 / 1,000 / 10,000 offline; production audit separately | MATCH | synthetic scale suite (`e67c4cae`): real svd / knn / rrf / daily code on an in-memory store; operations accounts no longer get a feed (bug found at 100 users) | agent: 100 and 1,000 users × 3 zone mixes, 10,000 × 1: 0 hard-rule violations; CLIP source and the 3:3 pipeline NOT run | merged `f2685ccc` (PR #164) | job image not rebuilt | production audit not done | rebuild the recommender image (billable: report cost first); FND-MATCH-4 / -5 |
| BAMBOO | dev / verify | to do | Hide / restore as the user sees it | T01 + device check | RETAIN, CLIENT | `OK_ALREADY` for stored values — a bulk hide writes two flags and nothing that names the author; test added (`e67c4cae`) | agent: emulator 4 / 4 | merged `f2685ccc` (PR #164) | n/a (test only) | live client listener not verified | device check; owner: is simultaneous disappearance accepted? |
| PUSH·CHAT | dev / verify | to do | Real delivery and multi-device chat sync | needs devices | LEAD-OPS | `EXTERNAL_CONDITION` — chat and reminder functions of this round deployed (§7) | chat unread and reminder suites green; no push was delivered to a device | n/a | deployed 2026-12-23 | not verified; FND-HYGIENE-1 (recipient filter not connected) is open | two devices per platform: 1:1 and group unread counts, account switch, first report notice, a scheduled reminder |
| LEGACY-MEETING-CODE | dev / verify | to do | Remove the old acceptance clean-up code | T03 → data delete → T04 | MEET, LEAD-DATA | T03 done (`88843221`); data delete done (§6.2); T04 removal done (`11d03a1b`) | T03: FSM suite 77 / 77 (old 73 / 77) | merged `f2685ccc` (PR #164) | test meeting deleted 2026-12-23; the removal is deployed (§7, batches B1 / B2), both schedulers answered 200 | count after the delete: no legacy document | none |
| OPS-DATA | dev / verify | to do | Follow-up of the periodic destruction | 14 teams due date, recurrence checks | LEAD-DATA | read-only follow-up tool `followup_checks.mjs` (`b720ed77`) | emulator 1 / 1 (in the step) | merged `f2685ccc` (PR #164) | read-only check run 2026-12-23: event team set-ups 17 (14 marked for purge, none past due; 2 forming; 1 without status), groups 17 (13 closed, 4 draft) | n/a | expiry observation: first purge run 2027-01-13 04:30 KST |
| DEPLOY-RECOVERY | dev / verify | to do | Rollback targets and environment residue | with RES-13, T13 | LEAD-OPS | done as far as it can be read: §10 (the image registry keeps nothing, so the rollback of a function is a guarded redeploy of the previous commit; no earlier image of the real-photo service exists) and §7 (rollback facts of this rollout) | read-only checks of 2026-12-22 and the post-deploy read of 2026-12-23 | n/a | the unused beta setting is left on 37 unchanged functions (60 before); removed from every function deployed since | no rollback was rehearsed in production | the 37 at their next related deploy (T13) |
| TEST-HARDENING | dev / verify | to do | Dedicated regression tests and the Rules warning | T11, T12, T14 | MEET, CLIENT, HYGIENE | FND-BLINDX-2 test and Rules warning fixed (`88843221`); skip inventory pinned (`e67c4cae`); FND-C3-2 test = CLIENT; ids without text = HYGIENE | committed tree: transaction-read suite 4 / 4 (old 1 / 4) | merged `f2685ccc` (PR #164) | n/a | n/a | none open in this package (FND-AUTH-T9 is in §11) |
| RELEASE-CHECK | dev / verify | to do | Review accounts and the real build candidates | what can be checked without a store submission | LEAD-OPS | `EXTERNAL_CONDITION` — what can be checked without a submission is done: the production-flavour bundle compiles in CI, the local upload keystore is consistent (NEW-12), the store-review functions and the review meeting are untouched | CI: Android production bundle compile and debug APK green on the merged head; no signed candidate was installed | n/a | n/a | not verified (store accounts and the upload-key reset are outside the session) | owner designates the review account (role `review`) before the next submission; check the review flow, permission notices, the store privacy form and the deletion link on the submitted builds |

## 4. Technical tasks (14 rows)

| ID | Task | Package | Implementation | Verification | Merge | Production | Residual / next |
|---|---|---|---|---|---|---|---|
| T01 | Bamboo bulk hide and author inference | RETAIN, CLIENT | `OK_ALREADY`, test added (`e67c4cae`) | agent: emulator 4 / 4; merged tree: full local run green (§8) | merged `f2685ccc` (PR #164) | n/a | device check |
| T02 | No device-clock dependency | RIGHTS, CLIENT | server done (`88843221`); client done (`f4379107`) | committed tree: account-state suite green; ; flutter test 2141 / 2141; GitHub CI Flutter green on `f4379107` | merged `f2685ccc` | server deployed 2026-12-23; client not released | client release |
| T03 | Legacy meeting zone check | MEET | done (`88843221`) | FSM suite 77 / 77 (old build 73 / 77) | merged `f2685ccc` | superseded: the code was removed by T04 and the removal is deployed | superseded by T04 |
| T04 | Legacy removal after the meeting clean-up | MEET, LEAD-DATA | done (`11d03a1b`): the three legacy modules, the two tick steps and the residue task removed; the legacy pre-confirmation status is in no joinable set; legacy / unknown statuses fail closed (6 FSM tests, 1 replacement test, 4 source scans) | lead: full run of the merged tree green (FSM 52 / 52, replacement 13 / 13, residue script 13 / 13) | merged `f2685ccc` | deployed 2026-12-23: `blindMeetingAction`, `blindMeetingOps`, `blindMeetingLifecycleTick`, `blindMeetingMatchingTick`; both schedulers answered 200 on the new revisions | none |
| T05 | Inquiry de-duplication | RIGHTS, CLIENT | done (`88843221`); client done (`f4379107`): one request id per composed inquiry, drafts deleted on sign-out and withdrawal (`9bce0af1`) | committed tree: suite green | merged `f2685ccc` | HELD: `submitInquiry`, `submitIssueReport` are not deployed (the installed build sends no request id); `submitPrivacyRightsInquiry` deployed | deploy the two with the client release |
| T06 | Own-inquiry unread count | RIGHTS | done (`88843221`) | committed tree: suite green | merged `f2685ccc` | deployed 2026-12-23 | deploy |
| T07 | Permission texts vs behaviour | CLIENT | done (`f4379107`, `9bce0af1`): three iOS usage strings match the behaviour; the contacts string no longer claims irreversibility or encryption | contract test pins the exact strings; flutter test 2141 / 2141 | merged `f2685ccc` | ships with the next iOS build | owner: two unused iOS declarations — remove?; wording is a draft |
| T08 | AUD-21 unused code | HYGIENE | done (`11d03a1b`) — see AUD-21 | see AUD-21 | merged `f2685ccc` | n/a | none |
| T09 | AUD-20 temporary / duplicate files | HYGIENE | done (`dc78566e`) — see AUD-20 | see AUD-20 | merged `f2685ccc` | n/a | none |
| T10 | AUD-19 personal data in Git history (review only) | HYGIENE | review done — see AUD-19 | see AUD-19 | merged `f2685ccc` | n/a | OWNER decision — see AUD-19 |
| T11 | Dedicated regression tests (FND-C3-2, FND-BLINDX-2, Rules warning) | CLIENT, MEET, RIGHTS | FND-BLINDX-2 test + Rules warning done (`88843221`); FND-C3-2 = CLIENT; ; FND-C3-2 test done (`f4379107`) | 4 / 4; Rules suite without the warning; ; flutter test 2141 / 2141 | merged `f2685ccc` | n/a | none |
| T12 | 17 skipped Python tests | MATCH | classified one by one (`e67c4cae`): 16 run on CI Linux (platform condition), 1 depends on a removed file and has a running equivalent; inventory test pins every skip | agent: 3 / 3; CI run of `a0589207`: 2249 passed, 2 skipped | merged `f2685ccc` | n/a | none |
| T13 | Environment check of new / changed functions | LEAD-OPS | verified at the deploy of 2026-12-23 (§7): key set of every deployed function equals the manifest, secrets equal the declared ones, the two HMAC keys are separate secrets bound to separate function sets, `KAKAO_APP_ID` and `IAP_VERIFICATION_MODE` have the approved values in the dotenv (compared, not printed); no key was regenerated | post-deploy read of all 128 functions | n/a | `AVATAR_UPLOAD_ALLOWED_UIDS` left on 37 unchanged functions, `KAKAO_APP_ID` missing on 4, `IAP_VERIFICATION_MODE` on 3 — at their next deploy | FND-MONEY-1 (no guard pin for the verification mode) stays open |
| T14 | 11 audit ids without a description | HYGIENE | searched: none of the 11 ids has text in the repository, the ledgers or the backlog; the one-line statements exist only as paraphrases of a local session record of 2026-12-06 (work file `hygiene/FINAL_REPORT.md` §3) — copied to §12 with their current-source state | current-source state read by the agent; not re-run | merged `f2685ccc` | n/a | `EVIDENCE_MISSING` for the original wording; §12 is the working description |

One change may close several rows; the rows then point to the same evidence. 48 + 14 rows are
not 62 independent defects.

## 5. Work packages

| Package | Owner | Scope |
|---|---|---|
| RIGHTS | agent, Rules owner of wave 1 | sessionless rights tickets, consent, account-state authority, inquiry intake, verified-mail sign-up, T02 server, T05, T06, Rules warning of T11 |
| MEET | agent | room-open lock, no-show inputs, overdue closure, party dissolution, schedule-change proposal, stamp invariants, reporter protection vs sanction, legacy zone check and removal, FND-BLINDX-2 test |
| MONEY | agent | test-purchase separation, refund by actual deduction, settlement matrix |
| MATCH | agent | zone audit of every path, server-side friend exclusion, sign-up zone check, suspension sweep paging, synthetic recommendation scale tests, Python skips |
| RETAIN | agent | log / dispatch retention, retention table, phone number trace and ownership aggregate, Bamboo hide metadata |
| CLIENT | agent (only Flutter writer) | every client change, permission texts, FND-C3-2 test |
| HYGIENE | agent | unused code, generated files, Git history review, ids without text |
| LEAD | lead | ledger, integration, CI, PRs, guarded deploys, production data clean-ups, IAM / recovery, signing, device checks, final verification |

## 6. Production data clean-up (inventory → dry run → apply → re-run)

<!-- inventory-20261222 -->
### 6.1 Inventory (read-only, 2026-12-22; counts only — identifiers stay in a local work file)

Accounts: 61 Auth records, 23 `users` documents, 73 distinct ids; 8 confirmed mailbox bindings (8 holders).

| Class | n | Evidence | Treatment |
|---|---|---|---|
| Store-review partition (1 reviewer + 8 fixtures) | 9 | `dataPartition` / `accountType` of the review contract | protected |
| Verified mailbox + zone | 7 | binding + zones on the document; one of them is the long-standing `fake_user_1` (mailbox on the staging test domain, 7 rooms) | kept; `fake_user_1` is listed for the owner (not covered by the "no mailbox / no zone" rule) |
| Verified mailbox, NO zone | 1 | created 2026-10, signed in within 90 days, onboarding not finished, 1 device token | kept (owner decision 2026-12-22) |
| NO mailbox, NO zone, with Auth | 1 | older custom-auth id, adult-verified, refreshed within 90 days, 2 friendships | kept (owner decision 2026-12-22) |
| NO mailbox, NO zone, document only (no Auth) | 5 | fixture-style ids, 7 fields; own residue: private media 5, public profile 5, avatar jobs 5, candidates 8 | test fixtures → delete |
| Auth only, staging test domain | 29 | the domain documented in `docs/staging-bootstrap/seolleyeon-final-auth-test-users.md`; last sign-in > 90 days or never; residue: private media 23, avatar jobs 27, candidates 160, embeddings 6, retention states 6; no room | test accounts → delete |
| Auth only, school domain, staging / canary / test local part | 14 | created 2026-05; residue: private media 11, avatar jobs 21, candidates 68; 2 rooms that only contain two of these accounts, no message | canary accounts → delete with their own rooms |
| Auth only, school domain, ordinary-looking local part | 4 | created 2026-08-31, last sign-in > 90 days, no data anywhere (3 Auth-only school accounts share a mailbox with a live account) | kept (owner decision 2026-12-22) |
| Auth only, no e-mail | 3 | one carries the `operations` claim (protected); the other two have old residue (rooms 6, friendships 3, interactions 8, a blind application, avatar jobs 7) | protected 1; 2 kept (owner decision 2026-12-22) |

<!-- edit-20261223a -->
Owner decision of 2026-12-22: the nine accounts that could not be classified from data alone (1 + 1 + 4 + 2, and
`fake_user_1`) are KEPT. Fixed one-time deletion list: **48** = 29 staging-domain Auth records + 14 school-domain canary
Auth records + 5 fixture documents, with their own dependents only. Protected list: **20** = 9 store-review, 2 with an
operator claim, 9 kept by the owner; the 5 remaining verified accounts with a zone are untouched as well. Keeping an
account is not a test-purchase designation: the AUD-15 designation list stays empty until the owner names accounts.

Blind meetings: exactly 2 — the 2026-08-31 test meeting (`awaitingAcceptance`, 6 seats: accepted ×4, cancelled, invited;
2 seats without a `users` document; subcollections matchingResult / participants / publicProfiles) and the store-review
meeting (6 review-partition seats; kept). `blindMeetingApplications`: 7 (2 of ids without a `users` document).

Emptied teams: 14 `purge_pending`, all emptied 2026-12-12T21:29Z, `purgeAfter` 2027-01-11T21:29Z; 2 forming, 1 without
status; `meetingGroups` 17 (13 closed, 4 draft). First date the purge can be observed: 2027-01-12 (KST).

NEW-23: still 10 objects of 3 owners (2026-09-02 ×4, 2026-09-15 ×6; 7.2 MB), no object hold, none of the owners exists in
Auth or `users`, none appears in the consent / QA evidence maps. Owner 3 (6 objects) has completed `account_deletion`
media clean-up requests of 2026-09-15 → residue of a deleted account (the P1-5 gap). Owners 1 and 2 (2 + 2 objects):
no account, one terminal-failed avatar job with a redacted source reference. → deletion targets confirmed (10), with
generation preconditions. New observation: the same three owners still have avatar job / candidate / clean-up-request
documents (4 / 4 / 3, one request `pending` since 2026-09-15), one retention state, one private-media document and one
device-token document — recorded as LEAD-5 (not part of NEW-23; goes through the deletion pipeline, not by hand).

<!-- edit-20261223b -->
### 6.2 Test meeting of 2026-08-31 (OWNER-Q-02) — applied 2026-12-23 06:24 KST (2026-12-22T21:24Z)

Tool `scripts/blind_test_meeting_cleanup.mjs` at `b720ed77`; its emulator suite 16 / 16 in the sweep of the wave-1 commit.

| Step | Observed |
|---|---|
| Dry run | `would_delete`, no refusal; 31 documents: meeting 1, matching result 1, participants 6, public profiles 5, applications tied to it 5, ops review 1, members' notifications naming it 12. Kept: users 4, questionnaires 4, the store-review meeting |
| Apply (`--expect-meetings 1`) | `deleted`, the same 31, exit 0 |
| Dry run again | `nothing_to_do` (meeting not found) |
| Read-only count afterwards | `blindMeetings` 1 (store review, `chat_open`); documents with a legacy-repair flag 0; applications 2 (was 7: 1 cancelled without a `users` document, 1 of the review fixture); deposits, replacement offers, ops reviews, slot locks, safety flags, parties 0; questionnaires 4; `users` 23 (unchanged) |

Nobody was re-queued or notified; no heart moved; no refund; no backup copy. The precondition of T04 (no production
document in a legacy status) holds as of this count.

### 6.3 Hold inside the account list: participants of the image-evaluation set

A local cross-check (identifiers never printed) shows that 5 of the 48 targets — the five `staging-*` Auth records of
the staging test domain — are the participants of the image-evaluation set of 2026-08 whose 28 images the owner
approved for evaluation use on 2026-09-11 with the instruction not to delete them. Removing these accounts through the
deletion pipeline would empty their private-media documents (where the consent flags of that set are recorded) and
delete their source photographs in the production bucket; the local evaluation copies would stay, without the
server-side consent record. That is a new decision: the five are skipped (listed as protected in the local work file,
the listed count stays 48) until the owner answers. The other 43 proceed.

<!-- edit-20261223c -->
Second cross-check, same method: 9 more of the 48 targets (staging-domain Auth records) are named in the consent map
of the small calibration set kept in the main checkout. Same reasoning, same treatment: held. **Held in total: 14**
(5 + 9); the listed count stays 48, the protected list of the work file is 34 (20 + 14). The remaining 34 proceeded.
None of the three administrator collections names a target (all three are empty).

### 6.4 Test accounts (OWNER-Q-07, OWNER-Q-11) — applied 2026-12-23 06:39–06:45 KST (2026-12-22T21:39Z–21:45Z)

Tool `scripts/ops_cleanup_20261222/test_accounts.mjs` at `b720ed77` (suite 12 / 12 on that commit); every target goes
through the account-deletion pipeline with the request id of the daily purge.

| Step | Observed |
|---|---|
| Dry run (inventory instant 2026-12-22 16:40 KST) | listed 48; would delete 34; skipped 14 (`LIST_PROTECTED`); failed 0. Planned: Auth 34 (29 records + 5 fixtures without one), Storage operations 250, candidates cleaned 188, avatar jobs cancelled 6, 1 room of two targets, 9,436 documents of the targets' own recommendation lists |
| Apply (`--expect 48`) | deleted 34, skipped 14, failed 0, exit 0 |
| Dry run again | `nothing_to_do`: already complete 34, skipped 14 |
| Files no document referenced | 24 objects left under the deleted accounts' own prefixes: all approved-avatar images of 2026-05, 20 owners, 29.1 MB. They belong to the deleted accounts → removed with the tool's sweep option: dry run 24, apply 24 deleted with generation preconditions, failed 0; dry run again 0 |
| Invariance (read-only) | Auth 61 → 32 (= 61 − 29); `users` 23 → 18 (= 23 − 5 fixtures). Of the 39 inventory ids that were not targets or were held: Auth lost 0, document lost 0. The 14 held accounts all exist. No id outside the inventory appeared. `blindMeetings` 1, applications 2, questionnaires 4 unchanged |

Left on purpose (what every withdrawal leaves): emptied private-media and candidate documents, `avatarJobs` with their
cost ledger (89 documents in the collection), clean-up request and audit record per account. No backup copy was made.

### 6.5 Ownerless onboarding photographs (NEW-23) — applied 2026-12-23 06:41 KST (2026-12-22T21:41Z)

| Step | Observed |
|---|---|
| Dry run | would delete 10 (3 owners, 7,180,154 bytes), skipped 0 |
| Apply (`--expect 10`) | deleted 10, 7,180,154 bytes, failed 0, exit 0. First deletes with an object-generation precondition against the real service (the emulator does not enforce it): all 10 accepted with the generation recorded in the inventory |
| Dry run again | `nothing_to_do`, already gone 10 |

The bucket keeps deleted objects restorable for 7 days (soft delete); after 2026-12-30 they are gone. The documents
of the same three owners (LEAD-5) were not touched; they go through the deletion pipeline, not by hand.

### 6.6 Dispatch-log expiry (OWNER-Q-09, AUD-25) — TTL policy requested 2026-12-23 06:43 KST (2026-12-22T21:43Z)

Before: no TTL policy on any collection group of the project. Requested: TTL on `notificationDispatchLog.expireAt`
(state `CREATING` right after the request). The three facts stay separate: (1) the field is written by the current
code — true; (2) a policy is active — requested, to be re-read until `ACTIVE`; (3) deletion observed — not yet;
records written before the field existed need the back-fill tool (dry run → apply with the printed count), then an
observation 24–72 hours later.

## 7. Deploy log

<!-- edit-20261223e -->
Source: `security/integration` `f2685ccc` (merge of PR #164; tree identical to `879c6dc3`). 2026-12-23, UTC times.

**Before.** 117 functions ACTIVE, none changed since 2026-12-13. Symbol-level comparison of every live function with the
merged source: SAME 65, DRIFT 52, new 11, to delete 0; lock file and dependencies same 117 / 117. Dotenv: 31 keys =
manifest; `IAP_VERIFICATION_MODE` equals `production` and `KAKAO_APP_ID` equals the approved value (compared, not
printed); no secret-named key. Pre-deploy revisions of all services saved (work directory `deploy3`). Every batch was
dry-run first (25 / 25 pass), then deployed with `scripts/deploy_functions_guarded.sh` for the named functions only.

| Batch | Start | Functions (revision before→after; unauthenticated probe) | Post check |
|---|---|---|---|
| N1-rights-tickets | 02:42Z | `rightsTicketAction` new→00001-mel (401); `claimRightsTickets` new→00001-siv (401) | PASS |
| N2-consent-rights | 02:45Z | `getMyConsentState` new→00001-koj (401); `updateMyOptionalConsents` new→00001-fec (401); `submitPrivacyRightsInquiry` new→00001-ped (401) | PASS |
| N3-schedule-change | 02:48Z | `proposePromiseScheduleChange` new→00001-met (401); `respondPromiseScheduleChange` new→00001-rin (401) | PASS |
| N4-season-attendance | 02:51Z | `closeOverdueSeasonMeetingAttendance` new→00001-faw | PASS |
| N5-onDailyRecWritten | 02:53Z | `onDailyRecWritten` new→00001-rux | PASS |
| N6-onModelRecSourceWritten | 02:56Z | `onModelRecSourceWritten` new→00001-poh | PASS |
| N7-onRecommendationExclusionEdgeWritten | 02:59Z | `onRecommendationExclusionEdgeWritten` new→00001-luc | PASS |
| A1-account | 03:02Z | `refreshMyAccountState` 00001-foy→00002-tir (401); `recordTermsAcceptance` 00003-zax→00004-piz (401); `completePrimaryStudentEmailAuth` 00004-bem→00005-lur (401); `verifyAdultIdentityAfterLogin` 00005-piy→00006-hud (401) | PASS |
| M1-moderation-console | 03:05Z | `decideCommunityReport` 00004-xob→00005-ceg (401); `decideCommunityReporterSanction` 00002-buv→00003-soj (401); `setCommunityReportReviewing` 00003-vum→00004-vox (401); `getCommunityModerationAccess` 00004-qoc→00005-vob (401); `getCommunityModerationReport` 00002-ban→00003-qet (401) | PASS |
| M2-moderation-lifecycle | 03:08Z | `listCommunityModerationReports` 00003-cuq→00004-nuw (401); `restoreCommunityAccount` 00003-rub→00004-yow (401); `liftDeletedAccountSanction` 00002-val→00003-qez (401); `checkCommunityModerationDeadlines` 00003-soc→00004-cez | PASS |
| R1-retention | 03:11Z | `cleanupAvatarMedia` 00017-rew→00018-vup (401); `purgeAccountDeletionRetention` 00008-yus→00009-geh | PASS |
| S1-support-ops | 03:13Z | `listSupportUsers` 00002-laz→00003-lak (401); `openSupportChat` 00002-ril→00003-hew (401) | PASS |
| K1-match-feed | 03:16Z | `purchaseRecommendationRefresh` 00002-zox→00003-wir (401); `unlockDirectChat` 00008-dut→00009-juj (401); `onAskCreated` 00009-sig→00010-lal; `onInteractionCreated` 00011-fun→00012-run; `onMatchUpdated` 00006-roy→00007-yex | PASS |
| K2-kakao | 03:19Z | `createKakaoFriendPairsOnce` 00002-rof→00003-waj (401); `setKakaoFriendAvoidanceEnabled` 00002-lod→00003-son (401); `syncKakaoTalkFriendBlocks` 00004-pun→00005-zix (401) | PASS |
| C1-bamboo-digest | 03:22Z | `onBambooCommentCreated` 00010-ner→00011-juz; `onBambooPostLikeCreated` 00009-yem→00010-feh; `sendDailyUnreadChatDigests` 00010-peq→00011-kez | PASS |
| C2-onChatMessageCreated | 03:25Z | `onChatMessageCreated` 00011-son→00012-ham | PASS |
| T1-stamp | 03:27Z | `prepareSafetyStampProximity` 00001-fiw→00002-man (401); `submitSafetyStamp` 00003-miy→00004-faf (401); `submitSafetyStampFollowUp` 00004-xaj→00005-zep (401); `autoCompleteExpiredGoodbyeSafetyStamps` 00009-den→00010-rok | PASS |
| T2-icebreaker-reminder | 03:30Z | `meetingIcebreakerAction` 00002-qaq→00003-him (403); `dispatchMeetingIcebreakerPrompt` 00004-yih→00005-rab; `dispatchPromiseReminder` 00009-bir→00010-git | PASS |
| E1-season-team | 03:33Z | `cancelSeasonMeeting` 00004-yol→00005-sof (401); `reportSeasonMeetingNoShow` 00004-hot→00005-jak (401); `spinSeasonMeetingRoulette` 00010-hog→00011-wir (401); `createEventTeamInvite` 00011-dos→00012-mev (401); `createTeamMeetingRequest` 00010-tiy→00011-kog (401); `respondTeamMeetingRequest` 00010-tej→00011-paj (401) | PASS |
| E2-onSeasonMeetingPromiseWritten | 03:36Z | `onSeasonMeetingPromiseWritten` 00002-hux→00003-gif | PASS |
| P1-grantPurchasedHearts | 03:39Z | `grantPurchasedHearts` 00010-gur→00011-rip (401) | PASS |
| P2-appStoreServerNotifications | 03:41Z | `appStoreServerNotifications` 00001-zuy→00002-hey | PASS |
| P3-googlePlayRefundRtdn | 03:44Z | `googlePlayRefundRtdn` 00002-paj→00003-dis | PASS |
| B1-blind-callables | 03:46Z | `blindMeetingAction` 00021-fiw→00022-cus (401); `blindMeetingOps` 00005-mav→00006-bef (401) | PASS |
| B2-blind-schedulers | 03:49Z | `blindMeetingLifecycleTick` 00007-cip→00008-wuw; `blindMeetingMatchingTick` 00007-zus→00008-jay | PASS |

Post check per batch: latest revision Ready and serving 100 %, revision differs from the saved one, declared secrets
bound; callables refuse an empty unauthenticated request (401) — a refusal, not a proof of the behaviour.

**Held on purpose (2).** `submitInquiry`, `submitIssueReport`: the new server refuses a request without
`clientRequestId` and the installed build sends none, so the old app's inquiry / issue form would be blocked. They go
out with the client release. Lead decision, reported to the owner.

**Payment webhooks.** `appStoreServerNotifications` and `googlePlayRefundRtdn` (last deployed 2026-09-08 with a partial
key set) were deployed with the test-purchase separation; each received the 27 missing plain keys of the manifest
(none secret-named) and now has the canonical key set. No purchase and no refund was made to test them.

**After (functions).** 128 ACTIVE = 128 endpoints of the source (missing 0, extra 0); 61 updated on 2026-12-23 = the 61
planned; plain keys of all 61 = manifest; bound secrets = declared; service account unchanged. The sanction-identity
key is bound to 10 functions (the earlier 8 + `rightsTicketAction`, `claimRightsTickets`), the phone-hash key to the same
2 as before. `AVATAR_UPLOAD_ALLOWED_UIDS` is left on 37 unchanged functions (60 before); `KAKAO_APP_ID` on 124 / 128,
`IAP_VERIFICATION_MODE` on 125 / 128. Error log from 02:40Z to the end: 14 entries, all the post-check probes. The
scheduler functions ran on their new revisions with 200 (`blindMeetingLifecycleTick`, `blindMeetingMatchingTick`,
`closeOverdueSeasonMeetingAttendance`, `autoCompleteExpiredGoodbyeSafetyStamps`).

**Firestore Rules.** Before: ruleset `86537756` (2026-12-12), equal to the previous merged source (copy kept for
rollback). Dry run compiled. Released 2026-12-23T03:53:19Z: ruleset `1208d243`; the live source equals `firestore.rules`
of the merged tree. Anonymous reads of the rights-ticket and recommendation-exclusion paths answer 403. Effect on the
installed build: its 1:1 feed reads the exclusion documents and now fails closed until the new client ships (§3.2 of
the instruction orders the read closed together with the server change; old-build compatibility was dropped on
2026-12-12). One kept account without a verified mailbox is now refused normal activity.

**Not deployed.** Indexes (no change; live composite set 40 = source 40), Storage Rules (no change), Hosting (no change),
recommender job images (no rebuild: billable and not required by this change set).

**After the deploy (data).**

| Time | Action | Result |
|---|---|---|
| 03:53:58Z | Kakao friend pair-count scrub (OWNER-Q-06): dry run 18 scanned / 2 with a count → apply | scrubbed 2; re-run: 0 with a count |
| 03:55–04:02Z | RES-13: source-archive generations that hold an env file and are referenced by no function, deleted by exact generation | 49 deleted (48 noncurrent, 1 live object of a retired path), failed 0; 27 more had been removed by the bucket itself; re-run: none left; 128 / 128 build references exist; 7-day soft delete. Left: 4 unchanged functions are still built from such an archive (`onAvatarClipAfterSelection`, `onAvatarJobSourceRetention`, `onClipEmbeddingSourceRetention`, `onDeviceTokenWritten`) — replaced by their next deploy. No IAM change |

**Rollback.** Functions: guarded redeploy of the same functions from `c3f22e66` (the image registry keeps nothing);
the 11 new functions can be deleted. Rules: re-release the saved copy of `86537756`. The data steps are not reversible
(the scrubbed counts are not needed by any code; the archives are restorable for 7 days).

## 8. Real-behaviour verification matrix

| Area | Verified how | State |
|---|---|---|
| Server code | local run of the merged tree: type check, unit 1488 / 1488, Rules 534 / 534, Storage 8 / 8, attack suite 215 / 215, scripts 34 / 34, Python 2450 passed / 17 skipped, emulator sweep 85 / 85 steps; GitHub CI 26 / 26 | fixed and verified (emulator, not production traffic) |
| Client code | analyze clean, 2141 / 2141 tests, format clean; GitHub Flutter job green | fixed and verified (no device) |
| Deployed functions | revision Ready, traffic, secrets, key set, unauthenticated refusal, scheduler 200 | deployed; real behaviour NOT observed with a signed-in account |
| Rights without a session, consent settings, schedule-change proposals, exit lock | emulator suites and widget tests only | deployed (server); needs the new client on a device |
| Rules | suites above; live source equals the merged file; anonymous 403 | deployed; signed-in behaviour not observed in production |
| Sign-in mail, push, purchase, refund, store review flow, iOS | not exercised | external condition (device, store accounts); no real purchase or refund was made |
| Dispatch-log expiry | TTL policy ACTIVE, 3 records carry `expireAt` (overdue) | waiting for the expiry to be observed (2026-12-24 to 26) |
| Empty event teams | 14 marked for purge, due 2027-01-11 | waiting for the expiry (first run 2027-01-13 04:30 KST) |

## 9. Resume notes

| Field | Value |
|---|---|
| Source | `security/integration` `f2685ccc` (PR #164 merged 2026-12-23); follow-up branch `release/readiness-rollout-record-20261223` (this record + the TTL field override in `firestore.indexes.json`) |
| Production writes of this round | data: test meeting (§6.2), 34 test accounts and 24 of their avatar files (§6.4), 10 photographs (§6.5), TTL policy and 3 `expireAt` back-fills (§6.6), 2 pair counts and 49 source archives (§7). Deploy: 61 functions, Firestore Rules `1208d243` (§7). None is to be applied again; every dry run is harmless |
| Held | `submitInquiry`, `submitIssueReport` (with the client release); 14 calibration-participant test accounts (owner); ownership back-fill of 21 documents and the stored raw numbers (owner) |
| Not done | client release (store upload key pending, outside this round); recommender image rebuild; indexes deploy (the file now equals the live state — never deploy indexes with the force option before this branch is merged) |
| Next | observe the dispatch-log expiry (re-run the back-fill dry run 2026-12-24 to 26, expect 0 scanned); owner decisions of §11 and the question list of the final report; deploy the two held functions with the client |

## 10. Deploy recovery facts (read-only, 2026-12-22)

- Log buckets: `_Default` 30 days, `_Required` 400 days (locked, audit); sinks: the two defaults only. The 30-day
  operating default of OWNER-Q-09 for application logs is therefore already in force; nothing was shortened.
- Artifact Registry `gcf-artifacts` carries the Firebase clean-up policy (DELETE, older than 1 day, any tag) and lists
  0 images. **No function image older than a day exists in the registry.** The retired revisions written down as
  rollback targets on 2026-12-13 (`getchatrealprofilephoto-00007-doq`, `approveavatarcandidate-00019-xir`, and every
  "previous revision" of ledger 10 §9.1) are therefore NOT a rollback means. Rollback = guarded redeploy of the previous
  commit (`7e951578` for the functions of round 10). The serving revisions keep running on Cloud Run's own copy.
- Function source bucket: 118 live archives (650 MB), versioned, lifecycle keeps 3 newer versions; upload bucket empty
  (1-day rule). Content check for environment files: see RES-13 row.
- RES-13, bucket-level access of the two function source buckets (read-only, 2026-12-23): only the default
  convenience bindings (project owners and editors as bucket / object owner, project viewers as reader), uniform
  bucket-level access on, public access prevention inherited, soft delete 7 days. There is no bucket-specific grant
  to remove. Who holds the project-level roles was not read in this round (identity-and-access commands are restricted
  in the session); no IAM change was made.

<!-- edit-20261223d -->
## 11. Findings of 2026-12-23

| Id | Finding | State |
|---|---|---|
| FND-HYGIENE-2 | result of the T10 / AUD-19 review of tracked files and history | OWNER decision required; reported to the owner directly on 2026-12-23. The details are kept outside this repository on purpose. No tracking change of the held files, no history change, no setting change was made |
| FND-AUTH-T9 | Sign-in mail, one request id sent many times at once: a call that reads the reservation while it is `sending` re-presents the SAME delivery idempotency key to the provider and answers "not a duplicate". One mail (the provider de-duplicates by key), two such answers. The contention test asserts exactly one and failed twice on a loaded machine (lead sweep step 35; agent run), green in wave 1 and on GitHub | benign window, load-sensitive test; no code or assertion change; re-run with the final verification |
| FND-HYGIENE-1 | `pushRecipientPolicy.ts` has had no production importer since `22ca7307` (2026-07-30) although the notification contract names it as the recipient filter; the central push path checks settings and token ownership, not account state. Whether a suspended or deleted account still receives a push is not verified end to end | open — connect (behaviour change) or delete and correct the document |
| FND-HYGIENE-3 | tracked files matched ignore rules added after they were committed | mostly closed by `dc78566e`; the held groups remain |
| FND-HYGIENE-4 | the secret-scan allowlist entry for `tmp/` was unanchored (any path containing `tmp/`) | anchored to the two root scratch directories; CI of the commit decides |
| FND-HYGIENE-5 | a gitlink without `.gitmodules` | closed by `dc78566e` |
| FND-HYGIENE-6 | a local dotenv back-up in the worktree root was untracked and not ignored | ignore rule added (`dc78566e`) |
| FND-HYGIENE-7b | `teamMeetingRequest` "race: concurrent accept and decline": one of two calls rejected once, green in two re-runs (agent) | not reproduced by the lead; re-run with the final verification |
| CLIENT-REVIEW | independent review of the client change set: no blocker; F1–F7 fixed in `9bce0af1` (ticket refused on the device after a failed first attempt; support drafts left after sign-out; ticket kept after a receipt; second link tap dropping tickets; account refusals shown as retryable; contacts usage string overclaiming; success banner on a replayed purchase) | fixed, lead re-verified |
| P1-9 | synthetic measurement only (§3 row); defects reported, not fixed: Android picker nearest-neighbour downscale, > 40 MP refused when the client does not downsize, PNG kept as PNG, HEIC untested, timeout mismatch 60 s / 120 s | owner: where the downscale runs; device check; cost approval for an avatar-quality run |

## 12. The 11 audit ids without text (T14)

Paraphrases of the agents' reports of 2026-12-06 (the originals are not in the repository) and what the current
source shows. Read by an agent, not re-run by the lead.

| Id | Statement | Current source |
|---|---|---|
| FND-SAFE-5 | the Kakao bridge login did not normalise an ended timed suspension | function removed |
| FND-MOD-5 | a report filed after the reported account withdrew writes no block; no writer of the carry-over edge | first half by design; second half fixed (`safety/blockCarryover.ts`) |
| FND-MOD-8 | one investigation restriction per report: a lifted one cannot be set again | by design, pinned by a test |
| FND-MOD-10 | a legacy-console dismissal without a finding is stored as `unspecified` | still so |
| FND-MOD-11 | two indefinite restrictions tie and the id sort decides which is displayed (display only) | still so |
| FND-MOD-14 | the 3 legacy reports in production were unbindable | closed and destroyed 2026-12-13 (ledger 10) |
| FND-STAMP-2 | season rooms are group rooms where the client hides the promise sheet | still so — owner question on the season promise UI |
| FND-STAMP-3 | the proximity state document carries `expireAt` but no TTL policy exists | still so: the only TTL policy is the dispatch log's (§6.6) |
| FND-BLINDX-6 | the orphan open application defeated the matcher's one-read shortcut | fixed (ledger 10) |
| FND-BLINDX-11 | the proximity state path had no explicit rules match | fixed (`allow read, write: if false`, rules test) |
| FND-BLINDX-14 | an operator can derive Bamboo authorship through the private author mapping and the owner's inbox | by design, still true |
