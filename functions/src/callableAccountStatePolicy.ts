/**
 * NEW-24 — the declared account-state policy of every HTTPS endpoint exported
 * from index.ts (callables and onRequest handlers).
 *
 * callableAccountStatePolicy.test.ts loads the real exports and fails when an
 * endpoint has no entry here, when an entry names an export that no longer
 * exists, and (for the gates implemented in index.ts) when the declared gate
 * is not in the source. A new callable therefore cannot ship without a
 * decision about suspended / banned / withdrawn / inactive accounts.
 *
 * This module is documentation that a test executes; no runtime code reads it.
 */

export type CallableAccountGate =
  /** resolveAuthedAppUser: own users doc, active state, student-verified. */
  | "app_user"
  /** resolveReviewCapableAppUser: the Play review account, else app_user. */
  | "review_capable"
  /** Active state required; student verification deliberately not required. */
  | "account_state"
  /** The module's own resolver refuses withdrawn / login-disabled accounts. */
  | "module_gate"
  /** resolvePlayReviewUser: fixed review uid + claims + review document. */
  | "play_review"
  /** Operator / admin custom claim (and admin/{uid} where the module has one). */
  | "operator"
  /** Owner-lifecycle action that must stay available in every state. */
  | "owner_lifecycle"
  /** No account-state gate by design; `reason` says why. */
  | "exempt"
  /**
   * Should be gated but the handler lives in a module outside this change's
   * ownership. Listed so the gap is explicit; remove the entry's `pending`
   * kind when the module calls assertActiveAccountState.
   */
  | "pending";

export type CallableAccountStatePolicy = {
  gate: CallableAccountGate;
  reason: string;
};

const appUser = (reason: string): CallableAccountStatePolicy => ({
  gate: "app_user",
  reason,
});
const reviewCapable = (reason: string): CallableAccountStatePolicy => ({
  gate: "review_capable",
  reason,
});
const operator = (reason: string): CallableAccountStatePolicy => ({
  gate: "operator",
  reason,
});

const AVATAR = "avatar / onboarding photo feature of a verified account";
const SEASON = "season meeting action of a verified participant";
const INVITE = "friend / event-team invitation of a verified account";
const SUPPORT_CONSOLE =
  "operations claim + admin/{uid}.active; an operator is not an app account";
const MODERATION_CONSOLE =
  "operations claim + admin/{uid}.active; requireOperations additionally " +
  "refuses an operator whose users/{uid} is suspended, banned or withdrawn " +
  "(NEW-25)";

export const CALLABLE_ACCOUNT_STATE_POLICY: Readonly<
  Record<string, CallableAccountStatePolicy>
> = {
  // ---- hearts / chat -------------------------------------------------------
  grantPurchasedHearts: reviewCapable("purchase credit to the caller's account"),
  spendHearts: appUser("retired debit endpoint; still authenticates first"),
  unlockDirectChat: reviewCapable("opens a paid 1:1 chat"),
  purchaseRecommendationRefresh: reviewCapable("paid recommendation refresh"),
  sendChatText: reviewCapable("writes a chat message"),
  proposePromiseScheduleChange: reviewCapable(
    "proposes a new time / place for a confirmed promise of the caller"
  ),
  respondPromiseScheduleChange: reviewCapable(
    "answers or withdraws a schedule-change proposal of the caller's promise"
  ),
  getChatRealProfilePhoto: appUser("reads a chat partner's real photo"),
  updateProfileVisibility: appUser("changes the caller's recommendation visibility"),

  // ---- invitations / teams -------------------------------------------------
  createFriendInvite: appUser(INVITE),
  previewInviteToken: appUser(INVITE),
  acceptFriendInvite: appUser(INVITE),
  createEventTeamShareInvite: appUser(INVITE),
  redeemEventTeamShareInvite: appUser(INVITE),
  ensureEventTeamSetup: appUser(INVITE),
  createEventTeamInvite: appUser(INVITE),
  respondEventTeamInvite: appUser(INVITE),
  spinSeasonMeetingRoulette: appUser(SEASON),
  createTeamMeetingRequest: appUser(SEASON),
  respondTeamMeetingRequest: appUser(SEASON),
  createSeasonMeetingDepositIntent: appUser(SEASON),
  cancelSeasonMeeting: appUser(SEASON),
  reportSeasonMeetingNoShow: appUser(SEASON),
  claimSeasonMeetingReplacementSeat: appUser(SEASON),
  refundSeasonMeetingDeposit: appUser(SEASON),

  // ---- avatar / media ------------------------------------------------------
  uploadOnboardingPhoto: appUser(AVATAR),
  beginAvatarGenerationFromOnboardingPhotos: appUser(AVATAR),
  replaceAvatarGeneration: appUser(AVATAR),
  getCurrentAvatarGenerationStatus: appUser(AVATAR),
  prewarmAvatarWorker: appUser(AVATAR),
  retryCurrentAvatarGeneration: appUser(AVATAR),
  getAvatarJobCandidates: appUser(AVATAR),
  approveAvatarCandidate: appUser(AVATAR),
  cleanupAvatarMedia: {
    gate: "owner_lifecycle",
    reason:
      "reason=account_deletion is authorized by request.auth.uid alone " +
      "(accountDeletionAuthorization.ts): every identity, including a " +
      "suspended or half-deleted one, must be able to finish deleting " +
      "itself. reason=consent_withdrawal goes through resolveAuthedAppUser.",
  },

  // ---- community / reports -------------------------------------------------
  reportAndBlockUser: reviewCapable("files a report and blocks"),
  createCommunityPost: reviewCapable("writes Bamboo content"),
  createCommunityComment: reviewCapable("writes Bamboo content"),
  deleteCommunityPost: reviewCapable("deletes the caller's Bamboo content"),
  deleteCommunityComment: reviewCapable("deletes the caller's Bamboo content"),
  reportBambooContent: reviewCapable("files a Bamboo report"),
  submitInquiry: appUser(
    "support case of a verified, active account: it opens an operator chat " +
      "room, which is part of the normal service surface, so it stays behind " +
      "the active-account gate. A suspended / banned / restricted account " +
      "uses submitSafetyAppeal instead"
  ),
  submitIssueReport: appUser("same as submitInquiry"),

  submitSafetyAppeal: {
    gate: "exempt",
    reason:
      "the appeal path (09 §2.5) must work for a suspended, banned, " +
      "restricted, re-registration-refused or withdrawn user, so it is NOT " +
      "behind the active-account gate. safety/appeals.ts identifies the " +
      "caller by the own users document or by a server re-read, " +
      "Firebase-verified Yonsei mailbox session; it stores bounded text " +
      "only, one appeal per subject per day, and answers the same for every " +
      "outcome",
  },

  submitSafetyAppealWithTicket: {
    gate: "exempt",
    reason:
      "FND-SAFE-2: the caller CANNOT hold a session (Firebase Auth disabled " +
      "for a ban / indefinite suspension, sign-in refused for a suspension " +
      "or a refused re-registration), so there is no account to gate. The " +
      "proof is a single-use, 30-minute, single-purpose ticket that the " +
      "sign-in completion issued after it verified control of the mailbox " +
      "(safety/appeals.ts); App Check enforced; bounded text; one appeal " +
      "per subject per day; the same answer for every ticket",
  },

  // ---- rights of an account in any state (OWNER-Q-01 / OWNER-Q-04) ----------
  getMyConsentState: {
    gate: "exempt",
    reason:
      "reading one's own consent state is a right of every account state " +
      "(suspended, banned, deletion pending included). rightsAccess.ts " +
      "reads users/{request.auth.uid} only and returns consent items, " +
      "versions and times — nothing else of the document",
  },
  updateMyOptionalConsents: {
    gate: "exempt",
    reason:
      "withdrawing an optional consent must work in every account state. " +
      "rightsAccess.ts writes the caller's own optional consents and their " +
      "append-only log only; new agreements are bounded per day, a " +
      "withdrawal is never refused; a required consent is answered with " +
      "the pointer to account withdrawal",
  },
  submitPrivacyRightsInquiry: {
    gate: "exempt",
    reason:
      "the privacy / rights inquiry is the support channel that stays open " +
      "for a sanctioned account (submitInquiry is behind the active gate). " +
      "It stores one bounded case per request id for the caller's own " +
      "account (fixed categories, daily bound), opens no chat room and " +
      "returns a receipt number only",
  },
  rightsTicketAction: {
    gate: "exempt",
    reason:
      "OWNER-Q-01: the caller CANNOT hold a session, so there is no account " +
      "to gate. The proof is a purpose-bound, single-use, 30-minute ticket " +
      "issued after the mailbox was re-confirmed (safety/appeals.ts); the " +
      "subject comes from the ticket document only; an unknown, expired, " +
      "used or foreign-purpose ticket gets one refusal. Actions: own " +
      "consent state, optional-consent change, own appeal result, privacy " +
      "inquiry, account withdrawal through the normal deletion pipeline. " +
      "No session is minted; App Check enforced",
  },
  claimRightsTickets: {
    gate: "exempt",
    reason:
      "OWNER-Q-01: a banned / indefinitely suspended account has its " +
      "Firebase Auth user disabled, so the mail link cannot become the " +
      "session the sign-in completion needs. The server token of that mail " +
      "link (delivered to the mailbox only) is exchanged for the appeal " +
      "ticket and the rights tickets of a SANCTIONED mailbox, and is spent " +
      "with them; nothing is issued for a mailbox without a sanction. No " +
      "session is minted; App Check enforced",
  },

  // ---- operators -----------------------------------------------------------
  listSupportUsers: operator(SUPPORT_CONSOLE),
  openSupportChat: operator(SUPPORT_CONSOLE),
  getCommunityModerationAccess: operator(MODERATION_CONSOLE),
  listCommunityModerationReports: operator(MODERATION_CONSOLE),
  getCommunityModerationReport: operator(MODERATION_CONSOLE),
  setCommunityReportReviewing: operator(MODERATION_CONSOLE),
  decideCommunityReport: operator(MODERATION_CONSOLE),
  restoreCommunityAccount: operator(MODERATION_CONSOLE),
  liftDeletedAccountSanction: operator(MODERATION_CONSOLE),
  decideCommunityReporterSanction: operator(MODERATION_CONSOLE),
  listCommunityReporterFindings: operator(MODERATION_CONSOLE),
  liftCommunitySanction: operator(MODERATION_CONSOLE),
  listCommunityAppeals: operator(MODERATION_CONSOLE),
  getCommunityAppeal: operator(MODERATION_CONSOLE),
  decideCommunityAppeal: operator(MODERATION_CONSOLE),
  listCommunityRetentionReviews: operator(MODERATION_CONSOLE),
  decideCommunityRetentionReview: operator(MODERATION_CONSOLE),
  setCommunityLegalHold: operator(MODERATION_CONSOLE),
  clearCommunityLegalHold: operator(MODERATION_CONSOLE),
  listCommunityHiddenContent: operator(MODERATION_CONSOLE),
  decideCommunityHiddenContent: operator(MODERATION_CONSOLE),
  refreshMyAccountState: {
    gate: "exempt",
    reason:
      "FND-MOD-2: the caller's own account state, normalised first (an ended " +
      "timed suspension is lifted on the server clock). A suspended account " +
      "is exactly who calls it, so it cannot sit behind the active-account " +
      "gate. It returns only the caller's own classification and sanction " +
      "notice fields and writes only what classifyAccountState already grants.",
  },
  blindMeetingOps: operator("admin / blindMeetingOps custom claim"),

  // ---- sign-in, verification recovery, consent -----------------------------
  sendPrimaryStudentEmailLink: {
    gate: "exempt",
    reason:
      "pre-auth by design (App Check only); the account is resolved and its " +
      "state checked at completion",
  },
  completePrimaryStudentEmailAuth: {
    gate: "account_state",
    reason:
      "sign-in completion: the rejoin guard refuses a restricted account " +
      "inside the transaction and never creates a fresh one to bypass it; " +
      "the safety re-registration hook applies what the mailbox's identity " +
      "carries (ban refused, suspension inherited with its original end)",
  },
  recordTermsAcceptance: {
    gate: "account_state",
    reason: "re-consent must not require student verification",
  },
  verifyAdultIdentityAfterLogin: {
    gate: "account_state",
    reason:
      "runs before student/adult eligibility exists; refuses restricted " +
      "accounts and the review partition (adultIdentityOwnership.ts)",
  },

  // ---- Kakao friend exclusion ----------------------------------------------
  linkKakaoFriendIdentity: {
    gate: "account_state",
    reason: "state asserted inside the link transaction",
  },
  syncContactBlocks: {
    gate: "account_state",
    reason: "requireActiveAccount, then student-verified accounts only; input-only response (AUD-05)",
  },
  syncKakaoTalkFriendBlocks: {
    gate: "account_state",
    reason: "legacy sync; state asserted on the resolved caller document",
  },
  beginKakaoFriendRecommendationPrivacySync: {
    gate: "exempt",
    reason:
      "legacy fail-closed step that can only CLOSE the caller's own " +
      "recommendation gate (recommendationPrivacyReady:false); it never " +
      "opens anything and old binaries call it without a Firebase session",
  },
  createKakaoFriendPairsOnce: {
    gate: "account_state",
    reason:
      "kakaoFriendPairs.ts asserts the account state in its lease transaction",
  },
  setKakaoFriendAvoidanceEnabled: {
    gate: "account_state",
    reason:
      "kakaoFriendPairs.ts asserts the account state in the CAS-lock " +
      "transaction of executeSetKakaoFriendAvoidanceEnabled",
  },

  // ---- meetings ------------------------------------------------------------
  blindMeetingAction: {
    gate: "module_gate",
    reason:
      "blindMeeting/store.ts requireVerifiedUser refuses isWithdrawn / " +
      "loginDisabled, which every state writer sets; it should move to the " +
      "shared classifier",
  },
  meetingIcebreakerAction: {
    gate: "account_state",
    reason:
      "meetingIcebreaker/functions.ts: requireParticipationAccount (active + verified " +
      "school mailbox, or the store-review session) before any action; membership " +
      "is checked per action afterwards",
  },
  submitSafetyStamp: {
    gate: "account_state",
    reason:
      "safetyStamp.ts: requireParticipationAccount (active + verified school mailbox, " +
      "or the store-review session) before the room membership check",
  },
  submitSafetyStampFollowUp: {
    gate: "account_state",
    reason:
      "same as submitSafetyStamp",
  },
  prepareSafetyStampProximity: {
    gate: "account_state",
    reason:
      "safetyStampProximity.ts: requireParticipationAccount before the room and " +
      "promise are read",
  },

  // ---- Play review ---------------------------------------------------------
  playReviewSignIn: {
    gate: "exempt",
    reason:
      "pre-auth review sign-in: secret credentials, rate limit, fixed review " +
      "uid and review document shape; the session it mints is gated below",
  },
  preparePlayReviewSession: {
    gate: "play_review",
    reason: "review-partition only",
  },
  getPlayReviewFeed: { gate: "play_review", reason: "review-partition only" },
  purchasePlayReviewRecommendationRefresh: {
    gate: "play_review",
    reason: "review-partition only",
  },

  // ---- HTTP (not callables) ------------------------------------------------
  appStoreServerNotifications: {
    gate: "exempt",
    reason:
      "server-to-server App Store notification authenticated by Apple's " +
      "signed payload; it acts for no caller",
  },
};
