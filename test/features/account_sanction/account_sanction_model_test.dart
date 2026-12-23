import 'dart:io';

import 'package:cloud_firestore/cloud_firestore.dart' show Timestamp;
import 'package:cloud_functions/cloud_functions.dart'
    show FirebaseFunctionsException;
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/account_sanction/models/account_sanction.dart';
import 'package:seolleyeon/models/account_setup_state.dart';
import 'package:seolleyeon/router/route_names.dart';

// M5-client: what the client may know about a sanction, from both sources
// (the owner-readable users document and a refused sign-in's details).

final DateTime _now = DateTime.utc(2026, 12, 6, 12);

Map<String, dynamic> _suspended({
  String actionType = 'temporary_suspension',
  Object? category = 'harassment',
  DateTime? endsAt,
  DateTime? actionedAt,
}) {
  return <String, dynamic>{
    'status': 'suspended',
    'loginDisabled': true,
    'isActive': false,
    'isStudentVerified': true,
    'moderationActionType': actionType,
    if (category != null) 'moderationCategoryCode': category,
    'moderationActionedAt': Timestamp.fromDate(
      actionedAt ?? DateTime.utc(2026, 12, 1),
    ),
    if (endsAt != null) 'suspensionEndsAt': Timestamp.fromDate(endsAt),
    'moderationAppealChannel': 'in_app_appeal',
  };
}

FirebaseFunctionsException _refusal(Object? details, {String? code}) {
  return FirebaseFunctionsException(
    code: code ?? 'failed-precondition',
    message: 'refused',
    details: details,
  );
}

const String _ticket = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE';

void main() {
  group('category copy', () {
    test('every contract code has its own fixed copy', () {
      const codes = [
        'policy_violation',
        'harassment',
        'inappropriate_content',
        'spam_or_fraud',
        'impersonation',
        'safety_risk',
        'false_reporting',
        'under_investigation',
      ];
      expect(accountSanctionCategoryCopy.keys.toSet(), codes.toSet());
      final copies = codes.map(accountSanctionCategoryText).toSet();
      expect(copies, hasLength(codes.length));
      for (final copy in copies) {
        expect(copy.trim(), isNotEmpty);
      }
    });

    test('an unknown or missing code reads as the general policy copy', () {
      final general = accountSanctionCategoryCopy['policy_violation'];
      expect(accountSanctionCategoryText('brand_new_code'), general);
      expect(accountSanctionCategoryText(null), general);
      expect(accountSanctionCategoryText(42), general);
      expect(accountSanctionCategoryText(''), general);
      expect(
        accountSanctionCategoryText(' Harassment '),
        accountSanctionCategoryCopy['harassment'],
      );
    });
  });

  group('users document', () {
    test('a timed suspension carries category, start and end', () {
      final endsAt = DateTime.utc(2026, 12, 20, 9, 30);
      final notice = AccountSanctionNotice.fromUserDocument(
        _suspended(endsAt: endsAt),
      );
      expect(notice, isNotNull);
      expect(notice!.kind, AccountSanctionKind.timedSuspension);
      expect(notice.categoryCode, 'harassment');
      expect(notice.categoryText, accountSanctionCategoryCopy['harassment']);
      expect(notice.startedAt, DateTime.utc(2026, 12, 1).toLocal());
      expect(notice.endsAt!.toUtc(), endsAt);
    });

    // REPLACED (OWNER-Q-08 / T02). Before: "a timed suspension whose end has
    // passed is not a sanction" (`isEndedTimedSuspension(doc, now:)`,
    // `withEndedSuspensionCleared`) — the client decided the end with its
    // own clock. Those helpers are gone: the STORED status decides, and only
    // the server restores it.
    test('a timed suspension whose stored end has passed is STILL a sanction '
        'until the server restores the stored status', () {
      for (final endsAt in [
        _now.subtract(const Duration(minutes: 1)),
        DateTime.utc(2000, 1, 1),
        _now,
      ]) {
        final notice = AccountSanctionNotice.fromUserDocument(
          _suspended(endsAt: endsAt),
        );
        expect(notice, isNotNull, reason: 'end $endsAt does not unlock');
        expect(notice!.kind, AccountSanctionKind.timedSuspension);
        // Carried for display only.
        expect(notice.endsAt!.toUtc(), endsAt);
      }
      // The restored document (what the server writes) is no sanction.
      expect(
        AccountSanctionNotice.fromUserDocument(<String, dynamic>{
          ..._suspended(endsAt: DateTime.utc(2000, 1, 1)),
          'status': 'active',
          'loginDisabled': false,
          'isActive': true,
        }),
        isNull,
      );
    });

    // REPLACED. Before: "an investigation restriction with a passed end is
    // over too".
    test('an investigation restriction with a passed stored end is still in '
        'force for the client', () {
      final doc = _suspended(
        actionType: 'investigation_restriction',
        category: 'under_investigation',
        endsAt: _now.subtract(const Duration(days: 1)),
      );
      expect(
        AccountSanctionNotice.fromUserDocument(doc)!.kind,
        AccountSanctionKind.investigationRestriction,
      );
    });

    test('the model has no way to take a time (source contract)', () {
      final source = File(
        'lib/features/account_sanction/models/account_sanction.dart',
      ).readAsStringSync();
      expect(source, isNot(contains('DateTime.now')));
      expect(source, isNot(contains('isEndedTimedSuspension')));
      expect(source, isNot(contains('withEndedSuspensionCleared')));
      expect(
        source,
        contains(
          'static AccountSanctionNotice? fromUserDocument('
          'Map<String, dynamic>? data)',
        ),
      );
    });

    test('an investigation restriction in force keeps its end', () {
      final endsAt = _now.add(const Duration(days: 3));
      final notice = AccountSanctionNotice.fromUserDocument(
        _suspended(
          actionType: 'investigation_restriction',
          category: 'under_investigation',
          endsAt: endsAt,
        ),
      );
      expect(notice!.kind, AccountSanctionKind.investigationRestriction);
      expect(notice.endsAt!.toUtc(), endsAt);
    });

    test('an indefinite suspension never ends by time and shows no end', () {
      final doc = _suspended(
        actionType: 'indefinite_suspension',
        endsAt: _now.subtract(const Duration(days: 30)),
      );
      final notice = AccountSanctionNotice.fromUserDocument(doc);
      expect(notice!.kind, AccountSanctionKind.indefiniteSuspension);
      expect(notice.endsAt, isNull);
    });

    test('a timed suspension without a usable end fails closed', () {
      final doc = _suspended()..['suspensionEndsAt'] = 'tomorrow';
      final notice = AccountSanctionNotice.fromUserDocument(doc);
      expect(notice, isNotNull);
      expect(notice!.kind, AccountSanctionKind.indefiniteSuspension);
      expect(notice.endsAt, isNull);
    });

    test('a ban is permanent and has no end', () {
      final notice = AccountSanctionNotice.fromUserDocument(<String, dynamic>{
        'status': 'banned',
        'loginDisabled': true,
        'moderationActionType': 'permanent_ban',
        'moderationCategoryCode': 'spam_or_fraud',
        'suspensionEndsAt': Timestamp.fromDate(_now),
      });
      expect(notice!.kind, AccountSanctionKind.permanentBan);
      expect(notice.endsAt, isNull);
      expect(notice.categoryText, accountSanctionCategoryCopy['spam_or_fraud']);
    });

    test('an unknown or missing category falls back to the policy copy', () {
      final unknown = AccountSanctionNotice.fromUserDocument(
        _suspended(category: 'not_a_code', endsAt: _now.add(_day)),
      );
      final missing = AccountSanctionNotice.fromUserDocument(
        _suspended(category: null, endsAt: _now.add(_day)),
      );
      final general = accountSanctionCategoryCopy['policy_violation'];
      expect(unknown!.categoryText, general);
      expect(missing!.categoryText, general);
    });

    test('an account without a sanction has no notice', () {
      expect(AccountSanctionNotice.fromUserDocument(null), isNull);
      expect(
        AccountSanctionNotice.fromUserDocument(const <String, dynamic>{}),
        isNull,
      );
      expect(
        AccountSanctionNotice.fromUserDocument(const <String, dynamic>{
          'status': 'active',
          'moderationCategoryCode': 'harassment',
        }),
        isNull,
      );
      // A withdrawal rejoin restriction is not a moderation sanction.
      expect(
        AccountSanctionNotice.fromUserDocument(const <String, dynamic>{
          'status': 'restricted_rejoin',
          'loginDisabled': true,
        }),
        isNull,
      );
    });

    test('nothing but the kind, the code and the two times is kept', () {
      final doc = _suspended(endsAt: _now.add(_day))
        ..['moderationReason'] = 'operator free text'
        ..['moderationOperatorId'] = 'op-1'
        ..['reporterId'] = 'reporter-1';
      final notice = AccountSanctionNotice.fromUserDocument(doc)!;
      final shown = [
        notice.headline,
        notice.description,
        notice.categoryText,
      ].join('\n');
      expect(shown, isNot(contains('operator free text')));
      expect(shown, isNot(contains('op-1')));
      expect(shown, isNot(contains('reporter-1')));
    });
  });

  group('refused sign-in details', () {
    final expiresAtMs = _now
        .add(const Duration(minutes: 30))
        .millisecondsSinceEpoch;
    var monotonic = Duration.zero;

    setUp(() {
      monotonic = Duration.zero;
      sanctionMonotonicNow = () => monotonic;
    });
    tearDown(resetSanctionMonotonicNow);

    Map<String, Object?> details({
      Object? kind = 'suspension',
      Object? categoryCode = 'safety_risk',
      Object? endsAtMs,
      Object? appeal = const <String, Object?>{},
      bool withSanction = true,
    }) {
      return <String, Object?>{
        'detail': 'rejoin_restricted',
        if (withSanction)
          'sanction': <String, Object?>{
            'kind': kind,
            'categoryCode': categoryCode,
            'endsAtMs': endsAtMs,
          },
        if (appeal != null)
          'appeal': appeal is Map && appeal.isEmpty
              ? <String, Object?>{'ticket': _ticket, 'expiresAtMs': expiresAtMs}
              : appeal,
      };
    }

    test('a timed suspension with a ticket', () {
      final endsAtMs = _now.add(_day).millisecondsSinceEpoch;
      final refusal = SanctionSignInRefusal.fromError(
        _refusal(details(endsAtMs: endsAtMs)),
      );
      expect(refusal, isNotNull);
      expect(refusal!.notice.kind, AccountSanctionKind.timedSuspension);
      expect(refusal.notice.endsAt!.millisecondsSinceEpoch, endsAtMs);
      expect(
        refusal.notice.categoryText,
        accountSanctionCategoryCopy['safety_risk'],
      );
      expect(refusal.appealTicket!.value, _ticket);
      // The ticket's age is measured on the monotonic clock from its
      // receipt; `expiresAtMs` is never compared with the device clock.
      expect(refusal.appealTicket!.isExpired, isFalse);
      monotonic += const Duration(minutes: 29, seconds: 59);
      expect(refusal.appealTicket!.isExpired, isFalse);
      monotonic += const Duration(seconds: 1);
      expect(refusal.appealTicket!.isExpired, isTrue);
    });

    test('kinds map to the model; a suspension without an end is open', () {
      SanctionSignInRefusal? parse(String kind, {Object? endsAtMs}) =>
          SanctionSignInRefusal.fromDetails(
            details(kind: kind, endsAtMs: endsAtMs),
          );
      final end = _now.add(_day).millisecondsSinceEpoch;

      expect(
        parse('permanent_ban')!.notice.kind,
        AccountSanctionKind.permanentBan,
      );
      expect(parse('permanent_ban', endsAtMs: end)!.notice.endsAt, isNull);
      expect(
        parse('suspension')!.notice.kind,
        AccountSanctionKind.indefiniteSuspension,
      );
      expect(
        parse('investigation_restriction', endsAtMs: end)!.notice.kind,
        AccountSanctionKind.investigationRestriction,
      );
      final refused = parse('registration_refused', endsAtMs: end)!;
      expect(refused.notice.kind, AccountSanctionKind.registrationRefused);
      expect(refused.notice.endsAt!.millisecondsSinceEpoch, end);
    });

    test('an unknown category code reads as the policy copy', () {
      final refusal = SanctionSignInRefusal.fromDetails(
        details(categoryCode: 'something_new'),
      );
      expect(
        refusal!.notice.categoryText,
        accountSanctionCategoryCopy['policy_violation'],
      );
    });

    test('no sanction, another detail or another code: plain refusal', () {
      expect(
        SanctionSignInRefusal.fromError(_refusal(details(withSanction: false))),
        isNull,
      );
      expect(
        SanctionSignInRefusal.fromError(
          _refusal(<String, Object?>{'detail': 'terms_acceptance_required'}),
        ),
        isNull,
      );
      expect(
        SanctionSignInRefusal.fromError(
          _refusal(details(), code: 'permission-denied'),
        ),
        isNull,
      );
      expect(SanctionSignInRefusal.fromError(_refusal(null)), isNull);
      expect(SanctionSignInRefusal.fromError(StateError('x')), isNull);
      expect(
        SanctionSignInRefusal.fromDetails(details(kind: 'warning')),
        isNull,
      );
    });

    test(
      'a missing or unusable ticket leaves the notice without an appeal',
      () {
        expect(
          SanctionSignInRefusal.fromDetails(
            details(appeal: null),
          )!.appealTicket,
          isNull,
        );
        for (final appeal in <Map<String, Object?>>[
          {'ticket': '', 'expiresAtMs': expiresAtMs},
          {
            'ticket': 'has space in the ticket value',
            'expiresAtMs': expiresAtMs,
          },
          {'ticket': _ticket},
          {'ticket': _ticket, 'expiresAtMs': 'soon'},
          {'ticket': 12345, 'expiresAtMs': expiresAtMs},
        ]) {
          final refusal = SanctionSignInRefusal.fromDetails(
            details(appeal: appeal),
          );
          expect(refusal, isNotNull);
          expect(refusal!.appealTicket, isNull);
        }
      },
    );

    test('the ticket never appears in a string form', () {
      final refusal = SanctionSignInRefusal.fromDetails(details())!;
      expect(refusal.toString(), isNot(contains(_ticket)));
      expect(refusal.appealTicket.toString(), isNot(contains(_ticket)));
    });
  });

  group('appeal text', () {
    test('bounds are 10..1000 after the server normalisation', () {
      expect(normalizeSafetyAppealText('123456789'), isNull);
      expect(normalizeSafetyAppealText('1234567890'), '1234567890');
      // Collapsed whitespace: 9 characters are left.
      expect(normalizeSafetyAppealText('  1234   5678  '), isNull);
      expect(normalizeSafetyAppealText('  12345   6789  '), '12345 6789');
      expect(normalizeSafetyAppealText(' a \t  b cdefghij '), 'a b cdefghij');
      expect(normalizeSafetyAppealText('a' * 1000), hasLength(1000));
      expect(normalizeSafetyAppealText('a' * 1001), isNull);
      expect(normalizeSafetyAppealText('abc\u0000\u0007defghij'), 'abcdefghij');
      // Line breaks are kept.
      expect(
        normalizeSafetyAppealText('line one\nline two'),
        'line one\nline two',
      );
    });
  });

  group('setup ladder gate', () {
    Map<String, dynamic> completeProfile() => <String, dynamic>{
      'isStudentVerified': true,
      'hasSeenTutorial': true,
      'initialSetupComplete': true,
    };

    test('a sanctioned account resolves to the sanction rung first', () {
      final doc = {...completeProfile(), ..._suspended()}
        ..['moderationActionType'] = 'indefinite_suspension';
      expect(
        resolveAccountSetupState(hasFirebaseSession: true, userDoc: doc),
        AccountSetupState.accountSanctioned,
      );
      expect(
        resolveAccountSetupState(
          hasFirebaseSession: true,
          userDoc: <String, dynamic>{'status': 'banned'},
        ),
        AccountSetupState.accountSanctioned,
      );
      // Even a Play review profile is held.
      expect(
        resolveAccountSetupState(
          hasFirebaseSession: true,
          userDoc: <String, dynamic>{
            'status': 'banned',
            'accountType': 'google_play_review',
            'dataPartition': 'play_review',
            'reviewAccess': true,
            'reviewProfileReady': true,
          },
        ),
        AccountSetupState.accountSanctioned,
      );
    });

    test('no session is never the sanction rung', () {
      expect(
        resolveAccountSetupState(
          hasFirebaseSession: false,
          userDoc: <String, dynamic>{'status': 'banned'},
        ),
        AccountSetupState.unauthenticated,
      );
    });

    // REPLACED (OWNER-Q-08 / T02). Before: "an ended timed suspension is not
    // held on the sanction rung" — the launch gate let the account into the
    // app because the stored end was before the device clock.
    test('a suspended document is held on the sanction rung whatever its '
        'stored end reads on this device', () {
      for (final endsAt in [DateTime.utc(2020, 1, 1), DateTime.utc(2100)]) {
        final doc = {...completeProfile(), ..._suspended(endsAt: endsAt)};
        expect(
          resolveAccountSetupState(hasFirebaseSession: true, userDoc: doc),
          AccountSetupState.accountSanctioned,
          reason: 'stored end $endsAt',
        );
      }
      // Once the SERVER restored the stored status the rung is left.
      final restored = {
        ...completeProfile(),
        ..._suspended(endsAt: DateTime.utc(2020, 1, 1)),
        'status': 'active',
        'loginDisabled': false,
        'isActive': true,
      };
      expect(
        resolveAccountSetupState(hasFirebaseSession: true, userDoc: restored),
        isNot(AccountSetupState.accountSanctioned),
      );
    });

    test('the sanction rung routes to the sanction screen', () {
      // The route name carries no data: a refusal travels as an argument.
      expect(RouteNames.accountSanction, '/account-sanction');
      final source = File(
        'lib/services/account_setup_flow.dart',
      ).readAsStringSync();
      final start = source.indexOf('case AccountSetupState.accountSanctioned:');
      expect(start, isNonNegative);
      expect(
        source.substring(start, start + 120),
        contains('return RouteNames.accountSanction;'),
      );
    });
  });
}

const Duration _day = Duration(days: 1);
