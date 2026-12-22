import 'dart:convert';

import 'package:cloud_functions/cloud_functions.dart';
import 'package:crypto/crypto.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/foundation.dart';

import '../../../services/auth_service.dart';
import '../../../services/firebase_runtime.dart';
import '../../../services/storage_service.dart';
import 'heart_products.dart';

class HeartGrantResult {
  final bool granted;
  final bool alreadyGranted;

  /// Always the REAL balance. A test purchase does not change it.
  final int heartBalance;

  /// MONEY-C1: the server decided, from the store's own answer, that this
  /// was a test purchase of a designated account and credited the TEST
  /// wallet. The client never decides or says this.
  final bool isTestPurchase;

  /// The test balance, only when the server returned it for a test purchase.
  /// Never added to [heartBalance].
  final int? testHeartBalance;

  const HeartGrantResult({
    required this.granted,
    required this.alreadyGranted,
    required this.heartBalance,
    this.isTestPurchase = false,
    this.testHeartBalance,
  });

  /// Null when the answer does not carry the real balance.
  static HeartGrantResult? fromCallable(Object? raw) {
    if (raw is! Map) return null;
    final balance = raw['heartBalance'];
    if (balance is! num) return null;
    final isTest = raw['heartWallet'] == 'test' || raw['testPurchase'] == true;
    final testBalance = raw['testHeartBalance'];
    return HeartGrantResult(
      granted: raw['granted'] == true,
      alreadyGranted: raw['alreadyGranted'] == true,
      heartBalance: balance.toInt(),
      isTestPurchase: isTest,
      testHeartBalance: isTest && testBalance is num
          ? testBalance.toInt()
          : null,
    );
  }
}

/// The stable refusals of `grantPurchasedHearts` (MONEY-C1,
/// `failed-precondition` + `details.code`). Every other error keeps the
/// store transaction unfinished so the store delivers it again.
enum HeartGrantRefusal {
  /// `IAP_TEST_PURCHASE_NOT_ALLOWED`: nothing was granted and nothing will
  /// be on a retry. Finish the transaction, do not retry.
  testPurchaseNotAllowed,

  /// `IAP_PURCHASE_VERIFICATION_PENDING`: the store has not confirmed the
  /// payment (or its environment) yet. Do NOT finish the transaction; the
  /// same purchase is delivered again later and granted exactly once.
  verificationPending,

  /// `IAP_PURCHASE_VOIDED`: refunded / cancelled by the store. Finish the
  /// transaction, do not retry.
  voided;

  /// Whether the store transaction is finished after this refusal.
  bool get finishesTransaction => this != verificationPending;

  String get userMessage => switch (this) {
    HeartGrantRefusal.testPurchaseNotAllowed =>
      '테스트(샌드박스) 결제는 이 계정에서 사용할 수 없어요. 하트는 지급되지 않았어요.',
    HeartGrantRefusal.verificationPending =>
      '결제가 아직 스토어에서 확인되지 않았어요. 확인이 끝나면 하트가 지급되니 잠시 후 다시 확인해 주세요.',
    HeartGrantRefusal.voided => '스토어에서 환불되었거나 취소된 결제예요. 하트는 지급되지 않아요.',
  };
}

/// The stable refusal [error] carries, or null. `details.code` only.
HeartGrantRefusal? heartGrantRefusalOf(Object error) {
  if (error is! FirebaseFunctionsException) return null;
  final details = error.details;
  if (details is! Map) return null;
  return switch (details['code']?.toString()) {
    'IAP_TEST_PURCHASE_NOT_ALLOWED' => HeartGrantRefusal.testPurchaseNotAllowed,
    'IAP_PURCHASE_VERIFICATION_PENDING' =>
      HeartGrantRefusal.verificationPending,
    'IAP_PURCHASE_VOIDED' => HeartGrantRefusal.voided,
    _ => null,
  };
}

/// 서버의 신뢰 경로로 StoreKit transaction을 전송합니다.
/// heartAmount·가격·성공 여부는 절대로 클라이언트에서 전송하지 않습니다.
class HeartPurchaseGateway {
  HeartPurchaseGateway({
    FirebaseFunctions? functions,
    FirebaseAuth? firebaseAuth,
    AuthService? authService,
    StorageService? storageService,
  }) : _functions =
           functions ??
           FirebaseFunctions.instanceFor(region: firebaseFunctionsRegion),
       _firebaseAuth = firebaseAuth ?? FirebaseAuth.instance,
       _authService = authService ?? AuthService(),
       _storageService = storageService ?? StorageService();

  final FirebaseFunctions _functions;
  final FirebaseAuth _firebaseAuth;
  final AuthService _authService;
  final StorageService _storageService;

  /// Prepares the authenticated app account before opening Google Play's
  /// purchase sheet and returns a non-reversible account identifier.
  Future<String> prepareGooglePlayAccountId() async {
    final cachedAppUserId = await _storageService.getKakaoUserId();
    final authenticatedAppUserId = _firebaseAuth.currentUser?.uid.trim();
    if (authenticatedAppUserId == null || authenticatedAppUserId.isEmpty) {
      throw StateError('Google Play 결제를 저장할 로그인 세션을 찾지 못했어요.');
    }
    if (cachedAppUserId == null ||
        cachedAppUserId.isEmpty ||
        cachedAppUserId != authenticatedAppUserId) {
      // The Play purchase sheet permanently echoes this identifier. Never bind
      // a real payment to a stale SharedPreferences account.
      throw StateError('로그인 계정 정보가 일치하지 않아요. 다시 로그인해주세요.');
    }
    return googlePlayAccountIdForUserId(authenticatedAppUserId);
  }

  /// Prepares the authenticated app account before opening Apple's purchase
  /// sheet. StoreKit echoes this UUID back as appAccountToken in the signed
  /// transaction, so the backend can bind the purchase to this account.
  Future<String> prepareAppleAppAccountToken() async {
    final kakaoUserId = await _prepareAuthenticatedUserId();
    return appleAppAccountTokenForUserId(kakaoUserId);
  }

  Future<HeartGrantResult> grantPurchasedHearts({
    required String productId,
    required HeartPurchasePlatform platform,
    required String transactionId,
    required String verificationData,
    required String verificationSource,
    required String? purchaseDate,
  }) async {
    _debugLog(
      '[${platform.name.toUpperCase()}] preparing authenticated heart grant '
      'product=$productId',
    );
    await _prepareAuthenticatedUserId();
    _debugLog(
      '[${platform.name.toUpperCase()}] authenticated; requesting server grant',
    );
    final dynamic response;
    try {
      response = await _functions
          .httpsCallable('grantPurchasedHearts')
          .call(<String, dynamic>{
            'productId': productId,
            'platform': platform.name,
            'transactionId': transactionId,
            'verificationData': verificationData,
            'verificationSource': verificationSource,
            if (purchaseDate != null) 'purchaseDate': purchaseDate,
          });
    } on FirebaseFunctionsException catch (error) {
      _debugLog(
        '[${platform.name.toUpperCase()}] server grant failed '
        'code=${error.code} message=${error.message ?? ''}',
      );
      rethrow;
    }

    final raw = response.data;
    if (raw is! Map) {
      throw StateError('하트 지급 서버의 응답 형식이 올바르지 않아요.');
    }
    final result = HeartGrantResult.fromCallable(raw);
    if (result == null) {
      throw StateError('하트 잔액을 확인하지 못했어요.');
    }
    _debugLog(
      '[${platform.name.toUpperCase()}] server grant confirmed '
      'granted=${result.granted} alreadyGranted=${result.alreadyGranted} '
      'balance=${result.heartBalance} test=${result.isTestPurchase}',
    );
    return result;
  }

  Future<String> _prepareAuthenticatedUserId() async {
    final kakaoUserId = await _storageService.getKakaoUserId();
    if (kakaoUserId == null || kakaoUserId.isEmpty) {
      throw StateError('로그인 정보를 찾을 수 없어요. 다시 로그인해주세요.');
    }

    // Callable은 request.auth를 기준으로 사용자 문서를 결정한다. SharedPreferences
    // user id를 서버에 보내거나 권한 판단에 사용하지 않는다.
    final isSessionReady = await _authService.ensureCanonicalAppSession();
    if (!isSessionReady) {
      throw StateError('구매 정보를 저장할 로그인 세션을 준비하지 못했어요.');
    }
    return kakaoUserId;
  }

  void _debugLog(String message) {
    if (kDebugMode) debugPrint('[IAP] $message');
  }
}

/// Must stay compatible with the Functions-side `sha256Hex(user.userId)`.
String googlePlayAccountIdForUserId(String userId) =>
    sha256.convert(utf8.encode(userId)).toString();

/// Must stay byte-for-byte compatible with the Firebase Functions helper.
/// StoreKit requires applicationUserName/appAccountToken to be a UUID.
String appleAppAccountTokenForUserId(String userId) {
  final digest = sha256.convert(
    utf8.encode('seolleyeon:apple-app-account:v1:$userId'),
  );
  final bytes = List<int>.from(digest.bytes.take(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  final hex = bytes
      .map((byte) => byte.toRadixString(16).padLeft(2, '0'))
      .join();
  return '${hex.substring(0, 8)}-'
      '${hex.substring(8, 12)}-'
      '${hex.substring(12, 16)}-'
      '${hex.substring(16, 20)}-'
      '${hex.substring(20, 32)}';
}
