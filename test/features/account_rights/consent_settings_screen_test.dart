import 'dart:async';
import 'dart:io';

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/account_rights/models/consent_state.dart';
import 'package:seolleyeon/features/account_rights/screens/consent_settings_screen.dart';
import 'package:seolleyeon/features/account_rights/services/rights_gateway.dart';
import 'package:seolleyeon/features/account_sanction/models/account_sanction.dart';

import 'rights_test_support.dart';

// OWNER-Q-04 / RIGHTS-C3: the consent settings screen shows the SERVER's
// state and nothing else. A switch moves only when the server answered.

class _Gateway implements RightsGateway {
  @override
  final bool usesTickets = false;
  @override
  bool canReadConsents = true;
  @override
  bool canChangeConsents = true;
  @override
  bool canSendPrivacyInquiry = true;

  /// Answers of the reads / changes, in order: a server map, a
  /// [RightsFailure], or a [Completer] the test completes later.
  final List<Object> reads = <Object>[];
  final List<Object> changes = <Object>[];
  int readCalls = 0;
  final List<Map<String, bool>> changeCalls = <Map<String, bool>>[];

  Future<T> _answer<T>(Object answer, T? Function(Object? raw) parse) async {
    final resolved = answer is Completer<Object> ? await answer.future : answer;
    if (resolved is RightsFailure) throw RightsException(resolved);
    return parse(resolved)!;
  }

  @override
  Future<ConsentState> readConsentState() {
    readCalls += 1;
    return _answer(reads.removeAt(0), ConsentState.fromCallable);
  }

  @override
  Future<ConsentChangeResult> changeOptionalConsents(
    Map<String, bool> changes,
  ) {
    changeCalls.add(Map<String, bool>.of(changes));
    return _answer(this.changes.removeAt(0), ConsentChangeResult.fromCallable);
  }

  @override
  Future<PrivacyInquiryReceipt> submitPrivacyInquiry({
    required String clientRequestId,
    required PrivacyInquiryCategory category,
    required String content,
  }) => throw UnimplementedError();
}

Map<String, Object?> _changed(Map<String, Object?> state) => <String, Object?>{
  'status': 'updated',
  'changed': const <String>[],
  'state': state,
};

Finder _key(String key) => find.byKey(ValueKey(key));

void main() {
  final opened = <Uri>[];
  final exits = <Object?>[];

  setUp(() {
    opened.clear();
    exits.clear();
  });

  Future<void> pump(WidgetTester tester, RightsGateway gateway) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Builder(
          builder: (context) => Center(
            child: TextButton(
              onPressed: () async {
                exits.add(
                  await Navigator.of(context).push<ConsentSettingsExit>(
                    CupertinoPageRoute<ConsentSettingsExit>(
                      builder: (_) => ConsentSettingsScreen(
                        gateway: gateway,
                        openExternal: (uri) async => opened.add(uri),
                      ),
                    ),
                  ),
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
  }

  /// Taps the link under [key] (the keyed row is wider than its button).
  Future<void> tapKey(WidgetTester tester, String key) async {
    final button = find.descendant(
      of: _key(key),
      matching: find.byType(CupertinoButton),
    );
    await tester.ensureVisible(button);
    await tester.pump();
    await tester.tap(button);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 600));
    await flush(tester);
  }

  Future<void> tapSwitch(WidgetTester tester, String id) async {
    await tester.ensureVisible(_key('consent-switch-$id'));
    await tester.pump();
    await tester.tap(_key('consent-switch-$id'));
    await tester.pump();
  }

  bool switchValue(WidgetTester tester, String id) =>
      tester.widget<CupertinoSwitch>(_key('consent-switch-$id')).value;

  bool switchEnabled(WidgetTester tester, String id) =>
      tester.widget<CupertinoSwitch>(_key('consent-switch-$id')).onChanged !=
      null;

  String statusOf(WidgetTester tester, String id) =>
      tester.widget<Text>(_key('consent-status-$id')).data!;

  testWidgets('nothing is shown before the server answered: no switch from a '
      'device copy', (tester) async {
    final pending = Completer<Object>();
    final gateway = _Gateway()..reads.add(pending);
    await pump(tester, gateway);

    expect(_key('consent-loading'), findsOneWidget);
    expect(find.byType(CupertinoSwitch), findsNothing);

    pending.complete(consentStateAnswer());
    await flush(tester);
    expect(_key('consent-loading'), findsNothing);
    expect(find.byType(CupertinoSwitch), findsNWidgets(3));
    expect(gateway.readCalls, 1);
  });

  testWidgets('required and optional items with the server\'s state and '
      'date; required ones have no switch and lead to account withdrawal', (
    tester,
  ) async {
    final gateway = _Gateway()..reads.add(consentStateAnswer());
    await pump(tester, gateway);

    for (final id in [
      'termsOfService',
      'privacyPolicy',
      'kakaoNamePhone',
      'ageOver20',
    ]) {
      expect(_key('consent-item-$id'), findsOneWidget);
      expect(_key('consent-switch-$id'), findsNothing);
      expect(statusOf(tester, id), startsWith('동의함 · '));
    }
    expect(statusOf(tester, 'marketing'), startsWith('동의함 · '));
    // No date on record: none is invented.
    expect(statusOf(tester, 'email'), '동의하지 않음');
    expect(switchValue(tester, 'marketing'), isTrue);
    expect(switchValue(tester, 'push'), isTrue);
    expect(switchValue(tester, 'email'), isFalse);
    // `email` is not agreed and cannot be agreed to here: no way to tap it.
    expect(switchEnabled(tester, 'email'), isFalse);
    expect(switchEnabled(tester, 'marketing'), isTrue);

    expect(_key('consent-required-explanation'), findsOneWidget);
    await tapKey(tester, 'consent-account-withdrawal');
    expect(exits, [ConsentSettingsExit.accountWithdrawal]);
  });

  testWidgets('a withdrawal is ONE call; the switch shows what the server '
      'answered, with a result line', (tester) async {
    final answer = Completer<Object>();
    final gateway = _Gateway()
      ..reads.add(consentStateAnswer())
      ..changes.add(answer);
    await pump(tester, gateway);

    await tapSwitch(tester, 'marketing');
    expect(gateway.changeCalls, [
      {'marketing': false},
    ]);
    // On its way: no optimistic value, and no second change meanwhile.
    expect(_key('consent-switch-marketing'), findsNothing);
    expect(switchEnabled(tester, 'push'), isFalse);
    expect(_key('consent-result'), findsNothing);

    answer.complete(_changed(consentStateAnswer(marketing: 'withdrawn')));
    await flush(tester);
    expect(switchValue(tester, 'marketing'), isFalse);
    expect(statusOf(tester, 'marketing'), startsWith('철회함'));
    expect(_key('consent-result'), findsOneWidget);
    expect(gateway.changeCalls, hasLength(1));
    expect(gateway.readCalls, 1, reason: 'the answer carries the state');
  });

  testWidgets('the server\'s answer wins over the tapped value', (
    tester,
  ) async {
    final gateway = _Gateway()
      ..reads.add(consentStateAnswer())
      // The server answers "still agreed" (e.g. changed elsewhere meanwhile).
      ..changes.add(_changed(consentStateAnswer()));
    await pump(tester, gateway);

    await tapSwitch(tester, 'push');
    await flush(tester);
    expect(switchValue(tester, 'push'), isTrue);
  });

  testWidgets('a failed change leaves the server value, says so and retries '
      'exactly that change', (tester) async {
    final gateway = _Gateway()
      ..reads.add(consentStateAnswer())
      ..changes.addAll([
        RightsFailure.retryLater,
        _changed(consentStateAnswer(marketing: 'withdrawn')),
      ]);
    await pump(tester, gateway);

    await tapSwitch(tester, 'marketing');
    await flush(tester);
    expect(switchValue(tester, 'marketing'), isTrue, reason: 'not changed');
    expect(_key('consent-change-failed'), findsOneWidget);
    expect(_key('consent-result'), findsNothing);

    await tapKey(tester, 'consent-retry');
    expect(gateway.changeCalls, [
      {'marketing': false},
      {'marketing': false},
    ]);
    expect(switchValue(tester, 'marketing'), isFalse);
    expect(_key('consent-change-failed'), findsNothing);
    expect(_key('consent-result'), findsOneWidget);
  });

  testWidgets('agreeing again is refused by the daily limit: its own '
      'message, no retry button', (tester) async {
    final gateway = _Gateway()
      ..reads.add(consentStateAnswer(marketing: 'withdrawn'))
      ..changes.add(RightsFailure.consentRateLimited);
    await pump(tester, gateway);

    await tapSwitch(tester, 'marketing');
    await flush(tester);
    expect(gateway.changeCalls, [
      {'marketing': true},
    ]);
    expect(switchValue(tester, 'marketing'), isFalse);
    expect(
      find.text(
        const RightsException(RightsFailure.consentRateLimited).userMessage,
      ),
      findsOneWidget,
    );
    expect(_key('consent-retry'), findsNothing);
  });

  testWidgets('a required consent refused by the server leads to account '
      'withdrawal', (tester) async {
    final gateway = _Gateway()
      ..reads.add(consentStateAnswer())
      ..changes.add(RightsFailure.requiredConsentNeedsWithdrawal);
    await pump(tester, gateway);

    await tapSwitch(tester, 'marketing');
    await flush(tester);
    await tapKey(tester, 'consent-failure-withdrawal');
    expect(exits, [ConsentSettingsExit.accountWithdrawal]);
  });

  testWidgets('a failed load: no switches, a retry that reads again', (
    tester,
  ) async {
    final gateway = _Gateway()
      ..reads.addAll([RightsFailure.retryLater, consentStateAnswer()]);
    await pump(tester, gateway);

    expect(_key('consent-load-failed'), findsOneWidget);
    expect(find.byType(CupertinoSwitch), findsNothing);

    await tapKey(tester, 'consent-retry');
    expect(gateway.readCalls, 2);
    expect(find.byType(CupertinoSwitch), findsNWidgets(3));
  });

  testWidgets('the support page and address are offered', (tester) async {
    final gateway = _Gateway()..reads.add(consentStateAnswer());
    await pump(tester, gateway);

    await tapKey(tester, 'consent-support');
    expect(opened.single.toString(), 'https://seolleyeon.com/support');
    expect(
      tester.widget<SelectableText>(_key('consent-support-email')).data,
      'support@seolleyeon.com',
    );
  });

  test('the settings entry opens the server-backed screen (source '
      'contract)', () {
    final router = File('lib/router/app_router.dart').readAsStringSync();
    expect(
      router,
      contains('ConsentSettingsScreen(gateway: SessionRightsGateway())'),
    );
    expect(
      router,
      contains('PrivacyRightsInquiryScreen(gateway: SessionRightsGateway())'),
    );
    final settings = File(
      'lib/features/profile/screens/settings_screen.dart',
    ).readAsStringSync();
    expect(settings, contains('RouteNames.consentSettings'));
    expect(settings, contains('RouteNames.privacyRightsInquiry'));
    // A required consent is withdrawn by leaving the service.
    expect(
      settings,
      contains('if (exit == ConsentSettingsExit.accountWithdrawal) {'),
    );
    // The screen keeps no consent value of its own between visits.
    final screen = File(
      'lib/features/account_rights/screens/consent_settings_screen.dart',
    ).readAsStringSync();
    expect(screen, isNot(contains('SharedPreferences')));
    expect(screen, isNot(contains('StorageService')));
  });

  group('with tickets (a sanctioned account without a session)', () {
    var monotonic = Duration.zero;
    setUp(() {
      monotonic = Duration.zero;
      sanctionMonotonicNow = () => monotonic;
    });
    tearDown(resetSanctionMonotonicNow);

    testWidgets('one read and one change; after the change the switches are '
        'off limits and a note says why', (tester) async {
      final calls = FakeRightsCalls()
        ..answers.addAll([
          consentStateAnswer(),
          _changed(consentStateAnswer(marketing: 'withdrawn')),
        ]);
      final gateway = TicketRightsGateway(
        tickets: refusalWithRights().rightsTickets!,
        call: calls.call,
      );
      await pump(tester, gateway);

      expect(calls.sentTickets, [consentReadTicket]);
      expect(switchEnabled(tester, 'marketing'), isTrue);

      await tapSwitch(tester, 'marketing');
      await flush(tester);
      expect(calls.sentTickets, [consentReadTicket, consentChangeTicket]);
      expect(switchValue(tester, 'marketing'), isFalse);
      // The change ticket is spent.
      expect(switchEnabled(tester, 'push'), isFalse);
      expect(_key('consent-ticket-note'), findsOneWidget);

      // No ticket is on the screen.
      for (final value in allTicketValues) {
        expect(find.textContaining(value), findsNothing);
      }
    });

    testWidgets('a used or expired ticket: a clear message and back to the '
        'mailbox confirmation, nothing else', (tester) async {
      final calls = FakeRightsCalls()
        ..answers.add(
          rightsError('permission-denied', 'rights_ticket_invalid'),
        );
      final gateway = TicketRightsGateway(
        tickets: refusalWithRights().rightsTickets!,
        call: calls.call,
      );
      await pump(tester, gateway);

      expect(_key('consent-load-failed'), findsOneWidget);
      expect(
        find.text(
          const RightsException(RightsFailure.ticketInvalid).userMessage,
        ),
        findsOneWidget,
      );
      expect(_key('consent-retry'), findsNothing);
      expect(_key('consent-account-withdrawal'), findsNothing);

      await tapKey(tester, 'consent-reconfirm');
      expect(exits, [ConsentSettingsExit.reconfirmMailbox]);
      expect(
        calls.requests,
        hasLength(1),
        reason: 'the ticket was not re-sent',
      );
    });
  });
}
