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
| FND-SAFE-8 | CONFIRMED_OPEN (production data) | 3 unlinkable legacy reports; clean-up script ready, applied after the functions deploy (§6) | script test 3 | `852affd0` |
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
| FND-ZONE-10 | CONFIRMED_FIXED (source) · production row pending (G13) | an open application whose applicant is gone is closed by the matching tick / the correction script | withdrawnApplicant 7, script 15 | `852affd0` |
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
| FND-SCHED2-3 | ALREADY_FIXED_AND_VERIFIED · production rows pending | account deletion removes the uid from the log; 3 old production records go with the correction script (§6) | dispatch log privacy 6 | — |
| FND-SCHED2-4 | ALREADY_FIXED_AND_VERIFIED | a team with accepted members is never due for the empty-team purge | accountDeletionRetentionScale 10 | — |
| FND-AUTHX-1 | CONFIRMED_FIXED | block-edge visibility (G11) | rules 474, attack 210, contactBlocks C12/C13 | `cedbffe8` `852affd0` |
| FND-AUTHX-2 | CONFIRMED_FIXED | as FND-AUTHX-1 | as above | `cedbffe8` `852affd0` |
| FND-AUTHX-3 | CONFIRMED_FIXED | as FND-AUTHX-1 (rollout: rules after functions) | as above | `cedbffe8` `852affd0` |
| FND-AUTHX-4 | CONFIRMED_FIXED (source) · production cut-over pending | phone hashes keyed with `PHONE_HASH_HMAC_KEY`; secret created 2026-12-12 | phoneHashKeyring unit, index repair 3 | `852affd0` |
| FND-AUTHX-5 | CONFIRMED_FIXED (source) · production cut-over pending | verified phone index rebuilt by the repair CLI | index repair 3 | `852affd0` |
| FND-AUTHX-6 | CONFIRMED_FIXED | a contact match is not a full block for a pair that already matched | contactBlocks C11 | `852affd0` |
| FND-AUTHX-7 | CONFIRMED_FIXED | leftover reservations ignored and removable; sign-in mail request / rate documents purged in the nightly token purge | contention T4c, binding audit 2, request purge 4 + 4 | `852affd0` |
| FND-AUTHX-8 | ALREADY_FIXED_AND_VERIFIED | no e-mail hash fragment in logs | studentEmailBinding unit pin | — |
| FND-AUTHX-9 | CONFIRMED_FIXED (tool) · production run pending | binding audit CLI repairs single verified holders, counts the rest | binding audit 2 | `852affd0` |
| FND-AUTHX-10 | CONFIRMED_FIXED | adult-identity claim: legacy-holder lookup outside the transaction (25 concurrent claims: 21 ok + 4 engine errors before, 25 ok after — agent's measurement) | adultIdentityOwnership 16 | `852affd0` |
| FND-AUTHX-11 | CONFIRMED_FIXED | = FND-SAFE-4 | as FND-SAFE-4 | `cedbffe8` `852affd0` |
| FND-AUTHX-12 | ALREADY_FIXED_AND_VERIFIED | same-mailbox completions serialised: one account, one binding | contention 24 | — |
| FND-AUTHX-13 | ALREADY_FIXED_AND_VERIFIED · residual FND-AUTHZ3-1 open | `recommendationExclusions` contract; the owner-readable target id of a Kakao friend stays (low) | rules 474 | — |
| FND-BLINDX-1 | CONFIRMED_FIXED | `detachGroupChatMember` no longer re-creates a placeholder key | participantInfoRelease 7 | `852affd0` |
| FND-BLINDX-2 | CONFIRMED_FIXED (no dedicated test) | no query inside the fill / cancel transactions | automaticReplacement 12, accountDeletionSeat 9 | `852affd0` |
| FND-BLINDX-3 | CONFIRMED_FIXED | `ensureGroupChat` repair does not re-add a vacated seat | profileRemnants 11 | `852affd0` |
| FND-BLINDX-4 | CONFIRMED_OPEN (production data) · tool ready | legacy `awaiting_acceptance` meeting; closed by the correction script task (§6) | legacyAcceptanceClosure unit 8, script 15 | `852affd0` |
| FND-BLINDX-5 | CONFIRMED_OPEN (production data) · tool ready | legacy rows; the other correction tasks (§6) | script 15 | `852affd0` |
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

## 4. Gates

| Gate | Was blocked by | State now |
|---|---|---|
| G1 | privacy notice not published | open — notice to be published in this round (D2), then `cleanupAvatarMedia`, `purgeAccountDeletionRetention` |
| G2 | secret | done 2026-12-06; re-checked 2026-12-12 (version 1 enabled) |
| G3 | index `edges.counterpartUid` | done 2026-12-06; composites 40 / 40 READY on 2026-12-12 |
| G4 | old clients cannot stamp | hold lifted by D1; code in wave 1 (BLIND3) |
| G5 | functions before rules | done 2026-12-06; applies again to this round's rules |
| G6 | data migrations | approved by D4; inventory → dry-run → apply per item (§6) |
| G7 | orphan function deletion | approved by D5 after purpose + non-use proof (§7) |
| G8 | recommender image | approved by D5 (§8) |
| G9 / G10 | client release, iOS | not in this round: `CLIENT_RELEASE_PENDING`, `REQUIRES_DEVICE_VERIFICATION` |
| G11 | old clients send an unfiltered block list | hold lifted by D1; code in wave 1 (AUTHZ) |
| G12 | `AVATAR_UPLOAD_ALLOWED_UIDS` in dotenv + manifest | `SOURCE_FIXED`, `LOCAL_TESTS_VERIFIED` (`6565fd09`): the admission no longer reads any uid allowlist; manifest key removed (31 plain keys). Left: remove the key from the deploy dotenv and redeploy `beginAvatarGenerationFromOnboardingPhotos` with the removal declared to the guard. |
| G13 | one orphan open blind application | clean-up approved by D4 / D5 (OPS, BLIND3) |
| G14 | traffic pins on two services | Cause found in the admin-activity audit log (see below). Left: redeploy, verify the new revision, `update-traffic --to-latest`. |

## 5. Owner follow-up (stays open until the owner closes it)

| ID | What | State |
|---|---|---|
| OWNER-LEGAL-01 | Final manual review of the privacy-notice wording | `OWNER_REVIEW_PENDING` |
| OWNER-LEGAL-02 | Legal review of the retention / destruction policy | `REQUIRES_LEGAL_REVIEW` |
| OWNER-LEGAL-03 | Undecided periods: block relations, appeal text and evidence, deletion audit records, dispatch-log TTL, phone hash, and other operational logs | `RETENTION_POLICY_REVIEW_PENDING` |
| OWNER-LEGAL-04 | Whether existing users need a separate notice or renewed consent | `REQUIRES_LEGAL_REVIEW` |
| OWNER-LEGAL-05 | Long-term retention review procedure for permanent bans and indefinite suspensions | `OWNER_REVIEW_PENDING`, `RETENTION_POLICY_REVIEW_PENDING` |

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
| Legacy account reports without `reportKind` | 3 | not back-filled (the `report-kind` task was deliberately not run): they are closed / destroyed by the legacy-report clean-up of this round (§26.2), pending its script and test | — | pending |
| Reminder tasks | 9 promises scanned, 0 without a task | nothing to do | — | dry run 2026-12-12 |

## 7. Production resources removed

| Resource | Original purpose (first commit → removal from source) | Evidence of non-use | State |
|---|---|---|---|
| `saveUserPhoneHash` (callable) | stores the phone hash after Kakao login, for contact blocking (`3f862f20`, 2026-04-08 → removed from source in `a6c95c9c`, 2026-09-03) | no export in `functions/src`, no caller in `lib/`; Cloud Monitoring `request_count`: no series in the last 42 days. Earlier than that cannot be checked (metric retention 6 weeks, `_Default` log bucket 30 days) — not claimed as zero. Live revision `00007-kig` (2026-08-09). | to delete (D5) |
| `onUserPhoneHashUpsert` (Firestore trigger on `userPrivate/{uid}`) | mutual contact-block edges when a phone hash appears (same commits) | same; no invocation in 42 days. Live revision `00005-tan`. | to delete (D5) |
| `onFestivalChatMessageCreated` (trigger on `festivalChatRooms/{roomId}/messages/{messageId}`) | festival web chat push (`232e6508`, 2026-05-27 → `8978d53c`, 2026-08-30 "retire festival web") | same; no invocation in 42 days. Live revision `00001-haj`. | to delete (D5) |
| `sendUpcomingPromiseReminderPushes` (15-minute schedule) | reminder one hour before a promise (`d6dc66b6`, 2026-04-15); replaced by `schedulePromiseReminderTask` + `dispatchPromiseReminder` (Cloud Tasks queue `dispatchPromiseReminder`, RUNNING); export removed in `7e9921a0` (2026-12-02), a unit test pins its absence | the live copy is still invoked by its scheduler job (4,033 runs in 42 days, all 2xx) — the deployed revision is the old no-op. The two replacement functions and the queue are live. | to delete with its scheduler job (D5); the Cloud Tasks queue and its tasks are not touched |

Checked on 2026-12-12 before deletion (read-only): the collections the three orphan functions act on are empty — `userPrivate` (top-level documents) 0, `festivalChatRooms` 0, `phoneHashIndex` 0. The live `onUserPhoneHashUpsert` code writes `phoneHashIndex` and logs the hash, and the live `saveUserPhoneHash` lets a signed-in caller write a phone hash into `userPrivate/{uid}`; both are a reachable surface until deleted. Reminder replacement: queue `dispatchPromiseReminder` RUNNING, 0 queued tasks; request logs of `dispatchPromiseReminder` / `schedulePromiseReminderTask` in the last 30 days contain only the 403s of 2026-12-06 (unauthenticated probes of that rollout) and no error entry. No reminder was due in that window, so a production dispatch was **not observed**; the evidence for the new path is the emulator suites and the back-fill dry-run (9 promises scanned, 0 without a task). Superseded image `recs-pipeline:zone-3e48faa4-20261212` (first build of this round) is listed here for removal; not removed yet.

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

(filled per batch: target · previous revision · new revision · serving revision · guard · verification)

## 10. Not in this round (kept open)

AUD-02, AUD-03, AUD-04, AUD-07, AUD-10, AUD-13, AUD-15, AUD-19, AUD-20, AUD-21, NEW-11, NEW-12,
OPS-03 (only clearly identified test residue is touched), iOS Crashlytics dSYM, iOS Archive, Android
release signing and store release.
