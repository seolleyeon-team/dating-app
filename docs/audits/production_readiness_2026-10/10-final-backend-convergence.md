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
| G12 | `AVATAR_UPLOAD_ALLOWED_UIDS` in dotenv + manifest | removal approved by D5 (OPS) |
| G13 | one orphan open blind application | clean-up approved by D4 / D5 (OPS, BLIND3) |
| G14 | traffic pins on two services | move to a verified revision approved by D5 (OPS) |

## 5. Owner follow-up (stays open until the owner closes it)

| ID | What | State |
|---|---|---|
| OWNER-LEGAL-01 | Final manual review of the privacy-notice wording | `OWNER_REVIEW_PENDING` |
| OWNER-LEGAL-02 | Legal review of the retention / destruction policy | `REQUIRES_LEGAL_REVIEW` |
| OWNER-LEGAL-03 | Undecided periods: block relations, appeal text and evidence, deletion audit records, dispatch-log TTL, phone hash, and other operational logs | `RETENTION_POLICY_REVIEW_PENDING` |
| OWNER-LEGAL-04 | Whether existing users need a separate notice or renewed consent | `REQUIRES_LEGAL_REVIEW` |
| OWNER-LEGAL-05 | Long-term retention review procedure for permanent bans and indefinite suspensions | `OWNER_REVIEW_PENDING`, `RETENTION_POLICY_REVIEW_PENDING` |

Publishing the notice does not close any of these.

## 6. Production data clean-up

(filled per item: inventory count · deleted · corrected · kept and why · verification)

## 7. Production resources removed

(filled per resource: original purpose · evidence of non-use · deleted · after-check)

## 8. Recommender

(filled: old digest · new digest · jobs · tests · run result · zone violations · cache · cost · rollback)

## 9. Deploy log

(filled per batch: target · previous revision · new revision · serving revision · guard · verification)

## 10. Not in this round (kept open)

AUD-02, AUD-03, AUD-04, AUD-07, AUD-10, AUD-13, AUD-15, AUD-19, AUD-20, AUD-21, NEW-11, NEW-12,
OPS-03 (only clearly identified test residue is touched), iOS Crashlytics dSYM, iOS Archive, Android
release signing and store release.
