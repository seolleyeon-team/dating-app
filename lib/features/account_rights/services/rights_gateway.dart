import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter/foundation.dart' show defaultTargetPlatform;
import 'package:uuid/uuid.dart';

import '../../../services/firebase_runtime.dart';
import '../../account_sanction/models/account_sanction.dart';
import '../models/consent_state.dart';

/// Why a rights request was not carried out. The user only ever sees the
/// fixed copy of each value; the server's message is never shown or logged.
enum RightsFailure {
  /// The ticket is unknown, expired, already used or of another purpose, or
  /// none is in hand (`rights_ticket_invalid`): the mailbox must be
  /// re-confirmed to get a new one.
  ticketInvalid,

  /// The session is gone (signed-in requests).
  sessionExpired,

  /// The request itself was refused (`consent_changes_invalid`,
  /// `privacy_inquiry_invalid`, `client_request_id_invalid`).
  invalidInput,

  /// A required consent can only be withdrawn by leaving the service.
  requiredConsentNeedsWithdrawal,

  /// The item cannot be agreed to (it is not offered).
  consentNotOffered,

  /// No accepted terms on record: the terms flow comes first.
  termsAcceptanceRequired,

  /// Too many new agreements today (withdrawals are never limited).
  consentRateLimited,

  /// The consent history is full: support has to help.
  consentHistoryFull,

  /// Too many inquiries today.
  inquiryRateLimited,

  /// The account no longer exists.
  accountNotFound,

  /// The server could not be reached, or failed. A later attempt may work.
  retryLater,
}

class RightsException implements Exception {
  const RightsException(this.failure);

  final RightsFailure failure;

  String get userMessage => switch (failure) {
    RightsFailure.ticketInvalid =>
      '확인 가능한 시간이 지났거나 이미 사용한 요청이에요. 학교 이메일 인증을 다시 진행해 주세요.',
    RightsFailure.sessionExpired => '로그인 상태가 만료되었어요. 다시 로그인한 뒤 시도해 주세요.',
    RightsFailure.invalidInput => '입력한 내용을 확인한 뒤 다시 시도해 주세요.',
    RightsFailure.requiredConsentNeedsWithdrawal =>
      '필수 동의는 계정을 탈퇴해야 철회할 수 있어요.',
    RightsFailure.consentNotOffered => '지금은 새로 동의할 수 없는 항목이에요.',
    RightsFailure.termsAcceptanceRequired => '약관 동의를 먼저 완료한 뒤 다시 시도해 주세요.',
    RightsFailure.consentRateLimited =>
      '오늘은 더 이상 새로 동의할 수 없어요. 철회는 언제든 할 수 있어요.',
    RightsFailure.consentHistoryFull => '동의 변경 내역이 가득 찼어요. 고객지원으로 문의해 주세요.',
    RightsFailure.inquiryRateLimited => '오늘 보낼 수 있는 문의 수를 넘었어요. 내일 다시 시도해 주세요.',
    RightsFailure.accountNotFound => '계정을 찾을 수 없어요.',
    RightsFailure.retryLater => '요청을 처리하지 못했어요. 잠시 후 다시 시도해 주세요.',
  };

  // Deliberately without the server error: it is not for logs either.
  @override
  String toString() => 'RightsException(${failure.name})';
}

/// `details.detail` (stable) + callable code → what the screen tells the
/// user. Never matched on the server's Korean message.
RightsFailure rightsFailureFor(String code, Object? details) {
  final detail = details is Map ? details['detail'] : null;
  switch (detail) {
    case 'rights_ticket_invalid':
      return RightsFailure.ticketInvalid;
    case 'consent_changes_invalid':
    case 'privacy_inquiry_invalid':
    case 'client_request_id_invalid':
    case 'withdrawal_confirmation_required':
    case 'rights_action_invalid':
      return RightsFailure.invalidInput;
    case 'required_consent_needs_account_withdrawal':
      return RightsFailure.requiredConsentNeedsWithdrawal;
    case 'consent_not_offered':
      return RightsFailure.consentNotOffered;
    case 'terms_acceptance_required':
      return RightsFailure.termsAcceptanceRequired;
    case 'consent_rate_limited':
      return RightsFailure.consentRateLimited;
    case 'consent_history_full':
      return RightsFailure.consentHistoryFull;
    case 'support_rate_limited':
      return RightsFailure.inquiryRateLimited;
    case 'account_not_found':
      return RightsFailure.accountNotFound;
  }
  if (code == 'unauthenticated') return RightsFailure.sessionExpired;
  return RightsFailure.retryLater;
}

/// One id per composed request, re-sent unchanged on every retry of it.
/// A UUID: matches `^[A-Za-z0-9][A-Za-z0-9_-]{15,63}$`.
String newRightsClientRequestId() => const Uuid().v4();

/// The consent state and the privacy / rights inquiry of the caller's own
/// account. Two implementations, one contract: a signed-in session, or the
/// purpose-bound tickets of a sanctioned account without a session.
abstract class RightsGateway {
  /// True for the ticket implementation: every operation spends a ticket and
  /// can be done once per mailbox confirmation.
  bool get usesTickets;

  /// The operation can be attempted now (a ticket for it is in hand).
  bool get canReadConsents;
  bool get canChangeConsents;
  bool get canSendPrivacyInquiry;

  Future<ConsentState> readConsentState();

  /// `changes`: consent id → agreed. Only optional, changeable items.
  Future<ConsentChangeResult> changeOptionalConsents(Map<String, bool> changes);

  /// [clientRequestId] is the id of the composed inquiry: the same id
  /// answers the same receipt.
  Future<PrivacyInquiryReceipt> submitPrivacyInquiry({
    required String clientRequestId,
    required PrivacyInquiryCategory category,
    required String content,
  });
}

typedef RightsCallable =
    Future<Object?> Function(String name, Map<String, dynamic> payload);

RightsCallable _firebaseRightsCallable(FirebaseFunctions? functions) {
  return (name, payload) async {
    final resolved =
        functions ??
        FirebaseFunctions.instanceFor(region: firebaseFunctionsRegion);
    final result = await resolved.httpsCallable(name).call<Object?>(payload);
    return result.data;
  };
}

Future<Object?> _guarded(Future<Object?> Function() call) async {
  try {
    return await call();
  } on FirebaseFunctionsException catch (error) {
    throw RightsException(rightsFailureFor(error.code, error.details));
  } on RightsException {
    rethrow;
  } catch (_) {
    // Nothing about the failure is kept or logged.
    throw const RightsException(RightsFailure.retryLater);
  }
}

// The same coarse label the other support callables send.
String _platformName() => defaultTargetPlatform.name;

/// The signed-in account (works in every account state, also sanctioned).
class SessionRightsGateway implements RightsGateway {
  SessionRightsGateway({FirebaseFunctions? functions, RightsCallable? call})
    : _call = call ?? _firebaseRightsCallable(functions);

  final RightsCallable _call;

  @override
  bool get usesTickets => false;

  @override
  bool get canReadConsents => true;

  @override
  bool get canChangeConsents => true;

  @override
  bool get canSendPrivacyInquiry => true;

  @override
  Future<ConsentState> readConsentState() async {
    final data = await _guarded(
      () => _call('getMyConsentState', const <String, dynamic>{}),
    );
    final state = ConsentState.fromCallable(data);
    if (state == null) throw const RightsException(RightsFailure.retryLater);
    return state;
  }

  @override
  Future<ConsentChangeResult> changeOptionalConsents(
    Map<String, bool> changes,
  ) async {
    final data = await _guarded(
      () => _call('updateMyOptionalConsents', <String, dynamic>{
        'changes': Map<String, bool>.of(changes),
      }),
    );
    final result = ConsentChangeResult.fromCallable(data);
    if (result == null) throw const RightsException(RightsFailure.retryLater);
    return result;
  }

  @override
  Future<PrivacyInquiryReceipt> submitPrivacyInquiry({
    required String clientRequestId,
    required PrivacyInquiryCategory category,
    required String content,
  }) async {
    final data = await _guarded(
      () => _call('submitPrivacyRightsInquiry', <String, dynamic>{
        'clientRequestId': clientRequestId,
        'category': category.wireValue,
        'content': content,
        'platform': _platformName(),
      }),
    );
    final receipt = PrivacyInquiryReceipt.fromCallable(data);
    if (receipt == null) throw const RightsException(RightsFailure.retryLater);
    return receipt;
  }
}

/// What `rightsTicketAction` `appeal_result` answers: the caller's own
/// newest appeal (state and times only), or none.
class TicketAppealResult {
  const TicketAppealResult({this.appeal});

  final SafetyAppealStatus? appeal;
}

/// A sanctioned account WITHOUT a session (RIGHTS-C5): every request is
/// `rightsTicketAction` with the one ticket of its purpose.
///
/// The tickets live in [tickets] (memory only). A ticket is discarded as
/// soon as the server answered its request or refused the ticket; a request
/// refused for its INPUT, or not answered at all, keeps the ticket.
///
/// The device never decides that a ticket is spent: while a ticket is in
/// hand every request goes to the server, which binds the ticket to the
/// request id it saw first. So that a lost answer can be asked for again,
/// a request whose answer is unknown keeps its id with the tickets (memory
/// only) and the same request is sent with that id again. Nothing here logs.
class TicketRightsGateway implements RightsGateway {
  TicketRightsGateway({
    required this.tickets,
    FirebaseFunctions? functions,
    RightsCallable? call,
  }) : _call = call ?? _firebaseRightsCallable(functions);

  static const String callableName = 'rightsTicketAction';

  /// The explicit confirmation the server requires for a withdrawal.
  static const String withdrawalConfirmation = 'DELETE_MY_ACCOUNT';

  final RightsTickets tickets;
  final RightsCallable _call;

  // The request whose answer is unknown is kept WITH the tickets
  // ([RightsTickets.unansweredInquiryId] and the two fields next to it), so
  // that another screen over the same tickets repeats the same request:
  //  - an inquiry that was sent but not answered (no answer, or a failure
  //    that is not a refusal of the input or of the ticket) keeps its id
  //    and what it said; the same inquiry is sent with that id again,
  //    whatever id the caller made for it meanwhile (a re-opened form);
  //  - a withdrawal is one request: until the server answered it or refused
  //    the ticket, every further attempt sends the first id, so the server
  //    finishes or repeats the SAME deletion.

  @override
  bool get usesTickets => true;

  @override
  bool get canReadConsents => tickets.has(RightsTicketPurpose.consentRead);

  @override
  bool get canChangeConsents => tickets.has(RightsTicketPurpose.consentChange);

  @override
  bool get canSendPrivacyInquiry =>
      tickets.has(RightsTicketPurpose.privacyInquiry);

  bool get canReadAppealResult => tickets.has(RightsTicketPurpose.appealResult);

  bool get canWithdrawAccount =>
      tickets.has(RightsTicketPurpose.accountWithdrawal);

  /// Runs one ticket action. The ticket is discarded when the server
  /// answered (it is spent) or refused the ticket itself.
  ///
  /// [isAnswer]: for a request that may be repeated (inquiry, withdrawal),
  /// whether the data is the expected answer. Anything else leaves the
  /// ticket in hand so that the same request can be sent again.
  Future<Object?> _run(
    RightsTicketPurpose purpose,
    String action,
    Map<String, dynamic> extra, {
    bool Function(Object? data)? isAnswer,
  }) async {
    final ticket = tickets.valueFor(purpose);
    if (ticket == null) {
      throw const RightsException(RightsFailure.ticketInvalid);
    }
    try {
      final data = await _guarded(
        () => _call(callableName, <String, dynamic>{
          'action': action,
          'ticket': ticket,
          ...extra,
        }),
      );
      if (isAnswer == null || isAnswer(data)) tickets.discard(purpose);
      return data;
    } on RightsException catch (failure) {
      // Refused for the ticket itself: it is over. Refused for the input, or
      // not answered at all: the ticket was not spent and stays.
      if (failure.failure == RightsFailure.ticketInvalid) {
        tickets.discard(purpose);
      }
      rethrow;
    }
  }

  @override
  Future<ConsentState> readConsentState() async {
    final data = await _run(
      RightsTicketPurpose.consentRead,
      'consent_state',
      const <String, dynamic>{},
    );
    final state = ConsentState.fromCallable(data);
    if (state == null) throw const RightsException(RightsFailure.retryLater);
    return state;
  }

  @override
  Future<ConsentChangeResult> changeOptionalConsents(
    Map<String, bool> changes,
  ) async {
    final data = await _run(
      RightsTicketPurpose.consentChange,
      'consent_change',
      <String, dynamic>{'changes': Map<String, bool>.of(changes)},
    );
    final result = ConsentChangeResult.fromCallable(data);
    if (result == null) throw const RightsException(RightsFailure.retryLater);
    return result;
  }

  @override
  Future<PrivacyInquiryReceipt> submitPrivacyInquiry({
    required String clientRequestId,
    required PrivacyInquiryCategory category,
    required String content,
  }) async {
    // The same inquiry as the unanswered one keeps that one's id.
    final composition = '${category.wireValue}\u0000$content';
    final requestId =
        tickets.unansweredInquiryId != null &&
            tickets.unansweredInquiryContent == composition
        ? tickets.unansweredInquiryId!
        : clientRequestId;
    final Object? data;
    try {
      data = await _run(
        RightsTicketPurpose.privacyInquiry,
        'privacy_inquiry',
        <String, dynamic>{
          'clientRequestId': requestId,
          'category': category.wireValue,
          'content': content,
          'platform': _platformName(),
        },
        isAnswer: (data) => PrivacyInquiryReceipt.fromCallable(data) != null,
      );
    } on RightsException catch (failure) {
      if (_requestWasNotTaken(failure.failure)) {
        tickets.unansweredInquiryId = null;
        tickets.unansweredInquiryContent = null;
      } else {
        tickets.unansweredInquiryId = requestId;
        tickets.unansweredInquiryContent = composition;
      }
      rethrow;
    }
    final receipt = PrivacyInquiryReceipt.fromCallable(data);
    if (receipt == null) {
      // Not a receipt: the answer is still unknown.
      tickets.unansweredInquiryId = requestId;
      tickets.unansweredInquiryContent = composition;
      throw const RightsException(RightsFailure.retryLater);
    }
    // A receipt: the ticket is spent (discarded by [_run]) and the row goes.
    tickets.unansweredInquiryId = null;
    tickets.unansweredInquiryContent = null;
    return receipt;
  }

  /// True when the server said that it did NOT take the request: it refused
  /// the input (the ticket is unspent, a corrected request gets a new id)
  /// or the ticket itself (nothing is left to repeat).
  static bool _requestWasNotTaken(RightsFailure failure) =>
      failure == RightsFailure.invalidInput ||
      failure == RightsFailure.ticketInvalid;

  /// The state of the caller's own newest appeal. Spends the ticket.
  Future<TicketAppealResult> readAppealResult() async {
    final data = await _run(
      RightsTicketPurpose.appealResult,
      'appeal_result',
      const <String, dynamic>{},
    );
    if (data is! Map) throw const RightsException(RightsFailure.retryLater);
    return TicketAppealResult(
      appeal: SafetyAppealStatus.fromCallable(data['appeal']),
    );
  }

  /// Deletes the account of the ticket. Cannot be undone; the caller shows
  /// the same confirmation as the in-app withdrawal BEFORE calling this.
  ///
  /// [clientRequestId] is used for the first attempt. While that attempt is
  /// unanswered every further call sends the SAME id (see
  /// [RightsTickets.unansweredWithdrawalId]): the server repeats the answer of a finished
  /// deletion and finishes an interrupted one. After the "deleted" answer
  /// every ticket is dropped.
  Future<void> withdrawAccount({required String clientRequestId}) async {
    final requestId = tickets.unansweredWithdrawalId ?? clientRequestId;
    tickets.unansweredWithdrawalId = requestId;
    bool deleted(Object? data) => data is Map && data['status'] == 'deleted';
    final Object? data;
    try {
      data = await _run(
        RightsTicketPurpose.accountWithdrawal,
        'account_withdrawal',
        <String, dynamic>{
          'clientRequestId': requestId,
          'confirm': withdrawalConfirmation,
        },
        isAnswer: deleted,
      );
    } on RightsException catch (failure) {
      if (_requestWasNotTaken(failure.failure)) {
        tickets.unansweredWithdrawalId = null;
      }
      rethrow;
    }
    if (!deleted(data)) {
      throw const RightsException(RightsFailure.retryLater);
    }
    tickets.unansweredWithdrawalId = null;
    tickets.discardAll();
  }
}

/// `claimRightsTickets` (RIGHTS-C5, case 2): the Auth user of a banned /
/// indefinitely suspended account is disabled, so `signInWithEmailLink`
/// fails with `user-disabled` and the sign-in completion is never reached.
/// The server token of the SAME mail link claims the notice and the tickets
/// instead. The token goes to the callable and nowhere else.
abstract class RightsTicketClaimGateway {
  /// Null when the claim is not available (any failure): the user is asked
  /// to request a new link.
  Future<SanctionSignInRefusal?> claim({required String mailLinkToken});
}

class FirebaseRightsTicketClaimGateway implements RightsTicketClaimGateway {
  FirebaseRightsTicketClaimGateway({
    FirebaseFunctions? functions,
    RightsCallable? call,
  }) : _call = call ?? _firebaseRightsCallable(functions);

  static const String callableName = 'claimRightsTickets';

  final RightsCallable _call;

  @override
  Future<SanctionSignInRefusal?> claim({required String mailLinkToken}) async {
    try {
      final data = await _call(callableName, <String, dynamic>{
        'token': mailLinkToken,
      });
      return SanctionSignInRefusal.fromClaim(data);
    } catch (_) {
      // `rights_claim_unavailable` and every other failure read the same.
      // Nothing is logged: the request carried the mail-link token.
      return null;
    }
  }
}
