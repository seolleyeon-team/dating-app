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

## 6. Production data clean-up

(filled per item: inventory count · deleted · corrected · kept and why · verification)

## 7. Production resources removed

| Resource | Original purpose (first commit → removal from source) | Evidence of non-use | State |
|---|---|---|---|
| `saveUserPhoneHash` (callable) | stores the phone hash after Kakao login, for contact blocking (`3f862f20`, 2026-04-08 → removed from source in `a6c95c9c`, 2026-09-03) | no export in `functions/src`, no caller in `lib/`; Cloud Monitoring `request_count`: no series in the last 42 days. Earlier than that cannot be checked (metric retention 6 weeks, `_Default` log bucket 30 days) — not claimed as zero. Live revision `00007-kig` (2026-08-09). | to delete (D5) |
| `onUserPhoneHashUpsert` (Firestore trigger on `userPrivate/{uid}`) | mutual contact-block edges when a phone hash appears (same commits) | same; no invocation in 42 days. Live revision `00005-tan`. | to delete (D5) |
| `onFestivalChatMessageCreated` (trigger on `festivalChatRooms/{roomId}/messages/{messageId}`) | festival web chat push (`232e6508`, 2026-05-27 → `8978d53c`, 2026-08-30 "retire festival web") | same; no invocation in 42 days. Live revision `00001-haj`. | to delete (D5) |
| `sendUpcomingPromiseReminderPushes` (15-minute schedule) | reminder one hour before a promise (`d6dc66b6`, 2026-04-15); replaced by `schedulePromiseReminderTask` + `dispatchPromiseReminder` (Cloud Tasks queue `dispatchPromiseReminder`, RUNNING); export removed in `7e9921a0` (2026-12-02), a unit test pins its absence | the live copy is still invoked by its scheduler job (4,033 runs in 42 days, all 2xx) — the deployed revision is the old no-op. The two replacement functions and the queue are live. | to delete with its scheduler job (D5); the Cloud Tasks queue and its tasks are not touched |

## 8. Recommender

State read on 2026-12-12 (job configuration backed up in `.tmp/lead-tools/converge/recs_jobs_20261212.json`):

| Jobs | Image now | Last run |
|---|---|---|
| `recs-export`, `recs-clip`, `recs-svd`, `recs-knn`, `recs-rrf`, `recs-daily`, `recs-verify` | `recs-pipeline:privacy-gate-501f6dc-20260905` (`sha256:13c89ee39f48…`, built 2026-09-05) | daily 04:00 KST by `recs-daily-trigger` → workflow `recs-pipeline`; `recs-verify` has failed every day of the last 14 (`failed_clip_source`, `insufficient_candidate_pool`, `no_compatible_pair`) |
| `recs-meeting-group-index`, `recs-meeting-recommend`, `recs-meeting-daily`, `recs-meeting-verify` | `recs-pipeline:latest` (`sha256:d398a7a61551…`, built 2026-08-29) | 2026-09-05 |

All jobs: service account `seolleyeon-recs-sa`, env `GCP_PROJECT`, `GCS_BUCKET`, no secrets. The zone policy in the Python source dates from `3e48faa4` (2026-12-02) and is in neither image. Python suite on the branch: 218 passed (`recsys/tests`, zone audit).

(to fill: new digest · jobs · run result · zone violations · cache · cost · rollback)

## 9. Deploy log

(filled per batch: target · previous revision · new revision · serving revision · guard · verification)

## 10. Not in this round (kept open)

AUD-02, AUD-03, AUD-04, AUD-07, AUD-10, AUD-13, AUD-15, AUD-19, AUD-20, AUD-21, NEW-11, NEW-12,
OPS-03 (only clearly identified test residue is touched), iOS Crashlytics dSYM, iOS Archive, Android
release signing and store release.
