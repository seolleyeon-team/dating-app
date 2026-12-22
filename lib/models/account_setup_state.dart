import '../constants/legal_texts.dart';
import '../features/account_sanction/models/account_sanction.dart';
import '../services/onboarding_route_resolver.dart';

/// Ladder of account-setup gates for the Yonsei-email-primary architecture.
///
/// The canonical Seolleyeon session is established ONLY by the verified
/// Yonsei email link (`completePrimaryStudentEmailAuth`). Kakao OAuth is a
/// friend-exclusion authorization step and never authenticates the account.
enum AccountSetupState {
  /// No Firebase session. The user must start from terms → Yonsei email
  /// login → canonical session → adult verification.
  unauthenticated,

  /// The signed-in account is under a moderation sanction (suspended /
  /// banned / restricted while a report is reviewed). Routes to
  /// `RouteNames.accountSanction`; no other gate and nothing of the service
  /// is reachable while it holds. A timed suspension whose end has passed is
  /// NOT this state.
  accountSanctioned,

  /// Either an email action link is being consumed, or the session/user doc
  /// does not carry a server-confirmed `isStudentVerified == true` yet.
  emailVerificationPending,

  /// The account carries no acceptance of the CURRENT `LegalTexts.version`
  /// (terms-gate contract §7). Routes back to `RouteNames.terms`, where an
  /// authenticated user re-consents through `recordTermsAcceptance`.
  termsAcceptanceRequired,

  /// Canonical session exists but the server has not confirmed the PortOne
  /// identity verification (`adultVerified` / `realNameVerified`).
  adultVerificationRequired,

  /// Kakao friend connection has not been linked for this account.
  kakaoConnectionRequired,

  /// Kakao OAuth session exists but the friends scope consent is missing.
  /// (Screen-internal sub-state of the connection flow; the coarse resolver
  /// returns [kakaoConnectionRequired] and the connection screen drives this.)
  kakaoFriendsConsentRequired,

  /// Kakao identity is linked but the ONE-TIME server friend snapshot
  /// (`users/{uid}.kakaoFriendSnapshot.status == "completed"`) has not
  /// completed yet (kakao-friend-pairs contract §3/§8).
  kakaoFriendSnapshotRequired,

  /// Profile onboarding has remaining required steps.
  onboardingRequired,

  /// Everything except the welcome tutorial is complete.
  tutorialRequired,

  /// Fully set up; the user may enter `/main`.
  complete,
}

/// How the read of `users/{uid}` behind a resolution ended.
///
/// A failed read says nothing about the account, so it is never turned into
/// a setup state: [AccountSetupState.emailVerificationPending] used to be the
/// answer to "the document could not be read", which sent a fully set-up
/// user to the student-verification screen whenever the network blinked.
enum AccountSetupRead {
  /// No Firebase session, so nothing was read.
  notNeeded,

  /// The document was read; the state is what the document says.
  loaded,

  /// The read succeeded and the document does not exist. Only the email
  /// completion callable creates it, so the ladder still answers
  /// [AccountSetupState.emailVerificationPending] (fail closed), but callers
  /// can tell it apart from "the document says not verified".
  profileMissing,

  /// The server could not be reached (offline, timeout).
  networkFailure,

  /// The server refused the read.
  permissionDenied,

  /// Any other failure; a later attempt may succeed.
  retryableFailure;

  /// True when the document could not be read at all.
  bool get isFailure =>
      this == networkFailure ||
      this == permissionDenied ||
      this == retryableFailure;
}

/// What to tell the user when the account could not be read.
String accountSetupReadFailureMessage(AccountSetupRead read) {
  switch (read) {
    case AccountSetupRead.networkFailure:
      return '네트워크 연결을 확인한 뒤 다시 시도해 주세요.';
    case AccountSetupRead.permissionDenied:
      return '계정 정보를 확인할 수 없어요. 잠시 후 다시 시도해 주세요.';
    case AccountSetupRead.notNeeded:
    case AccountSetupRead.loaded:
    case AccountSetupRead.profileMissing:
    case AccountSetupRead.retryableFailure:
      return '계정 정보를 불러오지 못했어요. 잠시 후 다시 시도해 주세요.';
  }
}

/// The setup state could not be resolved because `users/{uid}` could not be
/// read. Callers show a retry state; they must not route on it.
class AccountSetupReadException implements Exception {
  const AccountSetupReadException(this.read);

  final AccountSetupRead read;

  String get userMessage => accountSetupReadFailureMessage(read);

  @override
  String toString() => 'AccountSetupReadException(${read.name})';
}

/// A setup state together with how the document it is based on was read.
class AccountSetupResolution {
  const AccountSetupResolution.resolved(
    AccountSetupState this.state, {
    required this.read,
    this.userDoc,
  });

  const AccountSetupResolution.unresolved(this.read)
    : state = null,
      userDoc = null;

  /// Null exactly when the read failed ([AccountSetupRead.isFailure]).
  final AccountSetupState? state;
  final AccountSetupRead read;

  /// The document the state was resolved from, when one was read.
  final Map<String, dynamic>? userDoc;

  bool get isResolved => state != null;

  /// The state, or [AccountSetupReadException] when the read failed.
  AccountSetupState requireState() {
    final resolved = state;
    if (resolved == null) throw AccountSetupReadException(read);
    return resolved;
  }
}

bool _isTruthy(Object? value) {
  return value == true || value == 'true' || (value is num && value != 0);
}

/// Reads a `version` string out of a consent map, tolerating a missing or
/// wrongly-typed field (both mean "no usable acceptance").
String? _consentVersion(Object? raw) {
  if (raw is! Map) return null;
  final version = raw['version']?.toString().trim() ?? '';
  return version.isEmpty ? null : version;
}

/// Pure resolver over server-truth fields of `users/{appUserId}`.
///
/// Gate order (kakao-friend-pairs contract §8 + terms-gate contract §7):
/// session → student email → TERMS ACCEPTANCE → adult verification →
/// Kakao friend connection → one-time friend snapshot → onboarding →
/// tutorial.
///
/// GRANDFATHER / MIGRATION GATE (spec §30): legacy documents without a
/// `kakaoFriendConnection` map and/or without a `kakaoFriendSnapshot` field
/// resolve to the connection/snapshot gate ONCE, regardless of the legacy
/// `recommendationPrivacyReady` flag — that flag is no longer consulted
/// anywhere in this resolver. The connection screen runs consent-check →
/// link (idempotent) → snapshot-once, and after `status == "completed"` the
/// gate never re-triggers (a completed snapshot is immutable; no re-fetch).
/// Migration never re-requests profile onboarding.
AccountSetupState resolveAccountSetupState({
  required bool hasFirebaseSession,
  required Map<String, dynamic>? userDoc,
  bool emailLinkPending = false,
  bool adultVerificationDisabled = false,
}) {
  if (!hasFirebaseSession) {
    // While an email action link is being consumed the app must stay on the
    // verification screen instead of restarting the login funnel.
    return emailLinkPending
        ? AccountSetupState.emailVerificationPending
        : AccountSetupState.unauthenticated;
  }

  // SANCTION GATE. Before every other rung, so a sanctioned account never
  // reaches a setup step or `/main`. The STORED status of the users document
  // decides; no time is compared with this device's clock (OWNER-Q-08 /
  // T02). A timed suspension that has really ended is restored by the
  // server: the sanction screen asks `refreshMyAccountState` and leaves only
  // on its answer.
  if (AccountSanctionNotice.fromUserDocument(userDoc) != null) {
    return AccountSetupState.accountSanctioned;
  }

  // Google Play reviewers authenticate through a dedicated custom-token
  // account that deliberately has no fake Yonsei email, PortOne identity, or
  // Kakao authorization. Both the server-owned account type and partition
  // markers must be present; a normal user cannot write these fields.
  final isPlayReviewProfile =
      userDoc != null &&
      userDoc['accountType'] == 'google_play_review' &&
      userDoc['dataPartition'] == 'play_review' &&
      userDoc['reviewAccess'] == true &&
      userDoc['reviewProfileReady'] == true;
  if (isPlayReviewProfile) return AccountSetupState.complete;

  // A canonical session without a readable user document is treated as an
  // incomplete primary auth: the email completion callable is the only place
  // that creates the shell, so fail closed toward re-verification.
  if (userDoc == null || userDoc['isStudentVerified'] != true) {
    return AccountSetupState.emailVerificationPending;
  }

  // TERMS GATE (terms-gate contract §7). The server-owned `termsAcceptance`
  // record is the ONLY authority. `legalConsents` is a client-writable UX
  // receipt — three firestore.rules allowlists let the owner rewrite it at
  // will — so it can never satisfy a security gate, not even for legacy
  // accounts. An account without the server record re-consents once; that
  // writes `termsAcceptance` and touches nothing else, so the profile, Kakao
  // identity, friend snapshot, and onboarding all survive untouched.
  final acceptedVersion = _consentVersion(userDoc['termsAcceptance']);
  if (acceptedVersion != LegalTexts.version) {
    return AccountSetupState.termsAcceptanceRequired;
  }

  final adultVerified =
      userDoc['adultVerified'] == true && userDoc['realNameVerified'] == true;
  if (!adultVerificationDisabled && !adultVerified) {
    return AccountSetupState.adultVerificationRequired;
  }

  final rawConnection = userDoc['kakaoFriendConnection'];
  final connected = rawConnection is Map && rawConnection['connected'] == true;
  if (!connected) {
    // Covers both new accounts and legacy docs without the field (migration
    // gate) — fail closed toward /kakao-friend-connect.
    return AccountSetupState.kakaoConnectionRequired;
  }

  final rawSnapshot = userDoc['kakaoFriendSnapshot'];
  final snapshotCompleted =
      rawSnapshot is Map && rawSnapshot['status'] == 'completed';
  if (!snapshotCompleted) {
    // Missing field == not_started (legacy migration) and in_progress/failed
    // both stay gated until the server records the one-time completion.
    return AccountSetupState.kakaoFriendSnapshotRequired;
  }

  // `hasSeenTutorial` is also a durable proof that onboarding was crossed:
  // the tutorial is only reachable after onboarding. This repairs accounts
  // created by older clients that entered the main screen but failed to save
  // `initialSetupComplete` (commonly while avatar generation was unfinished).
  // Without this compatibility rule those users are sent back to the photo
  // step on every cold start even though they already finished the journey.
  final hasSeenTutorial = userDoc['hasSeenTutorial'] == true;
  final initialSetupComplete =
      _isTruthy(userDoc['initialSetupComplete']) || hasSeenTutorial;
  if (!initialSetupComplete && resolveOnboardingNextRoute(userDoc) != null) {
    return AccountSetupState.onboardingRequired;
  }

  if (!hasSeenTutorial) {
    return AccountSetupState.tutorialRequired;
  }

  return AccountSetupState.complete;
}
