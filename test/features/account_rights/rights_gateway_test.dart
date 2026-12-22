import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/account_rights/models/consent_state.dart';
import 'package:seolleyeon/features/account_rights/services/rights_gateway.dart';
import 'package:seolleyeon/features/account_sanction/models/account_sanction.dart';

import 'rights_test_support.dart';

// CLIENT_CONTRACT RIGHTS-C3 / C4 / C5: the consent state, the privacy
// inquiry and the ticket actions of a sanctioned account without a session.

void main() {
  var monotonic = Duration.zero;

  setUp(() {
    monotonic = Duration.zero;
    sanctionMonotonicNow = () => monotonic;
  });
  tearDown(resetSanctionMonotonicNow);

  group('stable refusal codes', () {
    test('details.detail decides, never the message', () {
      RightsFailure of(String code, String? detail) => rightsFailureFor(
        code,
        detail == null ? null : <String, Object?>{'detail': detail},
      );

      expect(
        of('permission-denied', 'rights_ticket_invalid'),
        RightsFailure.ticketInvalid,
      );
      for (final detail in [
        'consent_changes_invalid',
        'privacy_inquiry_invalid',
        'client_request_id_invalid',
        'withdrawal_confirmation_required',
      ]) {
        expect(of('invalid-argument', detail), RightsFailure.invalidInput);
      }
      expect(
        of('invalid-argument', 'required_consent_needs_account_withdrawal'),
        RightsFailure.requiredConsentNeedsWithdrawal,
      );
      expect(
        of('failed-precondition', 'consent_not_offered'),
        RightsFailure.consentNotOffered,
      );
      expect(
        of('failed-precondition', 'terms_acceptance_required'),
        RightsFailure.termsAcceptanceRequired,
      );
      expect(
        of('resource-exhausted', 'consent_rate_limited'),
        RightsFailure.consentRateLimited,
      );
      expect(
        of('resource-exhausted', 'consent_history_full'),
        RightsFailure.consentHistoryFull,
      );
      expect(
        of('resource-exhausted', 'support_rate_limited'),
        RightsFailure.inquiryRateLimited,
      );
      expect(
        of('not-found', 'account_not_found'),
        RightsFailure.accountNotFound,
      );
      expect(of('unauthenticated', null), RightsFailure.sessionExpired);
      // Anything else — including a bare permission-denied — is "later",
      // never "your ticket is over".
      expect(of('permission-denied', null), RightsFailure.retryLater);
      expect(of('unavailable', null), RightsFailure.retryLater);
      expect(of('internal', 'something_new'), RightsFailure.retryLater);
    });

    test('every failure has its own fixed copy; the error never carries the '
        'server text', () {
      final copies = RightsFailure.values
          .map((failure) => RightsException(failure).userMessage)
          .toSet();
      expect(copies, hasLength(RightsFailure.values.length));
      expect(
        const RightsException(RightsFailure.ticketInvalid).toString(),
        'RightsException(ticketInvalid)',
      );
    });

    test('a request id is a UUID: it fits both server patterns', () {
      final ids = {for (var i = 0; i < 50; i++) newRightsClientRequestId()};
      expect(ids, hasLength(50));
      for (final id in ids) {
        expect(RegExp(r'^[A-Za-z0-9][A-Za-z0-9_-]{15,63}$').hasMatch(id), true);
        expect(RegExp(r'^[A-Za-z0-9_-]{16,64}$').hasMatch(id), true);
      }
    });
  });

  group('consent state (server shape)', () {
    test(
      'required and optional items with state, date and what may change',
      () {
        final state = ConsentState.fromCallable(consentStateAnswer())!;
        expect(state.requiredItems.map((item) => item.id), [
          'termsOfService',
          'privacyPolicy',
          'kakaoNamePhone',
          'ageOver20',
        ]);
        expect(state.optionalItems.map((item) => item.id), [
          'marketing',
          'push',
          'email',
        ]);

        final marketing = state.item('marketing')!;
        expect(marketing.isAgreed, isTrue);
        expect(marketing.changedAt, isNotNull);
        expect(marketing.canChangeTo(false), isTrue);
        // Only `marketing` may be agreed to again.
        final withdrawn = ConsentState.fromCallable(
          consentStateAnswer(marketing: 'withdrawn', push: 'withdrawn'),
        )!;
        expect(withdrawn.item('marketing')!.canChangeTo(true), isTrue);
        expect(withdrawn.item('push')!.canChangeTo(true), isFalse);

        // push / email: withdraw only.
        final email = state.item('email')!;
        expect(email.isAgreed, isFalse);
        expect(email.changedAt, isNull);
        expect(email.canChangeTo(true), isFalse);
        expect(state.item('push')!.canChangeTo(false), isTrue);

        // A required item is never changeable here.
        final terms = state.item('termsOfService')!;
        expect(terms.canChangeTo(false), isFalse);
        expect(terms.canChangeTo(true), isFalse);
      },
    );

    test('an answer that is not the contract shape is not a state', () {
      expect(ConsentState.fromCallable(null), isNull);
      expect(ConsentState.fromCallable(<String, Object?>{}), isNull);
      expect(
        ConsentState.fromCallable(<String, Object?>{'items': 'none'}),
        isNull,
      );
      // An unknown state string is not read as "agreed".
      final odd = ConsentState.fromCallable(<String, Object?>{
        'items': [consentItem('marketing', state: 'something_new')],
      });
      expect(odd?.item('marketing')?.isAgreed ?? false, isFalse);
    });
  });

  group('signed-in gateway', () {
    test('reads with getMyConsentState and sends no time', () async {
      final calls = FakeRightsCalls()..answers.add(consentStateAnswer());
      final gateway = SessionRightsGateway(call: calls.call);

      final state = await gateway.readConsentState();
      expect(calls.names, ['getMyConsentState']);
      expect(calls.requests.single.payload, isEmpty);
      expect(state.item('marketing')!.isAgreed, isTrue);
      expect(gateway.usesTickets, isFalse);
    });

    test('changes with updateMyOptionalConsents and returns the answered '
        'state', () async {
      final calls = FakeRightsCalls()
        ..answers.add(<String, Object?>{
          'status': 'updated',
          'changed': ['marketing'],
          'state': consentStateAnswer(marketing: 'withdrawn'),
        });
      final gateway = SessionRightsGateway(call: calls.call);

      final result = await gateway.changeOptionalConsents({'marketing': false});
      expect(calls.requests.single.name, 'updateMyOptionalConsents');
      expect(calls.requests.single.payload, {
        'changes': {'marketing': false},
      });
      expect(result.updated, isTrue);
      expect(result.state.item('marketing')!.isAgreed, isFalse);
    });

    test('the inquiry carries the request id, the wire category and the '
        'content', () async {
      final calls = FakeRightsCalls()
        ..answers.add(<String, Object?>{
          'receiptNumber': 'PR-20261223-0001',
          'duplicate': false,
        });
      final gateway = SessionRightsGateway(call: calls.call);

      final receipt = await gateway.submitPrivacyInquiry(
        clientRequestId: 'request-id-0123456789',
        category: PrivacyInquiryCategory.deletion,
        content: '내 정보를 삭제해 주세요.',
      );
      final request = calls.requests.single;
      expect(request.name, 'submitPrivacyRightsInquiry');
      expect(request.payload['clientRequestId'], 'request-id-0123456789');
      expect(request.payload['category'], 'privacy_deletion');
      expect(request.payload['content'], '내 정보를 삭제해 주세요.');
      expect(receipt.receiptNumber, 'PR-20261223-0001');
      expect(receipt.duplicate, isFalse);
    });

    test('the wire categories are the contract list', () {
      expect(
        PrivacyInquiryCategory.values.map((value) => value.wireValue).toSet(),
        {
          'privacy_access',
          'privacy_correction',
          'privacy_deletion',
          'privacy_processing_stop',
          'consent',
          'account_withdrawal',
          'sanction',
          'other_rights',
        },
      );
    });

    test('a refusal becomes its stable failure; an answer of another shape '
        'is "later"', () async {
      final calls = FakeRightsCalls()
        ..answers.addAll([
          rightsError('failed-precondition', 'terms_acceptance_required'),
          'not a map',
          StateError('socket'),
        ]);
      final gateway = SessionRightsGateway(call: calls.call);

      Future<RightsFailure> failureOf(Future<Object?> Function() run) async {
        try {
          await run();
        } on RightsException catch (error) {
          return error.failure;
        }
        fail('no failure');
      }

      expect(
        await failureOf(gateway.readConsentState),
        RightsFailure.termsAcceptanceRequired,
      );
      expect(
        await failureOf(gateway.readConsentState),
        RightsFailure.retryLater,
      );
      expect(
        await failureOf(gateway.readConsentState),
        RightsFailure.retryLater,
      );
    });
  });

  group('tickets of a refused sign-in', () {
    test('all five purposes are read; the three account tickets are absent '
        'for a deleted account', () {
      final full = refusalWithRights().rightsTickets!;
      for (final purpose in RightsTicketPurpose.values) {
        expect(full.has(purpose), isTrue, reason: purpose.name);
      }
      expect(full.valueFor(RightsTicketPurpose.consentRead), consentReadTicket);

      final gone = refusalWithRights(accountExists: false).rightsTickets!;
      expect(gone.has(RightsTicketPurpose.appealResult), isTrue);
      expect(gone.has(RightsTicketPurpose.privacyInquiry), isTrue);
      expect(gone.has(RightsTicketPurpose.consentRead), isFalse);
      expect(gone.has(RightsTicketPurpose.consentChange), isFalse);
      expect(gone.has(RightsTicketPurpose.accountWithdrawal), isFalse);
    });

    test('the claim answer (no `detail`) reads the same', () {
      final claimed = SanctionSignInRefusal.fromClaim(
        refusalDetails(withDetail: false, kind: 'permanent_ban'),
      )!;
      expect(claimed.notice.kind, AccountSanctionKind.permanentBan);
      expect(claimed.appealTicket!.value, appealTicketValue);
      expect(
        claimed.rightsTickets!.valueFor(RightsTicketPurpose.accountWithdrawal),
        withdrawalTicket,
      );
      expect(SanctionSignInRefusal.fromClaim(null), isNull);
      expect(SanctionSignInRefusal.fromClaim(<String, Object?>{}), isNull);
    });

    test('30 minutes on the monotonic clock and nothing is in hand; the '
        'server expiry is never compared with a clock', () {
      final tickets = refusalWithRights().rightsTickets!;
      monotonic = const Duration(minutes: 29, seconds: 59);
      expect(tickets.has(RightsTicketPurpose.privacyInquiry), isTrue);
      monotonic = const Duration(minutes: 30);
      expect(tickets.isExpired, isTrue);
      for (final purpose in RightsTicketPurpose.values) {
        expect(tickets.has(purpose), isFalse);
        expect(tickets.valueFor(purpose), isNull);
      }
    });

    test('malformed tickets are not tickets', () {
      Object? rights(Object? tickets, {Object? expiresAtMs = 1797000000000}) =>
          <String, Object?>{'expiresAtMs': expiresAtMs, 'tickets': tickets};

      expect(RightsTickets.fromDetails(null), isNull);
      expect(RightsTickets.fromDetails(rights(null)), isNull);
      expect(RightsTickets.fromDetails(rights(<String, Object?>{})), isNull);
      expect(
        RightsTickets.fromDetails(
          rights(<String, Object?>{'appeal_result': 'has a space in it !!'}),
        ),
        isNull,
      );
      expect(
        RightsTickets.fromDetails(
          rights(<String, Object?>{
            'appeal_result': appealResultTicket,
          }, expiresAtMs: 'soon'),
        ),
        isNull,
      );
      // A purpose this client does not know is ignored.
      final known = RightsTickets.fromDetails(
        rights(<String, Object?>{
          'appeal_result': appealResultTicket,
          'something_new': withdrawalTicket,
        }),
      )!;
      expect(known.has(RightsTicketPurpose.appealResult), isTrue);
      expect(known.has(RightsTicketPurpose.accountWithdrawal), isFalse);
    });

    test('no string form shows a ticket', () {
      final refusal = refusalWithRights();
      final shown =
          '$refusal ${refusal.rightsTickets} ${refusal.appealTicket} '
          '${DisabledAccountSignInRefusal(refusal)}';
      for (final value in allTicketValues) {
        expect(shown, isNot(contains(value)));
      }
    });
  });

  group('ticket gateway', () {
    late FakeRightsCalls calls;
    late RightsTickets tickets;
    late TicketRightsGateway gateway;

    setUp(() {
      calls = FakeRightsCalls();
      tickets = refusalWithRights().rightsTickets!;
      gateway = TicketRightsGateway(tickets: tickets, call: calls.call);
    });

    Future<RightsFailure?> failureOf(Future<Object?> Function() run) async {
      try {
        await run();
        return null;
      } on RightsException catch (error) {
        return error.failure;
      }
    }

    test('every action is rightsTicketAction with the ticket of ITS '
        'purpose', () async {
      calls.answers.addAll([
        consentStateAnswer(),
        <String, Object?>{
          'status': 'updated',
          'changed': ['marketing'],
          'state': consentStateAnswer(marketing: 'withdrawn'),
        },
        <String, Object?>{'serverNow': 1, 'sanction': null, 'appeal': null},
        <String, Object?>{'receiptNumber': 'PR-1', 'duplicate': false},
        <String, Object?>{'status': 'deleted', 'repeated': false},
      ]);

      await gateway.readConsentState();
      await gateway.changeOptionalConsents({'marketing': false});
      await gateway.readAppealResult();
      await gateway.submitPrivacyInquiry(
        clientRequestId: 'inquiry-id-0123456789',
        category: PrivacyInquiryCategory.sanction,
        content: '제재 사유를 알고 싶어요.',
      );
      await gateway.withdrawAccount(clientRequestId: 'withdraw-id-0123456789');

      expect(calls.names.toSet(), {'rightsTicketAction'});
      expect(
        [
          for (final request in calls.requests)
            (request.payload['action'], request.payload['ticket']),
        ],
        [
          ('consent_state', consentReadTicket),
          ('consent_change', consentChangeTicket),
          ('appeal_result', appealResultTicket),
          ('privacy_inquiry', privacyInquiryTicket),
          ('account_withdrawal', withdrawalTicket),
        ],
      );
      expect(calls.requests[1].payload['changes'], {'marketing': false});
      expect(calls.requests[3].payload['category'], 'sanction');
      expect(calls.requests[4].payload['confirm'], 'DELETE_MY_ACCOUNT');
      expect(
        calls.requests[4].payload['clientRequestId'],
        'withdraw-id-0123456789',
      );
      // After the withdrawal nothing is left.
      for (final purpose in RightsTicketPurpose.values) {
        expect(tickets.has(purpose), isFalse, reason: purpose.name);
      }
    });

    test('a spent ticket is never sent again', () async {
      calls.answers.add(consentStateAnswer());
      await gateway.readConsentState();
      expect(gateway.canReadConsents, isFalse);

      expect(
        await failureOf(gateway.readConsentState),
        RightsFailure.ticketInvalid,
      );
      expect(calls.requests, hasLength(1), reason: 'refused on the device');
    });

    test('rights_ticket_invalid drops that ticket only', () async {
      calls.answers.add(
        rightsError('permission-denied', 'rights_ticket_invalid'),
      );
      expect(
        await failureOf(() => gateway.changeOptionalConsents({'push': false})),
        RightsFailure.ticketInvalid,
      );
      expect(gateway.canChangeConsents, isFalse);
      expect(gateway.canReadConsents, isTrue);
      expect(gateway.canSendPrivacyInquiry, isTrue);

      expect(
        await failureOf(() => gateway.changeOptionalConsents({'push': false})),
        RightsFailure.ticketInvalid,
      );
      expect(calls.requests, hasLength(1));
    });

    test('a refusal for the INPUT, or no answer, keeps the ticket', () async {
      calls.answers.addAll([
        rightsError('failed-precondition', 'consent_not_offered'),
        StateError('offline'),
        <String, Object?>{
          'status': 'updated',
          'changed': ['push'],
          'state': consentStateAnswer(push: 'withdrawn'),
        },
      ]);

      expect(
        await failureOf(() => gateway.changeOptionalConsents({'push': true})),
        RightsFailure.consentNotOffered,
      );
      expect(gateway.canChangeConsents, isTrue);
      expect(
        await failureOf(() => gateway.changeOptionalConsents({'push': false})),
        RightsFailure.retryLater,
      );
      expect(gateway.canChangeConsents, isTrue);

      await gateway.changeOptionalConsents({'push': false});
      expect(gateway.canChangeConsents, isFalse);
      expect(calls.sentTickets, List.filled(3, consentChangeTicket));
    });

    test('the inquiry may be re-sent with the SAME id (lost answer); another '
        'inquiry is refused on the device', () async {
      calls.answers.addAll([
        <String, Object?>{'receiptNumber': 'PR-7', 'duplicate': false},
        <String, Object?>{'receiptNumber': 'PR-7', 'duplicate': true},
      ]);
      Future<PrivacyInquiryReceipt> send(String id) =>
          gateway.submitPrivacyInquiry(
            clientRequestId: id,
            category: PrivacyInquiryCategory.access,
            content: '열람을 요청합니다.',
          );

      final first = await send('inquiry-id-0123456789');
      final again = await send('inquiry-id-0123456789');
      expect(first.receiptNumber, again.receiptNumber);
      expect(again.duplicate, isTrue);

      expect(
        await failureOf(() => send('another-id-0123456789')),
        RightsFailure.ticketInvalid,
      );
      expect(calls.requests, hasLength(2));
    });

    test('the withdrawal re-sends the same id after a lost answer and needs '
        'the "deleted" answer', () async {
      calls.answers.addAll([
        StateError('timeout'),
        <String, Object?>{'status': 'something else'},
        <String, Object?>{'status': 'deleted', 'repeated': true},
      ]);
      Future<void> withdraw() =>
          gateway.withdrawAccount(clientRequestId: 'withdraw-id-0123456789');

      expect(await failureOf(withdraw), RightsFailure.retryLater);
      expect(gateway.canWithdrawAccount, isTrue);
      expect(await failureOf(withdraw), RightsFailure.retryLater);
      expect(gateway.canWithdrawAccount, isTrue);
      await withdraw();
      expect(gateway.canWithdrawAccount, isFalse);
      expect(
        {
          for (final request in calls.requests)
            request.payload['clientRequestId'],
        },
        {'withdraw-id-0123456789'},
      );

      expect(
        await failureOf(
          () => gateway.withdrawAccount(clientRequestId: 'other-id-0123456789'),
        ),
        RightsFailure.ticketInvalid,
      );
      expect(calls.requests, hasLength(3));
    });

    test('an expired set sends nothing', () async {
      monotonic = const Duration(minutes: 31);
      expect(
        await failureOf(gateway.readAppealResult),
        RightsFailure.ticketInvalid,
      );
      expect(calls.requests, isEmpty);
    });

    test('the appeal result: state and times only', () async {
      calls.answers.add(<String, Object?>{
        'serverNow': 1796500000000,
        'sanction': null,
        'appeal': <String, Object?>{
          'status': 'rejected',
          'submittedAtMs': 1796000000000,
          'decidedAtMs': 1796400000000,
          'submittedToday': false,
        },
      });
      final result = await gateway.readAppealResult();
      expect(result.appeal!.outcome, SafetyAppealOutcome.rejected);
      expect(gateway.canReadAppealResult, isFalse);
    });
  });

  group('claimRightsTickets', () {
    test(
      'sends the mail-link token to the callable and reads the tickets',
      () async {
        final calls = FakeRightsCalls()
          ..answers.add(
            refusalDetails(withDetail: false, kind: 'permanent_ban'),
          );
        final gateway = FirebaseRightsTicketClaimGateway(call: calls.call);

        final refusal = await gateway.claim(mailLinkToken: 'mail-link-token');
        expect(calls.requests.single.name, 'claimRightsTickets');
        expect(calls.requests.single.payload, {'token': 'mail-link-token'});
        expect(refusal!.notice.kind, AccountSanctionKind.permanentBan);
        expect(refusal.rightsTickets, isNotNull);
      },
    );

    test(
      'rights_claim_unavailable, or any failure: nothing, and no throw',
      () async {
        final calls = FakeRightsCalls()
          ..answers.addAll([
            rightsError('failed-precondition', 'rights_claim_unavailable'),
            StateError('offline'),
            'not a map',
          ]);
        final gateway = FirebaseRightsTicketClaimGateway(call: calls.call);
        for (var i = 0; i < 3; i++) {
          expect(await gateway.claim(mailLinkToken: 'mail-link-token'), isNull);
        }
      },
    );
  });

  group('source contract: tickets and tokens stay out of logs and routes', () {
    test('no file of the rights feature logs, persists or routes a ticket', () {
      final files = Directory('lib/features/account_rights')
          .listSync(recursive: true)
          .whereType<File>()
          .where((file) => file.path.endsWith('.dart'))
          .toList();
      expect(files, isNotEmpty);
      for (final file in files) {
        final source = file.readAsStringSync();
        expect(
          RegExp(r'\b(print|log|debugPrint)\(').hasMatch(source),
          isFalse,
          reason: '${file.path} must not log',
        );
        for (final forbidden in [
          'SharedPreferences',
          'FirebaseAnalytics',
          'FirebaseCrashlytics',
          'DateTime.now',
          'pushNamed',
          'RouteSettings',
        ]) {
          expect(
            source,
            isNot(contains(forbidden)),
            reason: '${file.path} must not use $forbidden',
          );
        }
      }
    });
  });
}
