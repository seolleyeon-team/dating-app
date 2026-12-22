# Client direct-write inventory (NEW-24, FND-sanction-1/2)

Every `match` in `firestore.rules` that can allow a signed-in client to create,
update or delete a document, cross-checked against the writes the Flutter client
performs in `lib/` (2026-12-04).

`rules_tests/firestore.directwrites.test.mjs` reads this file:

- the set of (path, operation) rows of table 1 must equal the set of write rules in
  `firestore.rules` whose condition is not literally `false` (a new client-writable
  rule fails the suite until it is classified here), and
- the "sanctioned account" column of every row is exercised against the emulator
  (active allowed; suspended / banned / deletion-pending as stated).

"Sanctioned account" means: the caller's own `users/{uid}` is anything but
`active` for `classifyAccountState` (suspended, banned, withdrawn / deleting,
inactive) or no longer exists. The state is read from Firestore on every write,
never from the ID token. Rules never compare a suspension end time with
`request.time`: the stored status decides (fail-closed), the server flips it.

Verified mailbox (2026-12-22, OWNER-Q-07): the same gate (`callerAccountIsActive()`) also requires the
server-written `isStudentVerified == true` on the caller's own document, so every row that is `denied` for a
sanctioned account is denied for an account without a verified school mailbox as well; `users/{uid}` update keeps
only the personal-data keys for it (`restrictedAccountOwnDocUpdateOnly()`). The Play Review session is the one
explicit exception, unchanged. Exercised per row in the same suite ("OWNER-Q-07 …").

Column values of "sanctioned account": `denied`, `allowed`, `partly` (see reason),
`review-only` (the rule admits Play Review sessions only; their partition is
exempt from the account gate by design, exactly as before).

## 1. Paths a client can write

| Path | Operation | Client call site | Category | Sanctioned account | Reason |
|---|---|---|---|---|---|
| `users/{kakaoUserId}` | update | `lib/services/user_service.dart` (onboarding, profile edit, ideal type, privacy settings, legal consents, tutorial flag), `lib/services/push_notification_service.dart` `saveUserNotificationSettings` | account settings / personal-data rights | partly | Profile content, onboarding, verification and bootstrap keys are denied (what other users see). `legalConsents`, `privacySettings*`, `notificationSettings*`, `updatedAt` stay open: consent withdrawal and privacy / notification choices are personal-data rights. The gate reads `resource.data` (no extra document read). |
| `users/{kakaoUserId}/deviceTokens/{token}` | create | `lib/services/push_notification_service.dart` `syncFcmToken`, `_syncDeliveryContext` | ordinary participation (push registration) | denied | Push delivery is part of using the service; also stops a still-valid token from re-creating documents under a deleted account. Failures are swallowed by the client. |
| `users/{kakaoUserId}/deviceTokens/{token}` | update | same | ordinary participation (push registration) | denied | Same rule as create. |
| `users/{kakaoUserId}/deviceTokens/{token}` | delete | `lib/services/push_notification_service.dart` `unregisterCurrentDevice` (sign-out, forced sign-out of a restricted account) | personal-data rights | allowed | Removing one's own device token only removes personal data and is the sign-out cleanup. |
| `users/{kakaoUserId}/notifications/{notificationId}` | update | `lib/features/notifications/services/notification_service.dart` `markAsRead`, `markAllAsRead` | account settings (private read state) | allowed | Only `isRead` / `readAt` of one's own notification; no other user observes it. |
| `recEvents/{userId}` | create | `lib/services/rec_event_service.dart` `logEvent` | ordinary participation (recommendation signals) | denied | Signals feed the recommender; a deleted account cannot re-create what deletion purged. |
| `recEvents/{userId}` | update | same | ordinary participation (recommendation signals) | denied | Same rule as create. |
| `recEvents/{userId}/events/{eventId}` | create | same | ordinary participation (recommendation signals) | denied | Same. |
| `chat_rooms/{roomId}` | update | `lib/features/chat/services/chat_service.dart` (`markRoomRead`, promise flows, safety-stamp timeout) | contact between users | denied | `hasActiveChatAccount()` on every branch, including the own-read-state branch. The predicate is now the one account-state helper (it used to miss `deleting`). |
| `chat_rooms/{roomId}/messages/{messageId}` | create | `chat_service.dart` `createPromise`, `cancelPromise` | contact between users | denied | Same gate. |
| `chat_rooms/{roomId}/messages/{messageId}` | update | `chat_service.dart` `updatePromise`, `acceptPromise`, `rejectPromise`, `cancelPromise` | contact between users | denied | Same gate. |
| `chat_rooms/{roomId}/promises/{promiseId}` | create | `chat_service.dart` `createPromise` | contact between users (meeting) | denied | Same gate. |
| `chat_rooms/{roomId}/promises/{promiseId}` | update | `chat_service.dart` promise flows, `cancelExpiredIncompleteSafetyStamp` | contact between users (meeting) | denied | Same gate. |
| `blindMeetingAnalytics/{eventId}` | create | `lib/features/blind_meeting/data/blind_meeting_analytics.dart` (Firestore sink never instantiated) | ordinary participation (telemetry) | denied | Meeting telemetry belongs to an account in good standing. |
| `meetingIcebreakerAnalytics/{eventId}` | create | `lib/features/event/meeting_icebreaker/data/meeting_icebreaker_analytics.dart` (Firestore sink never instantiated) | ordinary participation (telemetry) | denied | Same. |
| `bamboo_posts/{postId}` | update | `lib/data/repositories/firestore_community_repository.dart` `togglePostLike` | public content and reactions | denied | Counter half of a Bamboo like; gated here once per commit. |
| `bamboo_posts/{postId}/likes/{userId}` | create | same | public content and reactions | denied | A like document can only move together with the gated counter update (`likeParentMoves`). |
| `bamboo_posts/{postId}/likes/{userId}` | delete | same | public content and reactions | denied | Same binding. |
| `bamboo_posts/{postId}/comments/{commentId}` | update | `firestore_community_repository.dart` `toggleCommentLike` | public content and reactions | denied | Counter half of a comment like. |
| `bamboo_posts/{postId}/comments/{commentId}/likes/{userId}` | create | same | public content and reactions | denied | Bound to the gated counter update. |
| `bamboo_posts/{postId}/comments/{commentId}/likes/{userId}` | delete | same | public content and reactions | denied | Same binding. |
| `playReviewBambooPosts/{postId}` | update | `firestore_community_repository.dart` `togglePostLike` (review session) | public content and reactions (review partition) | review-only | Play Review data plane; unchanged. |
| `playReviewBambooPosts/{postId}/likes/{userId}` | create | same | public content and reactions (review partition) | review-only | Unchanged. |
| `playReviewBambooPosts/{postId}/likes/{userId}` | delete | same | public content and reactions (review partition) | review-only | Unchanged. |
| `playReviewBambooPosts/{postId}/comments/{commentId}` | update | `firestore_community_repository.dart` `toggleCommentLike` (review session) | public content and reactions (review partition) | review-only | Unchanged. |
| `playReviewBambooPosts/{postId}/comments/{commentId}/likes/{userId}` | create | same | public content and reactions (review partition) | review-only | Unchanged. |
| `playReviewBambooPosts/{postId}/comments/{commentId}/likes/{userId}` | delete | same | public content and reactions (review partition) | review-only | Unchanged. |
| `asks/{askId}` | create | `lib/services/ask_service.dart` `sendAsk` | contact between users | denied | RES-05. |
| `asks/{askId}` | update | `ask_service.dart` `markAsRead` | contact between users | denied | RES-05: the read-mark is visible to the sender. |
| `interactions/{interactionId}` | create | `lib/services/interaction_service.dart` `_recordInteraction` (like / nope; view / message unreachable) | contact between users | denied | RES-05 gated like / super_like; nope / view / message are gated too now. |
| `matches/{matchId}` | update | `interaction_service.dart` `unmatch` (no caller) | contact between users | denied | Ending a match changes the other user's state; the server closes a restricted account's relationships. |

## 2. Paths with no client write at all (system-only)

Every other `match` denies create / update / delete outright (`if false`); those
writes are callables, which the callable account-state policy (NEW-24,
`functions/src/callableAccountStatePolicy.ts`) gates. In particular:

| Area | Collections | Written by |
|---|---|---|
| Bamboo posts and comments (create, delete, report) | `bamboo_posts`, `comments`, `bamboo_post_authors`, `bamboo_comment_authors`, `users/{uid}/bambooHiddenContent` | `createCommunityPost`, `createCommunityComment`, `deleteCommunityPost`, `deleteCommunityComment`, `reportBambooContent` |
| Chat rooms and text messages | `chat_rooms` (create), text `messages` | `unlockDirectChat`, `chatSendMessage`, meeting transactions |
| Friends and invites | `friendInvites`, `friendships`, `users/{uid}/friends`, `kakaoFriendPairs` | friend callables |
| Teams and season meetings | `eventTeamSetups`, `eventTeamInvites`, `eventTeamMatches`, `eventTeamMeetingRequests`, `eventThreeVsThreeMatches`, locks | team / season callables |
| Blind meetings | `blindMeeting*`, `blindMeetings/**` | blind-meeting callables and schedulers |
| Blocks and reports | `blocks/**` (create, update, delete — G11: no client removes an edge; the owner reads only the edges it chose, `ownerVisible: true`), `reports` | `reportAndBlockUser`, `syncContactBlocks`, block carry-over, account deletion |
| Account document (create) | `users/{uid}` (create) | `createFirebaseCustomToken` (Kakao shell), `completePrimaryStudentEmailAuth` (primary e-mail shell). FND-HIDE-3: the client create branch was removed — a create cannot read an account state, so a still-valid ID token of a just-deleted account could re-create its document. `upsertKakaoUser` in every released client reads the document first and sends an update when it exists; every session-minting server path writes or requires the document before a session exists. |
| Contact-block hashes | `users/{uid}/contactBlockedHashes` (no client read either) | `syncContactBlocks` |
| Withdrawal | account deletion pipeline | `requestAccountDeletion` (stays available to a sanctioned account: callable policy) |
| Moderation and safety lifecycle | `moderation_audit_logs`, `moderation_alerts`, `moderation_content_hide_jobs/**`, `safetyIdentities`, `safetySanctions`, `safetyAppeals`, `safetyBlockCarryovers/**`, `safetyRetentionReviews`, `safetyAppealTickets`, `safetyRightsTickets`, `sanctionIdentityRegistry` | operator callables, schedulers |
| Meeting no-show records | `blindMeetings/{id}/noShowInputs`, `eventThreeVsThreeMatches/{id}/noShowInputs` | meeting callables, schedulers |
| Purchase ledgers and test purchases (AUD-15) | `iapTransactions`, `iapRefundEvents`, `heartTransactions`, `users/{uid}/iapRefundDebts`, `iapTestPurchaseDesignations`, `iapTestTransactions`, `iapPurchaseHolds`, `testHeartTransactions` (no client read either); `users/{uid}.testHeartBalance`, `testHeartBalanceUpdatedAt` (owner reads, nobody writes) — pinned by `firestore.testpurchase.test.mjs` | purchase callables, refund handling |
| Everything else | matched by the final `match /{document=**}` deny | Admin SDK |

## Removed direct-write paths

- `app_issue_reports/{reportId}` create and `app_inquiries/{inquiryId}` create (2026-12-22, AUD-13 / OWNER-Q-08): support intake is server-only. A direct create had no receipt, no request id and no bound. `submitInquiry` / `submitIssueReport` serve a verified, active account; `submitPrivacyRightsInquiry` (and its ticket form) is the channel a sanctioned account keeps. `firestore.directwrites.test.mjs` pins the refusal for every session kind.
- Promise re-request and editor swap (2026-12-22, AUD-07): `requestedBy` / `requestedTo` of
  `chat_rooms/{roomId}/promises/{promiseId}` are immutable for clients and no client write takes a `confirmed`
  promise back to `requested`; the schedule change of a confirmed promise is proposed and answered through the
  server. The promise update rule itself stays client-writable (row above unchanged).
