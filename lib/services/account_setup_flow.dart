import 'dart:async';

import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/foundation.dart' show debugPrint;

import '../models/account_setup_state.dart';
import '../router/route_names.dart';
import '../shared/utils/privacy_log_utils.dart';
import 'adult_verification_service.dart';
import 'auth_service.dart';
import 'onboarding_route_resolver.dart';
import 'storage_service.dart';

/// Classifies a failed read of `users/{uid}`.
AccountSetupRead classifyAccountSetupReadError(Object error) {
  if (error is FirebaseException) {
    switch (error.code) {
      case 'permission-denied':
      case 'unauthenticated':
        return AccountSetupRead.permissionDenied;
      case 'unavailable':
      case 'deadline-exceeded':
      case 'network-request-failed':
        return AccountSetupRead.networkFailure;
    }
    return AccountSetupRead.retryableFailure;
  }
  if (error is TimeoutException) return AccountSetupRead.networkFailure;
  return AccountSetupRead.retryableFailure;
}

/// Post-auth setup orchestration for the Yonsei-email-primary flow.
///
/// Reads server truth (`users/{uid}` where uid == appUserId) and resolves the
/// next gate through the pure [resolveAccountSetupState] ladder. All screens
/// (splash, email login, kakao friend connect) route through this so no deep
/// link can reach `/main` before the ladder returns [AccountSetupState.complete].
class AccountSetupFlow {
  AccountSetupFlow({
    AuthService? authService,
    AdultVerificationService? adultVerificationService,
    StorageService? storageService,
    FirebaseAuth? firebaseAuth,
  }) : _authService = authService ?? AuthService(),
       _adultVerificationService =
           adultVerificationService ?? AdultVerificationService(),
       _storageService = storageService ?? StorageService(),
       _firebaseAuth = firebaseAuth ?? FirebaseAuth.instance;

  final AuthService _authService;
  final AdultVerificationService _adultVerificationService;
  final StorageService _storageService;
  final FirebaseAuth _firebaseAuth;

  String? get currentAppUserId => _firebaseAuth.currentUser?.uid;

  /// Resolves the current setup gate from the canonical session + server doc
  /// and reports how the document was read. Never throws.
  ///
  /// A failed read is returned as an unresolved result. It is NOT resolved as
  /// "no document" (RES-16): that answered `emailVerificationPending` and
  /// sent a fully set-up user to the student-verification screen, or dropped
  /// a notification deep link, on any transient read failure.
  Future<AccountSetupResolution> resolve({
    bool emailLinkPending = false,
  }) async {
    final uid = _firebaseAuth.currentUser?.uid;
    if (uid == null || uid.isEmpty) {
      return AccountSetupResolution.resolved(
        resolveAccountSetupState(
          hasFirebaseSession: false,
          userDoc: null,
          emailLinkPending: emailLinkPending,
          adultVerificationDisabled:
              AdultVerificationService.isTemporarilyDisabled,
        ),
        read: AccountSetupRead.notNeeded,
      );
    }

    final Map<String, dynamic>? userDoc;
    try {
      userDoc = await _authService.getUserProfile(uid);
    } catch (e) {
      debugPrint(
        '[SetupFlow] users read failed: ${PrivacyLogUtils.errorSummary(e)}',
      );
      return AccountSetupResolution.unresolved(
        classifyAccountSetupReadError(e),
      );
    }
    return AccountSetupResolution.resolved(
      resolveAccountSetupState(
        hasFirebaseSession: true,
        userDoc: userDoc,
        emailLinkPending: emailLinkPending,
        adultVerificationDisabled:
            AdultVerificationService.isTemporarilyDisabled,
      ),
      read: userDoc == null
          ? AccountSetupRead.profileMissing
          : AccountSetupRead.loaded,
      userDoc: userDoc,
    );
  }

  /// The current setup gate. Throws [AccountSetupReadException] when the
  /// users document could not be read.
  Future<AccountSetupState> resolveCurrentState({
    bool emailLinkPending = false,
  }) async {
    final resolution = await resolve(emailLinkPending: emailLinkPending);
    return resolution.requireState();
  }

  /// Maps a resolved state to the route the app should show next.
  ///
  /// `onboardingRequired` resolves the concrete next onboarding step from the
  /// server profile (via the untouched onboarding resolver). Pass the
  /// [userDoc] the state was resolved from to use it instead of reading the
  /// document again; a failed read throws [AccountSetupReadException].
  Future<String> routeForState(
    AccountSetupState state, {
    Map<String, dynamic>? userDoc,
  }) async {
    switch (state) {
      case AccountSetupState.unauthenticated:
        return RouteNames.terms;
      case AccountSetupState.accountSanctioned:
        return RouteNames.accountSanction;
      case AccountSetupState.emailVerificationPending:
        return RouteNames.studentVerification;
      case AccountSetupState.termsAcceptanceRequired:
        // Terms-gate contract §7: the same screen serves pre-auth consent and
        // authenticated re-consent; it decides which mode it is in.
        return RouteNames.terms;
      case AccountSetupState.adultVerificationRequired:
        return RouteNames.adultVerification;
      case AccountSetupState.kakaoConnectionRequired:
      case AccountSetupState.kakaoFriendsConsentRequired:
      case AccountSetupState.kakaoFriendSnapshotRequired:
        return RouteNames.kakaoFriendConnect;
      case AccountSetupState.onboardingRequired:
        if (userDoc != null) {
          return resolveOnboardingNextRoute(userDoc) ??
              RouteNames.onboardingBasicInfo;
        }
        final uid = currentAppUserId;
        if (uid == null) return RouteNames.onboardingBasicInfo;
        final String? nextRoute;
        try {
          nextRoute = await _authService.getOnboardingNextRoute(uid);
        } catch (e) {
          debugPrint(
            '[SetupFlow] onboarding read failed: '
            '${PrivacyLogUtils.errorSummary(e)}',
          );
          throw AccountSetupReadException(classifyAccountSetupReadError(e));
        }
        return nextRoute ?? RouteNames.onboardingBasicInfo;
      case AccountSetupState.tutorialRequired:
        return RouteNames.welcomeTutorial;
      case AccountSetupState.complete:
        return RouteNames.main;
    }
  }

  /// Convenience: resolve + map in one step.
  ///
  /// Throws [AccountSetupReadException] when the users document could not be
  /// read: the caller shows a retry state and does not navigate.
  Future<String> resolveNextRoute({bool emailLinkPending = false}) async {
    final resolution = await resolve(emailLinkPending: emailLinkPending);
    return routeForState(
      resolution.requireState(),
      userDoc: resolution.userDoc,
    );
  }

  /// Confirms the locally pending PortOne identity-verification session after
  /// the canonical email session is established (moved here from the deleted
  /// Kakao login screen's `_verifyAdultIdentityAfterKakaoLogin`).
  ///
  /// Unlike the legacy Kakao flow this does NOT sign the user out on failure:
  /// the canonical session is required to retry the server confirmation, and
  /// the setup ladder keeps the account gated at `/adult-verification` until
  /// the server confirms `adultVerified`.
  Future<bool> confirmPendingAdultVerificationIfNeeded() async {
    if (AdultVerificationService.isTemporarilyDisabled) return true;

    final uid = currentAppUserId;
    if (uid == null || uid.isEmpty) return false;

    try {
      if (await _authService.isAdultVerified(uid)) {
        return true;
      }
    } catch (e) {
      debugPrint(
        '[SetupFlow] adult verified read failed: '
        '${PrivacyLogUtils.errorSummary(e)}',
      );
    }

    final pending = await _adultVerificationService.getPendingSession();
    if (!pending.canProceedToKakao) {
      // No usable local PortOne result. The ladder routes the user to the
      // adult verification gate with the session kept.
      return false;
    }

    final result = await _adultVerificationService
        .verifyPendingSessionAfterLogin();
    return result.isVerified;
  }

  /// Flushes the terms-screen consents recorded before login onto the
  /// server-confirmed account (was post-Kakao-login; now post-email-auth).
  Future<void> flushPendingLegalConsents() async {
    final uid = currentAppUserId;
    if (uid == null || uid.isEmpty) return;
    try {
      await _authService.syncPendingLegalConsents(uid);
    } catch (e) {
      debugPrint(
        '[SetupFlow] legal consent flush failed: '
        '${PrivacyLogUtils.errorSummary(e)}',
      );
    }
  }

  /// Rejoin-restriction guard for an attached session. When restricted the
  /// session and local identity are cleared and a notice is queued.
  /// Returns true when the account is restricted (caller must stop).
  Future<bool> handleRejoinRestriction() async {
    final uid = currentAppUserId;
    if (uid == null || uid.isEmpty) return false;

    final restricted = await _authService.isRejoinRestricted(uid);
    if (!restricted) return false;

    await _storageService.savePendingRejoinRestrictionNotice();
    await _authService.signOutAll();
    await _storageService.clearUserId();
    await _storageService.clearAppUserId();
    await _storageService.clearStudentVerification(uid);
    return true;
  }
}
