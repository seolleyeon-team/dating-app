# 09 — Safety lifecycle, residual vulnerabilities and production rollout

Started 2026-12-04. Branch `security/safety-lifecycle-20261204`, stacked on
PR #160 head `58f3a4cf` (`security/res-policy-remediation-20261123`), which is
on `security/integration` `491e943a`.

Earlier records are not rewritten; this file adds to them. Source state,
tests, CI, merge, production deploy and production verification are separate
states and are reported separately everywhere below.

## 0. Checkpoint log (newest last)

| When (KST) | What |
|---|---|
| 2026-12-04 | Start. PR #160 OPEN, MERGEABLE, 12 / 13 checks green; the red one is the Flutter job with the 11 known golden diffs. User WIP (app label, build 35, launcher icons, `.backend-deploy/`, dotenv backup, `functions/lib/`) is uncommitted and untouched. Tooling moved from the temp folder to `.tmp/lead-tools/` (git-ignored, survives temp cleanup). |

| 2026-12-04 | Golden analysis done; index `reports(reportKind,status,createdAt)` created and READY; `KAKAO_APP_ID` in the local dotenv. Work packages SAFE / HIDE / STAMP started; all three were cut off once by a usage limit and resumed from their `.tmp/lead-tools/<tag>/PROGRESS.md`. |
| 2026-12-04 | Owner approved the 11 CI renders as golden baselines. Applied on the PR #160 branch: `7d79d838` (failure-image artifact, CI wording), `7792f4b8` (baselines, `CanonicalGoldenComparator`, `test/goldens/README.md`). CI re-run pending. The stacked branch must take these two commits before it is pushed. |

| 2026-12-04 | The baselines were first stored after an RGB conversion (alpha dropped): `requested_ui_07` (translucent backdrop) failed on CI at 12.09 %, the other ten passed exactly. Fixed in `87b9d70d` (the runner's PNG files, unmodified). **PR #160 CI: 13 / 13 green, CLEAN, MERGEABLE at `87b9d70d`.** Not merged (owner's call). The stacked branch was fast-forwarded to `87b9d70d`. |
| 2026-12-04 | SAFE, STAMP, HIDE finished (§4.0–4.2). Running: BLINDX, AUTHX, MOD. |
| 2026-12-06 | **PR #160 merged into `security/integration` as `95bf415c`** (owner's word, merge commit, head `87b9d70d`, 13 / 13 checks). BLINDX, AUTHX, MOD were cut off by a usage limit and resumed from their progress notes. Drift tooling written under `.tmp/lead-tools/drift/` (`symbol_fingerprint.js`, `fetch_live.sh`, `compare.js`); the 103 live source archives are being read (read-only). |

| 2026-12-06 | Drift tool validated on the working tree (PRELIMINARY — the tree is still being edited; the plan uses a rerun at the final SHA): 103 live functions → 7 same, 92 drifted, 4 not in the candidate (`saveUserPhoneHash`, `onUserPhoneHashUpsert`, `onFestivalChatMessageCreated`, `sendUpcomingPromiseReminderPushes`). 34 live archives carry a different `package-lock.json`. Three archives (`checkCommunityModerationDeadlines`, `setCommunityReportReviewing`, `restoreCommunityAccount`, all revision 00001 of 2026-09-17) no longer exist at the recorded generation; the generation uploaded 24 s later stands in for them. Two tool defects found and fixed on the way (sub-folders not extracted; line-number-sensitive keys) — the first pass was discarded. Privacy-notice gate G1 recorded (§9, `09a`). |

## 1. Owner policies of this round (decided — not re-asked)

Withdrawal, reports and re-registration:

| Policy | Decision |
|---|---|
| A reported user withdraws | allowed |
| Withdrawal cancels a report | no |
| Report filed after the target withdrew | possible within the retained material |
| Investigation after withdrawal | continues |
| Same-user check on re-registration | required |
| Re-registration while a report is under investigation | restricted according to risk (operator-reviewed; no automatic threshold is decided) |
| Earlier warnings / violations | inherited while valid |
| Earlier temporary suspension | the remaining time is inherited; never restarted |
| Permanently banned user | re-registration refused |
| Block relationships between existing users | kept within the lawful scope |
| Repeated sanction evasion | subject to additional sanction (operator judgement) |
| False reports | reporter sanction is reviewed (never automatic) |
| Appeal | allowed |
| Personal data | minimum per purpose, destroyed when the period ends |

Retention:

| Retained | Period |
|---|---|
| Minimal safety identity of an ordinary withdrawal | 30 days after the withdrawal completes (this is NOT a 30-day re-registration ban) |
| Evidence of a report under investigation | until the investigation and necessary follow-up end |
| Material of a report with no confirmed violation | unneeded material destroyed when the case closes |
| Confirmed warnings / violations | 1 year from the confirmation |
| Temporary-suspension record | 1 year after the suspension ends |
| Permanent-ban re-registration guard | re-evaluated after 3 years (no automatic lift, no silent indefinite retention) |
| Evidence of a serious incident | per case, by legal basis and necessity |

Safety stamp: proximity to at least one participant of the OTHER side (the
counterpart in 1:1, a member of the opposing team in a team meeting) allows
the stamp. Proximity to a same-team participant never counts. Attendance is
per person.

`KAKAO_APP_ID=1371471` (given by the owner).

The periods are product policy. Their lawfulness (PIPA, the published privacy
policy, notice / consent) has NOT been reviewed; that review is a gate for
production activation and is tracked in §9.

## 2. Design contract (binding for every work package)

### 2.1 Collections — all server-only (`allow read, write: if false`)

| Collection | Purpose |
|---|---|
| `safetyIdentities/{k<keyVersion>_<hmac>}` | One document per (partition, verified mailbox) that has withdrawn or been sanctioned. The anchor of everything that survives an account. Replaces `sanctionIdentityRegistry` (never written in production: its secret does not exist yet). |
| `safetySanctions/{sanctionId}` | One document per warning / confirmed violation / temporary suspension / permanent ban / investigation restriction, bound to an identity id (and to the live uid while one exists). |
| `safetyAppeals/{appealId}` | Appeals. |
| `safetyBlockCarryovers/{identityId}/edges/{edgeId}` | Block edges of a withdrawn identity, re-applied to the new uid on re-registration. |
| `safetyRetentionReviews/{reviewId}` | Operator review queue (3-year permanent-ban review, legal-hold review). |
| `reports/{reportId}`, `moderation_audit_logs`, `moderation_alerts`, `moderation_content_hide_jobs` | existing, already server-only |

Rules must also name these explicitly (default deny is not documentation).

### 2.2 Identity

- Identity id = existing keyed hash: HMAC-SHA-256 with `SANCTION_IDENTITY_HMAC_KEY`, domain string and keyring / rotation exactly as in `sanctionIdentityRegistry.ts` (candidate ids for every configured key on lookup). No raw e-mail, nickname, profile or photo is ever stored on these documents.
- The identity keeps `priorUids` (server-only) so that reports and block edges that reference an old uid can be resolved. No client response, log line or public document carries a prior uid, an identity id, or the fact that an account is a re-registration.
- Only a server-verified mailbox produces an identity. A different mailbox is a different identity; this is stated as a limit, not hidden. No device fingerprinting, no new personal-data collection.
- Adult-verification ownership (already collected) MAY be used as a second link only if the existing ownership record already survives deletion lawfully; otherwise it is reported, not built.
- Secret missing / malformed → every path that must write or read an identity fails closed with a retryable error; nothing is deleted and no account is created on a guess.

### 2.3 Retention obligations

One pure module (`functions/src/safety/retentionPolicy.ts`) owns every period. No env key carries a period; `SANCTION_IDENTITY_RETENTION_DAYS` is removed from the code, manifest, guard and tests.

| `retentionCategory` | Starts | Ends |
|---|---|---|
| `ordinary_withdrawal_identity` | withdrawal completed | +30 days |
| `open_case_evidence` | report accepted | case closed and follow-up done (no fixed date; bounded by the moderation deadline / overdue alerts) |
| `unsubstantiated_report` | case closed without a violation | unneeded material removed at closure |
| `confirmed_violation` (warnings too) | confirmation | +1 year |
| `suspension_record` | suspension end | +1 year |
| `permanent_ban_guard` | ban confirmed | `reviewRequiredAt` = +3 years; no `expiresAt`; a review either extends (reason + new review date) or ends retention |
| `serious_incident_evidence` | operator marks the case | `legalHold` with basis, owner and review date |

Every retained document carries: `retentionCategory`, `retentionPurpose`, `retentionStartedAt`, `expiresAt` (or null), `reviewRequiredAt` (or null), `legalHold`, `reviewStatus`, `purgeStatus`. An identity lives as long as its longest obligation; obligations end independently (an ended 30-day obligation does not delete a case that is still open, and the reverse).

The purge is a scheduled, paged, budgeted, checkpointed, idempotent job (the RES-07 pattern: `shared/scanCheckpoint.ts`), not a Firestore TTL.

### 2.4 Sanctions

- Kinds: `warning`, `suspension` (has `endsAt`; an indefinite one keeps `endsAt: null`), `permanent_ban`, `investigation_restriction` (operator-set, with reason code and end condition; never set automatically from a report count).
- A sanction can be confirmed against a withdrawn identity. That never restores the deleted account or its Auth user.
- Re-registration: active permanent ban → refused (appeal path stays open); active suspension → the new account is created suspended until the ORIGINAL `endsAt`; an ended suspension gives normal access; valid warnings / violations are linked to the new uid server-side only.
- Internal reason (operator free text) lives only in `moderation_audit_logs`. A user-readable document carries only: sanction category code, start / end, appeal information.

### 2.5 Appeal

A restricted path that works for a suspended / banned / re-registration-refused / withdrawn user without opening the normal service surface, rate-limited, never an existence oracle.

### 2.6 Invariants that must keep holding

P0-1, P0-2, P0-3, P1-1, P1-2, P1-3, P1-5, P1-7, P1-13, NEW-19, NEW-20, NEW-24, NEW-25, AUD-26, RES-01 … RES-24. No query inside a Firestore transaction; several reads in one `tx.getAll`.

## 3. Work packages

| Tag | Scope | State |
|---|---|---|
| SAFE | §2.1–2.5 server core: identity, retention, deletion hook, re-registration, inheritance, block carry-over, appeals, purge, env contract | running |
| HIDE | Hidden Bamboo exposure (FND-MOD2-2), operator reason split (FND-MOD2-5), sanctioned direct writes (FND-sanction-1/2), `firestore.rules` owner | running |
| STAMP | Opposing-side proximity, FND-ZONE-7, goodbye dead end, schedule mirror, FND-C3-1/3/4 | running |
| MOD | Withdrawn-account moderation, report after withdrawal, first alert (FND-MOD2-4), false reports, appeal handling, migrations | waits for SAFE |
| AUTHX | AUD-05 contact blocks, mailbox binding key (FND-sanction-3), transaction queries (FND-sanction-4/5, FND-ZONE-9) | waits for SAFE |
| BLINDX | FND-ZONE-10, RES-21 residue, legacy membership sync, `publicProfiles`, FND-SCHED2-1…4, reminder backfill, zone-less team groups | waiting |
| LEAD | Golden analysis, indexes, env / secret, drift, CI, docs, integration, deployment | running |

## 3a. Phase 1 — PR #160, goldens, indexes, configuration

### Golden comparisons (11)

Baselines: `test/goldens/*.png`, committed 2026-09-03 (`bc5073e7`, `a6c95c9c`)
by the UI author. Canvas 390 × 844 logical at devicePixelRatio 3 (captured at
1×), fonts loaded by the tests themselves (`PretendardVariable.ttf`,
`NanumSquareRoundR.ttf`). Local run: Windows 11, Flutter 3.47.2. CI: Ubuntu,
Flutter 3.47.2 (pinned). Same image sizes everywhere.

Measured on the local renders (baseline vs. current): share of differing
pixels; share of pixels that still differ by more than 24 / 255 after a
4-px Gaussian blur (rasterisation noise disappears, moved or changed content
does not); rows / columns that contain edges in only one of the two images.

| Golden | Diff (local / CI) | After blur | Structure | Cause |
|---|---|---|---|---|
| `heart_cost_01_blind_meeting` | 2.11 % / 2.23 % | 0.04 % | identical | glyph weight / antialiasing |
| `heart_cost_02_direct_chat` | 1.87 % / 1.96 % | 0.04 % | identical | same |
| `heart_cost_03_recommendation_refresh` | 1.36 % / 1.42 % | 0.01 % | identical | same |
| `requested_ui_01_daily_tutorial` | 2.34 % / 2.55 % | 0.00 % | identical | same |
| `requested_ui_02_safety_promises` | 3.71 % / 3.92 % | 0.00 % | identical | same |
| `requested_ui_03_profile_edit_top` | 3.17 % / 3.30 % | 0.11 % | identical | same |
| `requested_ui_04_profile_relationship` | 2.47 % / 2.67 % | 0.04 % | identical | same |
| `requested_ui_05_ideal_mbti` | 7.51 % / 7.60 % | 0.00 % | identical | same + gradient banding of the sheet |
| `requested_ui_06_profile_detail` | 7.71 % / 8.01 % | 0.01 % | identical | same (bold text renders lighter here) |
| `requested_ui_07_promise_places` | 3.97 % / 4.10 % | 1.18 % | **chip order differs** | intended UI change after the baseline: `e153fb71` (2026-09-06, same author) put "캠퍼스 안" first; the baseline was not refreshed |
| `profile_edit_mbti_selector` | 8.57 % / 8.93 % (allowed 4 %) | 0.00 % | identical | glyph weight + gradient banding |

Findings:

- No golden shows a layout regression from PR #158 / #159 / #160. Ten differ only in text and shadow rasterisation; one also carries an intended, older UI change.
- The baselines were rendered on a third environment: neither Windows nor the CI runner reproduces them, and the two differ from each other by a few tenths of a percent as well. `requested_ui_03_profile_edit_top.png` is byte-identical to `profile_edit_showcase_01_top.png`; the showcase test passes only because `test/support/profile_edit_golden_comparator.dart` allows 3.6 % for that file ("measured OS-specific … rasterization differences"), while the `requested_ui` and `heart_cost` tests use the exact comparator. An exact comparison can therefore pass on one renderer only.
- Nothing was regenerated, no tolerance was changed, no test was skipped.

Done on the PR #160 branch (`7d79d838`): the Flutter job uploads
`test/failures/` when a comparison fails, and the profile-edit comparator
writes the stock failure images. Neither changes pass / fail.

CI renders collected (run 47266934054, artifact `flutter-golden-failures`):
the 11 images the Ubuntu runner drew. Against the baselines they repeat the
table above (after blur ≤ 0.11 %, except `requested_ui_07` 1.18 %). The
Windows and Ubuntu renders of the same commit differ from each other by
1.3 – 4.0 % of pixels, so no exact baseline can pass on both.

Proposal that needs the owner's visual approval (not applied): make the CI
renderer (Ubuntu + pinned Flutter 3.47.2) the one canonical golden
environment, replace these 11 baselines with the images that runner produced
(kept in `.tmp/golden-review/candidates/`, review page
`.tmp/golden-review/golden-review.html`), and compare exactly there;
`requested_ui_07` is refreshed for the intended chip order at the same time.
How the pixel comparison behaves on a developer machine that is not the
canonical renderer is part of the same decision.

### Indexes

Production 2026-12-04: 39 composite indexes, all READY, including
`events(eventType, targetUserId, userId)` (collection group) and
`reports(source, status, createdAt)`. The repository defines 40; the one
missing was `reports(reportKind, status, createdAt)` (RES-03 / RES-11
account-report queue) — created 2026-12-04 (additive; no index was removed);
READY, 40 / 40, and the console query shape (`reportKind ==`, `status ==`,
order by `createdAt`) answers without a missing-index error.

### Recommender (read-only inventory)

The daily jobs `recs-export / -knn / -svd / -clip / -rrf / -daily / -verify`
run the image `recs-pipeline:privacy-gate-501f6dc-20260905` (built
2026-09-05). The always-enforced campus-life-zone policy (`3e48faa4`,
2026-12-02) is not in that image. The `recs-meeting-*` jobs use
`recs-pipeline:latest` and last ran 2026-09-05.

### Configuration

- `KAKAO_APP_ID=1371471` added to the local deploy dotenv
  `functions/.env.seolleyeon-final` (git-ignored; 31 → 32 keys; the previous
  file is kept in `.backend-deploy/`). Not deployed yet.
- Secret `SANCTION_IDENTITY_HMAC_KEY`: does not exist in Secret Manager
  (checked 2026-12-04). Not created yet.
- Production: 103 functions, newest update 2026-11-11 (unchanged since the
  previous round).

## 4. Items

States here are the work package's own observations until §7 (lead
verification on the integrated tree) says otherwise.

### 4.0 SAFE — lifecycle server core (finished 2026-12-04; not deployed)

Modules: `functions/src/safety/{retentionPolicy,identity,store,blockCarryover,appeals,retentionEngine}.ts`; `sanctionIdentityRegistry.ts` is now a thin facade with the old export names.

| Policy / piece | Implementation | Observed by the work package |
|---|---|---|
| Every period in one place; no env key | `safety/retentionPolicy.ts`; `SANCTION_IDENTITY_RETENTION_DAYS` removed from code and manifest (32 plain keys incl. `KAKAO_APP_ID`, 6 secrets) | unit boundaries (ms, leap year); manifest tests 65 passed / 17 skipped |
| Identity on every withdrawal of a mailbox-verified account | written in the deletion transaction (lock stage and final stage); `priorUids`, `withdrawalCount` server-only; ordinary withdrawal never blocks or delays re-registration | Suite A 22 / 22 (real handlers) |
| Secret missing | sanctioned / reported / safety-recorded account: withdrawal refused with a retryable `unavailable`, nothing deleted. Ordinary account: withdrawal completes WITHOUT an identity (right to withdraw wins; that withdrawal has no 30-day marker). Registration, appeal, sanction confirmation: `unavailable`. | Suite A |
| Sanctions on a live uid, a withdrawn uid or an identity | `confirmSafetySanction`, `recordSafetyWarning`, `set/clearInvestigationRestriction`, `liftSafetySanction`, `listIdentityCaseHistory`, `resolveSafetyIdentityForUid`, `linkOpenCaseToIdentity`; codes only, no free text; no count-based path | Suite B 17 / 17 (store API called directly) |
| Time-bound suspension | `suspensionEndsAt`, `moderationActionType: "temporary_suspension"`; `classifyAccountState(data, nowMs)` reads an ended one as active; the document is normalised at the next sign-in completion or by the daily engine | unit time-boundary test |
| Re-registration | `applyReRegistrationInTransaction` (deterministic ids, `tx.getAll`, no query): permanent ban / refuse-registration restriction → generic `rejoin_restricted`; running suspension → account created suspended until the ORIGINAL end; ended → normal; warnings, violations and open cases linked to the new uid server-side | Suite A / B incl. withdrawal ∥ re-registration, confirm ∥ withdrawal, re-registration ∥ confirm |
| Block carry-over | `safetyBlockCarryovers/{identity}/edges/*`, captured at the deletion lock, re-created as ordinary `blocks` documents after registration; both-withdrawn pairs wait as mirror edges | Suites A / B / C |
| Appeal | `safetyAppeals`, callable `submitSafetyAppeal` (App Check, account-state exempt, uniform `{accepted:true}`, one per KST day, 10 – 1000 chars); `decideSafetyAppeal`, `listSafetyAppeals` for the console | Suites A / B |
| Retention engine | stage `safetyRetention` of the existing daily `purgeAccountDeletionRetention` (paged, 120 s budget, checkpoints, idempotent); obligations end independently; `legalHold` blocks everything; a permanent ban reaching `reviewRequiredAt` gets exactly one `safetyRetentionReviews` item and is never lifted automatically; open cases are re-queried before a purge; dependents are cleaned first | Suite C 11 / 11 (30 d, 1 y, end + 1 y, 3 y, late report, legal hold, double run, budget stop and resume) |

No registry data migration is needed: production has 0 documents in `sanctionIdentityRegistry` and in every `safety*` collection, and the secret does not exist.

Production (read-only, counts): 23 users; 0 `status` suspended / banned; 1 document with `moderationActionType: indefinite_suspension` whose status is not suspended; 3 reports, all open, against 2 uids that have no `users` document and no identity (FND-SAFE-8: they cannot be linked to a mailbox; an operator has to close them).

Changed exports: `cleanupAvatarMedia`, `purgeAccountDeletionRetention`, `sendPrimaryStudentEmailLink` (secret binding removed), `completePrimaryStudentEmailAuth`, `completeStudentEmailLink`, `sendStudentVerificationEmail`, `restoreCommunityAccount`, `liftDeletedAccountSanction`, `submitSafetyAppeal` (new) — and, through the changed classifier, every callable and trigger behind the account-state gate.

Deploy ordering found here: the collection-group index on `edges.counterpartUid` (added to `firestore.indexes.json`) must exist BEFORE the functions, otherwise the deletion lock stage of a mailbox-verified account fails (closed, retryable) (FND-SAFE-1).

Open from this package:
- FND-SAFE-2: a permanently banned or indefinitely suspended live account has its Firebase Auth user disabled, so it cannot reach `submitSafetyAppeal` → handled in MOD (appeal after mailbox proof without a session).
- FND-SAFE-3: a blocker sees a new uid appear in their own block list after the blocked person re-registers and can infer the re-registration.
- FND-SAFE-9: `decideCommunityReport` still writes sanctions only onto the user document → MOD.
- FND-SAFE-10 (owner / legal review): appeal text lives as long as the identity; an indefinite suspension has no review date; a clemency-lifted ban becomes a 1-year confirmed violation; review extension is capped at 3 years; a mailbox-less account's sanction cannot follow it; carried-over block edges live as long as the identity.
- Client: no appeal form and no display of `suspensionEndsAt` / category yet.

### 4.1 STAMP — safety stamp (finished 2026-12-04; not deployed)

**S1 — only the other side counts (FND-C3-1).**
- Before (read from source): the server checked no proximity at all (`verification` was a stored client blob); the advertised UUID was `sha1(promiseId::userId)`, computable by any participant; a client-written "web" platform flag skipped Bluetooth; in a group room any other participant, teammates included, satisfied the client.
- Now: `functions/src/safetyStampProximity.ts`. Sides come from server records only (two-person room participants; `leftMemberUids` / `rightMemberUids` of `eventThreeVsThreeMatches`; `teamAUserIds` / `teamBUserIds` and seat `serverStatus` of `blindMeetings` — replaced, cancelled and no-show seats are not eligible). New callable `prepareSafetyStampProximity` issues a per-promise, per-participant beacon (HMAC service UUID + a 28-bit token per 5-minute server slot) and returns only the eligible opposing side's UUIDs. `submitSafetyStamp` requires `proximity = {serviceUuid, token?}`, maps it to an eligible opposing participant of this promise and records the server verdict. The request has no team / side / counterpart field. Time window, RES-06 lock, attendance state and duplicate guards are unchanged; the RES-15 Bluetooth window is not merged with the attendance window.
- Limits (not hidden): the server never measures distance. A relay, collusion (anyone who observed the token can pass it on) and the name-less iOS-background sighting (accepted for the arrival stamp only, inside tight server-time bounds) are not defeated; App Check is the only barrier against a modified client.
- Tests: unit `safetyStampProximity.test.ts`; emulator `safetyStampProximity.emulator-test.ts` (P1–P8); client `safety_stamp_opposing_side_test.dart` (24, fakes). Stamp + season emulator session 79 / 79.
- **Old clients:** `SAFETY_STAMP_LEGACY_CLIENT_POLICY = "refuse"`: an installed client gets `failed-precondition` and its generic retry message; it cannot stamp until it updates, and a new client cannot stamp against the old server. `"accept_two_person_rooms"` is implemented as an alternative. This makes the stamp functions a CLIENT-COUPLED deploy (§9).
- Not covered: the blind meeting's own stamp (`markBlindMeetingSafetyStamp`) is still self-attestation (FND-STAMP-1 → BLINDX X6). Web can no longer stamp (FND-STAMP-4).

**S2 — FND-ZONE-7 and the goodbye dead end.** An outright cancel of a confirmed promise (and the client's stamp-timeout cancel) released the schedule lock; the goodbye stamp needed a confirmed promise and was unreachable while a replacement stayed unanswered. Now an ended promise keeps the lock (only a missing promise document releases it) and the goodbye stamp follows the active lock. REQUIRES_PRODUCT_DECISION: who may withdraw a confirmed schedule without cancelling the meeting, until when, with what consequence.

**S3 — schedule mirror.** `eventThreeVsThreeMatches/{id}.activeSchedule` is written by the server in the lock transaction; the client reads it and uses the old heuristic only when the field is absent. Backfill `functions/scripts/backfill_season_active_schedule_mirror.js` (dry-run default; not run).

**S4.** FND-C3-3: both Bluetooth plugins are kept from initialising until the stamp flow (`AppDelegate.swift` + a Dart gate) — NOT COMPILED, device only. FND-C3-4: the unused verification-token accessors are removed; the legacy key is still cleared on sign-out.

Changed exports: `submitSafetyStamp`, `prepareSafetyStampProximity` (new), `onSeasonMeetingPromiseWritten`.

New server strings: "안전도장을 찍으려면 앱을 최신 버전으로 업데이트해주세요.", "상대방이 가까이 있는 것이 확인되지 않았어요. 휴대폰을 가까이 두고 다시 시도해주세요.", "지금은 안전도장을 찍을 수 없어요."

### 4.2 HIDE — hidden Bamboo content, operator reasons, direct writes (finished 2026-12-04; not deployed)

**H1 — FND-MOD2-2 (P0-3).**
- Before: the read rule was `isSignedIn() && !isPlayReviewSession()` only, so a hidden post or comment could be read by `get`, by an unfiltered `list` and by a `moderationHidden == true` query; the hide job wrote one shared `moderationActionedAt` / `updatedAt` on every public document of a batch (up to 200), linking one anonymous author's posts.
- Now: hide in place + rule. `get` needs `bambooDocVisible()` (neither `isDeleted` nor `moderationHidden`; a user delete and an operator hide are indistinguishable to a reader); `list` is allowed only for a query that proves `isDeleted == false` — the shape every released client build already sends (checked in git history for 4 release commits; not on a device). The hide job writes only `{isDeleted: true, moderationHidden: true}` on the public document; the per-document record is in server-only `moderation_content_hide_jobs/{job}/items/{item}`. Moving documents out of the collection was evaluated and rejected (re-fires the comment trigger on restore, breaks account-deletion soft delete, orphans likes / comments).
- Tests: `rules_tests/firestore.bamboo.hidden.test.mjs` — 8 of 9 fail on the old rules, 9 / 9 pass now (direct get, released feed query, 9 probe queries, author, reporter, Play-review cross access, listener); emulator R8 (no timestamp value on the public document), R10 (restore helper).
- Production (read-only counts): 22 posts, 0 hidden, 0 deleted, none without `isDeleted`; Play-review 3 / 0 / 0; 0 hide jobs.
- Left: restoring an account still does not un-hide its content (helper exists, not wired — product decision); no author notice path exists in the product.

**H2 — FND-MOD2-5.** `decideCommunityReport` / `restoreCommunityAccount` wrote the operator's free text onto the owner-readable `users/{uid}`. Now free text stays in `moderation_audit_logs` (and server-only `reports.actionReason`); the user document carries `moderationActionType`, `moderationCategoryCode` (closed list: `policy_violation`, `harassment`, `inappropriate_content`, `spam_or_fraud`, `impersonation`, `safety_risk`), `moderationActionedAt`, `moderationAppealChannel`, and `suspensionEndsAt` for a timed suspension. Production: 1 `users` document carries each legacy free-text field (text not read). Migration `scripts/moderation_notice_migration.mjs` (`user-reason`, `hidden-content`; dry-run default; not run).

**H3 — FND-sanction-1/2.** One helper `callerAccountIsActive()` reads the stored status of `users/{uid}` on every gated write, so a still-valid ID token is refused at once. Inventory of all 36 client-writable rule paths: `rules_tests/DIRECT_WRITE_INVENTORY.md` (a test fails when a writable rule is added without a row). Kept open for a sanctioned account: withdrawal (callable), `app_inquiries` / `app_issue_reports` create, own device-token delete, notification read state, and consent / privacy / notification settings on the own user document. Rules do not compare `request.time` with the suspension end: the stored status decides (fail-closed), so the server must normalise an ended suspension (→ MOD M1). `firestore.directwrites.test.mjs`: 24 of 37 fail on the old rules.

Rule cost (emulator padding probe, expressions of headroom out of 1000, old → new): chat message create 428 → 404; chat room update 526 → 502 (6-person season room 597 → 573); promise create 561 → 537; Bamboo like 626 → 518; users update 704 → 626; device token 948 → 843. The RES-18 guard (headroom ≥ 300) holds; no additional `get()` on chat paths.

**H4.** Explicit server-only rules for the five `safety*` collections, hide-job items and `promises/{id}/safetyStampState`.

Observed by the package: Firestore rules 465 / 465 (was 413), storage 8 / 8, attack suite 209 / 209, moderation / P0-3 / NEW-20 emulator suites green, `flutter analyze` clean.

Changed exports: the seven moderation console callables and `checkCommunityModerationDeadlines`. Order for production: functions → rules → migration.

Findings: FND-HIDE-1 (account deletion writes one shared `updatedAt` on a deleted account's Bamboo documents — unreadable by clients now, still linkable in the database), FND-HIDE-2 (comments under a hidden post stay listable → MOD M6), FND-HIDE-3 (client `create` of `users/{uid}` cannot be gated → MOD M6), FND-HIDE-4 (no sanctioned-account screen in the client → MOD M5), FND-HIDE-5 (posts hidden in one batch vanish at the same moment: inherent), FND-HIDE-6 (a client build between the P0-3 change and now queried "my posts" by id list; under the new rules only that tab would be refused — whether that build was ever distributed is not known), FND-HIDE-7 (an old client shows a generic error instead of "deleted" for a hidden post's detail).

### 4.3 AUTHX — contact blocks, mailbox binding key, transaction queries (finished 2026-12-06; not deployed)

**A1 — AUD-05 `syncContactBlocks`.** Reproduced on the pre-fix build in the emulator: the response told a registered number from an unregistered one (`matchedUserCount`, `newlyBlockedPairCount`), the caller-readable `users/{uid}/contactBlockedHashes/{hash}.matchedUserIds` named the matched uid, the other party could read an edge marked `viaPhoneHash`, and matching ran inline (timing).
- Now: `functions/src/contactBlocks.ts`. Response `{acceptedHashCount, invalidHashCount}` (a function of the input only); no match field on any stored document; counts-only logs; response floor `1500 + 3·n` ms; ≤ 1,000 hashes per call (a longer array is refused whole), 10 calls and 10,000 hashes per KST day, 10,000 stored per account; verified, active accounts only; the pair is removed from today's and yesterday's materialised recommendations; the edge keeps `source: "contacts"` across re-registration. Client: no match / blocked counts on the result screen, 1,000-hash chunks, and the block-list query filters `source in ['report','report_mutual','block']`.
- **Still open (`PARTIALLY_FIXED`):** the rule on `blocks/{viewerUid}/targets` lets the caller read every own edge, contact edges included, so a caller who reads Firestore directly still learns membership and uid. Hiding them needs `resource.data.source in [...]` on read, which refuses the unfiltered list every RELEASED client sends (recommendation feed fail-closed). Held as a client-coupled rules change (G11). Production today: 0 block edges, 0 stored contact hashes, 0 `verifiedPhoneHashIndex` entries (7 adult verifications exist — cause of the empty index not established), so no contact edge exists yet; the index must not be backfilled before G11.
- Other residue: unsalted SHA-256 phone hashes are kept until account deletion (a phone-number space is enumerable; proposal, not built: keyed re-hash with its own secret and a `lastSeenInSyncAt`-based period — owner decision); a contact match is a full block (also chat), which does not match the screen's wording — product decision; the floor does not hide very large match counts.
- Observed by the package: emulator `contactBlocks` 10 / 10 (C1–C10), `accountStateGate` + `adultIdentityOwnership` 22 / 22, Flutter 57 in 6 files.

**A2 — FND-sanction-3 mailbox binding key: no change.** `studentEmailBindings/{sha256(lower(trim(mail)))}` is server-only (`allow read, write: if false`), stores no raw mail, is deleted with the account, and the hosted-page rule branch computes the same id with `hashing.sha256` (Rules have no HMAC — a keyed id would break that branch). Whoever can read the collection (2 owner users, 3 editor and 5 datastore service accounts) can read the raw `users.studentEmail` with the same permission, so a keyed id would protect against no reader that exists. PITR off, 0 backups. Left: a pending reservation for someone else's mailbox is not removed on account deletion and no job removes expired ones (production 0).

**A3 — no query inside a transaction (FND-sanction-4/5, FND-ZONE-9, FND-SAFE-7).** No invariant violation was ever observed, before or after; the defect was unrelated callers aborting each other (Firestore code 10).
- `claimStudentEmailBinding`, `completePrimaryStudentEmailAuth`: the legacy-holder lookup runs before the transaction; inside, one `getAll`. Sound because every writer of `users.studentEmail` requires the binding document to point at that account, so the set of holders the binding does not point at cannot grow.
- `respondTeamMeetingRequest` accept: four match queries before the transaction; inside, two per-team lock documents (`eventTeamMeetingRequestLocks/tmtl_<hash>`) and the candidate matches by id, re-validated.
- n = 25 concurrent callers (emulator), ok / code 10, before → after: legacy completion, different mailboxes 8 / 17 → 25 / 0; primary completion, different mailboxes 2 / 23 → 25 / 0; team accept, unrelated pairs 3 / 22 → 25 / 0. Same mailbox / same team: one winner, before and after. Primary completion on the SAME mailbox still serialises (8–15 ok, the rest code 10, every retry succeeds, one account, one binding) — real contention on one document, not a query.
- Deploy note: while old and new revisions overlap, an accept on the old revision does not write the team lock; two accepts for one team could both commit in that window → deploy at a quiet hour.
- Observed by the package: `authTransactionContention` 21 / 21, P0-1 suites 14 / 14 and 6 / 6, `seasonRoulette` + `teamMeetingRequest` 13 / 13.

**A4.** FND-SAFE-6 (no raw uid in the legacy completion log) and FND-SAFE-11 (the account's real partition reaches the legacy binding hook) fixed. **FND-SAFE-4 open:** `public/auth-email-link.html` still completes a LEGACY token by writing `users/{id}` through Rules, so the `bind` effects are skipped on that path (linking warnings / open reports to the new uid, the block carry-over marker, a sanction that began between reservation and completion). The reservation step refuses a mailbox under a restriction in force. No current client code calls the legacy callables; an old installed build could. Closing it means removing the hosted-page rule branch or reconciling afterwards — owner decision (it can cut off old builds). 24.9: `adultIdentityOwners` has 0 of the 21 expected documents; the in-transaction legacy lookup keeps P1-7 protected, so the backfill is not needed for safety and was not run (existing CLI, explicit `--audit | --dry-run | --apply`).

Changed exports: `syncContactBlocks`, `verifyAdultIdentityAfterLogin`, `backfillVerifiedPhoneHashIndex`, `sendStudentVerificationEmail`, `completeStudentEmailLink`, `completePrimaryStudentEmailAuth`, `createTeamMeetingRequest`, `respondTeamMeetingRequest`. No new env key, secret or index.

Reported by the package as failing on the shared tree, caused by MOD's edits: `sanctionIdentityRegistry` 20 / 22, `safety/safetyStore` 13 / 17 → sent to MOD.

Findings FND-AUTHX-1…13 (the report's numbering): 1–3 block-edge visibility and its rollout (G11); 4 phone-hash retention; 5 empty `verifiedPhoneHashIndex`; 6 contact match = full block; 7 pending reservations; 8 `emailHashPrefix` in one log line; 9 five legacy holders without a binding document; 10 the same in-transaction query pattern in `adultIdentityOwnership.planAdultIdentityClaim`; 11 = FND-SAFE-4; 12 same-mailbox serialisation; 13 `recommendationExclusions` not reviewed.

### 4.4 BLINDX — blind meeting, scheduler and residue items (finished 2026-12-06; not deployed)

| Item | Before (evidence) | Now | Observed by the package |
|---|---|---|---|
| X1 FND-ZONE-10 | Nothing in the scheduled lifecycle checked that an open application's applicant still exists. Production: 7 applications, 1 open, and that one has no `users` document (solo, ~94 days old, no charge fields). | `blindMeeting/withdrawnApplicant.ts`; first step `withdrawnApplicants` of the matching tick, bounded and checkpointed, closes through the existing cancel / party-dissolution path (refund ledger decides, once). | pre-fix 0 / 5, fixed 5 / 5; `scheduledTicks` 7 / 7 (step list pin extended), FSM 71 / 71 |
| X2 RES-21 residue | Legacy `syncGroupChatMembership` left the departed `participantInfo` entry; seat release and replacement left `blindMeetings/{id}/publicProfiles/{uid}`; account deletion re-created a stub snapshot for a vacated seat. Production: 0 rooms with stale keys, 1 snapshot of a vacated seat. | Departed entries and snapshots removed on every path; current members untouched. | pre-fix 1 / 8, fixed 8 / 8 |
| X3 FND-SCHED2-1 | Ops dispatch view read an unbounded log. | Paged (200, up to 1,000) by `meetingId` + document id; no composite index. | — |
| X3 FND-SCHED2-2 | Dispatch-log keys embedded the Bamboo owner uid. Production: 0 Bamboo records. | Keys without the uid; old keys still suppress duplicates. | `schedulerResidual` asserts no owner uid |
| X3 FND-SCHED2-3 | Account deletion left the uid in the log. Production: 3 records (all blind-meeting, ≥ 90 days), all ids embed recipient uids, 5 of 17 recipients have no `users` document. | `notificationDispatchLogAccountDeletion.ts`: the uid is removed in place, or the record moves to a redacted id so de-duplication for the others stays exact; an incomplete pass makes the deletion retry. Nothing is deleted; no TTL. | pre-fix 0 / 5, fixed 5 / 5 |
| X3 FND-SCHED2-4 | `purgeEmptyEventTeams` selects by status only. | Selection is sound (the deletion cleanup is the only writer); a guard was added: a team with accepted members is never due. Production: 17 team setups, 0 empty, 0 due. | retention scale 9 / 9 (A6b) |
| X4 reminders | Confirmed promises older than RES-01 never got a reminder task. Production: 9 promises, 0 candidates today. | `scripts/promise_reminder_backfill.mjs` — refuses `--apply` unless the live queue and both functions carry the RES-01 configuration (today's production would be refused). Not run. | emulator 6 / 6 |
| X5 zone-less team groups | Production: 5 `meetingGroups`, none has a zone field; 1 resolvable; 2 open / active groups whose members mostly have no `users` document (not resolvable, never guessed). | `scripts/blindx_residue_correction.mjs --task group-zones`. Not run. | emulator 6 / 6 |
| X6 FND-STAMP-1 | `markSafetyStamp` completed the blind 3:3 check-in on any participant's call (self-attestation). | `blindMeeting/stampProximity.ts`: sides from the meeting, room and seat documents; the first stamp of a phase is verified before the write; the server writes verifier and evidence over any client value; no new callable (a new action of `blindMeetingAction`). Client: repository + result screen through the existing verification service. | old-client test: pre-fix "missing expected rejection", fixed 9 / 9; Flutter 5 / 5 (fake radio); blind-meeting folder 307 |

Package's end-of-run: `tsc` clean; full unit 1367 / 1368 (the one failure is a `firestoreRules.test` pin on rules MOD is editing); 24 emulator sessions green; `bambooPrivacy` 9 / 10 (the moderation test now needs the identity key — FND-BLINDX-13, sent to MOD); `flutter analyze` clean.

**Client coupling (extends G4):** once `blindMeetingAction` is deployed with the `refuse` policy, an installed client cannot stamp a blind meeting until it updates. `blindMeetingAction` also carries X2 and every other blind-meeting action, so holding it holds those too.

Changed exports: `blindMeetingAction`, `blindMeetingOps`, `blindMeetingMatchingTick`, `blindMeetingLifecycleTick`, `cleanupAvatarMedia`, `purgeAccountDeletionRetention`, `onInteractionCreated`, `onChatMessageCreated`, `sendDailyUnreadChatDigests`, `onBambooCommentCreated`, `onBambooPostLikeCreated`, the meeting-icebreaker functions (shared `notify.ts`). No index, env key or secret.

Not verified (devices): opposing phones Android ↔ Android / iOS ↔ iOS / mixed, iOS background advertising, permission prompts, token refresh after 4 minutes, two meetings in one venue.

Findings FND-BLINDX-1…14; the ones that stay open: 1 (`detachGroupChatMember` re-creates a placeholder key on a re-run), 2 (`fillBlindMeetingVacancies` queries inside its transaction — pre-existing), 3 (`ensureGroupChat` repair can re-add a seat vacated by deletion while `confirmed`), 4 / 5 (legacy production rows), 7 (snapshots under cancelled meetings live until account deletion), 8 (`userIds` in the log has no reader), 9 (`purgeAfter` reset on an already-empty team), 10 (`requireMeetingId` accepts "/"), 12 (client `verification` blob on a seat document readable by all six; no time window on the arrival stamp), 11 / 13 → MOD.

Owner decisions: old-client policy for the blind stamp; whether the blind stamp should need device location (captured by the shared check, not sent); the 3 legacy dispatch records and whether to keep `userIds`; the 2 team groups and the legacy `awaiting_acceptance` meeting; script vs tick for the one orphan application.

### 4.5 MOD — moderation through the safety store, alerts, false reports, appeals (finished 2026-12-06; not deployed)

**M1 — console decisions go through the store (FND-SAFE-9).** Before: the report decision and the sanction were two transactions, so two different concurrent decisions could leave the account banned and the report dismissed (reproduced, R5); restoring an account could lift ANOTHER account's sanction record (H4); a lift failed when the identity had no current account (H6). Now: `decideCommunityReport` reads and writes the report, the audit record and the hide job inside the store's confirm transaction. Decisions: dismiss, close, confirm_violation, warn, suspend_temporary (1 hour … 365 days), suspend, ban, restrict (operator only; effect and end condition mandatory; nothing automatic). Deterministic ids (`rs_` final sanction, `ri_` investigation restriction, `rp_` reporter sanction). A withdrawn target is bound to its identity and is never restored; a target that cannot be bound returns `target_unbindable` and can only be closed or dismissed. Operator free text only in `moderation_audit_logs`. The callable gate normalises an ended timed suspension without an extra read.

**M2 — reports and withdrawal.** A withdrawal cancels nothing; the console shows `targetState` (live / withdrawn), `identityBound` and the case history; a case follows the new uid on re-registration. A report AFTER the withdrawal is stored only when (a) a safety identity still points at that uid and (b) a surviving document proves the pair interacted (1:1 room, match, blind-meeting history, an earlier report either way) — otherwise nothing is stored. A uid without a `users` document always gets the same success shape and no block is written (no existence oracle; NEW-20 kept). Closing without a violation removes `details` / `contentSnapshot`; upheld and legal-hold cases keep them.

**M3 — FND-MOD2-4.** The first report raises an operator alert with a deterministic id (no duplicate, no reporter data, an existing alert is not touched so its read state survives).

**M4 — false reports.** `dismiss` takes a `finding` from a closed list (`insufficient_evidence`, `factually_wrong`, `good_faith_mistake`, `deliberately_false`, `repeated_malicious`; absent → `unspecified`). A dismissal alone never sanctions the reporter. `decideCommunityReporterSanction` exists only for a report dismissed as deliberately false or repeatedly malicious, is an explicit operator act through the same store path, and is appealable.

**M5 — appeals.** Server and console: `submitSafetyAppeal` (session), `submitSafetyAppealWithTicket` (43-character single-use ticket, stored as a hash, 30 minutes, always `{accepted:true}`); nine console callables in `communityModerationSafety.ts` (reporter findings, lift, appeals list / get / decide, retention reviews list / decide, legal hold set / clear). The ticket is handed out only by the two COMPLETION callables, i.e. to a caller who holds a Firebase e-mail-link session for that verified mailbox; the issuance path (`sendStudentVerificationEmail`, any address) answers a banned mailbox exactly like a mailbox bound to someone else. **Client `PARTIALLY_FIXED`:** a single gate `AccountSetupState.accountSanctioned` → `/account-sanction` (category wording, end time, appeal form; only notification settings, account deletion and sign-out reachable). Missing: privacy / consent controls on that screen; a refusal consumed by the deep-link handler while no auth screen is shown stays silent; a sanction applied while the app is open is shown only at the next cold start / push tap / step change (the server blocks at once). **Behaviour change:** a sanctioned account is no longer silently signed out — the session stays and is pinned to the sanction screen.

**M6 — rules and retention.**
- FND-HIDE-2: comments under a hidden / deleted / missing post are refused for get, list and like (`bambooPostVisibleAt`, production and Play-review roots); 5 new tests failed on the old rules. Cost (headroom of 1000, old → new): comment get 944 → 911, list 961 → 928, like commit 691 → 658.
- FND-HIDE-3: `users/{uid}` `allow create: if false`. Checked against 13 version-bump commits (+1 … +34 and HEAD; there are no release tags): every Kakao-era build calls `createFirebaseCustomToken` first and the server creates the shell; every e-mail-primary build gets the shell from the completion callable; Play-review requires the document. Lead check: the LIVE `createFirebaseCustomToken` (revision of 2026-08-10) and the live completion callable do create the shell (read from the production source archives). Which builds actually reached Play is not known from the repository.
- `contactBlockedHashes` get / list closed; explicit server-only rules for `safetyAppealTickets` and `blindMeetings/{id}/safetyStampState` (no wider match above it grants access; the only `=**` is the final deny-all).
- `firestore.p03-transition.rules` regenerated; the generator needed a template for the new comment-read layout (`scripts/build_p03_transition_rules.mjs`).
- Hide jobs and their items live exactly as long as their sanction record; a job of a decision that predates the store is removed one year after creation; unfinished and legal-hold jobs stay. Expired appeal tickets are purged by the daily run.

**M7 — production, read-only + dry-run (counts only; no `--apply` was run):** operator-id `strip`: posts 0, comments 0, users 1. `report-kind`: 3 of 3 reports without a kind. Notice `hidden-content`: 0 / 0. Notice `user-reason`: 1 user with free text, 0 still sanctioned, text already in the audit log, 0 audit records to create. The 3 legacy reports (all pending, 2 targets, 1 reporter) have neither a `users` document nor an identity on either side → all `target_unbindable`: an operator can only close or dismiss them.

Observed by the package (last build): `tsc` clean; unit 1371 / 1371; rules 473 / 473, storage 8 / 8, attack 209 / 209, transition `--check` ok; emulator: lifecycle 14 / 14, retention 4 / 4, console 10 / 10, account reports 10 / 10, hardening 7 / 7, deadlines 16 / 16, report-and-block 9 / 9 + 11 / 11, safety store 17 / 17, retention engine 11 / 11, identity 22 / 22, Bamboo privacy 10 / 10, both migrations. Flutter: analyze clean; the full Flutter suite was NOT run by the package.

Pins changed because the new behaviour is the intended one: legacy completion of a banned mailbox → `rejoin_restricted` + ticket; store result `kind` / `endsAtMs`; `closed: 0`, `finding`, `in_app_appeal`, `targetState` / `identityBound`; report-and-block N4 `not-found` → uniform success; rules pins for the closed `users` create.

Changed exports: `decideCommunityReport`, `decideCommunityReporterSanction` (new), `restoreCommunityAccount`, `liftDeletedAccountSanction`, `reportAndBlockUser`, `submitSafetyAppeal`, `submitSafetyAppealWithTicket` (new), the nine console callables (new), `purgeAccountDeletionRetention`, the two completion callables — and, through the gate, every callable behind the account-state gate. Secret: `decideCommunityReport` and `decideCommunityReporterSanction` newly declare `SANCTION_IDENTITY_HMAC_KEY`. No env key, no composite index (equality / single-field range only — to be confirmed against production before deploy, the emulator does not enforce indexes).

Findings FND-MOD-1…16, the ones that stay open: 1 (a comment listener that is already attached keeps streaming after its post is hidden — Rules do not re-evaluate an open stream; the author's own comments are hidden individually by the hide job); 2 (after a timed suspension ends, direct writes stay refused until a gate callable or the daily run normalises the document — fail-closed); 3 / 4 (which sanctions hide Bamboo content; un-hide on restore — product decisions; once a hide job is purged, un-hide is impossible); 6 (timing side channel on the report-after-withdrawal path); 7 (an accepted appeal against a pre-store sanction is not lifted by the store: the response lists `sanctionsNotInStore`); 9 (a mailbox-less account's sanction cannot follow it); 12 (`createFirebaseCustomToken` re-creates the shell of a deleted Kakao uid server-side); 13 (one ticket document per refused completion, no rate limit other than the mailbox proof); 15 (retention of the minimal closure record — product decision); 16 (permanent / indefinite sanctions disable the Auth user, so the signed-in sanction screen is reachable only for timed suspensions and restrictions; the rest arrive through the ticket path).

## 9. Gates before production activation

A gate is something that must be true before the named thing runs in production. "Deployed" never implies "gate passed".

| # | Gate | Blocks | Owner of the gate | State (2026-12-06) |
|---|---|---|---|---|
| G1 | **Privacy notice.** The published policy says account data is destroyed without delay after withdrawal; its only exception names report / sanction / dispute records. The 30-day identity of an ORDINARY withdrawal and the block carry-over are outside that notice (`09a-privacy-policy-and-operations-draft.md` §1). Legal review, revised `public/privacy.html` + `public/account-deletion.html`, an effective date. | Every function that writes a safety identity: `cleanupAvatarMedia`, `completePrimaryStudentEmailAuth`, `completeStudentEmailLink`, `sendStudentVerificationEmail`, `purgeAccountDeletionRetention`, `submitSafetyAppeal`, the moderation console callables that confirm / lift sanctions | owner + legal | `REQUIRES_LEGAL_REVIEW`. Draft written (09a); nothing published. |
| G2 | Secret `SANCTION_IDENTITY_HMAC_KEY` exists (format `v1:<key>`), bound only to the functions that list it. | the same functions (the deploy guard refuses without it) | lead, after G1 | not created (`NOT_FOUND`) |
| G3 | Index `edges.counterpartUid` (collection group) is READY. | `cleanupAvatarMedia` (FND-SAFE-1) | lead | in `firestore.indexes.json`, not deployed |
| G4 | **Client coupling.** `submitSafetyStamp` requires proximity evidence that no released client sends (`SAFETY_STAMP_LEGACY_CLIENT_POLICY = "refuse"`). | `submitSafetyStamp`, `prepareSafetyStampProximity`, and `blindMeetingAction` (its blind 3:3 stamp action follows the same policy — §4.4 X6) | owner (client release; the upload key is still pending — NEW-12). Alternative the owner may choose: an interim policy that keeps accepting evidence-less requests until the new client is out (status quo for old clients, hole stays open meanwhile). | hold |
| G5 | Order: functions → rules → migrations. The new rules refuse a suspended account's direct writes on the stored status, so the server-side normalisation of an ended timed suspension must be live first. | `firestore.rules` | lead | not deployed |
| G6 | Each data migration: read-only inventory → dry-run → owner approval → small batches. | every `--apply` | owner | none applied |
| G7 | Deleting production functions (RES-04) and the no-op scheduler job. | deletions | owner | not approved |
| G8 | Recommender image rebuild (billable Cloud Build) — expected cost reported first. | `recs-*` jobs | owner | not built |
| G9 | New user-visible strings and the sanction / appeal screen need a client release. | client | owner | `CLIENT_RELEASE_PENDING` |
| G10 | iOS: `AppDelegate.swift` changes are not compiled; BLE needs devices. | iOS release | owner | `REQUIRES_DEVICE_VERIFICATION` |
| G11 | **Client coupling (AUD-05).** A client whose block-list query filters on `source` is released and older builds are below the minimum supported build. | the `blocks/{uid}/targets` read restriction; `backfillVerifiedPhoneHashIndex` | owner (client release) | hold; the rule is NOT in `firestore.rules` |
