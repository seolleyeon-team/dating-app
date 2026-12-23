# Retention table (OWNER-LEGAL-03)

Agent RETAIN, 2026-12-23. Source state: working tree on `release/readiness-execution-20261222` (HEAD `88843221` + this round's uncommitted edits). This is an inventory of the CODE: what the server writes, what expiry it gives the record and what destroys it. It is not a legal opinion, and production was not read for it (no TTL policy state, no Storage lifecycle rule, no document count).

**How to read the "Period" column**

| Mark | Meaning |
|---|---|
| **FIXED BY OWNER** | A period the owner decided. Implemented as a constant in source and pinned by a regression test (`functions/src/retentionFixedPeriods.test.ts` + the module's own tests). |
| **OPERATING DEFAULT (D-E)** | One of the two defaults of owner decision D-E (30 days operational logs, 90 days dispatch records). |
| **FUNCTIONAL** | A validity window of a mechanism (a token, a link, a rate-limit window). It ends the USE of the record; whether it also destroys the record is in the "Destroyed by" column. |
| **WITH ACCOUNT** | No period of its own: the record lives as long as the account and is destroyed (or anonymised) by the account-deletion pipeline. |
| **NO EXPIRY** | Nothing ends this record: no period, and account deletion does not remove it. Listed again in §3. |
| *PROPOSAL (not applied)* | A suggestion of this agent. Nothing in code, configuration or documentation was set to it. |

Evidence: file references are relative to `functions/src/`. The inventory was built by a read-only sweep of the server sources, the Rules and the client repositories; references marked ✓ were re-read by this agent, the others come from the sweep and were not individually re-opened. "Pipeline" = the account-deletion executor in `avatarCleanup.ts` and the `accountDeletion*.ts` modules. "Nightly run" = `purgeAccountDeletionRetention` (`accountDeletionRetentionPurge.ts`, daily 04:30 Asia/Seoul ✓). "Token run" = `purgeExpiredEmailLinkTokens` (`emailLinkTokenPurge.ts`, daily 04:15 Asia/Seoul).

Two facts that govern the whole table:

1. **No Firestore TTL policy exists in the repository** (`firestore.indexes.json` has no `ttl` entry ✓) and none was active in production on 2026-11-23 (ledger 08). A field named `expireAt` therefore destroys nothing until the lead creates the policy. Affected: `notificationDispatchLog` (§1.6), `meetingGroups`, the two `safetyStampState` documents.
2. **"Destroyed" is not always "document deleted".** The message of a deleted account and an emptied team keep their document with the content cleared; this is stated per row.

---

## 1. Table

### 1.1 Safety lifecycle (report → withdrawal → re-registration → sanction → appeal)

All periods of this block live in ONE pure module, `safety/retentionPolicy.ts` ✓; none is read from the environment (pinned). Separation for the whole block: server-only collections (`safetyIdentities`, `safetySanctions`, `safetyAppeals`, `safetyBlockCarryovers`, `safetyRetentionReviews`), no client read; the identity is a keyed HMAC of the verified mailbox (`SANCTION_IDENTITY_HMAC_KEY`), not the mailbox.

| Category | Purpose | Start event | Expiry | Exceptions | Destroyed by | Period |
|---|---|---|---|---|---|---|
| Safety identifier of an ordinary withdrawal (`ordinary_withdrawal_identity`) | recognise the same person on re-registration | withdrawal completed | start + 30 days | an open case or a longer obligation on the same identity keeps it (the identity lives as long as its longest obligation); legal hold | nightly run → `runSafetyRetention` (`safety/retentionEngine.ts`) | **FIXED BY OWNER — 30 days** |
| Evidence of an open case (`open_case_evidence`: `reports`, the identity's open-case list, `blindMeetings/*/noShowInputs`) | investigate the report | report accepted | none while open; ends when the case is closed | — | the closing decision itself (`safety/reportClosure.ts`), re-checked nightly; blind no-show reports by the operator's `closeBlindMeetingNoShowReports` | **FIXED BY OWNER — until closure** |
| Report material of a closed case (`unsubstantiated_report`; also a confirmed case's material once its sanction record exists) | — | closure | AT closure (no grace) | kept, reduced to what the purpose reads, while: legal hold; an unfinished follow-up; a false-report review of the reporter; a pending appeal about it | `safety/reportClosure.ts` at closure; nightly re-evaluation of held stubs | **FIXED BY OWNER — destruction at closure**. Finding: a pending false-report review has no automatic end (see §3, R-1) |
| Warning / confirmed violation (`confirmed_violation`) | inheritance of a valid sanction on re-registration | confirmation | start + 1 calendar year (UTC) | overturned → goes at the lift; legal hold | nightly run | **FIXED BY OWNER — 1 year** |
| Suspension record (`suspension_record`) | inheritance and history | END of the suspension (its end time, or an earlier lift) | end + 1 calendar year | a suspension in force has no date; overturned → at the lift; legal hold | nightly run | **FIXED BY OWNER — 1 year after the end** |
| Permanent-ban guard (`permanent_ban_guard`) | refuse re-registration | ban confirmed | none; a REVIEW is due at start + 3 years (extend with a bounded new date, or end) | never lifted by the clock | operator review decision → nightly run | **FIXED BY OWNER — review every 3 years** |
| Serious-incident evidence (`serious_incident_evidence`, legal hold) | legal basis | an operator sets the hold (basis code + owner role + review date ≤ 3 years) | none; review date | — | ends only by the operator's decision; then the other periods decide | **FIXED BY OWNER (hold, no period)**. Classification criteria: *PROPOSAL (not applied)* in §2 |
| Appeals (`safetyAppeals`: account id, identity, the appellant's text) | decide the appeal | appeal filed | none of its own: follows its identity; an orphan is swept when its own obligation ended | legal hold on the appeal | nightly run (with the identity / orphan sweep) | **NO EXPIRY of its own** — ledger 10 lists "appeal text / evidence" as undecided. *PROPOSAL (not applied)*: destroy the free text when the appeal is decided + the period of the sanction it concerned |
| Block carry-over (`safetyBlockCarryovers/*/edges`: the counterpart's account id) | keep a block another member set, across re-registration | withdrawal | same as the identity it hangs on | — | nightly run (with the identity) | follows the identity. Ledger 10 lists "blocks" as undecided — *PROPOSAL (not applied)*: state it in the policy as "as long as the safety identifier" |
| Retention review items (`safetyRetentionReviews`) | the operator's queue of due reviews | review due | none | — | orphan sweep in the nightly run | follows its sanction |
| Hide record of moderated content (`moderation_content_hide_jobs` + `items`: author id, paths) | be able to restore; prove the basis | hide decision | follows its sanction; a record kept on its own basis after an overturned sanction, or a legacy one: 1 year from creation | not destroyed while a content review is pending; legal hold | nightly run (`retentionEngine.ts`, recursive delete) | follows **FIXED** sanction periods; the "1 year from creation" of a stand-alone record is an implementation choice — confirm (§4, Q-R2) |
| Moderation audit records (`moderation_audit_logs`: operator id, target id, reason text) | accountability of operator decisions | decision | follows the report or the sanction it belongs to | — | `reportClosure.ts` / nightly run | follows. **NO EXPIRY for some kinds** (R-2 in §3) |
| Moderation alerts (`moderation_alerts`) | operator queue | report | follows its report | — | `reportClosure.ts`; nightly orphan scan | follows |
| One-time tickets (`safetyRightsTickets`, `safetyAppealTickets`: account id, identity) | prove the mailbox once, for an appeal / a rights request | ticket issued | + 30 minutes | — | nightly run (bounded per run); after this round also by account deletion (§1.7) | **FUNCTIONAL — 30 minutes**; destroyed within a day |

### 1.2 Account, identity, verification

| Category | Purpose | Start | Expiry | Exceptions | Separation | Destroyed by | Period |
|---|---|---|---|---|---|---|---|
| Account and profile (`users`, `publicProfiles`, `userPrivate`; incl. `termsAcceptance`, `optionalConsentEvents`, `supportIntake`, `testHeartBalance` fields) | the service | sign-up | — | the safety block of §1.1 survives the account | `userPrivate` server-only | pipeline (document + Auth user) | **WITH ACCOUNT** |
| Identity verification record (`userPrivateVerifications`: raw name, raw phone number, birth date, CI / DI / unique-key hashes, keyed phone id, provider ids) | adult check, one identity = one account | verification | — | — | server-only (Rules `if false` ✓) | pipeline | **WITH ACCOUNT**. Reduction plan: `PHONE_NUMBER_PLAN.md` |
| Identity ownership (`adultIdentityOwners`), phone index (`verifiedPhoneHashIndex`), contact uploads (`users/*/contactBlockedHashes`, `contactBlockedHashIndex`), `kakaoIdentities`, `studentEmailBindings`, `pushTokenOwners`, `users/*/deviceTokens` | uniqueness / matching / delivery | written with the account | — | — | server-only; phone values are keyed ids (`PHONE_HASH_HMAC_KEY` v1) | pipeline | **WITH ACCOUNT**. Ledger 10 lists "phone hash" as undecided — it has no period of its own today |
| Sign-in link tokens (`emailLinkTokens`: **raw mailbox**, terms proof) | e-mail sign-in | request | + 30 minutes | a legacy token with `emailVerifiedUid` is never purged (no writer of that field is left; whether such documents exist was not checked) | server-only | token run | **FUNCTIONAL — 30 minutes** |
| Mail request records (`studentVerificationEmailRequests`: mailbox hash, request id) | abuse control, delivery audit | request | + 31 days (`purgeAt`) | — | server-only | token run | an implementation value, not an owner decision — *PROPOSAL (not applied)*: confirm 31 days or align with the 30-day log default |
| Mail rate limits (`studentVerificationEmailRateLimits`: mailbox hash as id) | abuse control | request | end of the 1-minute / 1-day window | — | server-only | token run | **FUNCTIONAL** |
| In-app notifications (`users/*/notifications`: actor id and name, text) | the member's inbox | event | — | — | owner-only read | pipeline deletes the account's OWN list | **WITH ACCOUNT** for the own list. **NO EXPIRY** for entries in OTHER members' lists that name the deleted account (R-3) |

### 1.3 Chat

| Category | Purpose | Start | Expiry | Exceptions | Destroyed by | Period |
|---|---|---|---|---|---|---|
| Message text of a deleted account (`chat_rooms/*/messages`, author replaced by a pseudonym, media cleared at deletion) | the conversation of the people who stay; evidence window for a report | account deletion | + 90 days (`purgeAfter`) | legal hold on the message | nightly run replaces the text by a placeholder; **the document stays** (pseudonymous author, no text) | **FIXED BY OWNER — 90 days** (direct assertion added this round) |
| Messages of live accounts, room documents (`chat_rooms`: participant ids, 1:1 room id built from both ids) | the conversation | written | none | — | nothing. At deletion: profile copy scrubbed, room closed / member detached; **participant ids kept** on purpose (P1-5) | **NO EXPIRY** (R-4) |
| Promises / schedule changes in a room (`chat_rooms/*/promises`: requester ids, time, place) | the appointment | written | none (a schedule change is valid 24 h — FUNCTIONAL) | — | nothing; not touched by account deletion | **NO EXPIRY** (R-4) |
| Proximity state of the safety stamp (`…/safetyStampState/proximity`, `blindMeetings/*/safetyStampState`: per-meeting secret, no account id) | arrival check | meeting | `expireAt` + 14 days | — | **nothing yet** (needs a TTL policy) | implementation value; no personal identifier |
| Real photo for chat (Storage `users/{uid}/chat-profile/`) | the member's own choice | upload | — | — | member's withdrawal of it; pipeline | **WITH ACCOUNT** |

### 1.4 Matching, recommendation, relations

| Category | Start | Expiry | Destroyed by / on account deletion | Period |
|---|---|---|---|---|
| Likes / passes / asks (`interactions`, `asks`), friendships, `kakaoFriendPairs`, `recommendationExclusions`, `blocks` (both directions), own `recEvents` | written | — | pipeline (blocks are first copied to the safety carry-over) | **WITH ACCOUNT** |
| Matches (`matches.userIds`) | match | none | status ended, **both ids kept** | **NO EXPIRY** (R-4) |
| Recommendation outputs (`modelRecs`, `dailyRecs`, `meetingModelRecs`, `meetingDailyRecs`: candidate ids) | daily batch | none | entries are filtered on block / exclusion; documents stay; the deleted account's own documents and other members' lists naming it are not touched | **NO EXPIRY** (R-5) |
| Recommendation events of other members naming the account (`recEvents/*/events`), the exported `events.csv` in the recommender bucket (raw ids) | event | none | nothing found | **NO EXPIRY** (R-5) |
| `users/{uid}/recommendationRefreshes` (purchase record + candidate ids), `users/{uid}/iapRefundDebts` | purchase | none | nothing: a subcollection is not deleted with its parent document | **NO EXPIRY** (R-6) |
| `departmentRecommendationExclusions` | toggle | — | by the trigger on the deleted `users` document (by code reading; not run) | **WITH ACCOUNT** (not verified) |
| Friend invites (`friendInvites`: inviter id, inviter profile copy, accepter id, inviter mailbox) | invite | link valid 7 days (FUNCTIONAL) | nothing; at deletion only the inviter mailbox is removed | **NO EXPIRY** (R-7) |

### 1.5 Bamboo (anonymous board)

| Category | Start | Expiry | On account deletion | Period |
|---|---|---|---|---|
| Posts and comments (public documents carry no author) | written | none | soft-deleted, text replaced by a placeholder; the document stays | **NO EXPIRY** for the (now empty) document |
| Author mappings (`bamboo_post_authors`, `bamboo_comment_authors`) — the only link from content to account | written | — | deleted by the pipeline; from then on the content cannot be attributed | **WITH ACCOUNT** |
| Likes keyed by account id (`…/likes/{uid}`) | like | none | **not touched** | **NO EXPIRY** (R-8: an account id of a deleted member under anonymous content) |
| `users/*/bambooHiddenContent` | hide | — | pipeline | **WITH ACCOUNT** |

### 1.6 Notification dispatch records and logs (OWNER-Q-09)

| Category | Purpose | Start | Expiry | Destroyed by | Period |
|---|---|---|---|---|---|
| `notificationDispatchLog/{key}` (recipient ids, optional related ids / meeting id, type) | send one push once (de-duplication); find a member's records on deletion | push dispatched | `expireAt` = creation + 90 days (written on every record ✓) | **nothing until the TTL policy on `expireAt` exists** (the lead creates it; commands in FINAL_REPORT). On account deletion: ids removed, id-bearing keys moved to a digest id (`notificationDispatchLogAccountDeletion.ts`) | **OPERATING DEFAULT (D-E) — 90 days** |
| Cloud Logging, `_Default` bucket (function logs; minimal account id where incident analysis needs it; none for anonymous-board and blind-meeting notifications; none of a withdrawn account) | incident analysis | log line | 30 days | the bucket's retention | **OPERATING DEFAULT (D-E) — 30 days** (bucket setting; nothing to change) |
| Cloud Logging, `_Required` bucket (admin activity audit) | platform audit | — | 400 days, locked by the platform | platform | not configurable |

### 1.7 Meetings

| Category | Start | Expiry | On account deletion | Period |
|---|---|---|---|---|
| Emptied team (`eventTeamSetups` after its last member left) | last member leaves (once; a later pass does not restart it) | + 30 days (`purgeAfter`) | nightly run clears the fields; **the document stays** | **FIXED BY OWNER — 30 days** |
| Team invites (`eventTeamInvites`), team requests (`eventTeamMeetingRequests`: member ids + profile copies), team matches (`eventTeamMatches`: profile copies of both teams) | written | none | invites cancelled (ids kept); the others not touched | **NO EXPIRY** (R-9) |
| `meetingGroups` (member ids + profile copies) | sync | `expireAt` + 7 days | rebuilt without the leaver by the team trigger; otherwise **nothing yet** (needs a TTL policy) | implementation value |
| 3:3 season meeting (`eventThreeVsThreeMatches`): membership slots (`leftMemberUids`, `rightMemberUids`, `participantUids`), profile copies, `replacementSeats` | match | none | **after the lead wires this round's module**: profile copy emptied, `acceptedByUserId` removed. Membership slots and seats: **kept** (server contract with the chat room) | **NO EXPIRY** (R-10) |
| Season no-show evidence (`…/noShowReports`, `…/noShowInputs`) | report / attendance deadline | none. There is **no closing path** for a season no-show report in code | after wiring: the account's own stamp input and closed reports about it are destroyed; a report BY it stays without the reporter; an OPEN report about it is kept whole as open-case evidence | open case → **until closure (FIXED)**, but nothing closes it: **NO EXPIRY in effect** (R-11) |
| Blind meeting: applications, seats (`participants/{uid}`), votes, choices, feedback, matching result, party invites, replacement offers, analytics (hashed id), icebreaker prompt participants | written | none (several FUNCTIONAL windows) | questionnaire deleted; application closed and scrubbed (document stays); seat released; the rest not touched | **NO EXPIRY** (R-12) |
| Blind no-show reports (`blindMeetings/*/noShowInputs`) | report | open case: none, until the operator closes the seat's case | after wiring: reporter id removed from reports BY the account; closed reports ABOUT it destroyed; open ones kept | **FIXED BY OWNER — until closure** |
| Blind operator reviews (`blindMeetingOpsReviews`), protection pairs (`blindMeetingSafetyFlags.blockedPairs`), legacy `blindMeetingStats/{uid}/noShows` | written | none | after wiring: open review moved to an id without the account, resolved review destroyed; pairs removed; legacy records destroyed | open review: **NO EXPIRY** until an operator resolves it (R-13) |
| Kept on purpose: `blindMeetingRestrictions` (operator safety decision), `blindMeetingHistory` (re-match avoidance, both ids), `blindMeetingSafetyFlags.restrictedUserIds` | written | none | kept (documented in `accountDeletionMeetingCleanup.ts`) | **NO EXPIRY** (R-14) — a safety record outside the §1.1 periods |

### 1.8 Money

| Category | Start | Expiry | On account deletion | Period |
|---|---|---|---|---|
| `heartTransactions`, `iapTransactions`, `iapRefundEvents`, `seasonDepositIntents`, legacy `blindMeetingDeposits`, old `seasonMeetingCancelAudit` | transaction | none | not touched ("financial retention" in code comments; no period anywhere) | **NO EXPIRY** (R-15) |
| Test-purchase records (`iapTestTransactions`, `iapPurchaseHolds`, `testHeartTransactions`) | test purchase | none | not touched — deliberately the same treatment as the real ledger | **NO EXPIRY** (R-15) |
| `iapTestPurchaseDesignations/{uid}` (who may make test purchases) | operator designation | — | after wiring: destroyed | **WITH ACCOUNT** |

### 1.9 Avatar pipeline and media

| Category | Start | Expiry | On account deletion | Period |
|---|---|---|---|---|
| Source photo of a job (Storage, private) | upload | failed job: at once; other terminal states: 72 hours (environment override capped at 30 days); approved / completed: preserved | referenced objects deleted | implementation values of the retention contract of 2026-09-08 (not in OWNER-LEGAL-03's fixed list) |
| Candidates, approved avatar, onboarding photos (Storage) | generation / upload | none | referenced / prefix-listed objects deleted; an object no document references is not found | **WITH ACCOUNT** (unreferenced objects: R-16) |
| `avatarJobs` (incl. `generationCostLedger`), `avatarCandidates`, `userPrivateMedia/{uid}` | job | none | references cleared; **documents and account id stay** | **NO EXPIRY** (R-16; the cost ledger is authoritative and must not be removed by hand) |
| `avatarSourceRetentionStates` (raw account id, storage refs), `avatarMediaCleanupRequests` (raw account id), `avatarSourceRetentionEvents` / `avatarMediaCleanupAudit` (hashed ids) | retention / deletion bookkeeping | none | created BY the deletion; never removed | **NO EXPIRY** (R-16; ledger 10 lists "deletion audit records" as undecided) |

### 1.10 Inquiries, rights requests, operations

| Category | Start | Expiry | On account deletion | Period |
|---|---|---|---|---|
| Inquiries (`app_inquiries`, incl. privacy-rights requests), issue reports (`app_issue_reports`), the inquiry copy in the support room | submission | none | not touched | **NO EXPIRY — owner decision pending**. No period is proposed as an operating value; see §4 (Q-R1) |
| Operator registry (`admin`), Play-review sessions / events, scheduler checkpoints, back-fill run state | — | none | not touched | **NO EXPIRY** (operational; a checkpoint may hold a document id as cursor) |

---

## 2. Serious incident — proposed classification criteria

*PROPOSAL (not applied). Nothing in code or configuration was changed; today an operator chooses a basis code (`serious_incident_evidence`, `law_enforcement_request`, `litigation_hold`, `regulatory_inquiry`), an owner role and a review date (at most 3 years) with no written criteria.*

A case is classified as a serious incident — and a hold is set on its evidence — when at least one of A is met AND B is satisfied.

**A. Substance (any one)**
1. A report describes conduct that is plausibly a crime against a person connected with a meeting or a conversation arranged through the service: violence or a threat of violence, sexual violence or coercion, stalking or persistent unwanted contact after a block, unlawful filming or distribution of intimate images, extortion.
2. A minor is, or is plausibly, involved in a dating context.
3. An imminent risk to someone's life or safety is stated (including self-harm) and an operator contacted an emergency service or the person.
4. Fraud or impersonation that caused financial loss to a member, or an organised pattern (the same safety identity or payment trace across several accounts).
5. A written request from an investigating authority, a court order, a preservation request from a regulator, or a litigation notice names the account, the content or the meeting (basis codes `law_enforcement_request`, `litigation_hold`, `regulatory_inquiry`).
6. A personal-data incident that must be notified.

**B. Procedure (all)**
1. Two operators: the one who proposes the hold and a second with the role `safety_lead`, `privacy_officer` or `legal_counsel` who confirms it (today one operator can set a hold alone).
2. The basis code, the criterion number of A and the accountable role are recorded; free text never contains a name, a contact or message text.
3. Scope: only the material of that case (report, the content it concerns, the meeting record, the safety identity). A hold is never set on a whole account "to be safe".
4. First review at 90 days, later reviews at most every 12 months, hard ceiling 3 years per decision (the existing limit). Each review ends the hold or extends it with a reason code.
5. When the hold ends, the ordinary periods of §1.1 decide — nothing is kept "because it was once held".

**Not a serious incident by itself:** rudeness, a no-show, a dispute about a refund, spam, a profile that breaks the rules, a single unverified accusation without one of A1–A6. Those follow the ordinary periods.

Open point for the owner: criterion A3 implies a duty to act, not only to keep; that process is outside a retention table.

---

## 3. Categories kept with NO expiry

"No expiry" = nothing ends the record, and account deletion does not remove (all of) it. Each is a decision the owner has not made; none was given an operating value in this round. Where a suggestion is offered it is marked *PROPOSAL (not applied)*.

| Id | Category | What stays | Why it stays today | *PROPOSAL (not applied)* |
|---|---|---|---|---|
| R-1 | A report held for a false-report review of the reporter | the reporter's side of the report | waits for an operator decision; nothing forces one | a review date, like a hold |
| R-2 | Some moderation audit records (`appeal_*`, `retention_review_*`, `legal_hold_*` on appeals, `sanction_identity_lift`, a `suspension_lifted` with a random id) | operator id, target account id, free-text reason | carry neither the report id nor an id the sanction clean-up deletes | tie them to the sanction they concern, or 1 year after the decision |
| R-3 | Entries in OTHER members' notification lists that name a deleted account | actor id, actor name, text | account deletion clears only the account's own list | anonymise at deletion, or a period for all notifications |
| R-4 | Chat rooms, messages of live accounts, promises, `matches` | participant ids (also inside 1:1 room ids), text, time and place | the counterpart's conversation (P1-5); no period for chat at all | a period for a closed room; out of this round |
| R-5 | Recommendation outputs and events naming an account; `events.csv` export | account ids, ranks, event history | not part of account deletion; daily documents are overwritten, not removed | drop documents older than N days; purge the id on deletion |
| R-6 | `users/{uid}/recommendationRefreshes`, `users/{uid}/iapRefundDebts` | purchase records under a deleted account's path | a subcollection does not go with its parent | treat as money records (R-15) |
| R-7 | `friendInvites` | inviter id, inviter profile copy, accepter id | only the mailbox is removed at deletion | destroy with either account; or 30 days after the link expired |
| R-8 | Bamboo likes keyed by account id | account id under anonymous content | not part of account deletion | delete with the account (a like is not content) |
| R-9 | Team invites, team requests, team matches | member ids, profile copies of both teams | not part of account deletion | scrub the profile copy at deletion (as this round does for 3:3 matches) |
| R-10 | 3:3 match membership slots, replacement seats | the account id in the six-member contract | rewriting one side breaks the meeting for the five who stay (the chat room keeps the same id) | a coordinated placeholder in match AND room — needs the owners of both modules |
| R-11 | Season no-show reports (open) | reporter and accused ids | open-case evidence, and **no operator path closes a season report** | a closing callable like the blind one; until then the "until closure" period never ends |
| R-12 | Blind meeting records after the meeting (seats, votes, choices, feedback, matching result, party invites, replacement offers, icebreaker participants, closed application documents) | account ids, choices, feedback text | no period for a finished meeting | a period after the meeting ended |
| R-13 | Open blind operator reviews | after this round's module: no account id, but the queue entry | waits for an operator | — |
| R-14 | `blindMeetingRestrictions`, `blindMeetingHistory`, `restrictedUserIds` | account ids of a restricted member / of two members who met | safety decision and re-match avoidance; outside the §1.1 periods | bring the restriction under the suspension-record period; history: a period |
| R-15 | Money: `heartTransactions`, `iapTransactions`, `iapRefundEvents`, deposits, test-purchase records | account id, product, amounts, store transaction id | "financial retention" — no period in code; the published policy names none | the statutory period for transaction records, decided with counsel; test-purchase records need no statutory period |
| R-16 | Avatar bookkeeping: `avatarJobs` (+ cost ledger), `avatarCandidates`, `userPrivateMedia`, `avatarSourceRetentionStates`, `avatarMediaCleanupRequests` / audit; unreferenced Storage objects | account id (raw in three of them), storage references | proof of what was generated, paid and deleted | replace the raw id by its digest once the deletion finished; a period for the audit trail |
| R-17 | Inquiries, issue reports, privacy-rights requests | account id or identity, the member's text | **owner decision pending** | none offered — see §4 |
| R-18 | Operational: `admin`, Play-review records, checkpoints, back-fill state | operator ids; cursors | operational | — |
| R-19 | Emptied documents that remain: Bamboo posts / comments of a deleted account, purged chat messages, emptied teams, closed blind applications | no text; a pseudonym or `accountDeleted: true` | the thread / room / team structure of the people who stay | none needed if the owner accepts "content destroyed, empty document kept" |
| R-20 | `notificationDispatchLog` in effect, until the TTL policy is created | ids of live accounts | the expiry field exists, the policy does not | create the policy (lead) |

---

## 4. Decisions this table needs from the owner (new, not in the 2026-12-22 list)

- **Q-R1** Inquiries, issue reports and privacy-rights requests: which period, and does account deletion end it? (Pending by the brief; listed so that it has an id.)
- **Q-R2** A hide record that stands on its own (kept after an overturned sanction, or legacy): the code uses 1 year from creation. Confirm or change.
- **Q-R3** Money records (R-15): the period and its legal basis; the published policy does not name them among the items kept after withdrawal.
- **Q-R4** Season no-show reports have no closing path (R-11): who closes them, and until that exists, is "kept until closure" acceptable as "kept indefinitely"?
- **Q-R5** "Destroyed" as "content cleared, empty document kept" (R-19): acceptable wording for the published policy?
- **Q-R6** The published policy (`public/privacy.html` §3–4) lists the safety items, the 90-day chat text and the 30-day team. It does not list: the 90-day dispatch record, meeting records, recommendation data, avatar bookkeeping, money records, inquiries. Whether the policy must name them is a legal question this table only surfaces.

## 5. Regression tests for the fixed periods

| Period | Direct assertions (observed passing in this round unless marked) |
|---|---|
| 30 days / 1 year / 1 year after the end / 3-year review / at closure | `safety/retentionPolicy.test.ts` (numbers + exact boundaries), `retentionFixedPeriods.test.ts` (new: numbers, boundaries, "a period is a constant, never an environment key"); emulator: `safety/retentionEngine.emulator-test.ts`, `communityReportClosure.emulator-test.ts` (see FINAL_REPORT for what was run) |
| 90 days chat text | `retentionFixedPeriods.test.ts` (new — before this round no test asserted the number; the existing test only checked that a date was set) |
| 30 days emptied team | `accountDeletionSocialCleanup.test.ts`, `accountDeletionRetentionScale.emulator-test.ts`, `retentionFixedPeriods.test.ts` (new: exact boundary) |
| 90 days dispatch record | `notificationDispatchLogRetention.test.ts`, `notificationDispatchLogExpiryBackfill.test.ts`, `retentionFixedPeriods.test.ts` |
