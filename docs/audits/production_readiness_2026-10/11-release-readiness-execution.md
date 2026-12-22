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
| OWNER-Q-01 | ops decision | decided | Sessionless sanctioned account: purpose-bound one-use tickets for withdrawal, consent change, appeal result; general restriction stays | implement server + client; web / mail support stays | RIGHTS, CLIENT | `NOT_STARTED` |  |  |  |  |  |
| OWNER-Q-02 | ops decision | decided | The 2026-08-31 meeting is a test application: delete its records | delete exactly that meeting and its own dependants; nobody re-queued, no notification, no heart, no refund; Play review meeting kept | LEAD-DATA, MEET | tool `scripts/blind_test_meeting_cleanup.mjs` (`88843221`) | emulator 16 / 16 on the committed tree | pending | applied 2026-12-23 06:24 KST: 31 documents deleted, re-run `nothing_to_do` (§6.2) | read-only count after the apply: only the store-review meeting is left; `users` 23 unchanged | none |
| OWNER-Q-03 | ops decision | decided | Recommendation must already respect the zone; a mutual choice without a shared zone opens no room; neutral message | audit every path, final-transaction re-check, wording without the other person's zones; existing rooms untouched | MATCH, CLIENT | `NOT_STARTED` |  |  |  |  |  |
| OWNER-Q-04 | ops decision | decided | Per-item optional-consent view / change in privacy settings; rights inquiry stays open under a sanction | implement; existing consent history not rewritten, terms version not bumped | RIGHTS, CLIENT | `NOT_STARTED` |  |  |  |  |  |
| OWNER-Q-05 | ops decision | decided | Old direct blocks are test data: no recovery | no back-fill, no bulk removal; new direct blocks shown, contact / unknown-origin never | RIGHTS (check), CLIENT | `NOT_STARTED` |  |  |  |  |  |
| OWNER-Q-06 | ops decision | decided | Friend exclusion on the server; the app never receives the friend's app uid | remove the client-readable dependency (ids, paths, fields, cache, responses) with Rules; exclusion kept | MATCH, CLIENT | `NOT_STARTED` |  |  |  |  |  |
| OWNER-Q-07 | ops decision | decided | No verified mailbox → no completed sign-up; existing mail-less accounts are test accounts: delete, except developer accounts | harden the sign-up path; clean-up per §7 with protected sets | RIGHTS, LEAD-DATA | `NOT_STARTED` |  |  |  |  |  |
| OWNER-Q-08 | ops decision | decided | Keep the support path, control who files and how often; show "checking" until the server decides | implement (with AUD-13, T02, T05, T06) | RIGHTS, CLIENT | `NOT_STARTED` |  |  |  |  |  |
| OWNER-Q-09 | ops decision | decided | Minimal uid allowed; operational logs 30 days, dispatch records 90 days as operating default; verify the automatic destruction | apply and verify; final period and legal review stay with the owner | RETAIN, LEAD-OPS | `NOT_STARTED` |  |  |  |  |  |
| OWNER-Q-10 | ops decision | decided | Trace the raw phone number, plan the clean-up, count ownership gaps first | investigation + read-only aggregate + plan; no re-assignment, no bulk destruction | RETAIN | `NOT_STARTED` |  |  |  |  |  |
| OWNER-Q-11 | ops decision | decided / part later | Zone-less accounts are test accounts: delete; check whether the zone is mandatory at sign-up | check + clean-up + unmatched exclusion + sweep limit test; automatic zone handling LATER | MATCH, LEAD-DATA | `NOT_STARTED` |  |  |  |  |  |
| OWNER-LEGAL-01 | privacy review | HOLD | — | excluded (final wording by the owner); technically wrong permission texts are corrected under T07 | — | `OWNER_HOLD` | — | — | — | — | see §1 |
| OWNER-LEGAL-02 | privacy review | HOLD | — | excluded (legal judgement) | — | `OWNER_HOLD` | — | — | — | — | see §1 |
| OWNER-LEGAL-03 | privacy review | decided | Per-category retention table: start event, expiry formula, exceptions, destruction check; serious-incident classification proposal | deliverable document; undecided figures kept apart from operating settings | RETAIN | `NOT_STARTED` |  |  |  |  |  |
| OWNER-LEGAL-04 | privacy review | HOLD | — | excluded (notice / renewed consent) | — | `OWNER_HOLD` | — | — | — | — | see §1 |
| OWNER-LEGAL-05 | privacy review | HOLD | — | excluded (long-term sanction review procedure); existing queue kept | — | `OWNER_HOLD` | — | — | — | — | see §1 |
| AUD-02 | meeting policy | decided / part later | After the chat room opens: no cancel, no leaving the room | implement the lock; no-show compensation LATER | MEET, CLIENT | `NOT_STARTED` |  |  |  |  |  |
| AUD-03 | meeting policy | decided | Dissolve the friend party after end / cancel / no-show closure; eligibility before deduction | implement | MEET | `NOT_STARTED` |  |  |  |  |  |
| AUD-04 | meeting policy | decided / part later | No-show = no stamp after the deadline or a no-show report; inputs of a procedure | record inputs, close overdue meetings, keep re-application possible; compensation and penalty LATER | MEET | `NOT_STARTED` |  |  |  |  |  |
| AUD-10 | meeting policy | decided | Separate reporter protection from per-person sanction; refund by actual deduction minus refunds made | implement, verify, deploy | MEET, MONEY | `NOT_STARTED` |  |  |  |  |  |
| AUD-07 | meeting policy | decided | Either party proposes a schedule change; old schedule holds until accepted | implement | MEET, CLIENT | `NOT_STARTED` |  |  |  |  |  |
| AUD-13 | meeting policy | decided / part later | A joint inquiry-handling page comes later | fix intake reliability and unread counts now; page and assignment policy LATER | RIGHTS | `NOT_STARTED` |  |  |  |  |  |
| AUD-15 | meeting policy | decided | Test purchases only for server-designated developer / review accounts, on a separate test balance | implement, verify, deploy | MONEY | `NOT_STARTED` |  |  |  |  |  |
| NEW-12 | ops approval | decided | Check the upload key and access; signed AAB update check on the existing internal test resource | check + allowed preparation; no key reset request beyond earlier approval | LEAD-OPS | `NOT_STARTED` |  |  |  |  |  |
| NEW-11 | ops approval | HOLD | — | excluded (alert owner / channel); user push and reminder tests proceed | — | `OWNER_HOLD` | — | — | — | — | see §1 |
| RES-19 | ops approval | HOLD | — | excluded (debug registrations); normal App Check verification proceeds | — | `OWNER_HOLD` | — | — | — | — | see §1 |
| RES-13 | ops approval | decided | Confirm builds and rollback images first; reduce unneeded access; remove only archives not needed for recovery | investigate, then minimal change | LEAD-OPS | `NOT_STARTED` |  |  |  |  |  |
| OPS-03 | ops approval | decided | Clean test accounts and their links after confirming test / review use | per §7 with protected sets | LEAD-DATA | `NOT_STARTED` |  |  |  |  |  |
| NEW-23 | ops approval | decided | Confirm what is left and why; remove only the confirmed part | inventory, then generation-conditioned delete of confirmed objects | LEAD-DATA | `NOT_STARTED` |  |  |  |  |  |
| AUD-19 | ops approval | decided | Check tracking and history; move evidence to restricted storage; untrack | T10 (no history rewrite) | HYGIENE | `NOT_STARTED` |  |  |  |  |  |
| AUD-20 | ops approval | decided | Remove only confirmed generated files / duplicates | T09 | HYGIENE | `NOT_STARTED` |  |  |  |  |  |
| AUD-21 | ops approval | decided | Remove only what is proven unused, with tests | T08 | HYGIENE | `NOT_STARTED` |  |  |  |  |  |
| P1-9 | ops approval | decided | Compare quality and upload time on consented test material | measure if permitted material exists; otherwise recorded as not measured | LEAD-OPS | `NOT_STARTED` |  |  |  |  |  |
| PR #163 | dev / verify | to do | Fix the tally, re-check CI, merge | done 2026-12-22 (§2) | LEAD | `OK_ALREADY` (ledger rows right; summary corrected in §2) | 13 / 13 checks on `19f0318d` | `c3f22e66` | docs only | — | — |
| G9·G10 | dev / verify | HOLD | — | excluded (beta rollout, release) | — | `OWNER_HOLD` | — | — | — | — | see §1 |
| DEVICE-AUTH | dev / verify | to do | Real-device sign-up and recovery | needs device + dedicated mailbox | LEAD-OPS | `NOT_STARTED` |  |  |  |  |  |
| G1·G11 | dev / verify | to do | Sanction and block across withdrawal on the new production version | controlled dedicated accounts | LEAD-OPS | `NOT_STARTED` |  |  |  |  |  |
| G4·RES-15 | dev / verify | to do | Stamp and BLE device matrix | needs devices of both platforms | LEAD-OPS | `NOT_STARTED` |  |  |  |  |  |
| SETTLEMENT | dev / verify | to do | Purchase → join → cancel → refund end to end | store test environment; no real charge or refund | MONEY, LEAD-OPS | `NOT_STARTED` |  |  |  |  |  |
| iOS·RES-14 | dev / verify | to do | iOS build, backup exclusion, symbol upload | needs macOS / Xcode | LEAD-OPS | `NOT_STARTED` |  |  |  |  |  |
| RECS·G8 | dev / verify | to do | Re-verify recommendation and matching with enough candidates | synthetic 100 / 1,000 / 10,000 offline; production audit separately | MATCH | `NOT_STARTED` |  |  |  |  |  |
| BAMBOO | dev / verify | to do | Hide / restore as the user sees it | T01 + device check | RETAIN, CLIENT | `NOT_STARTED` |  |  |  |  |  |
| PUSH·CHAT | dev / verify | to do | Real delivery and multi-device chat sync | needs devices | LEAD-OPS | `NOT_STARTED` |  |  |  |  |  |
| LEGACY-MEETING-CODE | dev / verify | to do | Remove the old acceptance clean-up code | T03 → data delete → T04 | MEET, LEAD-DATA | `NOT_STARTED` |  |  |  |  |  |
| OPS-DATA | dev / verify | to do | Follow-up of the periodic destruction | 14 teams due date, recurrence checks | LEAD-DATA | `NOT_STARTED` |  |  |  |  |  |
| DEPLOY-RECOVERY | dev / verify | to do | Rollback targets and environment residue | with RES-13, T13 | LEAD-OPS | `NOT_STARTED` |  |  |  |  |  |
| TEST-HARDENING | dev / verify | to do | Dedicated regression tests and the Rules warning | T11, T12, T14 | MEET, CLIENT, HYGIENE | `NOT_STARTED` |  |  |  |  |  |
| RELEASE-CHECK | dev / verify | to do | Review accounts and the real build candidates | what can be checked without a store submission | LEAD-OPS | `NOT_STARTED` |  |  |  |  |  |

## 4. Technical tasks (14 rows)

| ID | Task | Package | Implementation | Verification | Merge | Production | Residual / next |
|---|---|---|---|---|---|---|---|
| T01 | Bamboo bulk hide and author inference | RETAIN, CLIENT | `NOT_STARTED` |  |  |  |  |
| T02 | No device-clock dependency | RIGHTS, CLIENT | `NOT_STARTED` |  |  |  |  |
| T03 | Legacy meeting zone check | MEET | `NOT_STARTED` |  |  |  |  |
| T04 | Legacy removal after the meeting clean-up | MEET, LEAD-DATA | `NOT_STARTED` |  |  |  |  |
| T05 | Inquiry de-duplication | RIGHTS, CLIENT | `NOT_STARTED` |  |  |  |  |
| T06 | Own-inquiry unread count | RIGHTS | `NOT_STARTED` |  |  |  |  |
| T07 | Permission texts vs behaviour | CLIENT | `NOT_STARTED` |  |  |  |  |
| T08 | AUD-21 unused code | HYGIENE | `NOT_STARTED` |  |  |  |  |
| T09 | AUD-20 temporary / duplicate files | HYGIENE | `NOT_STARTED` |  |  |  |  |
| T10 | AUD-19 personal data in Git history (review only) | HYGIENE | `NOT_STARTED` |  |  |  |  |
| T11 | Dedicated regression tests (FND-C3-2, FND-BLINDX-2, Rules warning) | CLIENT, MEET, RIGHTS | `NOT_STARTED` |  |  |  |  |
| T12 | 17 skipped Python tests | MATCH | `NOT_STARTED` |  |  |  |  |
| T13 | Environment check of new / changed functions | LEAD-OPS | `NOT_STARTED` |  |  |  |  |
| T14 | 11 audit ids without a description | HYGIENE | `NOT_STARTED` |  |  |  |  |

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

## 7. Deploy log

(filled per batch)

## 8. Real-behaviour verification matrix

(filled per row of the task's §10.3)

## 9. Resume notes

| Field | Value |
|---|---|
| Branch / last verified commit | `release/readiness-execution-20261222` / `88843221` verified (two emulator suites fixed afterwards in `fbd96695`); `b720ed77` verification in progress |
| Running | rights, meeta, money resumed 2026-12-23 after the outage; meetb finished (uncommitted, lead verification pending). Progress files under the work-tree tool directory `exec22/<tag>/` |
| Production writes of this round | 1: test meeting of 2026-08-31 deleted on 2026-12-23 06:24 KST (§6.2). Do not re-run the apply; the dry run is harmless |
| Next | read the three final reports, integrate and re-verify, commit per unit; then DATA, MATCH, RETAIN, CLIENT, HYGIENE |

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
