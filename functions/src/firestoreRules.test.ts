import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const rules = readFileSync(resolve(__dirname, "../../firestore.rules"), "utf8");
const compactRules = rules.replace(/\s+/g, " ");


type FirestoreIndexField = {
  fieldPath: string;
  order?: string;
  arrayConfig?: string;
};

type FirestoreIndex = {
  collectionGroup: string;
  queryScope: string;
  fields: FirestoreIndexField[];
};

function assertHasIndex(expectedFields: FirestoreIndexField[]): void {
  const config = JSON.parse(
    readFileSync(resolve(__dirname, "../../firestore.indexes.json"), "utf8")
  ) as { indexes?: FirestoreIndex[] };
  const indexes = config.indexes ?? [];
  assert.ok(
    indexes.some(
      (index) =>
        index.collectionGroup === "eventTeamMeetingRequests" &&
        index.queryScope === "COLLECTION" &&
        JSON.stringify(index.fields) === JSON.stringify(expectedFields)
    ),
    `missing eventTeamMeetingRequests index ${JSON.stringify(expectedFields)}`
  );
}
function assertContains(description: string, expected: string): void {
  assert.match(
    compactRules,
    new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")),
    description
  );
}

test("optional session claims use fail-closed defaults", () => {
  for (const claim of [
    "playReviewer",
    "appSession",
    "kakaoUserId",
    "dataPartition",
  ]) {
    assert.doesNotMatch(
      rules,
      new RegExp(`request\\.auth\\.token\\.${claim}\\b`),
      `${claim} is optional and must be read with token.get(..., default)`,
    );
  }
});

test("owner private collections and app feedback rules fail closed", () => {
  assertContains(
    "device tokens must be owner-scoped with token/doc binding",
    "allow create, update: if isSelf(kakaoUserId) && request.resource.data.userId is string && request.resource.data.userId == kakaoUserId && request.resource.data.token is string && request.resource.data.token == token && callerMayWriteDatingContent();"
  );
  // NEW-24: registering a device is gated on the account state; reading and
  // removing one's own token stay owner-only and open in every state.
  const tokenBlock = compactRules.slice(
    compactRules.indexOf("match /deviceTokens/{token} {"),
    compactRules.indexOf("match /notifications/{notificationId} {")
  );
  assert.ok(tokenBlock.includes("allow get, list: if isSelf(kakaoUserId);"));
  assert.ok(tokenBlock.includes("allow delete: if isSelf(kakaoUserId); }"));
  assert.equal(tokenBlock.split("allow ").length - 1, 3, "three statements: read, create/update, delete");
  assertContains(
    "notifications must be owner-readable and client read-status only",
    "match /notifications/{notificationId} { allow get, list: if isSelf(kakaoUserId); allow create: if false; allow update: if isSelf(kakaoUserId) && request.resource.data.diff(resource.data).affectedKeys().hasOnly([ 'isRead', 'readAt' ]); allow delete: if false; }"
  );
  // AUD-13 / OWNER-Q-08: support intake is server-only (one request id = one
  // receipt, bounded per account); the direct create of older builds is gone.
  assertContains(
    "issue reports must be server-only",
    "match /app_issue_reports/{reportId} { allow read, write: if false; }"
  );
  assertContains(
    "inquiries must be server-only",
    "match /app_inquiries/{inquiryId} { allow read, write: if false; }"
  );
});

test("blocks and user reports are server-written only", () => {
  // Clients used to write a one-directional block; that left the reporter
  // visible to the person they reported. Writes now go through
  // reportAndBlockUser / syncContactBlocks.
  // G11: the owner reads only the edges it chose; no client write at all
  // (a one-sided delete defeated the deletion clean-up and the carry-over).
  assertContains(
    "the block parent document is closed",
    "match /blocks/{viewerUid} { allow read, write: if false; match /targets/{targetUid} {"
  );
  assertContains(
    "block targets: owner-visible edges only, no client write",
    "match /targets/{targetUid} { allow get, list: if isSelf(viewerUid) && resource.data.ownerVisible == true; allow create, update, delete: if false; } }"
  );
  assertContains(
    "user reports must deny every client operation",
    "match /reports/{reportId} { allow create: if false; allow read: if false; allow update: if false; allow delete: if false; }"
  );
});

test("operations metadata is server-only and support rooms protect their assignment", () => {
  assertContains(
    "admin metadata must deny every client operation",
    "match /admin/{adminUid} { allow read, write: if false; }",
  );
  assertContains(
    "support rooms must restrict client updates to preview fields",
    "function supportRoomMutableOnly(changed)",
  );
  assertContains(
    "support room assignment must be part of the chat update gate",
    "!isSupportRoomData(resource.data) || supportRoomMutableOnly(changed)",
  );
  assertContains(
    "support messages must be bounded normal text replies",
    "function isValidClientSupportMessage(roomId)",
  );
});

test("operations accounts are excluded before direct-chat and mutual-match side effects", () => {
  const indexSource = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8");
  assert.match(indexSource, /partnerData\.accountType === "operations"/);
  assert.match(indexSource, /toUserData\.accountType === "operations"/);
});

// OWNER-Q-06 (replaces the "owner-readable" pin for the Kakao exclusions): a
// target id is the uid of a Kakao friend, so not even the owner reads it.
test("Kakao recommendation exclusions are server-only; same-department ones are owner-readable", () => {
  assertContains(
    "recommendation exclusion targets must be readable by no client, the owner included",
    "match /recommendationExclusions/{viewerUid} { allow get, list, create, update, delete: if false; match /targets/{targetUid} { allow get, list: if false; allow create, update, delete: if false; } }"
  );
  assert.doesNotMatch(
    rules,
    /match \/\{[A-Za-z]+=\*\*\}\/targets\//,
    "a collection-group rule for `targets` would reopen the exclusions"
  );
  assertContains(
    "same-department exclusion targets must be owner-readable only",
    "match /departmentRecommendationExclusions/{viewerUid} { allow get, list, create, update, delete: if false; match /targets/{targetUid} { allow get, list: if isSelf(viewerUid); allow create, update, delete: if false; } }"
  );
});

test("identity verification and verified-phone reverse index stay server-only", () => {
  assertContains(
    "identity verification documents must deny every client operation",
    "match /userPrivateVerifications/{uid} { allow read, write: if false; }"
  );
  assertContains(
    "verified phone index documents must deny every client operation",
    "match /verifiedPhoneHashIndex/{phoneHash} { allow read, write: if false; match /owners/{ownerUid} { allow read, write: if false; } }"
  );
});


test("festival avatar buckets keep private media out of public user docs", () => {
  for (const forbiddenBucket of [
    "seolleyeon-festival-private-source-photos",
    "seolleyeon-festival-avatar-temp",
    "seolleyeon-festival-chat-profile-photos",
  ]) {
    assertContains(
      `${forbiddenBucket} must be blocked by public media URL validation`,
      `!value.lower().matches('.*${forbiddenBucket}.*')`
    );
  }

  assertContains(
    "festival approved avatar storage paths must be valid display refs",
    "value.matches('^gs://seolleyeon-festival-approved-avatars/users/[^/]+/avatar/[^/]+$')"
  );
  // T11: that check lived in a helper chain (publicUserMediaOk ->
  // avatarPublicMediaOk -> isApprovedAvatarStoragePath) no rule called — the
  // compiler reported it as unused, so it validated nothing. It is wired into
  // the users update rule now, behind the stricter guard that a client cannot
  // write the approved avatar reference at all
  // (behaviour: rules_tests/firestore.avatarstatus.test.mjs).
  assertContains(
    "the approved avatar path check is reached by the users update rule",
    "function approvedAvatarStoragePathWriteOk() { let after = request.resource.data.get('avatar', null); let before = resource.data.get('avatar', null); return (after is map ? after.get('approvedAvatarStoragePath', null) : null) == (before is map ? before.get('approvedAvatarStoragePath', null) : null) || isApprovedAvatarStoragePath(after.approvedAvatarStoragePath); }"
  );
  assertContains(
    "the approved avatar reference is not client-writable",
    "function avatarApprovalFieldsUnchanged() { return ( request.resource.data.keys().hasAny(['avatar']) && resource.data.keys().hasAny(['avatar']) && request.resource.data.avatar is map && resource.data.avatar is map && !request.resource.data.avatar.diff(resource.data.avatar).affectedKeys().hasAny([ 'approvedAvatarUrl', 'approvedAvatarStoragePath' ]) ) || ("
  );
  assertContains(
    "the users update rule applies it",
    "campusLifeZonesUpdateOk() && // T11: the media guards. No client allowlist names these fields, so none // refuses a write the allowlists accept. avatarApprovalFieldsUnchanged() && approvedAvatarStoragePathWriteOk() && profileImageUrlWriteOk() &&"
  );
  assertContains(
    "a displayed profile image is a public media URL or stays as stored",
    "function profileImageUrlWriteOk() { return request.resource.data.get('profileImageUrl', null) == resource.data.get('profileImageUrl', null) || isSafePublicMediaUrl(request.resource.data.profileImageUrl); }"
  );
  for (const unused of ["publicUserMediaOk", "avatarPublicMediaOk", "onboardingPublicMediaOk"]) {
    assert.ok(!compactRules.includes(unused), `${unused} was never called by a rule`);
  }
});

test("festival storage buckets preserve intended client-read boundaries", () => {
  const storageRules = readFileSync(resolve(__dirname, "../../storage.rules"), "utf8");
  const compactStorageRules = storageRules.replace(/\s+/g, " ");

  assert.match(
    compactStorageRules,
    /bucket == "seolleyeon-festival-approved-avatars"/,
    "festival approved avatars must be part of the approved public-read bucket set"
  );
  assert.match(
    compactStorageRules,
    /match \/users\/\{userId\}\/avatar\/\{avatarId\} \{ allow read: if isApprovedAvatarBucket\(\); allow write: if false; \}/,
    "approved avatar objects must be client-readable only in approved avatar buckets"
  );
  assert.match(
    compactStorageRules,
    /match \/users\/\{userId\}\/source\/\{fileName\} \{ allow read, write: if false; \}/,
    "private source objects must stay client-denied"
  );
  assert.match(
    compactStorageRules,
    /match \/users\/\{userId\}\/chat-profile\/\{fileName\} \{ allow read, write: if false; \}/,
    "chat profile objects must stay backend-authorized only"
  );
  assert.match(
    compactStorageRules,
    /match \/avatar_temp\/\{userId\}\/\{allPaths=\*\*\} \{ allow read, write: if false; \}/,
    "avatar temp objects must stay client-denied"
  );
});
test("matching and recommendation rules are participant or owner scoped", () => {
  assertContains(
    "model recs must be readable only by the target user",
    "match /modelRecs/{userId}/daily/{dateKey}/sources/{algo} { allow read: if isSelf(userId); allow write: if false; }"
  );
  assertContains(
    "daily recs must be readable only by the target user",
    "match /dailyRecs/{userId}/days/{dateKey} { allow read: if isSelf(userId); allow write: if false; }"
  );
  assertContains(
    "asks must be participant-readable and recipient can only mark read",
    "match /asks/{askId} { allow read: if isAskParticipant(resource.data); allow create: if (isCanonicalAppSession() || isPlayReviewSession()) && isAdultVerifiedCaller() && request.resource.data.fromUserId is string && request.resource.data.fromUserId == request.auth.uid"
  );
  assertContains(
    "interactions must be participant-readable and from-user-bound create only",
    "match /interactions/{interactionId} { allow read: if isInteractionParticipant(resource.data); allow create: if (isCanonicalAppSession() || isPlayReviewSession()) && isAdultVerifiedCaller() && request.resource.data.fromUserId is string && request.resource.data.fromUserId == request.auth.uid"
  );
  // B-08: the helper name above is kept, but the TARGET of an interaction may
  // read only the reactions meant to reach them. A nope, a view or a message
  // record stays private to its author.
  assertContains(
    "the target of an interaction reads likes only",
    "function isInteractionParticipant(data) { return isSignedIn() && ( data.fromUserId == request.auth.uid || ( data.toUserId == request.auth.uid && data.action in ['like', 'super_like'] ) ); }"
  );
  assertContains(
    "matches must be participant-readable and backend-created",
    "match /matches/{matchId} { allow read: if isMatchParticipant(resource.data); allow create: if false;"
  );
  assertContains(
    "matches can only be unmatched by a participant",
    "allow update: if isMatchParticipant(resource.data) && matchStatusOnlyMovesToUnmatched() && callerMayWriteDatingContent(); allow delete: if false;"
  );
});

test("canonical app session gates the interactive surfaces (auth re-architecture)", () => {
  assertContains(
    "isCanonicalAppSession helper must accept appSession or legacy kakaoUserId claims only",
    "function isCanonicalAppSession() { return request.auth != null && request.auth.token.get('playReviewer', false) != true && (request.auth.token.get('appSession', false) == true || request.auth.token.get('kakaoUserId', null) != null); }"
  );
  assertContains(
    "publicProfiles get must require a canonical app session",
    "match /publicProfiles/{uid} { allow get: if (isCanonicalAppSession() || isPlayReviewSession()) && samePartitionAsCaller(resource.data); allow list: if false; allow create, update, delete: if false; }"
  );
  assertContains(
    "interactions create must require a canonical app session",
    "match /interactions/{interactionId} { allow read: if isInteractionParticipant(resource.data); allow create: if (isCanonicalAppSession() || isPlayReviewSession()) &&"
  );
  assertContains(
    "asks create must allow only canonical or isolated review sessions",
    "match /asks/{askId} { allow read: if isAskParticipant(resource.data); allow create: if (isCanonicalAppSession() || isPlayReviewSession()) &&"
  );
  // 1:1 채팅방 생성은 unlockDirectChat callable(하트 차감) 전용으로
  // 서버에서만 이뤄진다 — 클라이언트 생성은 세션 종류와 무관하게 전면 거부.
  assertContains(
    "chat room create is server-only (heart paywall cannot be bypassed)",
    "// 1:1 방은 unlockDirectChat callable이 하트 차감과 함께 생성한다. // 시즌/블라인드 미팅 방도 각 서버 트랜잭션의 소유다. allow create: if false;"
  );
  assertContains(
    "bamboo post create is server-only so moderation cannot be bypassed",
    "match /bamboo_posts/{postId} { allow get: if isSignedIn() && !isPlayReviewSession() && bambooDocVisible(); allow list: if isSignedIn() && !isPlayReviewSession() && resource.data.isDeleted == false; allow create, delete: if false;"
  );
});

test("Google Play review Bamboo Forest has a separate root and review-only gate", () => {
  assertContains(
    "production Bamboo remains unavailable to Play Review sessions",
    "match /bamboo_posts/{postId} { allow get: if isSignedIn() && !isPlayReviewSession() && bambooDocVisible(); allow list: if isSignedIn() && !isPlayReviewSession() && resource.data.isDeleted == false;"
  );
  assertContains(
    "review Bamboo uses its own root collection",
    "match /playReviewBambooPosts/{postId} { allow get: if isPlayReviewSession() && bambooDocVisible(); allow list: if isPlayReviewSession() && resource.data.isDeleted == false;"
  );
  // FND-MOD2-2: a removed document (deleted by its author or hidden by an
  // operator — one answer for both) is unreadable in either partition, and
  // no Bamboo read rule is left without that condition.
  assertContains(
    "one visibility predicate for posts and comments of both partitions",
    "function bambooDocVisible() { return resource == null || ( resource.data.get('isDeleted', false) != true && resource.data.get('moderationHidden', false) != true ); }"
  );
  assert.equal((compactRules.match(/allow get: if [^;]*bambooDocVisible\(\);/g) ?? []).length, 4);
  assert.equal((compactRules.match(/allow list: if [^;]*resource\.data\.isDeleted == false;/g) ?? []).length, 4);
  assert.doesNotMatch(compactRules, /allow get, list: if (isSignedIn\(\) && !isPlayReviewSession\(\)|isPlayReviewSession\(\));/);
  assertContains(
    "review like creation requires the review partition marker",
    "request.resource.data.dataPartition == 'play_review' && likeParentMoves(reviewBambooPostPath(postId), 1);"
  );
  assertContains(
    "review Bamboo ownership maps cannot be read by ordinary sessions",
    "match /playReviewBambooPostAuthors/{postId} { allow get, list: if isPlayReviewSession() && resource.data.ownerUid == request.auth.uid;"
  );
});

test("server-owned identity indexes deny every client operation", () => {
  assertContains(
    "student email bindings must deny every client operation",
    "match /studentEmailBindings/{emailHash} { allow read, write: if false; }"
  );
  assertContains(
    "kakao identity mappings must deny every client operation",
    "match /kakaoIdentities/{kakaoIdentityHash} { allow read, write: if false; }"
  );
});

test("F8: users create has no email-verified branch (account creation is server-owned)", () => {
  // terms-gate-contract §0 F8 / §8. The removed branch let ANY session with a
  // {email, email_verified:true} Yonsei claim create users/{ARBITRARY_ID} with
  // isStudentVerified:true — no doc-id<->uid binding, no callable, no terms.
  // FND-HIDE-3: the Kakao-bridged self-shell branch is gone too. A create
  // cannot read an account state, so a still-valid token of a just-deleted
  // account could re-create its document; every session-minting server path
  // writes or requires the document first, so no client needs the branch.
  assertContains(
    "users/{uid} has no client create branch at all",
    "allow create: if false; allow update: if onboardingAvatarPhotoFieldsUnchanged() && reviewAuthorityFieldsUnchanged() && ("
  );
  assert.equal(
    (compactRules.match(/match \/users\/\{kakaoUserId\} \{/g) ?? []).length,
    1,
    "one users match block"
  );
  for (const removed of ["doesNotSelfAssertStudentVerification", "campusLifeZonesCreateOk", "allow create: if onboardingAvatarPhotoFieldsAbsent"]) {
    assert.ok(!compactRules.includes(removed), `${removed} belonged to the removed client create branch`);
  }
  // FND-SAFE-4 / FND-AUTHX-11: the hosted page no longer writes users/{id}.
  // The e-mail-verified UPDATE branch, its helpers and the Rules-side binding
  // lookup are gone; a verified mailbox claim is not ownership of a document.
  for (const removed of [
    "hasVerifiedYonseiEmail",
    "writesOwnStudentEmail",
    "studentEmailIsUnboundOrMine",
    "emailLinkTokenBindsCallerTo",
    "emailLinkTokenDataBindsCallerTo",
    "studentEmailBindingNamesTarget",
    "studentEmailBindingPath",
    "isYonseiEmail",
    "studentEmailLinkToken",
    "hashing.sha256(request.auth.token.email",
  ]) {
    assert.ok(!rules.includes(removed), `${removed} belonged to the removed hosted-page write`);
  }
  assertContains(
    "document ownership is the uid, never an e-mail claim",
    "function isUserDocOwner(kakaoUserId) { return request.auth != null && request.auth.uid == kakaoUserId; }"
  );
  assertContains(
    "studentEmailBindings must stay server-only",
    "match /studentEmailBindings/{emailHash} { allow read, write: if false; }"
  );
});

test("kakao friend pairs are server-only and snapshot fields stay off the users allowlists", () => {
  // kakao-friend-pairs-contract §2 / §10: the pair materialization is
  // social-graph-sensitive and must never be client-readable, even for a
  // pair's own members.
  assertContains(
    "kakao friend pairs must deny every client operation",
    "match /kakaoFriendPairs/{pairId} { allow read, write: if false; }"
  );
  // §10.2: the server-written snapshot/preference fields must not appear in
  // any users create/update allowlist (they are absent from the whole file).
  // terms-gate-contract §3 adds termsAcceptance: the authoritative consent
  // record is Admin-SDK only. Naming it in any allowlist would make it
  // client-forgeable, which is the defect (F5) the server record replaces.
  for (const serverOnlyField of [
    "kakaoFriendSnapshot",
    "kakaoFriendAvoidanceEnabled",
    "kakaoFriendConnection",
    "recommendationPrivacyReady",
    "termsAcceptance",
  ]) {
    assert.doesNotMatch(
      compactRules,
      new RegExp(serverOnlyField),
      `${serverOnlyField} must not be mentioned by any firestore rule allowlist`
    );
  }
});

test("event team setup and invite reads are participant scoped", () => {
  assertContains(
    "event team setups must be visible only to accepted or pending participants",
    "match /eventTeamSetups/{teamSetupId} { allow read: if isEventTeamSetupParticipant(resource.data); allow write: if false; }"
  );
  assertContains(
    "event team invites must be visible only to inviter or invitee",
    "match /eventTeamInvites/{inviteId} { allow read: if isEventTeamInviteParticipant(resource.data); allow write: if false; }"
  );
});

test("event team match results are participant-scoped and locks are fully private", () => {
  assertContains(
    "event team match results must be readable only by participantUids",
    "match /eventTeamMatches/{matchId} { allow read: if isEventTeamMatchParticipant(resource.data); allow write: if false; }"
  );
  assertContains(
    "event team match locks must deny every client operation",
    "match /eventTeamMatchLocks/{lockId} { allow read, write: if false; }"
  );
  assertContains(
    "team meeting requests must be participant-readable and backend-written",
    "match /eventTeamMeetingRequests/{requestId} { allow read: if isEventTeamMatchParticipant(resource.data); allow write: if false; }"
  );
  assertContains(
    "team meeting pair locks must deny every client operation",
    "match /eventTeamMeetingRequestLocks/{lockId} { allow read, write: if false; }"
  );
  assertContains(
    "three-vs-three matches must be participant-readable and backend-written",
    "match /eventThreeVsThreeMatches/{matchId} { allow read: if isEventTeamMatchParticipant(resource.data); allow write: if false; }"
  );
});

test("chat rooms keep participantIds immutable and message updates scoped", () => {
  for (const condition of [
    "allow update: if isChatRoomParticipant()",
    "isChatRoomParticipantAfter()",
    "chatRoomParticipantIdsUnchanged()",
    "chatRoomDoesNotPersistPrivateMedia(request.resource.data)",
    "!isBlindMeetingRoomData(resource.data)",
    "seasonMeetingRoomTypes()",
    "seasonMeetingRoomGroupKinds()",
    "data.get('eventType', null) == 'season_meeting'",
    // RES-18: the season classifier runs once per side. "A season room before
    // and after, or neither; a season room accepts only its own key set."
    "let wasSeasonRoom = isSeasonMeetingRoomData(resource.data);",
    "wasSeasonRoom == isSeasonMeetingRoomData(request.resource.data) && (!wasSeasonRoom || seasonMeetingRoomMutableOnly(changed));",
    // RES-18: one update statement; both branches share the changed-key set.
    "allow update: if isChatRoomParticipant() && chatRoomUpdateAllowed(); allow delete: if false;",
    "function chatRoomUpdateAllowed() { let changed = request.resource.data.diff(resource.data).affectedKeys(); return onlyOwnUnreadReadStateUpdate(changed) || chatRoomGeneralUpdateAllowed(changed); }",
    "return changed.hasOnly(['unreadCounts', 'lastReadAt']) &&",
    // Every condition of the former general statement, in the new order.
    "function chatRoomGeneralUpdateAllowed(changed) { return !changed.hasAny(unreadModelServerKeys()) &&",
    "chatRoomClientMutableOnly(changed) &&",
    "isChatRoomParticipantAfter() && chatRoomParticipantIdsUnchanged() && chatRoomDoesNotPersistPrivateMedia(request.resource.data) && chatRoomActivePromiseHasNoStamp(changed) && chatRoomKindUpdateAllowed(changed) && !hasOneToOneChatBlock(resource.data) && isAdultVerifiedCaller(); }",
    "resource.data.writable == true && request.resource.data.roomType == resource.data.roomType && request.resource.data.writable == resource.data.writable && request.resource.data.status == resource.data.status && request.resource.data.meetingId == resource.data.meetingId",
    "function chatRoomClientMutableOnly(changed) { return changed.hasOnly(chatRoomClientMutableKeys()); }",
    // NEW-24: the room rules use the one account-state predicate (the former
    // chat-only list missed `deleting` and the legacy flags).
    "function hasActiveChatAccount() { return callerAccountIsActive(); }",
    "function isChatRoomParticipant() {",
    "return hasActiveChatAccount() && request.auth.uid in resource.data.participantIds;",
  ]) {
    assertContains("chat room update gate includes " + condition, condition);
  }
  // Exactly one update statement on chat_rooms: a second one would bring the
  // duplicated participant gate (and the expression budget problem) back.
  const roomBlock = compactRules.slice(
    compactRules.indexOf("match /chat_rooms/{roomId} {"),
    compactRules.indexOf("match /messages/{messageId} {")
  );
  assert.equal(roomBlock.split("allow update:").length - 1, 1);
  for (const condition of [
    "match /messages/{messageId} {",
    "allow read: if isExistingChatRoomParticipant(roomId);",
    "allow create: if isParticipantMessageAuthor(roomId)",
    "allow update: if canUpdateChatMessage(roomId)",
    "allow delete: if false;",
  ]) {
    assertContains("chat message rule includes " + condition, condition);
  }
  assert.equal(
    rules.includes("onlyMessageReadReceiptUpdate"),
    false,
    "P0-2 retirement: no per-message read-receipt update branch remains"
  );
  // NEW-18: the per-message readBy compatibility is retired; a message update
  // is a promise lifecycle update and nothing else.
  assertContains(
    "message updates are promise lifecycle updates only",
    "function canUpdateChatMessage(roomId) { return isExistingChatRoomParticipant(roomId) && onlyPromiseMessageLifecycleUpdate(); }"
  );
  for (const removed of ["legacyOwnReceiptAppend", "legacyReadByOnCreateTolerated"]) {
    assert.ok(!rules.includes(removed), `${removed} was the readBy compatibility (NEW-18)`);
  }
  assert.doesNotMatch(
    rules.replace(/^\s*\/\/.*$/gm, "").replace(/hasAny\(\[[^\]]*'readBy'[^\]]*\]\)/g, ""),
    /readBy/,
    "readBy appears only in the create refusal list"
  );
  assertContains(
    "promise lifecycle updates must preserve the original sender identity",
    "request.resource.data.senderId == resource.data.senderId"
  );
  const lifecycleBody = rules.match(
    /function onlyPromiseMessageLifecycleUpdate\(\) \{([\s\S]*?)\n\s*\}/
  )?.[1];
  assert.ok(lifecycleBody, "promise lifecycle rule body must exist");
  assert.doesNotMatch(
    lifecycleBody,
    /['\"]senderId['\"]/,
    "senderId must not be an allowed lifecycle mutation key"
  );
});

test("recEvents are append-only with a typed whitelist", () => {
  assertContains(
    "recEvent creates must pass isValidRecEventCreate",
    "allow create: if isSelf(userId) && !isPlayReviewSession() && isValidRecEventCreate(userId) && callerAccountIsActive();"
  );
  assertContains(
    "recEvent updates and deletes are denied",
    "allow update, delete: if false;"
  );
  assertContains(
    "recEvent types are limited to the app vocabulary",
    "function isAllowedRecEventType(eventType) { return eventType in [ 'impression', 'open', 'detail_open', 'view', 'like', 'nope', 'super_like', 'swipe_right', 'block', 'report' ]; }"
  );
});

test("Google Play review data is immutable and partition-isolated", () => {
  for (const field of [
    "'accountType'",
    "'dataPartition'",
    "'reviewAccess'",
    "'reviewProfileReady'",
    "'reviewFixtureEnabled'",
  ]) {
    assertContains(`review authority protects ${field}`, field);
  }
  assertContains(
    "user updates must preserve every review authority field",
    "allow update: if onboardingAvatarPhotoFieldsUnchanged() && reviewAuthorityFieldsUnchanged() &&",
  );
  assertContains(
    "review interactions must resolve the target partition",
    "interactionPartitionIsValid()",
  );
  assertContains(
    "public profile reads must match the caller partition",
    "samePartitionAsCaller(resource.data)",
  );
  for (const path of [
    "match /playReviewRateLimits/{ipHash} { allow read, write: if false; }",
    "match /playReviewConfig/{docId} { allow read, write: if false; }",
    "match /playReviewSessions/{reviewerUid} { allow read, write: if false; }",
    "match /playReviewEvents/{reviewerUid}/events/{eventId} { allow read, write: if false; }",
  ]) {
    assertContains("review control plane stays server-only", path);
  }
});

test("team meeting request service uses callables for backend-owned writes", () => {
  const service = readFileSync(
    resolve(__dirname, "../../lib/services/team_meeting_request_service.dart"),
    "utf8"
  );

  assert.match(service, /httpsCallable\('createTeamMeetingRequest'\)/);
  assert.match(service, /httpsCallable\('respondTeamMeetingRequest'\)/);
  for (const protectedRead of [
    /Stream<List<TeamMeetingRequestDoc>> _watchTeamRequests\([\s\S]*?\) async\* \{\s*final userId = await _requireFirebaseReadSession\(\);/,
    /Stream<TeamMeetingRequestDoc\?> watchRequest\([^)]*\) async\* \{\s*await _requireFirebaseReadSession\(\);/,
    /Future<TeamMeetingMatchDoc\?> getMatchOnce\([^)]*\) async \{\s*await _requireFirebaseReadSession\(\);/,
    /Stream<TeamMeetingMatchDoc\?> watchMatch\([^)]*\) async\* \{\s*await _requireFirebaseReadSession\(\);/,
    /Future<TeamMeetingRequestDoc\?> getRequestOnce\([^)]*\) async \{\s*await _requireFirebaseReadSession\(\);/,
  ]) {
    assert.match(service, protectedRead);
  }
  assert.doesNotMatch(service, /\.collection\(_requestsCollection\)\.doc\(\)\s*;[\s\S]*?\.set\s*\(/);
  assert.doesNotMatch(service, /runTransaction/);
  assert.doesNotMatch(service, /\.collection\(_matchesCollection\)\.doc\(\)/);
});

test("interaction service does not create matches from the client", () => {
  const service = readFileSync(
    resolve(__dirname, "../../lib/services/interaction_service.dart"),
    "utf8"
  );

  assert.doesNotMatch(service, /_matchesRef\.add\s*\(/);
  assert.doesNotMatch(service, /collection\(['"]matches['"]\)\.add\s*\(/);
});
test("team meeting request query indexes are declared", () => {
  assertHasIndex([
    { fieldPath: "participantUids", arrayConfig: "CONTAINS" },
    { fieldPath: "toTeamId", order: "ASCENDING" },
    { fieldPath: "createdAt", order: "DESCENDING" },
  ]);
  assertHasIndex([
    { fieldPath: "participantUids", arrayConfig: "CONTAINS" },
    { fieldPath: "fromTeamId", order: "ASCENDING" },
    { fieldPath: "createdAt", order: "DESCENDING" },
  ]);
  assertHasIndex([
    { fieldPath: "participantUids", arrayConfig: "CONTAINS" },
    { fieldPath: "toTeamId", order: "ASCENDING" },
    { fieldPath: "status", order: "ASCENDING" },
  ]);
});

test("team meeting request service maps function errors to fixed safe messages", () => {
  const service = readFileSync(
    resolve(__dirname, "../../lib/services/team_meeting_request_service.dart"),
    "utf8"
  );
  const mapperStart = service.indexOf("String _functionsErrorMessage");
  assert.notEqual(mapperStart, -1);
  const mapper = service.slice(mapperStart);

  assert.doesNotMatch(mapper, /return\s+message\s*;/);
  assert.doesNotMatch(mapper, /error\.message[^;]*\?\?/);
  assert.match(mapper, /case 'invalid-argument':/);
  assert.match(mapper, /case 'already-exists':/);
});

test("RES-05: likes, asks and the ask read-mark read the caller's account state", () => {
  assertContains(
    "the rules mirror of classifyAccountState",
    "function accountDataIsActive(data) { return !accountStatusIsRestricted(data.get('status', null)) && data.get('loginDisabled', false) != true && data.get('isActive', true) != false && data.get('isWithdrawn', false) != true && ( !data.keys().hasAny(['accountStatus', 'isBanned', 'isSuspended', 'isDeleted']) || ( !accountStatusIsRestricted(data.get('accountStatus', null)) && data.get('isBanned', false) != true && data.get('isSuspended', false) != true && data.get('isDeleted', false) != true ) ); }"
  );
  assertContains(
    "restricted statuses, normalised like the server classifier",
    "function accountStatusIsRestricted(value) { return value is string && value.trim().lower().matches( '^(banned|suspended|blocked|withdrawn|deleting|deleted|restricted_rejoin|disabled|inactive)$'); }"
  );
  // NEW-24: one predicate for every gated direct write — no second list.
  assert.equal((compactRules.match(/function \w*[aA]ccount\w*IsActive\(/g) ?? []).length, 2, "accountDataIsActive + callerAccountIsActive only");
  assert.doesNotMatch(compactRules, /chatAccountDataIsActive/);
  // Rules never decide that a suspension has ended: no account-state helper
  // compares a stored end time with request.time (fail-closed on the status).
  assert.doesNotMatch(compactRules, /suspensionEndsAt/);
  assertContains(
    "the state comes from the caller's own users document, never from the token",
    "function callerAccountIsActive() { return isSignedIn() && exists(/databases/$(database)/documents/users/$(request.auth.uid)) && accountDataIsActive(get(/databases/$(database)/documents/users/$(request.auth.uid)).data) && accountDataIsVerified(get(/databases/$(database)/documents/users/$(request.auth.uid)).data); }"
  );
  // OWNER-Q-07: the same gate also requires the verified school mailbox. The
  // flag is the server-written one; the only other way through is the explicit
  // Play Review session (fixed uids + claims) — no e-mail string, no missing
  // field, no account-type heuristic.
  assertContains(
    "ordinary participation needs the server-written verification flag",
    "function accountDataIsVerified(data) { return data.get('isStudentVerified', false) == true || isPlayReviewSession(); }"
  );
  assert.equal((compactRules.match(/function accountDataIsVerified\(/g) ?? []).length, 1);
  assert.equal(compactRules.split("accountDataIsVerified(").length - 1, 3, "definition, the caller gate and the users update gate — no other use");
  assertContains(
    "the isolated review partition is the only exemption",
    "function callerMayWriteDatingContent() { return isPlayReviewSession() || callerAccountIsActive(); }"
  );
  assertContains(
    "ask creation is gated",
    "request.resource.data.toUserId != request.auth.uid && // RES-05: a suspended / banned / withdrawn account cannot ask. callerMayWriteDatingContent() && askRecipientPartitionIsValid()"
  );
  assertContains(
    "the ask read-mark is gated",
    "'status', 'readAt', 'updatedAt' ]) &&"
  );
  assertContains(
    "the ask read-mark is gated (tail)",
    "callerMayWriteDatingContent(); allow delete: if false; }"
  );
  assertContains(
    "NEW-24: every interaction is gated, not only like / super_like",
    "are gated the same way now. callerMayWriteDatingContent() && interactionPartitionIsValid() &&"
  );
  // The server classifier and the rules list must not drift apart.
  const policy = readFileSync(resolve(__dirname, "../src/accountStatePolicy.ts"), "utf8");
  for (const status of ["banned", "suspended", "blocked", "withdrawn", "deleting", "deleted", "restricted_rejoin", "disabled", "inactive"]) {
    assert.ok(policy.includes(`"${status}"`), `accountStatePolicy.ts no longer lists ${status}`);
  }
  const rulesStatuses = (rules.match(/'\^\(([a-z_|]+)\)\$'/)?.[1] ?? "").split("|").sort();
  // The four status sets of the classifier (other sets in the file, e.g. the
  // timed-suspension action types, are not account statuses).
  const serverStatuses = [...policy.matchAll(/_STATUSES = new Set\(\[([^\]]*)\]\)/g)]
    .flatMap((match) => match[1].split(","))
    .map((value) => value.trim().replace(/"/g, ""))
    .filter(Boolean)
    .sort();
  assert.deepEqual(serverStatuses, ["banned", "blocked", "deleted", "deleting", "disabled", "inactive", "restricted_rejoin", "suspended", "withdrawn"]);
  assert.deepEqual(rulesStatuses, serverStatuses, "the rules pattern and the server classifier list the same statuses");
});

test("RES-02: the sanction identity registry is closed to every client", () => {
  assertContains(
    "server-only registry",
    "match /sanctionIdentityRegistry/{entryId} { allow read, write: if false; }"
  );
});

test("zone hardening: onboarding.campusLifeZones is validated whenever it is written", () => {
  assertContains(
    "at most two distinct canonical zone ids",
    "function campusLifeZonesValueOk(zones) { return zones is list && zones.size() <= 2 && zones.hasOnly(['sinchon', 'songdo']) && zones.toSet().size() == zones.size(); }"
  );
  assertContains(
    "an untouched or removed value is not re-validated",
    "function campusLifeZonesUpdateOk() { return onboardingCampusLifeZones(request.resource.data) == null || onboardingCampusLifeZones(request.resource.data) == onboardingCampusLifeZones(resource.data) || campusLifeZonesValueOk(onboardingCampusLifeZones(request.resource.data)); }"
  );
  assertContains(
    "every users update branch is covered",
    "'updatedAt' ]) ) ) && // Zone hardening: applies to every branch above. campusLifeZonesUpdateOk() &&"
  );
  assertContains(
    "NEW-24: every users update branch also reads the account state of the document itself",
    "(isPlayReviewSession() || accountDataIsActive(resource.data) || restrictedAccountOwnDocUpdateOnly());"
  );
  assertContains(
    "OWNER-Q-07: every users update branch also needs the verified mailbox; without it only the personal-data choices are writable",
    "(accountDataIsVerified(resource.data) || restrictedAccountOwnDocUpdateOnly()) && // NEW-24:"
  );
  assertContains(
    "a restricted account keeps its personal-data choices only",
    "function restrictedAccountOwnDocUpdateOnly() { return request.resource.data.diff(resource.data).affectedKeys().hasOnly([ 'legalConsents', 'privacySettings', 'privacySettingsUpdatedAt', 'notificationSettings', 'notificationSettingsUpdatedAt', 'updatedAt' ]); }"
  );
  assertContains(
    "there is no client create left to cover (FND-HIDE-3): the server creates the document",
    "allow create: if false; allow update: if onboardingAvatarPhotoFieldsUnchanged() && reviewAuthorityFieldsUnchanged() && ("
  );
});
