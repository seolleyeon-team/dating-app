import 'dart:async';
import 'dart:io';

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/account_rights/screens/consent_settings_screen.dart';
import 'package:seolleyeon/features/account_rights/screens/privacy_rights_inquiry_screen.dart';
import 'package:seolleyeon/features/account_rights/screens/ticket_account_withdrawal_screen.dart';
import 'package:seolleyeon/features/account_sanction/models/account_sanction.dart';
import 'package:seolleyeon/features/account_sanction/screens/account_sanction_screen.dart';
import 'package:seolleyeon/features/account_sanction/services/account_state_refresh_service.dart';
import 'package:seolleyeon/features/account_sanction/services/safety_appeal_service.dart';
import 'package:seolleyeon/features/account_sanction/services/sign_in_refusal_memory.dart';
import 'package:seolleyeon/router/route_names.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../account_rights/rights_test_support.dart';

// OWNER-Q-01 / RIGHTS-C5: a sanctioned account WITHOUT a session keeps its
// rights through purpose-bound tickets — withdraw, read / change optional
// consents, read the result of its own appeal, send a privacy inquiry — and
// reaches nothing else of the service.

class _Env implements AccountSanctionEnvironment {
  int reads = 0;
  int refreshCalls = 0;
  int signOuts = 0;
  int refusedSessionDrops = 0;

  @override
  Future<Map<String, dynamic>?> readOwnAccount() async {
    reads += 1;
    return null;
  }

  @override
  Stream<Map<String, dynamic>?> watchOwnAccount() => const Stream.empty();

  @override
  Stream<bool> watchSession() => const Stream.empty();

  @override
  Future<AccountStateRefreshOutcome> refreshAccountState() async {
    refreshCalls += 1;
    return const AccountStateRefreshOutcome.unknown();
  }

  @override
  Future<void> signOut() async => signOuts += 1;

  @override
  Future<void> dropRefusedSession() async => refusedSessionDrops += 1;
}

class _AppealGateway implements SafetyAppealGateway {
  final List<String> ticketValues = [];

  @override
  Future<void> submitForSignedInAccount({required String text}) async {}

  @override
  Future<void> submitWithTicket({
    required SafetyAppealTicket ticket,
    required String text,
  }) async {
    ticketValues.add(ticket.value);
  }
}

Finder _key(String key) => find.byKey(ValueKey(key));

void main() {
  late _Env env;
  late FakeRightsCalls calls;
  late List<String> pushedRoutes;
  late List<Object?> routeArguments;
  var monotonic = Duration.zero;

  setUp(() {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    SignInRefusalMemory.clear();
    env = _Env();
    calls = FakeRightsCalls();
    pushedRoutes = <String>[];
    routeArguments = <Object?>[];
    monotonic = Duration.zero;
    sanctionMonotonicNow = () => monotonic;
  });
  tearDown(resetSanctionMonotonicNow);

  Future<void> pump(
    WidgetTester tester, {
    SanctionSignInRefusal? refusal,
    bool refusedWithoutDetails = false,
  }) async {
    await tester.pumpWidget(
      MaterialApp(
        onGenerateInitialRoutes: (_) => [
          MaterialPageRoute<void>(
            builder: (_) => AccountSanctionScreen(
              refusal: refusal,
              refusedWithoutDetails: refusedWithoutDetails,
              environment: env,
              appealGateway: _AppealGateway(),
              rightsCall: calls.call,
              openExternal: (_) async {},
            ),
          ),
        ],
        onGenerateRoute: (settings) {
          pushedRoutes.add(settings.name ?? '');
          routeArguments.add(settings.arguments);
          return MaterialPageRoute<void>(
            settings: settings,
            builder: (_) => Scaffold(body: Text('route:${settings.name}')),
          );
        },
      ),
    );
    for (var i = 0; i < 4; i++) {
      await tester.pump();
    }
  }

  Future<void> settle(WidgetTester tester) async {
    for (var i = 0; i < 4; i++) {
      await tester.pump();
    }
    await tester.pump(const Duration(milliseconds: 600));
    for (var i = 0; i < 4; i++) {
      await tester.pump();
    }
  }

  Future<void> tapKey(WidgetTester tester, String key) async {
    final finder = _key(key).last;
    await tester.ensureVisible(finder);
    await tester.pump();
    await tester.tap(finder);
    await settle(tester);
  }

  /// Taps the button inside a keyed link row of a pushed rights screen.
  Future<void> tapLink(WidgetTester tester, String key) async {
    final button = find.descendant(
      of: _key(key),
      matching: find.byType(CupertinoButton),
    );
    await tester.ensureVisible(button);
    await tester.pump();
    await tester.tap(button);
    await settle(tester);
  }

  testWidgets('a refusal with tickets offers exactly the five rights and '
      'calls nothing that needs a session', (tester) async {
    await pump(tester, refusal: refusalWithRights());

    expect(_key('account-sanction-ticket-rights-intro'), findsOneWidget);
    expect(_key('account-sanction-appeal'), findsOneWidget);
    expect(_key('account-sanction-appeal-result'), findsOneWidget);
    expect(_key('account-sanction-consents'), findsOneWidget);
    expect(_key('account-sanction-privacy-inquiry'), findsOneWidget);
    expect(_key('account-sanction-ticket-withdrawal'), findsOneWidget);
    // What needs a session is not offered.
    expect(_key('account-sanction-account-management'), findsNothing);
    expect(_key('account-sanction-notification-settings'), findsNothing);
    expect(_key('account-sanction-privacy-settings'), findsNothing);
    expect(_key('account-sanction-terms'), findsNothing);

    expect(env.reads, 0);
    expect(env.refreshCalls, 0);
    expect(calls.requests, isEmpty, reason: 'nothing is spent by looking');
    for (final value in allTicketValues) {
      expect(find.textContaining(value), findsNothing);
    }
  });

  // Review F4: a second tap of the same mail link is refused WITHOUT
  // details (the link is spent) and replaces the stack. The tickets of the
  // first tap are still valid and must stay usable, like the appeal ticket.
  group('a second tap of the same link (refused without details)', () {
    testWidgets('the rights tickets of the first refusal are carried into '
        'the "without details" screen and are still sent', (tester) async {
      final first = refusalWithRights();
      // What the first presentation does.
      SignInRefusalMemory.remember(first);
      calls.answers.add(<String, Object?>{
        'receiptNumber': 'PR-20261223-0043',
        'duplicate': false,
      });

      await pump(
        tester,
        refusal: SignInRefusalMemory.held(),
        refusedWithoutDetails: true,
      );

      expect(_key('account-sanction-refused-retry-later'), findsOneWidget);
      // The notice of the earlier refusal is not repeated.
      expect(_key('account-sanction-headline'), findsNothing);
      expect(_key('account-sanction-ticket-rights-intro'), findsOneWidget);
      expect(_key('account-sanction-consents'), findsOneWidget);
      expect(_key('account-sanction-privacy-inquiry'), findsOneWidget);
      expect(_key('account-sanction-ticket-withdrawal'), findsOneWidget);
      expect(calls.requests, isEmpty);
      for (final value in allTicketValues) {
        expect(find.textContaining(value), findsNothing);
      }

      await tapKey(tester, 'account-sanction-privacy-inquiry');
      await tester.enterText(
        _key('privacy-inquiry-content'),
        '제재 사유를 알고 싶습니다.',
      );
      await tester.pump();
      await tapKey(tester, 'privacy-inquiry-submit');
      expect(calls.requests.single.payload['ticket'], privacyInquiryTicket);
      expect(find.textContaining('PR-20261223-0043'), findsOneWidget);
    });

    testWidgets('a ticket that was spent on the first screen is not offered '
        'again on the second', (tester) async {
      final first = refusalWithRights();
      SignInRefusalMemory.remember(first);
      first.rightsTickets!.discard(RightsTicketPurpose.privacyInquiry);

      await pump(
        tester,
        refusal: SignInRefusalMemory.held(),
        refusedWithoutDetails: true,
      );
      expect(_key('account-sanction-privacy-inquiry'), findsNothing);
      expect(_key('account-sanction-ticket-withdrawal'), findsOneWidget);
    });

    testWidgets('30 minutes after the first refusal nothing is carried over', (
      tester,
    ) async {
      SignInRefusalMemory.remember(refusalWithRights());
      monotonic += const Duration(minutes: 31);

      expect(SignInRefusalMemory.held(), isNull);
      await pump(
        tester,
        refusal: SignInRefusalMemory.held(),
        refusedWithoutDetails: true,
      );
      expect(_key('account-sanction-refused-retry-later'), findsOneWidget);
      expect(_key('account-sanction-ticket-rights-intro'), findsNothing);
      expect(_key('account-sanction-ticket-withdrawal'), findsNothing);
      expect(_key('account-sanction-appeal'), findsNothing);
    });
  });

  testWidgets('a deleted account (re-join restriction): only the appeal '
      'result and the inquiry', (tester) async {
    await pump(tester, refusal: refusalWithRights(accountExists: false));

    expect(_key('account-sanction-appeal-result'), findsOneWidget);
    expect(_key('account-sanction-privacy-inquiry'), findsOneWidget);
    expect(_key('account-sanction-consents'), findsNothing);
    expect(_key('account-sanction-ticket-withdrawal'), findsNothing);
  });

  testWidgets('the own appeal result is read once with its ticket', (
    tester,
  ) async {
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
    await pump(tester, refusal: refusalWithRights());

    await tapKey(tester, 'account-sanction-appeal-result');
    expect(calls.requests.single.payload['action'], 'appeal_result');
    expect(calls.sentTickets, [appealResultTicket]);
    expect(_key('account-sanction-appeal-rejected'), findsOneWidget);
    // Single use: the row is gone, the result stays.
    expect(_key('account-sanction-appeal-result'), findsNothing);
  });

  testWidgets('no appeal on record is said plainly', (tester) async {
    calls.answers.add(<String, Object?>{
      'serverNow': 1796500000000,
      'sanction': null,
      'appeal': null,
    });
    await pump(tester, refusal: refusalWithRights());
    await tapKey(tester, 'account-sanction-appeal-result');
    expect(_key('account-sanction-appeal-none'), findsOneWidget);
  });

  testWidgets('consents: read and withdraw with tickets on an anonymous '
      'route', (tester) async {
    calls.answers.addAll([
      consentStateAnswer(),
      <String, Object?>{
        'status': 'updated',
        'changed': ['marketing'],
        'state': consentStateAnswer(marketing: 'withdrawn'),
      },
    ]);
    await pump(tester, refusal: refusalWithRights());

    await tapKey(tester, 'account-sanction-consents');
    expect(find.byType(ConsentSettingsScreen), findsOneWidget);
    expect(pushedRoutes, isEmpty, reason: 'no named route, no arguments');

    await tester.ensureVisible(_key('consent-switch-marketing'));
    await tester.pump();
    await tester.tap(_key('consent-switch-marketing'));
    await settle(tester);
    expect(calls.sentTickets, [consentReadTicket, consentChangeTicket]);
    expect(calls.requests.last.payload['changes'], {'marketing': false});
    expect(
      tester.widget<CupertinoSwitch>(_key('consent-switch-marketing')).value,
      isFalse,
    );
  });

  testWidgets('a used / expired consent ticket: clear message, then back to '
      'the mailbox confirmation and nowhere else', (tester) async {
    calls.answers.add(
      rightsError('permission-denied', 'rights_ticket_invalid'),
    );
    await pump(tester, refusal: refusalWithRights());

    await tapKey(tester, 'account-sanction-consents');
    expect(_key('consent-load-failed'), findsOneWidget);
    await tapLink(tester, 'consent-reconfirm');

    expect(env.refusedSessionDrops, 1);
    expect(env.signOuts, 0);
    expect(pushedRoutes, [RouteNames.terms]);
    expect(routeArguments, [null]);
  });

  testWidgets('the privacy inquiry goes out with its ticket and shows the '
      'receipt', (tester) async {
    calls.answers.add(<String, Object?>{
      'receiptNumber': 'PR-20261223-0042',
      'duplicate': false,
    });
    await pump(tester, refusal: refusalWithRights());

    await tapKey(tester, 'account-sanction-privacy-inquiry');
    expect(find.byType(PrivacyRightsInquiryScreen), findsOneWidget);
    await tester.enterText(_key('privacy-inquiry-content'), '제재 사유를 알고 싶습니다.');
    await tester.pump();
    await tapKey(tester, 'privacy-inquiry-submit');

    final request = calls.requests.single;
    expect(request.payload['action'], 'privacy_inquiry');
    expect(request.payload['ticket'], privacyInquiryTicket);
    expect(request.payload['category'], 'sanction');
    expect(
      RegExp(
        r'^[A-Za-z0-9][A-Za-z0-9_-]{15,63}$',
      ).hasMatch(request.payload['clientRequestId'] as String),
      isTrue,
    );
    expect(find.textContaining('PR-20261223-0042'), findsOneWidget);
    expect(pushedRoutes, isEmpty);

    // Review F3: the receipt was shown — back on the sanction screen the
    // inquiry row is gone (no second inquiry is composed and then refused);
    // the other rights stay.
    await tapKey(tester, 'privacy-inquiry-done');
    expect(find.byType(PrivacyRightsInquiryScreen), findsNothing);
    expect(_key('account-sanction-privacy-inquiry'), findsNothing);
    expect(_key('account-sanction-ticket-withdrawal'), findsOneWidget);
    expect(calls.requests, hasLength(1));
  });

  testWidgets('withdrawal with the ticket: confirmed twice, then nothing of '
      'the refusal is left and the app returns to its start', (tester) async {
    calls.answers.add(<String, Object?>{
      'status': 'deleted',
      'repeated': false,
    });
    // Review F2: an inquiry draft that was left on this device goes too.
    SharedPreferences.setMockInitialValues(<String, Object>{
      'support_draft_v1_inquiry': 'a draft that was never confirmed',
      'support_draft_v1_issue_report': 'another one',
    });
    final refusal = refusalWithRights();
    SignInRefusalMemory.remember(refusal);
    await pump(tester, refusal: refusal);

    await tapKey(tester, 'account-sanction-ticket-withdrawal');
    expect(find.byType(TicketAccountWithdrawalScreen), findsOneWidget);
    await tapKey(tester, 'ticket-withdrawal-submit');
    await tapKey(tester, 'ticket-withdrawal-confirm-1');
    expect(calls.requests, isEmpty);
    await tapKey(tester, 'ticket-withdrawal-confirm-2');
    expect(calls.requests.single.payload['action'], 'account_withdrawal');
    expect(calls.requests.single.payload['ticket'], withdrawalTicket);
    expect(calls.requests.single.payload['confirm'], 'DELETE_MY_ACCOUNT');

    await tapKey(tester, 'ticket-withdrawal-close');
    await tester.runAsync(() => Future<void>.delayed(Duration.zero));
    await settle(tester);
    expect(SignInRefusalMemory.held(), isNull);
    expect((await SharedPreferences.getInstance()).getKeys(), isEmpty);
    expect(env.refusedSessionDrops, 1);
    expect(pushedRoutes, [RouteNames.terms]);
    expect(routeArguments, [null]);
  });

  testWidgets('30 minutes later (monotonic) nothing is sent: the screen '
      'offers the mailbox confirmation again', (tester) async {
    await pump(tester, refusal: refusalWithRights());
    expect(_key('account-sanction-consents'), findsOneWidget);

    monotonic = const Duration(minutes: 30);
    // Any rebuild shows it; a tap on a stale row sends nothing either.
    await tapKey(tester, 'account-sanction-appeal-result');
    expect(calls.requests, isEmpty);
    expect(_key('account-sanction-tickets-over'), findsOneWidget);
    expect(_key('account-sanction-consents'), findsNothing);
    expect(_key('account-sanction-ticket-withdrawal'), findsNothing);
    expect(_key('account-sanction-appeal'), findsNothing);

    await tapKey(tester, 'account-sanction-reconfirm');
    expect(env.refusedSessionDrops, 1);
    expect(pushedRoutes, [RouteNames.terms]);
  });

  testWidgets('a refusal without rights tickets keeps the hosted guidance '
      'and offers no in-app rights rows', (tester) async {
    final appealOnly = SanctionSignInRefusal.fromDetails(<String, Object?>{
      'detail': 'rejoin_restricted',
      'sanction': <String, Object?>{
        'kind': 'suspension',
        'categoryCode': 'harassment',
        'endsAtMs': null,
      },
    })!;
    await pump(tester, refusal: appealOnly);

    expect(_key('account-sanction-ticket-rights-intro'), findsNothing);
    expect(_key('account-sanction-tickets-over'), findsNothing);
    expect(_key('account-sanction-consents'), findsNothing);
    expect(_key('account-sanction-ticket-withdrawal'), findsNothing);
    expect(_key('account-sanction-sessionless-guidance'), findsOneWidget);
    expect(_key('account-sanction-account-deletion-guide'), findsOneWidget);
  });

  test('source contract: the screen hands tickets over as objects on '
      'anonymous routes and never logs', () {
    final source = File(
      'lib/features/account_sanction/screens/account_sanction_screen.dart',
    ).readAsStringSync();
    expect(RegExp(r'\b(print|log|debugPrint)\(').hasMatch(source), isFalse);
    expect(source, isNot(contains('arguments:')));
    // The only named routes are the ones without any data.
    expect(
      RegExp(
        r'pushNamed(AndRemoveUntil)?\(\s*RouteNames\.(\w+)',
      ).allMatches(source).map((match) => match.group(2)).toSet(),
      {
        'splash',
        'terms',
        'notificationSettings',
        'termsWebview',
        'accountManagement',
      },
    );
  });
}
