import 'package:cloud_functions/cloud_functions.dart';

import '../../../services/firebase_runtime.dart';
import '../models/account_sanction.dart';

/// Why an appeal was not received. The user only ever sees fixed copy for
/// each value; the server's message is never shown.
enum SafetyAppealFailure {
  /// The text is outside the 10..1000 bounds after the server normalised it.
  invalidText,

  /// The session is gone (signed-in appeal only).
  sessionExpired,

  /// Nothing to appeal on this account, or the mailbox is not verified.
  notAvailable,

  /// Too many requests.
  rateLimited,

  /// The server could not be reached, or failed. A later attempt may work.
  retryLater,
}

class SafetyAppealException implements Exception {
  const SafetyAppealException(this.failure);

  final SafetyAppealFailure failure;

  String get userMessage => switch (failure) {
    SafetyAppealFailure.invalidText => '이의 신청 내용은 10자 이상 1000자 이하로 입력해 주세요.',
    SafetyAppealFailure.sessionExpired => '로그인 상태가 만료되었어요. 다시 로그인한 뒤 시도해 주세요.',
    SafetyAppealFailure.notAvailable => '지금은 이의 신청을 접수할 수 없어요.',
    SafetyAppealFailure.rateLimited => '요청이 너무 많아요. 잠시 후 다시 시도해 주세요.',
    SafetyAppealFailure.retryLater => '이의 신청을 보내지 못했어요. 잠시 후 다시 시도해 주세요.',
  };

  // Deliberately without the server error: it is not for logs either.
  @override
  String toString() => 'SafetyAppealException(${failure.name})';
}

/// Sends an appeal of a sanction. Screens depend on this seam; tests inject a
/// fake instead of reaching Firebase.
abstract class SafetyAppealGateway {
  /// Appeal of the signed-in account's own sanction (`submitSafetyAppeal`).
  Future<void> submitForSignedInAccount({required String text});

  /// Appeal of a refused sign-in / registration
  /// (`submitSafetyAppealWithTicket`). The server answers the same for every
  /// ticket, so success only means "sent".
  Future<void> submitWithTicket({
    required SafetyAppealTicket ticket,
    required String text,
  });
}

class FirebaseSafetyAppealGateway implements SafetyAppealGateway {
  FirebaseSafetyAppealGateway({FirebaseFunctions? functions})
    : _functions =
          functions ??
          FirebaseFunctions.instanceFor(region: firebaseFunctionsRegion);

  final FirebaseFunctions _functions;

  @override
  Future<void> submitForSignedInAccount({required String text}) {
    return _call('submitSafetyAppeal', <String, dynamic>{'text': text});
  }

  @override
  Future<void> submitWithTicket({
    required SafetyAppealTicket ticket,
    required String text,
  }) {
    // The ticket goes to the callable and nowhere else: it is not stored,
    // logged or attached to any error raised from here.
    return _call('submitSafetyAppealWithTicket', <String, dynamic>{
      'ticket': ticket.value,
      'text': text,
    });
  }

  Future<void> _call(String name, Map<String, dynamic> payload) async {
    final Object? data;
    try {
      data = (await _functions.httpsCallable(name).call<Object?>(payload)).data;
    } on FirebaseFunctionsException catch (error) {
      throw SafetyAppealException(safetyAppealFailureForCode(error.code));
    } catch (_) {
      throw const SafetyAppealException(SafetyAppealFailure.retryLater);
    }
    if (data is! Map || data['accepted'] != true) {
      throw const SafetyAppealException(SafetyAppealFailure.retryLater);
    }
  }
}

/// Callable error code → what the form tells the user.
SafetyAppealFailure safetyAppealFailureForCode(String code) {
  switch (code) {
    case 'invalid-argument':
      return SafetyAppealFailure.invalidText;
    case 'unauthenticated':
      return SafetyAppealFailure.sessionExpired;
    case 'failed-precondition':
      return SafetyAppealFailure.notAvailable;
    case 'resource-exhausted':
      return SafetyAppealFailure.rateLimited;
    default:
      return SafetyAppealFailure.retryLater;
  }
}
