# 10 — Final backend convergence (2026-12-12 round)

Follow-up of `09-safety-lifecycle-production-rollout.md`. This file is the persistent progress
ledger of the round: what was asked, what the evidence is, what changed, what was verified, what
reached production, what is left. States are only what was observed; "not run" is written as such.

Owner task text: kept outside git at `.tmp/lead-tools/TASK_PROMPT_20261212.md` (work tree only).

Status vocabulary: `SOURCE_FIXED`, `LOCAL_TESTS_VERIFIED`, `CI_VERIFIED`, `PR_MERGED`,
`PRODUCTION_DEPLOYED`, `PRODUCTION_VERIFIED`, `LEGACY_REMOVED`, `DATA_CLEANUP_VERIFIED`,
`CLIENT_RELEASE_PENDING`, `REQUIRES_DEVICE_VERIFICATION`, `REQUIRES_EXTERNAL_ACCESS`,
`OWNER_REVIEW_PENDING`, `REQUIRES_LEGAL_REVIEW`, `RETENTION_POLICY_REVIEW_PENDING`,
`CONFIRMED_OPEN`, `BLOCKED`.

## 0. Checkpoint log (newest last)

| When (KST) | What |
|---|---|
| 2026-12-12 | Round started. PR #161 at `34cc4ad0`: 13 / 13 checks, CLEAN, no user WIP in its 164 files → merged by the lead on the owner's instruction of this round (merge commit `85d6db19` on `security/integration`, merged 2026-12-11T15:43Z). Follow-up branch `security/final-backend-convergence-20261212` cut from `85d6db19`. |
| 2026-12-12 | Production read (read-only): 119 functions / 120 Cloud Run services in `asia-northeast3`; traffic pinned on `approveavatarcandidate` (`00019-xir`) and `getchatrealprofilephoto` (`00007-doq`) only; the ten held functions unchanged since §8.3 of `09`; Firestore ruleset `fef2099d` (2026-12-06), Storage ruleset `bc7c8aa0` (2026-08-09); composite indexes 40 READY = 40 in the file; `SANCTION_IDENTITY_HMAC_KEY` version 1 enabled; live privacy notice still the 2026-05-10 text (ETag unchanged since 2026-12-06); recommender jobs `recs-{clip,daily,export,knn,rrf,svd,verify}` on image tag `privacy-gate-501f6dc-20260905`, `recs-meeting-*` on `latest` (last run 2026-09-05). |
| 2026-12-12 | Wave 1 started (three agents, disjoint files, one rules owner): AUTHZ (legacy e-mail completion, `readBy` rules, contact-block privacy, phone hash, rules consolidation), MOD3 (report-closure destruction, moderation findings, appeal / ticket path), BLIND3 (stamp contract, blind-meeting findings, orphan rows, zone re-check). Lead: policy pages and in-app legal text, gates G12 / G13 / G14, orphan functions, data inventory, recommender. |
| 2026-12-12 | DOCS package committed (`db0cc4c6`): notice dated 2026-12-12, report-closure destruction, pages and in-app texts match the app; gate also refuses a missing required page or a companion page with another date. Nothing published. Checks: gate suite 8 / 8, Flutter contract tests 24 / 24 (terms gate + hosting), 119 / 119 with the account-setup suites, pages parse balanced, 375 px without horizontal overflow (notice, sign-up guide). |
| 2026-12-12 | G12 source committed (`6565fd09`): allowlist branch and manifest key removed; unit tests 23 / 23, env-guard suites 92 passed. Deploy pending (dotenv key removal is declared to the guard at deploy time). |
| 2026-12-12 | Read-only investigations: G14 cause (§4), orphan functions (§7), recommender state (§8). Bootstrap env guard authority renamed to the surviving primary e-mail function (`sendPrimaryStudentEmailLink`). |
| 2026-12-12 | Recommender (§8): root cause of the daily `recs-verify` failure fixed (`367993f3`), image rebuilt, 11 / 11 jobs on the new digest, workflow run green, result audit clean except one legacy blind meeting (§6). |
| 2026-12-12 | Client (`7b87b0c4`): the required-update screen now links the account-deletion guide and support and shows the support address (D1 exceptions). §11.3 read: production has **no** `appCompatibilityConfig` document, so no build is blocked today; the minimum build is not raised in this round because build 35 is not in a store yet (raising it would send users to an update that does not exist) → `CLIENT_RELEASE_PENDING`, owner creates the policy document when a newer build is live. |
| 2026-12-12 | Session dropped twice on 2026-12-12 (≈ 07:27 and ≈ 15:50 KST; cause not visible from inside the session). Each time the three wave-1 agents died with it; their edits stayed on disk, uncommitted. Agents restarted / resumed from their `PROGRESS.md`; a stale emulator lock left by a dead holder was removed. Source diff of wave 1 against HEAD at this point: new exports `listCommunityHiddenContent`, `decideCommunityHiddenContent`, `refreshMyAccountState`, `onBlockEdgeCreated`; removed exports `createFirebaseCustomToken`, `completeStudentEmailLink`, `sendStudentVerificationEmail`, `backfillVerifiedPhoneHashIndex`, `purgeLegacyKakaoPhoneHashes` (not verified by the lead yet). |
| 2026-12-12 | Third session drop (≈ 16:35 KST); agents resumed at 23:55 KST. An orphaned Firestore emulator of a dead agent run (port 8080) and its stale lock were removed. Flutter contract test `kakao_friend_recommendation_privacy_contract_test` — red since `367993f3` because it pinned the literal `"status": "ineligible"` in each exporter — now pins the shared planner instead (12 / 12). |
| 2026-12-12 | **Production, owner-approved in this round:** Secret `PHONE_HASH_HMAC_KEY` created (2026-12-12T14:54Z, version 1 enabled, automatic replication like `SANCTION_IDENTITY_HMAC_KEY`, labels `purpose=phone-hash-hmac`, `keyring-current=v1`). Value: `v1:` + 32 bytes from the OS CSPRNG as 43 url-safe base64 characters, generated in a pipe straight into Secret Manager — never printed, never written to a file, not in the repository. Checked without revealing it (`.tmp/lead-tools/converge/secret/verify_phone_hash_key.py`, booleans only): rotation-list form, one entry, version 1, 256 bits, no whitespace, shares no key with the sanction-identity keyring, accepted by the real parser (`phoneHashKeyring.readPhoneHashKeyring`) and produces a valid stored id shape. No IAM binding yet: the deploy of the functions that list the secret grants the runtime service account access (as on 2026-12-06 for the other key) — verified after that deploy. Manifest `secret_parameter_names` lists it (7 secrets). |

| 2026-12-13 | PR #162 (`security/final-backend-convergence-20261212` → `security/integration`): first CI run failed in `dart format --set-exit-if-changed` (12 client files formatted by an agent's workaround, not by the project formatter); fixed in `9c45bb01` (format only; analyze 0 issues, Flutter 1943 / 1943 re-run). CI on `9c45bb01`: 13 / 13 jobs green. Local CI-equivalent emulator sweep on the final tree: 63 / 63 steps. Merged as `7e951578` (owner decision D5). |
| 2026-12-13 | **Production rollout (06:23 – 07:19 KST).** 14 guarded batches, 55 functions (43 changed, 5 new, 7 forced), every post-check PASS (§9); G14 traffic moved after a zero-traffic tag check; Rules `fef2099d` → `86537756`; Hosting published 2026-12-12T22:18Z (07:18 KST on 2026-12-13); 7 functions deleted (§7); data clean-up applied (§6); phone index cut over (7 records) and mailbox bindings repaired (5). Live function set = source (117 = 117). No `severity>=ERROR` log entry on any Cloud Run revision between 21:20Z and the final check. |
## 1. Owner decisions of this round (decided — not re-asked)

| # | Decision | Scope note |
|---|---|---|
| D1 | **No old-client compatibility.** Newest client + newest server are the only supported contract; compatibility-only callables, rule branches, fallbacks and shims are removed. The G4 and G11 holds (reason: installed old builds) are lifted. | Does not cover: integrity of production data, withdrawal, privacy access / deletion requests, a sanctioned user's appeal, update guidance, operator and store-review access, recovery / rollback. Client release and device verification are NOT implied. |
| D2 | **Privacy notice effective date 2026-12-12** ("2026년 12월 12일"). | Dating or publishing the notice does not establish lawfulness. Final manual wording review, legal review and the undecided periods stay with the owner (§5). |
| D3 | **A closed report is destroyed.** Body, evidence, report-related identifiers, alerts, helper documents, de-dup pointers and references are removed at closure. A dismissed report is never carried as a violation. | A separately-purposed valid sanction survives (e.g. the permanent-ban re-registration guard). A pending appeal, another open case, a legal hold or required follow-up keep only the minimal separated part until that purpose ends. |
| D4 | **Legacy production rows found by the earlier audits may be cleaned up / deleted** (the list in §26 of the task text). | Not a reset of Firestore / Auth / Storage or of normal beta-tester data. Anything tied to a valid report, sanction, appeal, legal hold or payment / refund record is checked first. |
| D5 | **Operational changes approved:** merging verified PRs, Functions / Rules / Hosting deploys, removing the G12 beta allowlist, moving G14 traffic to a verified revision, cleaning the G13 orphan application, deleting functions proven unused and the no-op scheduler, rebuilding the recommender image and updating the jobs, removing unused code. | Not extended to anything in use. |
| D6 | GCP cost is to be minimised (owner, 2026-12-12): changed functions only, one deploy each; no repeated full scans; expected cost reported before a billable build. | |

Unchanged from `09` §1: the withdrawal / sanction / retention policies, the stamp policy, same
campus-life-zone matching, no automatic sanction on report receipt or count.

## 2. Work packages

| Package | Owner | Area |
|---|---|---|
| DOCS | lead | `public/*.html`, `lib/constants/legal_texts.dart`, consent version gate, policy publish guard |
| AUTHZ | agent | legacy e-mail completion (FND-SAFE-4), NEW-18 `readBy` rules, contact-block privacy (G11, AUD-05), phone hash, FND-AUTHX-1…13, all rules files |
| MOD3 | agent | report-closure destruction, FND-MOD-1…16, FND-SAFE / FND-HIDE sweep, appeal / ticket path, legacy report rows |
| BLIND3 | agent | stamp contract (G4), FND-BLINDX-1…14, FND-STAMP / SCHED2 / C3 / ZONE sweep, orphan rows (G13), zone re-check in final transactions |
| CLIENT | agent (wave 2) | sanction / appeal screen, Bamboo comment listener, client contracts of wave 1 |
| OPS | lead | G12, G13, G14, orphan functions, data clean-up runs, env keys, RES-13, RES-19 |
| RECS | lead / agent (wave 2) | Python recommender, image, Cloud Run jobs (G8, AUD-26) |

## 3. Items

Columns: requirement · evidence · package · files · tests · commit · CI · production deploy ·
production verification · left. Rows are filled as work finishes.

| ID | Requirement | Evidence now | Package | Files | Tests | Commit | CI | Prod deploy | Prod verification | Left |
|---|---|---|---|---|---|---|---|---|---|---|
| PR-161 | merge after verification | 13 / 13, CLEAN | lead | — | CI | `85d6db19` | 13 / 13 at `34cc4ad0` | code candidate `d9702d37` was rolled out on 2026-12-06 (`09` §8.4) | `09` §8.4 | — |

### 3.1 FND items of ledger 09 (every id, none omitted)

Source state only: nothing in this table is deployed until §9 says so. "Tests" are the suites
of the lead's local CI-equivalent run (2026-12-13) unless marked otherwise; CI is recorded in §9.

| ID | State | What / evidence | Tests (lead run on the final tree unless noted) | Commit |
|---|---|---|---|---|
| FND-SAFE-1 | ALREADY_FIXED_AND_VERIFIED | index `edges.counterpartUid` READY since 2026-12-06 (G3) | — | — |
| FND-SAFE-2 | CONFIRMED_FIXED | appeal of a sign-in-disabled account through a one-use ticket issued by the refused sign-in | moderation findings F5, lifecycle L13 | `852affd0` |
| FND-SAFE-3 | CONFIRMED_FIXED | block edges carry `ownerVisible`; an owner reads only marked edges (G11) | rules 474, attack 210, reportAndBlock 21 | `cedbffe8` `852affd0` |
| FND-SAFE-4 | CONFIRMED_FIXED | legacy e-mail completion removed: callables, hosted-page write, rule branch | rules 474, sanctionIdentityRegistry 20, hosted-page contract test | `cedbffe8` `852affd0` |
| FND-SAFE-5 | NOT_REPRODUCED_WITH_EVIDENCE | no text for this id exists in ledger 09 / 10 or the working notes | — | — |
| FND-SAFE-6 | ALREADY_FIXED_AND_VERIFIED | the callable that logged the raw uid no longer exists | appCheckPolicy unit pin | `852affd0` |
| FND-SAFE-7 | ALREADY_FIXED_AND_VERIFIED | no query inside the safety-store transactions | safetyStore 17, contention 24 | — |
| FND-SAFE-8 | CONFIRMED_FIXED · DATA_CLEANUP_VERIFIED (3 closed and destroyed 2026-12-13, re-run 0) | 3 unlinkable legacy reports; clean-up script ready, applied after the functions deploy (§6) | script test 3 | `852affd0` |
| FND-SAFE-9 | ALREADY_FIXED_AND_VERIFIED | console decisions go through the safety store | accounts R5, console M6, closure C4 | — |
| FND-SAFE-10 | OWNER_REVIEW_PENDING | retention / review-date policy items of ledger 09 line 261; no period invented | — | — |
| FND-SAFE-11 | ALREADY_FIXED_AND_VERIFIED | the legacy binding hook no longer exists | studentEmailBinding unit pin | `852affd0` |
| FND-HIDE-1 | CONFIRMED_FIXED | account deletion writes no shared time on a deleted account's Bamboo documents | Bamboo deletion linkage 2 | `852affd0` |
| FND-HIDE-2 | ALREADY_FIXED_AND_VERIFIED | comments under a hidden post refused by Rules (`bambooPostVisibleAt`); the server now relies on it | rules 474 | — |
| FND-HIDE-3 | ALREADY_FIXED_AND_VERIFIED | `users/{uid}` client create refused | rules 474 | — |
| FND-HIDE-4 | CONFIRMED_FIXED (client) · CLIENT_RELEASE_PENDING | sanction screen: withdrawal, settings, support; the sessionless mode names the support address and hosted pages | account_sanction 130 (Flutter 1943) | `8689ee24` |
| FND-HIDE-5 | CONFIRMED_OPEN (structural, reduced) | content hidden by one decision disappears at one moment | content hide H1–H3 | — |
| FND-HIDE-6 | CONFIRMED_OPEN — accepted by owner decision D1 | old builds' "my posts" query | — | — |
| FND-HIDE-7 | CONFIRMED_OPEN — accepted by owner decision D1 | old builds' error on a hidden post detail | — | — |
| FND-MOD-1 | CONFIRMED_FIXED (server + client) · CLIENT_RELEASE_PENDING | hide job re-writes comments under a held post; the client watches the post document and drops post + comments | content hide H2; post_detail_hidden_content 17 | `852affd0` `8689ee24` |
| FND-MOD-2 | CONFIRMED_FIXED | ended timed suspension lifted on the server clock (sweep + `refreshMyAccountState`) | suspension expiry 6, lifecycle L14 | `852affd0` |
| FND-MOD-3 | CONFIRMED_FIXED | which sanction hides content is an explicit decision (`contentAction`) | content hide 7, hardening H3/H7 | `852affd0` |
| FND-MOD-4 | CONFIRMED_FIXED | restore un-hides | content hide H4–H6, retention M1 | `852affd0` |
| FND-MOD-5 | NOT_REPRODUCED_WITH_EVIDENCE | no text for this id exists (ledger 09 line 385 lists 1, 2, 3/4, 6, 7, 9, 12, 13, 15, 16) | — | — |
| FND-MOD-6 | CONFIRMED_FIXED | report after withdrawal: response-time floor + jitter | findings F2 | `852affd0` |
| FND-MOD-7 | CONFIRMED_FIXED | appeal may cite a sanction that is not in the store | findings F3 | `852affd0` |
| FND-MOD-8 | NOT_REPRODUCED_WITH_EVIDENCE | as FND-MOD-5 | — | — |
| FND-MOD-9 | CONFIRMED_OPEN — OWNER_REVIEW_PENDING | a sanction of an account without a verified mailbox cannot follow a withdrawal | safetyStore pin | — |
| FND-MOD-10 | NOT_REPRODUCED_WITH_EVIDENCE | as FND-MOD-5 | — | — |
| FND-MOD-11 | NOT_REPRODUCED_WITH_EVIDENCE | as FND-MOD-5 | — | — |
| FND-MOD-12 | CONFIRMED_FIXED | `createFirebaseCustomToken` removed from source; production function deleted after the deploy (§7) | findings F4, sanctionIdentityRegistry | `852affd0` |
| FND-MOD-13 | CONFIRMED_FIXED | appeal tickets capped per target | findings F1 | `852affd0` |
| FND-MOD-14 | NOT_REPRODUCED_WITH_EVIDENCE | as FND-MOD-5 | — | — |
| FND-MOD-15 | CONFIRMED_FIXED | closed report destroyed; minimal stub only for legal hold / follow-up / reporter review / open appeal | report closure 12, lifecycle 14, retention 4 | `852affd0` |
| FND-MOD-16 | CONFIRMED_FIXED (ticket appeal) · OWNER_REVIEW_PENDING (FND-MOD3-1) | a sessionless sanctioned account can appeal; in-app withdrawal / consent change need a session | findings F5 | `852affd0` |
| FND-MOD2-2 | ALREADY_FIXED_AND_VERIFIED | hidden Bamboo content not exposed (P0-3) | bambooPrivacy 10 | — |
| FND-MOD2-4 | ALREADY_FIXED_AND_VERIFIED | first report raises one operator alert | moderation console | — |
| FND-MOD2-5 | DATA_CLEANUP_VERIFIED | operator free text and operator uid no longer on `users/{uid}`; the two production documents cleaned 2026-12-13 (§6) | migration scripts 2 + 4; production re-run 0 | — |
| FND-sanction-1 | ALREADY_FIXED_AND_VERIFIED | `callerAccountIsActive()` on every gated direct write | rules 474 | — |
| FND-sanction-2 | ALREADY_FIXED_AND_VERIFIED | as FND-sanction-1 | rules 474 | — |
| FND-sanction-3 | NOT_REPRODUCED_WITH_EVIDENCE (as a defect) | binding id stays a plain digest: unreadable by clients, deleted with the account; a keyed id hides nothing from a database reader and a migration risks the one-mailbox invariant | — | — |
| FND-sanction-4 | ALREADY_FIXED_AND_VERIFIED | no query inside the mailbox-binding transaction | contention 24 | — |
| FND-sanction-5 | ALREADY_FIXED_AND_VERIFIED | as FND-sanction-4 | contention 24 | — |
| FND-ZONE-7 | ALREADY_FIXED_AND_VERIFIED | schedule lock survives an outright cancel | seasonMeetingScheduleLock 17 | — |
| FND-ZONE-9 | ALREADY_FIXED_AND_VERIFIED | no query inside the team-accept transaction | contention 24 | — |
| FND-ZONE-10 | CONFIRMED_FIXED · PRODUCTION_DEPLOYED · DATA_CLEANUP_VERIFIED (1 application closed, re-run 0) | an open application whose applicant is gone is closed by the matching tick / the correction script | withdrawnApplicant 7, script 15 | `852affd0` |
| FND-C3-1 | ALREADY_FIXED_AND_VERIFIED · REQUIRES_DEVICE_VERIFICATION (radio) | only the opposing side's proximity counts | safetyStampProximity 8, Flutter opposing-side test | — |
| FND-C3-2 | ALREADY_FIXED (source re-read, no dedicated test) | `TickerCanceled` on closing the stamp screen | — | — |
| FND-C3-3 | REQUIRES_DEVICE_VERIFICATION | iOS Bluetooth prompt deferred to the stamp flow — NOT COMPILED, NOT RUN on a device | Dart gate test only | — |
| FND-C3-4 | ALREADY_FIXED_AND_VERIFIED | unused verification-token accessors removed | storage legacy token test | — |
| FND-STAMP-1 | CONFIRMED_FIXED | blind 3:3 stamp needs opposing-side proximity; the legacy accept branch is removed (G4) | stampProximity 11 | `852affd0` |
| FND-STAMP-2 | NOT_REPRODUCED_WITH_EVIDENCE | no text for this id exists | — | — |
| FND-STAMP-3 | NOT_REPRODUCED_WITH_EVIDENCE | no text for this id exists | — | — |
| FND-STAMP-4 | CONFIRMED_OPEN by design | web cannot stamp (no radio, no evidence) | server ignores client-claimed platform | — |
| FND-SCHED2-1 | ALREADY_FIXED_AND_VERIFIED | ops dispatch view is paged | dispatch log privacy 6 | — |
| FND-SCHED2-2 | ALREADY_FIXED_AND_VERIFIED | no Bamboo owner uid in dispatch keys | dispatch log privacy 6, schedulerResidual | — |
| FND-SCHED2-3 | ALREADY_FIXED_AND_VERIFIED · DATA_CLEANUP_VERIFIED (3 records moved to uid-free ids, re-run 0) | account deletion removes the uid from the log; 3 old production records go with the correction script (§6) | dispatch log privacy 6 | — |
| FND-SCHED2-4 | ALREADY_FIXED_AND_VERIFIED | a team with accepted members is never due for the empty-team purge | accountDeletionRetentionScale 10 | — |
| FND-AUTHX-1 | CONFIRMED_FIXED | block-edge visibility (G11) | rules 474, attack 210, contactBlocks C12/C13 | `cedbffe8` `852affd0` |
| FND-AUTHX-2 | CONFIRMED_FIXED | as FND-AUTHX-1 | as above | `cedbffe8` `852affd0` |
| FND-AUTHX-3 | CONFIRMED_FIXED | as FND-AUTHX-1 (rollout: rules after functions) | as above | `cedbffe8` `852affd0` |
| FND-AUTHX-4 | CONFIRMED_FIXED · PRODUCTION_VERIFIED (secret bound to the two functions only; cut-over applied) | phone hashes keyed with `PHONE_HASH_HMAC_KEY`; secret created 2026-12-12 | phoneHashKeyring unit, index repair 3 | `852affd0` |
| FND-AUTHX-5 | CONFIRMED_FIXED · DATA_CLEANUP_VERIFIED (7 records indexed under keyed ids, residual 0, second apply changes nothing) | verified phone index rebuilt by the repair CLI | index repair 3 | `852affd0` |
| FND-AUTHX-6 | CONFIRMED_FIXED | a contact match is not a full block for a pair that already matched | contactBlocks C11 | `852affd0` |
| FND-AUTHX-7 | CONFIRMED_FIXED | leftover reservations ignored and removable; sign-in mail request / rate documents purged in the nightly token purge | contention T4c, binding audit 2, request purge 4 + 4 | `852affd0` |
| FND-AUTHX-8 | ALREADY_FIXED_AND_VERIFIED | no e-mail hash fragment in logs | studentEmailBinding unit pin | — |
| FND-AUTHX-9 | CONFIRMED_FIXED · DATA_CLEANUP_VERIFIED (5 single holders bound; 8 holders / 8 healthy bindings) | binding audit CLI repairs single verified holders, counts the rest | binding audit 2 | `852affd0` |
| FND-AUTHX-10 | CONFIRMED_FIXED | adult-identity claim: legacy-holder lookup outside the transaction (25 concurrent claims: 21 ok + 4 engine errors before, 25 ok after — agent's measurement) | adultIdentityOwnership 16 | `852affd0` |
| FND-AUTHX-11 | CONFIRMED_FIXED | = FND-SAFE-4 | as FND-SAFE-4 | `cedbffe8` `852affd0` |
| FND-AUTHX-12 | ALREADY_FIXED_AND_VERIFIED | same-mailbox completions serialised: one account, one binding | contention 24 | — |
| FND-AUTHX-13 | ALREADY_FIXED_AND_VERIFIED · residual FND-AUTHZ3-1 open | `recommendationExclusions` contract; the owner-readable target id of a Kakao friend stays (low) | rules 474 | — |
| FND-BLINDX-1 | CONFIRMED_FIXED | `detachGroupChatMember` no longer re-creates a placeholder key | participantInfoRelease 7 | `852affd0` |
| FND-BLINDX-2 | CONFIRMED_FIXED (no dedicated test) | no query inside the fill / cancel transactions | automaticReplacement 12, accountDeletionSeat 9 | `852affd0` |
| FND-BLINDX-3 | CONFIRMED_FIXED | `ensureGroupChat` repair does not re-add a vacated seat | profileRemnants 11 | `852affd0` |
| FND-BLINDX-4 | CONFIRMED_OPEN · OWNER_REVIEW_PENDING (the one legacy meeting carries a legacy payment record: the tool refuses it, nothing was changed) | legacy `awaiting_acceptance` meeting; closed by the correction script task (§6) | legacyAcceptanceClosure unit 8, script 15 | `852affd0` |
| FND-BLINDX-5 | CONFIRMED_FIXED · DATA_CLEANUP_VERIFIED (§6; 3 team groups whose zone is not unambiguous left as they are) | legacy rows; the other correction tasks (§6) | script 15 | `852affd0` |
| FND-BLINDX-6 | NOT_REPRODUCED_WITH_EVIDENCE | no text for this id exists | — | — |
| FND-BLINDX-7 | CONFIRMED_FIXED | profile snapshots removed under a cancelled meeting | profileRemnants 11 | `852affd0` |
| FND-BLINDX-8 | CONFIRMED_FIXED (blind pushes) · CONFIRMED_OPEN (other push types, NL-1) | blind dispatch records store no recipient uid; other types keep `userIds` because the account deletion finds key-embedded uids through it | dispatch log privacy 6 | `852affd0` |
| FND-BLINDX-9 | CONFIRMED_FIXED | `purgeAfter` of an emptied team is not restarted | accountDeletionRetentionScale A6c | `852affd0` |
| FND-BLINDX-10 | CONFIRMED_FIXED | `requireMeetingId` refuses a path separator | stampProximity 11 | `852affd0` |
| FND-BLINDX-11 | NOT_REPRODUCED_WITH_EVIDENCE | no descriptive text exists (ledger 09 groups 11 / 13 under MOD) | — | — |
| FND-BLINDX-12 | CONFIRMED_FIXED | client `verification` blob not trusted; arrival-stamp window enforced by the server | stampProximity 11 | `852affd0` |
| FND-BLINDX-13 | CONFIRMED_FIXED (test followed the contract) | `bambooPrivacy` moderation test pinned the old hide-on-suspension behaviour; now `contentAction: hide_all` | bambooPrivacy 10 | `852affd0` |
| FND-BLINDX-14 | NOT_REPRODUCED_WITH_EVIDENCE | no text for this id exists | — | — |

### 3.2 Found in this round

| ID | State | What / evidence | Tests (lead run on the final tree unless noted) | Commit |
|---|---|---|---|---|
| FND-MOD3-1 | OWNER_REVIEW_PENDING | a sanctioned account is sessionless within an hour: appeal works (ticket), in-app withdrawal / consent change / appeal result do not; the screen points to the support address and hosted pages | — | `8689ee24` |
| FND-AUTHZ3-1 | CONFIRMED_OPEN (low) | `recommendationExclusions/{viewer}/targets/{target}` is owner-readable and names a Kakao friend's app uid | — | — |
| FND-BLIND5-1 | CONFIRMED_OPEN (not reachable with today's data) | legacy normalizers confirm an intact legacy meeting without a zone check; remove them once the legacy meeting is closed | — | — |
| NL-1 / NL-1b | CONFIRMED_OPEN · RETENTION_POLICY_REVIEW_PENDING | non-blind dispatch records keep recipient uids (needed by the deletion look-up); operator log lines in `shared/notify.ts` carry account ids; dispatch-log TTL undecided | — | — |
| LEAD-1 | CONFIRMED_FIXED | 1:1 mutual like: zone and account state were checked only before the match transaction; now re-read inside it | mutualMatch 14 (new test M) | `852affd0` |
| LEAD-2 | OWNER_REVIEW_PENDING | post-meeting mutual choice opens no direct room when the two no longer share a zone (decision "same zone only" applied literally) | zoneGate 9 | `852affd0` |

| LEAD-3 | CONFIRMED_OPEN (low) | 60 function services that were not part of this rollout still carry the unused variable `AVATAR_UPLOAD_ALLOWED_UIDS` (beta account ids) in their environment. No code reads it any more; the avatar entry point no longer has it. It leaves each service with its next deploy (the dotenv no longer contains it); redeploying 60 unchanged functions only for this was not done (cost rule, "no blanket redeploy"). | final service check | — |
| LEAD-4 | CONFIRMED_FIXED (production) | `beginAvatarGenerationFromOnboardingPhotos` and `approveAvatarCandidate` carried a corrupted `RESEND_FROM_EMAIL` (display name stored as `???`, from an earlier bare deploy). Neither sends mail; the guard flagged the difference and the change was declared (`--allow-change-key`). | guard dry run and deploy log | — |

## 4. Gates

| Gate | Was blocked by | State now |
|---|---|---|
| G1 | privacy notice not published | **done 2026-12-13.** Order kept: report-closure code live first (batches M1 / M3), then `cleanupAvatarMedia` + `purgeAccountDeletionRetention` (batch G1, `SANCTION_IDENTITY_HMAC_KEY` bound), then the notice (Hosting, 2026-12-12T22:18Z). `PRODUCTION_DEPLOYED`; a real account deletion on the new revisions was not observed (none happened; no test account was deleted). Publication is not a finding on lawfulness: OWNER-LEGAL-01…05 stay open. |
| G2 | secret | done 2026-12-06; re-checked 2026-12-12 (version 1 enabled) |
| G3 | index `edges.counterpartUid` | done 2026-12-06; composites 40 / 40 READY on 2026-12-12 |
| G4 | old clients cannot stamp | hold lifted by D1. `PRODUCTION_DEPLOYED` 2026-12-13 (batch B1: `prepareSafetyStampProximity` new, `submitSafetyStamp`, `submitSafetyStampFollowUp`). Radio behaviour: `REQUIRES_DEVICE_VERIFICATION`; the store build does not send the new proof (`CLIENT_RELEASE_PENDING`). |
| G5 | functions before rules | kept again on 2026-12-13: all 14 function batches first, Rules after (`86537756`). |
| G6 | data migrations | applied 2026-12-13 per item (§6): inventory → dry run → apply → residual dry run. |
| G7 | orphan function deletion | done 2026-12-13 (§7): 4 orphans + 3 removed legacy auth functions. |
| G8 | recommender image | approved by D5 (§8) |
| G9 / G10 | client release, iOS | not in this round: `CLIENT_RELEASE_PENDING`, `REQUIRES_DEVICE_VERIFICATION` |
| G11 | old clients send an unfiltered block list | hold lifted by D1. `PRODUCTION_DEPLOYED` 2026-12-13: `reportAndBlockUser` writes `ownerVisible`, new trigger `onBlockEdgeCreated`, Rules `86537756`. Edges written before carry no marker and are not back-filled (the reporter's own list stays empty for them; the server still excludes the pair) — owner item. |
| G12 | `AVATAR_UPLOAD_ALLOWED_UIDS` in dotenv + manifest | **done 2026-12-13.** Key removed from the deploy dotenv (31 keys) and from `beginAvatarGenerationFromOnboardingPhotos` (batch V1, `--allow-remove-key`); the live revision has no such variable. Residue: LEAD-3. |
| G13 | one orphan open blind application | **done 2026-12-13.** Application closed with its questionnaire by the correction script (re-run 0), then `blindMeetingMatchingTick` deployed (batch B4); its first scheduled run on the new revision answered 200. |
| G14 | traffic pins on two services | **done 2026-12-13.** Fresh revisions `getchatrealprofilephoto-00016-tol` and `approveavatarcandidate-00022-xar` (batch V2) got a zero-traffic tag: both loaded and refused an unauthenticated call from the function code (`UNAUTHENTICATED`, no error log). Then `update-traffic --to-latest`; tags removed; both services `Ready` True and follow LATEST. Rollback: `getchatrealprofilephoto-00007-doq` (its image must still exist to be usable — not re-checked) / `approveavatarcandidate-00019-xir`. |

## 5. Owner follow-up (stays open until the owner closes it)

| ID | What | State |
|---|---|---|
| OWNER-LEGAL-01 | Final manual review of the privacy-notice wording | `OWNER_REVIEW_PENDING` |
| OWNER-LEGAL-02 | Legal review of the retention / destruction policy | `REQUIRES_LEGAL_REVIEW` |
| OWNER-LEGAL-03 | Undecided periods: block relations, appeal text and evidence, deletion audit records, dispatch-log TTL, phone hash, and other operational logs | `RETENTION_POLICY_REVIEW_PENDING` |
| OWNER-LEGAL-04 | Whether existing users need a separate notice or renewed consent | `REQUIRES_LEGAL_REVIEW` |
| OWNER-LEGAL-05 | Long-term retention review procedure for permanent bans and indefinite suspensions | `OWNER_REVIEW_PENDING`, `RETENTION_POLICY_REVIEW_PENDING` |
| OWNER-Q-01 | FND-MOD3-1: a sanctioned account loses its session within an hour. Appeal works (ticket); in-app withdrawal, consent change and the appeal result need a session. A = keep the support address and hosted pages on the refusal screen (done in the client, unreleased); B = add a ticket-based withdrawal later | `OWNER_REVIEW_PENDING` |
| OWNER-Q-02 | FND-BLINDX-4: the one legacy `awaiting_acceptance` meeting carries a legacy payment record; the clean-up refuses it. Decide what the payment record means (refunded / never charged / to be settled) before the meeting is closed | `OWNER_REVIEW_PENDING` |
| OWNER-Q-03 | LEAD-2: after a meeting, a mutual choice opens no direct room when the two no longer share a campus-life zone ("same zone only" applied literally) | `OWNER_REVIEW_PENDING` |
| OWNER-Q-04 | No screen for withdrawing an optional consent exists anywhere in the client; restricted accounts cannot use the in-app inquiry (they have the appeal form and the support address) | `OWNER_REVIEW_PENDING` |
| OWNER-Q-05 | Block edges written before 2026-12-13 carry no `ownerVisible` marker: the reporter's own block list does not show them (the pair stays excluded by the server). Back-fill or leave | `OWNER_REVIEW_PENDING` |
| OWNER-Q-06 | FND-AUTHZ3-1 (low): `recommendationExclusions` shows the owner the app uid of a Kakao friend | `OWNER_REVIEW_PENDING` |
| OWNER-Q-07 | FND-MOD-9: a sanction of an account without a verified mailbox cannot follow a withdrawal (no new identifier was introduced) | `OWNER_REVIEW_PENDING` |
| OWNER-Q-08 | Direct create of `app_issue_reports` / `app_inquiries` stays allowed by Rules so that support stays reachable; launch routing of the sanction screen uses the device clock until the server answer arrives | `OWNER_REVIEW_PENDING` |
| OWNER-Q-09 | NL-1 / NL-1b: non-blind dispatch records and operator log lines keep account ids; dispatch-log TTL undecided (part of OWNER-LEGAL-03) | `RETENTION_POLICY_REVIEW_PENDING` |
| OWNER-Q-10 | The verification record keeps the raw phone number next to the keyed hash; period undecided (part of OWNER-LEGAL-03). `adultIdentityOwnershipBackfillCli` was never run | `RETENTION_POLICY_REVIEW_PENDING` |
| OWNER-Q-11 | 3 team groups without an unambiguous campus-life zone were left unfilled; the suspension sweep handles at most 200 accounts per run | `OWNER_REVIEW_PENDING` (low) |
| CLIENT-REL | Every client change of this round (`8689ee24`, `7b87b0c4`, earlier client commits) is unreleased: no store build carries it. `refreshMyAccountState`, the hidden-content callables and the stamp proximity proof are live on the server and unused until then | `CLIENT_RELEASE_PENDING`, `REQUIRES_DEVICE_VERIFICATION` |

Publishing the notice does not close any of these.

### G14 — what the audit log shows

| Service | Pin | Who / how / when | Around it | Consequence |
|---|---|---|---|---|
| `getchatrealprofilephoto` | 100 % → `00007-doq` (built 2026-07-27) | project owner account, `gcloud` `ReplaceService`, 2026-07-30 12:55 – 12:56 UTC | two deploys the same day (10:38, 11:34 UTC); commit `21f5fc34` of 2026-07-30 10:52 UTC says the earlier deploy crashed on module load ("healthcheck failure") and restores the dependencies. The pin followed that incident. No record says why it stayed after the fix deploy. | Revisions `00012` (2026-08-09) and `00013` (2026-12-06) never served. Production still runs the 2026-07-27 code of this callable: no real-photo block check (`b74deaa0`), no account-state gate (`bfec7194`). |
| `approveavatarcandidate` | 100 % → `00019-xir` | project owner account, `gcloud`, 2026-09-18 10:16 UTC (to `00017-roc`) then 10:18 UTC (to `00019-xir`) | two deploys at 10:06 and 10:13 UTC; a manual roll back and forward | Pinned to what is also the newest revision: behaviour is current, but the next deploy would not serve. |

Rollback targets: `getchatrealprofilephoto-00007-doq`, `approveavatarcandidate-00019-xir`.

**G14 candidate check (2026-12-13 ≈ 00:00 KST).** `getChatRealProfilePhoto`: the newest revision `00013-zow` (2026-12-06) cannot be the candidate — its image no longer exists (the function's Artifact Registry package lists no image; the revision never served and was retired at once, so nothing kept the image). Found by giving it a zero-traffic tag (`g14check`): Cloud Run answered `Container import failed`. The tag was removed again; `spec.traffic` is back to `00007-doq` 100 % with no tag, `RoutesReady` True, and the live URL answers an unauthenticated call with 401 as before. **Side effect of that attempt:** the service's `Ready` / `ConfigurationsReady` conditions now read False (`ContainerImageImportFailed`) because Cloud Run re-evaluated the newest revision; serving is not affected (traffic and route are on `00007-doq`), and the condition clears with the next successful deploy. Consequence: G14 needs a fresh deploy of this function (new image, new revision), a check of that revision, then `update-traffic --to-latest`; rollback target stays `00007-doq`. `approveAvatarCandidate`: the pinned `00019-xir` (2026-09-18) is also the newest revision (the function was not part of the 2026-12-06 rollout), so un-pinning changes no code; it is done together with its deploy in this round (backups: `.tmp/lead-tools/converge/g14/*_before.json`).

## 6. Production data clean-up

| Item | Inventory (read-only) | Applied | Kept and why | Verification |
|---|---|---|---|---|
| Operator uid on `users/{uid}` (`moderationActionedBy`, `moderationRestoredBy`) | 1 user document, both fields; 0 public posts / comments with the fields (dry runs of 2026-12-12 and 2026-12-13) | 2026-12-13 ≈ 00:30 KST: `scripts/moderation_operator_id_migration.mjs --apply --task strip --allow-production` → 1 document stripped (2 fields deleted, nothing else on the document changed) | the operator stays on the server-only audit record, as designed | second run: 0 documents with the fields. Script tests 2 / 2 (emulator, run alone). |
| Operator free text on `users/{uid}` (`moderationActionReason`, `moderationRestoreReason`) | 1 user document, both fields; account not under a sanction; both texts already on audit records | 2026-12-13 ≈ 00:30 KST: `scripts/moderation_notice_migration.mjs --apply --task user-reason --allow-production` → 1 document cleaned, 0 audit records created | — | second run: 0 documents with free text. Script tests 4 / 4. |
| Legacy account reports without `reportKind` | 3 open, all unlinkable (target and reporter without account or identity record), none case-restricted (dry runs before and after the functions deploy) | 2026-12-13 ≈ 07:06 KST, after batches M1 / M3: `scripts/moderation_legacy_report_cleanup.mjs --apply --expect 3 --allow-production` → `closedAndDestroyed 3`, `closedAndKept 0` | nothing kept | re-run: 0 open, 0 candidates; `reports` collection 0 documents |
| Reminder tasks | 9 promises scanned, 0 without a task | nothing to do | — | dry run 2026-12-12 |

| Open application of a withdrawn applicant (G13) | 1 open application without a `users` document, solo, not bound to a meeting; 1 questionnaire document | 2026-12-13: `blindx_residue_correction.mjs --apply --allow-production --task withdrawn-applications` → closed 1 | — | re-run 0 |
| Profile copy of a vacated seat | 1 (in the legacy `awaiting_acceptance` meeting) | task `public-profiles` → deleted 1 | — | re-run 0 |
| Questionnaires of accounts that no longer exist | 2 documents of missing accounts (1 went with the application above) | task `orphan-questionnaires` → 1 account cleared | questionnaires of the 4 existing accounts | re-run 0 |
| Team members without an account | 20 entries in 16 of 17 `eventTeamSetups` | task `ghost-team-members` → removed 20; 14 teams emptied → `purge_pending` (existing 30-day purge) | 3 teams with live members | re-run 0; the deployed trigger re-derived the 17 `meetingGroups` mirrors |
| Team group without a campus-life zone | 5 without any zone field, 1 unambiguous | task `group-zones` → filled 1 | 3 groups not filled (member without a zone 2, roster mismatch 1): not unambiguous, no value invented | re-run: `wouldFill 0` |
| Blind dispatch records naming recipients | 3 records, 17 recipient entries in the record ids | after batches B2 / B4: task `dispatch-recipients` → moved 3 to uid-free ids | type and timestamps (de-duplication) | re-run: 0 ids / 0 fields name a recipient |
| Legacy `awaiting_acceptance` meeting | 1 (plus 1 Play review fixture, skipped) | **not applied**: the tool refuses it (`legacy_payment_record`) | whole meeting — a payment record is the owner's decision | open (FND-BLINDX-4) |
| Verified phone index | 7 adult verification records, 0 indexed, 0 stale / unkeyed / legacy | after batch A1: `verifiedPhoneHashIndexRepairCli --apply` (key through the environment only) → 7 indexed | — | residual dry run: `indexedRecords 7`, every other counter 0; second apply changes nothing; 7 index ids and 7 record hashes all `k1_<64 hex>` and equal |
| Student mailbox bindings | 8 verified holders, 3 bindings | `studentEmailBindingAuditCli --apply` → 5 documents | — | 8 holders / 8 healthy bindings, 0 leftovers, 0 duplicates |
| Season schedule mirror (NL-3) | 0 matches | nothing to do | — | dry run 2026-12-13 |

Temporary recovery copies of the small collections the blind-meeting and report clean-ups write were taken outside the repository before the apply and deleted after the residual checks (2026-12-13); nothing destroyed in this round is kept in a copy.

## 7. Production resources removed

| Resource | Original purpose (first commit → removal from source) | Evidence of non-use | State |
|---|---|---|---|
| `saveUserPhoneHash` (callable) | stores the phone hash after Kakao login, for contact blocking (`3f862f20`, 2026-04-08 → removed from source in `a6c95c9c`, 2026-09-03) | no export in `functions/src`, no caller in `lib/`; Cloud Monitoring `request_count`: no series in the last 42 days. Earlier than that cannot be checked (metric retention 6 weeks, `_Default` log bucket 30 days) — not claimed as zero. Live revision `00007-kig` (2026-08-09). | **deleted 2026-12-13** |
| `onUserPhoneHashUpsert` (Firestore trigger on `userPrivate/{uid}`) | mutual contact-block edges when a phone hash appears (same commits) | same; no invocation in 42 days. Live revision `00005-tan`. | **deleted 2026-12-13** |
| `onFestivalChatMessageCreated` (trigger on `festivalChatRooms/{roomId}/messages/{messageId}`) | festival web chat push (`232e6508`, 2026-05-27 → `8978d53c`, 2026-08-30 "retire festival web") | same; no invocation in 42 days. Live revision `00001-haj`. | **deleted 2026-12-13** |
| `sendUpcomingPromiseReminderPushes` (15-minute schedule) | reminder one hour before a promise (`d6dc66b6`, 2026-04-15); replaced by `schedulePromiseReminderTask` + `dispatchPromiseReminder` (Cloud Tasks queue `dispatchPromiseReminder`, RUNNING); export removed in `7e9921a0` (2026-12-02), a unit test pins its absence | the live copy is still invoked by its scheduler job (4,033 runs in 42 days, all 2xx) — the deployed revision is the old no-op. The two replacement functions and the queue are live. | **deleted 2026-12-13** with its scheduler job (the live body only logged "skipped: exact task queue is active"); queue `dispatchPromiseReminder` untouched, RUNNING |

Checked on 2026-12-12 before deletion (read-only): the collections the three orphan functions act on are empty — `userPrivate` (top-level documents) 0, `festivalChatRooms` 0, `phoneHashIndex` 0. The live `onUserPhoneHashUpsert` code writes `phoneHashIndex` and logs the hash, and the live `saveUserPhoneHash` lets a signed-in caller write a phone hash into `userPrivate/{uid}`; both are a reachable surface until deleted. Reminder replacement: queue `dispatchPromiseReminder` RUNNING, 0 queued tasks; request logs of `dispatchPromiseReminder` / `schedulePromiseReminderTask` in the last 30 days contain only the 403s of 2026-12-06 (unauthenticated probes of that rollout) and no error entry. No reminder was due in that window, so a production dispatch was **not observed**; the evidence for the new path is the emulator suites and the back-fill dry-run (9 promises scanned, 0 without a task). Superseded image `recs-pipeline:zone-3e48faa4-20261212` (first build of this round) is listed here for removal; not removed yet.

**2026-12-13.** Deleted with `firebase functions:delete`: the four above (06:05 KST; afterwards 115 functions, no scheduler job of the reminder name, no Eventarc trigger of the two triggers) and, after the functions deploy, the three callables removed from source — `createFirebaseCustomToken`, `completeStudentEmailLink`, `sendStudentVerificationEmail` (request logs of the last 30 days: only the unauthenticated probes of the 2026-12-06 rollout; no caller in `lib/` or `public/`; earlier than the log retention is not claimed). Live function set afterwards: 117, identical to the exports of the source. Superseded recommender image `recs-pipeline:zone-3e48faa4-20261212` (`sha256:2337c55a…`) deleted after confirming all 11 jobs run `sha256:1aabbb71…`; `latest`, `privacy-gate-501f6dc-20260905` and the recovery tags were not touched.

## 8. Recommender

State read on 2026-12-12 (job configuration backed up in `.tmp/lead-tools/converge/recs_jobs_20261212.json`):

| Jobs | Image now | Last run |
|---|---|---|
| `recs-export`, `recs-clip`, `recs-svd`, `recs-knn`, `recs-rrf`, `recs-daily`, `recs-verify` | `recs-pipeline:privacy-gate-501f6dc-20260905` (`sha256:13c89ee39f48…`, built 2026-09-05) | daily 04:00 KST by `recs-daily-trigger` → workflow `recs-pipeline`; `recs-verify` has failed every day of the last 14 (`failed_clip_source`, `insufficient_candidate_pool`, `no_compatible_pair`) |
| `recs-meeting-group-index`, `recs-meeting-recommend`, `recs-meeting-daily`, `recs-meeting-verify` | `recs-pipeline:latest` (`sha256:d398a7a61551…`, built 2026-08-29) | 2026-09-05 |

All jobs: service account `seolleyeon-recs-sa`, env `GCP_PROJECT`, `GCS_BUCKET`, no secrets. The zone policy in the Python source dates from `3e48faa4` (2026-12-02) and is in neither image. Python suite on the branch: 218 passed (`recsys/tests`, zone audit).

Baseline before the change (read-only audit of the served results, date key `20261211`, expected policy `enforced`; `.tmp/lead-tools/converge/data/recs_audit_before_20261211.json`): 23 users, 92 `modelRecs` source documents (23 without a policy stamp, 69 stamped `off`), 2 `dailyRecs` stamped `off`, 5 season groups consistent, 2 blind meetings of which 1 spans different zones. Gate result: failed (`modelRecs:policy_missing`, `modelRecs:policy_off`, `dailyRecs:policy_off`, `blind:crossZoneMeetings`).

| Step | State |
|---|---|
| Image build | Cloud Build `2234d6a9` SUCCESS (default machine type, one build). Tag `zone-3e48faa4-20261212`, digest `sha256:2337c55ac77c74b22d3e38ceaaf0310afb27eaf7b5c4ab01a80fde14dff2eeda`, source `3e48faa4`. `latest` and `privacy-gate-501f6dc-20260905` were not moved (rollback images). |
| Job update | 2026-12-12 (≈ 06:40 KST): the eleven `recs-*` jobs point at the digest. Read back at 07:03 KST: 11 / 11 on the new digest; args, env, service account, resources, timeout, retries and task count equal to the backup (`recs_jobs_20261212.json` vs `recs_jobs_after_20261212.json`, `recs_jobs_compare.py`). The 04:00 KST scheduled run of 2026-12-12 still used the old image. |
| Rollback | `gcloud run jobs update <job> --image …recs-pipeline:privacy-gate-501f6dc-20260905` (seven 1:1 jobs) and `…:latest` (four meeting jobs) |

The one cross-zone blind meeting is existing production data, not a recommender output: it is handled in §6 by its state, not here.

### Run 1 (first image) — failed at verify, root cause found

Workflow `recs-pipeline` execution `984f25c4` (2026-12-11T22:03–22:06Z): export, clip, svd, knn, rrf, daily succeeded;
`recs-verify` failed (`campus_life_zone_policy_provenance_mismatch`, `failed_clip_source`); the workflow stops there, so
the four meeting jobs did not run. Audit after it: `dailyRecs` 2 enforced, `modelRecs` 69 enforced + **23 without a stamp**.

Root cause (the same one that made `recs-verify` fail on every one of the last ≥ 14 days): the CLIP exporter wrote a
status document per viewer (`empty` / `skipped`, with reason and policy stamp) and then its "erase stale output" pass
replaced every viewer without a recommendation with a bare `status: ineligible` document — no reason, no policy stamp.
With 23 users and no displayable pair that was all 23 CLIP documents. The SVD and KNN exporters had the same pass
(without the stamp), latent because their status documents are written elsewhere.

Fix `367993f3`: one planner (`plan_stale_source_documents`) for the three exporters — a viewer written in this run is
never touched, a privacy-ready viewer without output is `empty` / `no_displayable_candidate`, anyone else is
`ineligible` / `viewer_privacy_not_ready`, and every such document carries the policy stamp.
Tests: `recsys/tests/test_stale_source_documents.py` 8 / 8 (planner, CLIP/SVD/KNN against a fake Firestore, and what
`evaluate_verify_health` makes of the old and the new documents); `recsys/tests` + zone audit test 226 passed; the
exporter/policy files under `tests/` 73 passed. CI already runs `pytest -q recsys/tests`.

### Run 2 (fixed image) — succeeded

| Step | State |
|---|---|
| Image build | Cloud Build `d6457b13` SUCCESS (default machine type, ≈ 7 min). Tag `zone-367993f3-20261212`, digest `sha256:1aabbb71c61f223f44a2b6e49fd3b946ed1d2f3432b35bcaf351728b5c0efeb7`, source `367993f3`. `latest`, `privacy-gate-501f6dc-20260905` and `zone-3e48faa4-20261212` not moved. |
| Job update | 2026-12-12 ≈ 15:23 KST: 11 / 11 jobs on the new digest, configuration equal to the backup (`recs_jobs_compare.py`). The first attempt at 07:28 KST never ran (the session dropped); between 06:40 and 15:23 KST the jobs pointed at the first image, and no scheduled run fell in that window. |
| Pipeline | Workflow execution `76453b98` (2026-12-12T06:24–06:29Z) **SUCCEEDED**: export, svd, knn, clip, rrf, daily, verify, meeting-group-index, meeting-recommend, meeting-daily, meeting-verify — 11 / 11 job executions succeeded. `recs-verify`: `healthy=True degraded=True fatal=False`, reasons `insufficient_candidate_pool`, `no_compatible_pair` (a data shortage, not a fault: 2 eligible actors, candidate pool 1). First green verify in the 14 days of executions that were checked; first meeting-job run since 2026-09-05. |
| Result audit (`scripts/campus_life_zone_recommendation_audit.py --date-key 20261212 --expected-policy enforced --max-cross-zone 0`) | `modelRecs` 92 / 92 stamped `enforced` (clip 16 ineligible · 5 empty · 1 skipped · 1 empty-no-compatible; svd/knn 23 skipped `insufficient_signal`; rrf 16 ineligible · 7 empty), `dailyRecs` 2 / 2 `enforced`, 1:1 cross-zone pairs 0, season group index 5 consistent / 0 mismatch, no meeting recommendation document (the 5 groups have no zone, so none is matchable). The gate still exits 1 on **one** item: `blind:crossZoneMeetings` 1 — see below. |
| Users without a zone | Not recommended and not recommendable: they are `ineligible` or `empty` in every source, with the stamp. |
| Old results | Date `20261211` (the only date the client can fall back to) read back: 92 source documents, every one with 0 items → nothing from the old image is served. Older dates are not read by the client. Nothing was deleted. From 2026-12-13 the fallback date is itself an enforced run. |
| Cost | 2 Cloud Builds on the default machine (≈ 14 build-minutes in total: inside the monthly free build minutes if those are unused, otherwise below USD 0.1), 2 pipeline runs of 11 short CPU-only jobs (seconds each), 2 new images kept in Artifact Registry (estimate given before the build: at most ≈ USD 0.13 / month each; not measured). The first image (`zone-3e48faa4-20261212`) is superseded and is not a rollback target; it is left in place and listed for removal in §7. |
| Rollback | `gcloud run jobs update <job> --image …recs-pipeline:privacy-gate-501f6dc-20260905` (seven 1:1 jobs) and `…:latest` (four meeting jobs). Both tags are untouched. |

`blind:crossZoneMeetings` 1 is not a recommender output. It is a `blindMeetings` document created 2026-08-31, still in
the removed state `awaitingAcceptance`, flagged `legacyRepairRequired`, with 6 participants of whom 2 no longer have a
`users` document (withdrawn) — "no shared zone" is the audit's reading of the missing accounts. The other meeting is
the store-review fixture (`reviewFixture`, `chat_open`) and is compatible. The legacy document is handled in §6.

Client note (wave 2): `lib/services/ai_recommendation_service.dart` still has a "rollout activation OFF" branch that
skips the client-side zone guard for a document stamped `off`. The server no longer has that switch; the branch goes
with the client clean-up so the newest client always enforces.

## 9. Deploy log

### 9.1 Function batches (2026-12-13, guarded script, one deploy per function)

Source: the merged tree (`7e951578`, identical to `9c45bb01`). Every batch: env contract PASS, env regression guard PASS with the declared keys only, predeploy build PASS, then the post-check (new revision ready, 100 % of traffic, declared secrets bound, callables refuse an unauthenticated empty call with 401 / 403 / 400 and never 5xx). "Forced" = the symbol comparison called the function unchanged but a file it runs changed in this round.

| Batch | Function | Previous revision | New revision (serving 100 %) | Note |
|---|---|---|---|---|
| A1-phone-hash | `verifyAdultIdentityAfterLogin` | `00004-ful` | `00005-piy` |  |
| A1-phone-hash | `syncContactBlocks` | `00009-rin` | `00010-gon` |  |
| A2-primary-auth | `sendPrimaryStudentEmailLink` | `00004-ray` | `00005-foj` |  |
| A2-primary-auth | `completePrimaryStudentEmailAuth` | `00003-veb` | `00004-bem` |  |
| A2-primary-auth | `recordTermsAcceptance` | `00002-ciq` | `00003-zax` |  |
| A2-primary-auth | `purgeExpiredEmailLinkTokens` | `00005-bid` | `00006-yos` |  |
| A3-onBlockEdgeCreated | `onBlockEdgeCreated` | — | `00001-quq` | new; retry on (`--allow-failure-policy`) |
| M1-moderation-console | `decideCommunityReport` | `00003-cuz` | `00004-xob` |  |
| M1-moderation-console | `decideCommunityReporterSanction` | `00001-mof` | `00002-buv` |  |
| M1-moderation-console | `setCommunityReportReviewing` | `00002-tag` | `00003-vum` |  |
| M1-moderation-console | `getCommunityModerationReport` | `00001-ref` | `00002-ban` |  |
| M1-moderation-console | `listCommunityModerationReports` | `00002-mem` | `00003-cuq` |  |
| M1-moderation-console | `listCommunityReporterFindings` | `00001-hav` | `00002-yub` |  |
| M1-moderation-console | `liftCommunitySanction` | `00001-kob` | `00002-xax` |  |
| M1-moderation-console | `decideCommunityAppeal` | `00001-wir` | `00002-hib` |  |
| M1-moderation-console | `setCommunityLegalHold` | `00001-hih` | `00002-zuf` |  |
| M1-moderation-console | `clearCommunityLegalHold` | `00001-yuy` | `00002-yoz` |  |
| M1-moderation-console | `restoreCommunityAccount` | `00002-pog` | `00003-rub` |  |
| M1-moderation-console | `checkCommunityModerationDeadlines` | `00002-boy` | `00003-soc` |  |
| M1-moderation-console | `decideCommunityRetentionReview` | `00001-lac` | `00002-yif` |  |
| M1-moderation-console | `getCommunityAppeal` | `00001-qub` | `00002-dep` |  |
| M1-moderation-console | `getCommunityModerationAccess` | `00003-yik` | `00004-qoc` |  |
| M1-moderation-console | `liftDeletedAccountSanction` | `00001-hac` | `00002-val` |  |
| M1-moderation-console | `listCommunityAppeals` | `00001-miz` | `00002-met` |  |
| M1-moderation-console | `listCommunityRetentionReviews` | `00001-zim` | `00002-col` |  |
| M2-new-callables | `refreshMyAccountState` | — | `00001-foy` | new |
| M2-new-callables | `listCommunityHiddenContent` | — | `00001-xul` | new |
| M2-new-callables | `decideCommunityHiddenContent` | — | `00001-rup` | new |
| M3-reports-bamboo-appeal | `reportAndBlockUser` | `00011-wiq` | `00012-lac` |  |
| M3-reports-bamboo-appeal | `reportBambooContent` | `00002-dip` | `00003-bik` |  |
| M3-reports-bamboo-appeal | `submitSafetyAppeal` | `00001-jow` | `00002-hek` | forced |
| M3-reports-bamboo-appeal | `submitSafetyAppealWithTicket` | `00001-zag` | `00002-fod` | forced |
| M3-reports-bamboo-appeal | `createCommunityComment` | `00004-vux` | `00005-tuv` |  |
| M3-reports-bamboo-appeal | `createCommunityPost` | `00004-vat` | `00005-den` |  |
| M3-reports-bamboo-appeal | `deleteCommunityComment` | `00002-joh` | `00003-xep` |  |
| M3-reports-bamboo-appeal | `deleteCommunityPost` | `00002-jin` | `00003-sec` |  |
| B1-stamp | `prepareSafetyStampProximity` | — | `00001-fiw` | new |
| B1-stamp | `submitSafetyStamp` | `00002-med` | `00003-miy` |  |
| B1-stamp | `submitSafetyStampFollowUp` | `00003-raw` | `00004-xaj` | forced |
| B2-blind | `blindMeetingAction` | `00020-dip` | `00021-fiw` |  |
| B2-blind | `blindMeetingOps` | `00004-dux` | `00005-mav` |  |
| B2-blind | `blindMeetingLifecycleTick` | `00006-jug` | `00007-cip` |  |
| B3-season | `createSeasonMeetingDepositIntent` | `00003-bav` | `00004-hiv` |  |
| B3-season | `cancelSeasonMeeting` | `00003-nof` | `00004-yol` |  |
| B3-season | `reportSeasonMeetingNoShow` | `00003-nar` | `00004-hot` | forced |
| B3-season | `claimSeasonMeetingReplacementSeat` | `00003-cis` | `00004-xof` | forced |
| B3-season | `refundSeasonMeetingDeposit` | `00003-fin` | `00004-rik` | forced |
| B4-matching-tick | `blindMeetingMatchingTick` | `00006-fes` | `00007-zus` |  |
| B5-match-triggers | `onInteractionCreated` | `00010-gul` | `00011-fun` |  |
| B5-match-triggers | `onRecEventCreated` | `00009-daq` | `00010-veg` |  |
| V1-avatar-g12 | `beginAvatarGenerationFromOnboardingPhotos` | `00006-wix` | `00007-duf` | `RESEND_FROM_EMAIL` corrected (LEAD-4) |
| V2-g14 | `approveAvatarCandidate` | `00019-xir` | `00022-xar` | traffic moved by hand after the tag check (G14); `RESEND_FROM_EMAIL` corrected (LEAD-4) |
| V2-g14 | `getChatRealProfilePhoto` | `00007-doq` | `00016-tol` | forced; traffic moved by hand after the tag check (G14); `RESEND_FROM_EMAIL` corrected (LEAD-4) |
| G1-deletion-retention | `cleanupAvatarMedia` | `00016-cap` | `00017-rew` |  |
| G1-deletion-retention | `purgeAccountDeletionRetention` | `00007-din` | `00008-yus` |  |

Declared environment changes: `--allow-remove-key AVATAR_UPLOAD_ALLOWED_UIDS` (every batch whose live service had it), `--allow-add-key KAKAO_APP_ID` / `IAP_VERIFICATION_MODE` (services last deployed before those keys existed), `--allow-change-key RESEND_FROM_EMAIL` (V1, V2). No other key changed. 62 function services were not deployed and kept their revision.

### 9.2 Secret `PHONE_HASH_HMAC_KEY` after the deploy (read-only check)

Version 1 ENABLED (the only version). Secret-level `secretAccessor`: one member, the runtime (default compute) service account; no public member; no other role bound on the secret. Bound as an environment secret, version 1, to exactly `verifyAdultIdentityAfterLogin` and `syncContactBlocks`; both run as that service account, serve their latest revision and are `Ready`. The value was never printed; the repair CLI received it through its process environment.

### 9.3 Rules, Hosting

| Target | Previous | New | Verification |
|---|---|---|---|
| Firestore Rules | ruleset `fef2099d` (2026-12-06; copy kept in `.tmp/lead-tools/deploy2/live_firestore_before.rules`) | `86537756`, released 2026-12-12T22:14:29Z | live source equals `firestore.rules` of the merged tree; compile warning `Invalid variable name: request` at line 1948 is in a function that the previous ruleset already had |
| Hosting `seolleyeon-final` | release of 2026-12-06 | released 2026-12-12T22:18Z (2026-12-13 07:18 KST) through the publish guard (`policy pages: effective date 2026-12-12`) | 8 public pages fetched and equal to `public/` (privacy, terms, support, account deletion, sign-up guide, e-mail link page, index, child safety). The notice states the effective date 2026-12-12; it went live the following morning — no publish time is stated anywhere on the pages |
| Storage Rules | `bc7c8aa0` (2026-08-09) | not deployed (file unchanged) | — |

### 9.4 Not verified in production

No sanctioned account, report, account deletion, stamp or adult verification was exercised against production (no real account was sanctioned or deleted, no payment made). Evidence for behaviour is the emulator suites (CI 13 / 13 and the local 63-step sweep); production evidence is limited to: new revisions load and serve, refuse unauthenticated calls, scheduled functions ran once or more on the new revisions with 200 (`blindMeetingMatchingTick`, `blindMeetingLifecycleTick`, `checkCommunityModerationDeadlines`), no error-level log, and the data checks of §6. A real mail round trip: NOT RUN. Devices, BLE, store builds: NOT RUN.

## 10. Not in this round (kept open)

AUD-02, AUD-03, AUD-04, AUD-07, AUD-10, AUD-13, AUD-15, AUD-19, AUD-20, AUD-21, NEW-11, NEW-12,
OPS-03 (only clearly identified test residue is touched), iOS Crashlytics dSYM, iOS Archive, Android
release signing and store release.
