import 'package:cloud_functions/cloud_functions.dart'
    show FirebaseFunctionsException;
import 'package:seolleyeon/features/account_sanction/models/account_sanction.dart';

// Shared fixtures of the rights tests. The ticket values are made up; they
// only have the server's shape (base64url, 43 characters).

const String appealTicketValue = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE';
const String appealResultTicket = 'AppealResult0123456789-_abcdefghijklmnopqrs';
const String privacyInquiryTicket =
    'PrivacyInquiry0123456789-_abcdefghijklmnopq';
const String consentReadTicket = 'ConsentRead0123456789-_abcdefghijklmnopqrst';
const String consentChangeTicket =
    'ConsentChange0123456789-_abcdefghijklmnopqr';
const String withdrawalTicket = 'Withdrawal0123456789-_abcdefghijklmnopqrstu';

const List<String> allTicketValues = <String>[
  appealTicketValue,
  appealResultTicket,
  privacyInquiryTicket,
  consentReadTicket,
  consentChangeTicket,
  withdrawalTicket,
];

/// `details` of a refused sign-in completion (RIGHTS-C5, case 1), or — without
/// `detail` — the answer of `claimRightsTickets` (case 2).
Map<String, Object?> refusalDetails({
  bool withDetail = true,
  bool accountExists = true,
  String kind = 'suspension',
  int? endsAtMs,
}) {
  return <String, Object?>{
    if (withDetail) 'detail': 'rejoin_restricted',
    'sanction': <String, Object?>{
      'kind': kind,
      'categoryCode': 'harassment',
      'endsAtMs': endsAtMs,
    },
    'appeal': <String, Object?>{
      'ticket': appealTicketValue,
      // A server time. The client never compares it with its own clock.
      'expiresAtMs': 1797000000000,
    },
    'rights': <String, Object?>{
      'expiresAtMs': 1797000000000,
      'tickets': <String, Object?>{
        'appeal_result': appealResultTicket,
        'privacy_inquiry': privacyInquiryTicket,
        if (accountExists) 'consent_read': consentReadTicket,
        if (accountExists) 'consent_change': consentChangeTicket,
        if (accountExists) 'account_withdrawal': withdrawalTicket,
      },
    },
  };
}

SanctionSignInRefusal refusalWithRights({bool accountExists = true}) {
  return SanctionSignInRefusal.fromDetails(
    refusalDetails(accountExists: accountExists),
  )!;
}

FirebaseFunctionsException rightsError(String code, [String? detail]) {
  return FirebaseFunctionsException(
    code: code,
    message: 'server text that is never shown',
    details: detail == null ? null : <String, Object?>{'detail': detail},
  );
}

/// One item of the consent state, in the server's shape.
Map<String, Object?> consentItem(
  String id, {
  String kind = 'optional',
  String state = 'agreed',
  bool changeable = true,
  bool canGrant = false,
  int? changedAtMs = 1796000000000,
}) {
  return <String, Object?>{
    'id': id,
    'kind': kind,
    'state': state,
    'version': '2026-12-12',
    'changedAtMs': changedAtMs,
    'changeable': changeable,
    'canGrant': canGrant,
    'scope': 'account',
  };
}

/// `getMyConsentState` / `rightsTicketAction consent_state`.
Map<String, Object?> consentStateAnswer({
  String marketing = 'agreed',
  String push = 'agreed',
  String email = 'not_agreed',
}) {
  return <String, Object?>{
    'serverNow': 1796500000000,
    'termsVersion': '2026-12-12',
    'currentTermsVersion': '2026-12-12',
    'reconsentRequired': false,
    'items': <Object?>[
      for (final id in const [
        'termsOfService',
        'privacyPolicy',
        'kakaoNamePhone',
        'ageOver20',
      ])
        consentItem(id, kind: 'required', changeable: false),
      consentItem('marketing', state: marketing, canGrant: true),
      consentItem('push', state: push),
      consentItem('email', state: email, changedAtMs: null),
    ],
    'requiredWithdrawal': 'account_withdrawal',
  };
}

/// A fake of the callable layer: records every request, answers from a
/// queue (an answer may be an error to throw).
class FakeRightsCalls {
  final List<({String name, Map<String, dynamic> payload})> requests = [];
  final List<Object?> answers = <Object?>[];

  Future<Object?> call(String name, Map<String, dynamic> payload) async {
    requests.add((name: name, payload: Map<String, dynamic>.of(payload)));
    if (answers.isEmpty) throw StateError('no answer queued for $name');
    final answer = answers.removeAt(0);
    if (answer is Exception || answer is Error) throw answer!;
    return answer;
  }

  List<String> get names => [for (final request in requests) request.name];

  /// Every ticket value that left the device, in order.
  List<String> get sentTickets => [
    for (final request in requests)
      if (request.payload['ticket'] is String)
        request.payload['ticket'] as String,
  ];
}
