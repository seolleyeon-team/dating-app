import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/account_rights/models/consent_state.dart';
import 'package:seolleyeon/features/account_rights/screens/privacy_rights_inquiry_screen.dart';
import 'package:seolleyeon/features/account_rights/screens/ticket_account_withdrawal_screen.dart';
import 'package:seolleyeon/features/account_rights/services/rights_gateway.dart';
import 'package:seolleyeon/features/account_sanction/models/account_sanction.dart';
import 'package:seolleyeon/features/profile/screens/account_management_screen.dart';

import 'rights_test_support.dart';

// RIGHTS-C4 / C5: the privacy inquiry (one request id per composed inquiry)
// and the account withdrawal of a sanctioned account without a session.

class _InquiryGateway implements RightsGateway {
  @override
  bool get usesTickets => false;
  @override
  bool get canReadConsents => true;
  @override
  bool get canChangeConsents => true;
  @override
  bool get canSendPrivacyInquiry => true;

  final List<({String id, PrivacyInquiryCategory category, String content})>
  sent = [];
  final List<Object> answers = <Object>[];

  @override
  Future<PrivacyInquiryReceipt> submitPrivacyInquiry({
    required String clientRequestId,
    required PrivacyInquiryCategory category,
    required String content,
  }) async {
    sent.add((id: clientRequestId, category: category, content: content));
    final answer = answers.removeAt(0);
    final resolved = answer is Completer<Object> ? await answer.future : answer;
    if (resolved is RightsFailure) throw RightsException(resolved);
    return resolved as PrivacyInquiryReceipt;
  }

  @override
  Future<ConsentState> readConsentState() => throw UnimplementedError();

  @override
  Future<ConsentChangeResult> changeOptionalConsents(
    Map<String, bool> changes,
  ) => throw UnimplementedError();
}

const _receipt = PrivacyInquiryReceipt(
  receiptNumber: 'PR-20261223-0007',
  duplicate: false,
);

Finder _key(String key) => find.byKey(ValueKey(key));

void main() {
  final exits = <Object?>[];
  var ids = 0;
  String nextId() => 'request-id-${(ids++).toString().padLeft(10, '0')}';

  setUp(() {
    exits.clear();
    ids = 0;
  });

  Future<void> open<T>(WidgetTester tester, Widget screen) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Builder(
          builder: (context) => Center(
            child: TextButton(
              onPressed: () async {
                exits.add(
                  await Navigator.of(
                    context,
                  ).push<T>(CupertinoPageRoute<T>(builder: (_) => screen)),
                );
              },
              child: const Text('open'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('open'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 600));
    await tester.pump();
  }

  Future<void> flush(WidgetTester tester) async {
    for (var i = 0; i < 4; i++) {
      await tester.pump();
    }
    await tester.pump(const Duration(milliseconds: 600));
    await tester.pump();
  }

  Future<void> tapKey(WidgetTester tester, String key) async {
    await tester.ensureVisible(_key(key));
    await tester.pump();
    await tester.tap(_key(key));
    await flush(tester);
  }

  group('privacy inquiry', () {
    Future<void> write(WidgetTester tester, String text) async {
      await tester.enterText(_key('privacy-inquiry-content'), text);
      await tester.pump();
    }

    testWidgets('a double tap sends ONE request and shows its receipt '
        'number', (tester) async {
      final answer = Completer<Object>();
      final gateway = _InquiryGateway()..answers.add(answer);
      await open<bool>(
        tester,
        PrivacyRightsInquiryScreen(gateway: gateway, newRequestId: nextId),
      );
      await write(tester, '내 개인정보 열람을 요청합니다.');

      await tester.ensureVisible(_key('privacy-inquiry-submit'));
      await tester.pump();
      await tester.tap(_key('privacy-inquiry-submit'));
      await tester.pump();
      await tester.tap(_key('privacy-inquiry-submit'), warnIfMissed: false);
      await tester.pump();
      expect(gateway.sent, hasLength(1));
      expect(gateway.sent.single.category, PrivacyInquiryCategory.access);
      expect(gateway.sent.single.content, '내 개인정보 열람을 요청합니다.');

      answer.complete(_receipt);
      await flush(tester);
      expect(_key('privacy-inquiry-receipt'), findsOneWidget);
      expect(find.textContaining('PR-20261223-0007'), findsOneWidget);
      expect(gateway.sent, hasLength(1));

      await tapKey(tester, 'privacy-inquiry-done');
      expect(exits, [false]);
    });

    testWidgets('a retry after a lost answer re-sends the SAME id; an edited '
        'inquiry is a new one', (tester) async {
      final gateway = _InquiryGateway()
        ..answers.addAll([
          RightsFailure.retryLater,
          RightsFailure.retryLater,
          RightsFailure.retryLater,
          _receipt,
        ]);
      await open<bool>(
        tester,
        PrivacyRightsInquiryScreen(gateway: gateway, newRequestId: nextId),
      );
      await write(tester, '내 개인정보 삭제를 요청합니다.');

      await tapKey(tester, 'privacy-inquiry-submit');
      expect(_key('privacy-inquiry-failed'), findsOneWidget);
      expect(_key('privacy-inquiry-receipt'), findsNothing);
      await tapKey(tester, 'privacy-inquiry-submit');
      expect(gateway.sent.map((request) => request.id), [
        'request-id-0000000000',
        'request-id-0000000000',
      ]);

      // The text changed: this is another inquiry.
      await write(tester, '내 개인정보 삭제를 요청합니다. 계정은 유지합니다.');
      await tapKey(tester, 'privacy-inquiry-submit');
      await tapKey(tester, 'privacy-inquiry-submit');
      expect(gateway.sent.map((request) => request.id).toList().sublist(2), [
        'request-id-0000000001',
        'request-id-0000000001',
      ]);
      expect(_key('privacy-inquiry-receipt'), findsOneWidget);
    });

    testWidgets('too short: said on the device, nothing sent', (tester) async {
      final gateway = _InquiryGateway();
      await open<bool>(
        tester,
        PrivacyRightsInquiryScreen(gateway: gateway, newRequestId: nextId),
      );
      await write(tester, '짧음');
      await tapKey(tester, 'privacy-inquiry-submit');
      expect(_key('privacy-inquiry-input-error'), findsOneWidget);
      expect(gateway.sent, isEmpty);
    });

    testWidgets('the category is chosen from the contract list', (
      tester,
    ) async {
      final gateway = _InquiryGateway()..answers.add(_receipt);
      await open<bool>(
        tester,
        PrivacyRightsInquiryScreen(
          gateway: gateway,
          newRequestId: nextId,
          initialCategory: PrivacyInquiryCategory.sanction,
        ),
      );
      await tapKey(tester, 'privacy-inquiry-category');
      await tapKey(tester, 'privacy-inquiry-category-processingStop');
      await write(tester, '처리 정지를 요청합니다.');
      await tapKey(tester, 'privacy-inquiry-submit');
      expect(
        gateway.sent.single.category,
        PrivacyInquiryCategory.processingStop,
      );
    });

    testWidgets('the daily limit: its own message and no way to send again '
        'today', (tester) async {
      final gateway = _InquiryGateway()
        ..answers.add(RightsFailure.inquiryRateLimited);
      await open<bool>(
        tester,
        PrivacyRightsInquiryScreen(gateway: gateway, newRequestId: nextId),
      );
      await write(tester, '내 개인정보 열람을 요청합니다.');
      await tapKey(tester, 'privacy-inquiry-submit');

      expect(
        find.text(
          const RightsException(RightsFailure.inquiryRateLimited).userMessage,
        ),
        findsOneWidget,
      );
      await tapKey(tester, 'privacy-inquiry-submit');
      expect(
        gateway.sent,
        hasLength(1),
        reason: 'no automatic or manual retry',
      );
    });

    testWidgets('a used / expired ticket: back to the mailbox confirmation', (
      tester,
    ) async {
      final gateway = _InquiryGateway()
        ..answers.add(RightsFailure.ticketInvalid);
      await open<bool>(
        tester,
        PrivacyRightsInquiryScreen(gateway: gateway, newRequestId: nextId),
      );
      await write(tester, '제재 사유를 알고 싶습니다.');
      await tapKey(tester, 'privacy-inquiry-submit');

      expect(
        find.text(
          const RightsException(RightsFailure.ticketInvalid).userMessage,
        ),
        findsOneWidget,
      );
      await tapKey(tester, 'privacy-inquiry-reconfirm');
      expect(exits, [true]);
      expect(gateway.sent, hasLength(1));
    });
  });

  group('ticket account withdrawal', () {
    var monotonic = Duration.zero;
    late FakeRightsCalls calls;
    late TicketRightsGateway gateway;

    setUp(() {
      monotonic = Duration.zero;
      sanctionMonotonicNow = () => monotonic;
      calls = FakeRightsCalls();
      gateway = TicketRightsGateway(
        tickets: refusalWithRights().rightsTickets!,
        call: calls.call,
      );
    });
    tearDown(resetSanctionMonotonicNow);

    Future<void> openScreen(WidgetTester tester) => open<TicketWithdrawalExit>(
      tester,
      TicketAccountWithdrawalScreen(gateway: gateway, newRequestId: nextId),
    );

    testWidgets('the same two confirmations as in the app come BEFORE the '
        'server is called', (tester) async {
      calls.answers.add(<String, Object?>{
        'status': 'deleted',
        'repeated': false,
      });
      await openScreen(tester);

      await tapKey(tester, 'ticket-withdrawal-submit');
      expect(
        find.text(AccountManagementScreen.withdrawalFirstConfirmTitle),
        findsOneWidget,
      );
      expect(
        find.text(AccountManagementScreen.withdrawalFirstConfirmBody),
        findsOneWidget,
      );
      expect(calls.requests, isEmpty);

      await tapKey(tester, 'ticket-withdrawal-confirm-1');
      expect(
        find.text(AccountManagementScreen.withdrawalFinalConfirmBody),
        findsOneWidget,
      );
      expect(calls.requests, isEmpty);

      await tapKey(tester, 'ticket-withdrawal-confirm-2');
      final request = calls.requests.single;
      expect(request.name, 'rightsTicketAction');
      expect(request.payload['action'], 'account_withdrawal');
      expect(request.payload['ticket'], withdrawalTicket);
      expect(request.payload['confirm'], 'DELETE_MY_ACCOUNT');
      expect(request.payload['clientRequestId'], 'request-id-0000000000');

      expect(_key('ticket-withdrawal-done'), findsOneWidget);
      expect(_key('ticket-withdrawal-submit'), findsNothing);
      // Every ticket is gone with the account.
      for (final purpose in RightsTicketPurpose.values) {
        expect(gateway.tickets.has(purpose), isFalse);
      }
      for (final value in allTicketValues) {
        expect(find.textContaining(value), findsNothing);
      }

      await tapKey(tester, 'ticket-withdrawal-close');
      expect(exits, [TicketWithdrawalExit.deleted]);
    });

    testWidgets('cancelling either confirmation sends nothing', (tester) async {
      await openScreen(tester);
      await tapKey(tester, 'ticket-withdrawal-submit');
      await tester.tap(find.text('취소'));
      await flush(tester);
      await tapKey(tester, 'ticket-withdrawal-submit');
      await tapKey(tester, 'ticket-withdrawal-confirm-1');
      await tester.tap(find.text('취소'));
      await flush(tester);

      expect(calls.requests, isEmpty);
      expect(gateway.canWithdrawAccount, isTrue);
      expect(_key('ticket-withdrawal-done'), findsNothing);
    });

    testWidgets('a lost answer: the retry sends the SAME request id and does '
        'not ask to confirm again', (tester) async {
      calls.answers.addAll([
        StateError('timeout'),
        <String, Object?>{'status': 'deleted', 'repeated': true},
      ]);
      await openScreen(tester);
      await tapKey(tester, 'ticket-withdrawal-submit');
      await tapKey(tester, 'ticket-withdrawal-confirm-1');
      await tapKey(tester, 'ticket-withdrawal-confirm-2');
      expect(_key('ticket-withdrawal-failed'), findsOneWidget);
      expect(_key('ticket-withdrawal-done'), findsNothing);

      await tapKey(tester, 'ticket-withdrawal-submit');
      expect(_key('ticket-withdrawal-confirm-1'), findsNothing);
      expect(
        [
          for (final request in calls.requests)
            request.payload['clientRequestId'],
        ],
        ['request-id-0000000000', 'request-id-0000000000'],
      );
      expect(_key('ticket-withdrawal-done'), findsOneWidget);
    });

    testWidgets('a used / expired ticket: a clear message and back to the '
        'mailbox confirmation', (tester) async {
      calls.answers.add(
        rightsError('permission-denied', 'rights_ticket_invalid'),
      );
      await openScreen(tester);
      await tapKey(tester, 'ticket-withdrawal-submit');
      await tapKey(tester, 'ticket-withdrawal-confirm-1');
      await tapKey(tester, 'ticket-withdrawal-confirm-2');

      expect(
        find.text(
          const RightsException(RightsFailure.ticketInvalid).userMessage,
        ),
        findsOneWidget,
      );
      expect(_key('ticket-withdrawal-submit'), findsNothing);
      await tapKey(tester, 'ticket-withdrawal-reconfirm');
      expect(exits, [TicketWithdrawalExit.reconfirmMailbox]);
      expect(calls.requests, hasLength(1));
    });
  });
}
