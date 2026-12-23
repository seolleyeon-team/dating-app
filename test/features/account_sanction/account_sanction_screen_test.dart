import 'dart:io';

import 'package:cloud_firestore/cloud_firestore.dart' show Timestamp;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/account_sanction/models/account_sanction.dart';
import 'package:seolleyeon/features/account_sanction/screens/account_sanction_screen.dart';
import 'package:seolleyeon/features/account_sanction/screens/safety_appeal_form_screen.dart';
import 'package:seolleyeon/features/account_sanction/services/account_state_refresh_service.dart';
import 'package:seolleyeon/features/account_sanction/services/safety_appeal_service.dart';
import 'package:seolleyeon/features/account_sanction/services/sign_in_refusal_memory.dart';
import 'package:seolleyeon/models/account_setup_state.dart';
import 'package:seolleyeon/router/route_names.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../support/fake_auth_session.dart';

// M5-client: the only screen a sanctioned account sees, and its appeal form.

const String _ticketValue = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE';
final DateTime _now = DateTime(2026, 12, 6, 12);

/// The monotonic clock of the feature (never the wall clock). Tests move it.
Duration _monotonic = Duration.zero;

class _FakeEnvironment implements AccountSanctionEnvironment {
  Map<String, dynamic>? account;
  Object? readError;
  int reads = 0;
  int signOuts = 0;
  int refusedSessionDrops = 0;

  @override
  Future<Map<String, dynamic>?> readOwnAccount() async {
    reads += 1;
    final error = readError;
    if (error != null) throw error;
    return account;
  }

  // The live sources are quiet here; account_sanction_live_state_test.dart
  // drives them.
  @override
  Stream<Map<String, dynamic>?> watchOwnAccount() =>
      const Stream<Map<String, dynamic>?>.empty();

  @override
  Stream<bool> watchSession() => const Stream<bool>.empty();

  @override
  Future<AccountStateRefreshOutcome> refreshAccountState() async =>
      const AccountStateRefreshOutcome.unknown();

  @override
  Future<void> signOut() async => signOuts += 1;

  @override
  Future<void> dropRefusedSession() async => refusedSessionDrops += 1;
}

class _FakeGateway implements SafetyAppealGateway {
  final List<String> signedInTexts = [];
  final List<(String, String)> ticketCalls = [];
  SafetyAppealException? failure;

  @override
  Future<void> submitForSignedInAccount({required String text}) async {
    final error = failure;
    if (error != null) throw error;
    signedInTexts.add(text);
  }

  @override
  Future<void> submitWithTicket({
    required SafetyAppealTicket ticket,
    required String text,
  }) async {
    final error = failure;
    if (error != null) throw error;
    ticketCalls.add((ticket.value, text));
  }
}

Map<String, dynamic> _timedSuspension({DateTime? endsAt}) => <String, dynamic>{
  'status': 'suspended',
  'loginDisabled': true,
  'isActive': false,
  'moderationActionType': 'temporary_suspension',
  'moderationCategoryCode': 'harassment',
  'moderationActionedAt': Timestamp.fromDate(DateTime(2026, 12, 1, 8)),
  'suspensionEndsAt': Timestamp.fromDate(
    endsAt ?? DateTime(2026, 12, 20, 18, 5),
  ),
  'moderationAppealChannel': 'in_app_appeal',
  // Never on the real document; must not surface even if it were.
  'moderationReason': 'operator free text',
};

SanctionSignInRefusal _refusal({
  String kind = 'permanent_ban',
  bool withTicket = true,
  DateTime? ticketExpiresAt,
}) {
  return SanctionSignInRefusal.fromDetails(<String, Object?>{
    'detail': 'rejoin_restricted',
    'sanction': <String, Object?>{
      'kind': kind,
      'categoryCode': 'spam_or_fraud',
      'endsAtMs': null,
    },
    if (withTicket)
      'appeal': <String, Object?>{
        'ticket': _ticketValue,
        'expiresAtMs':
            (ticketExpiresAt ?? _now.add(const Duration(minutes: 30)))
                .millisecondsSinceEpoch,
      },
  })!;
}

final List<String> _pushedRoutes = <String>[];

Widget _app({
  required _FakeEnvironment environment,
  required _FakeGateway gateway,
  SanctionSignInRefusal? refusal,
}) {
  _pushedRoutes.clear();
  // No `home`: RouteNames.splash is '/', which `home` would answer.
  return MaterialApp(
    onGenerateInitialRoutes: (_) => [
      MaterialPageRoute<void>(
        builder: (_) => AccountSanctionScreen(
          refusal: refusal,
          environment: environment,
          appealGateway: gateway,
        ),
      ),
    ],
    onGenerateRoute: (settings) {
      _pushedRoutes.add(settings.name ?? '');
      return MaterialPageRoute<void>(
        settings: settings,
        builder: (_) => Scaffold(body: Text('route:${settings.name}')),
      );
    },
  );
}

Future<void> _openForm(WidgetTester tester) async {
  // The screen scrolls; the button may be below the 600 px test surface.
  await tester.ensureVisible(
    find.byKey(const ValueKey('account-sanction-appeal')),
  );
  await tester.pump();
  await tester.tap(find.byKey(const ValueKey('account-sanction-appeal')));
  await tester.pumpAndSettle();
  expect(find.byType(SafetyAppealFormScreen), findsOneWidget);
}

Future<void> _submit(WidgetTester tester, String text) async {
  await tester.enterText(
    find.byKey(const ValueKey('safety-appeal-text')),
    text,
  );
  await tester.pump();
  await tester.tap(find.byKey(const ValueKey('safety-appeal-submit')));
  await tester.pumpAndSettle();
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    SignInRefusalMemory.clear();
    _monotonic = Duration.zero;
    sanctionMonotonicNow = () => _monotonic;
  });

  tearDown(resetSanctionMonotonicNow);

  group('signed-in sanctioned account', () {
    testWidgets('shows the fixed category copy and the end time only', (
      tester,
    ) async {
      final env = _FakeEnvironment()..account = _timedSuspension();
      await tester.pumpWidget(_app(environment: env, gateway: _FakeGateway()));
      await tester.pumpAndSettle();

      expect(find.text('계정 이용이 일시 정지되었어요'), findsOneWidget);
      expect(
        find.text(accountSanctionCategoryCopy['harassment']!),
        findsOneWidget,
      );
      expect(find.text('2026년 12월 20일 18:05'), findsOneWidget);
      expect(find.text('2026년 12월 1일'), findsOneWidget);
      expect(find.textContaining('operator free text'), findsNothing);
      expect(find.textContaining('harassment'), findsNothing);
    });

    testWidgets('an unknown category code shows the general policy copy', (
      tester,
    ) async {
      final env = _FakeEnvironment()
        ..account = (_timedSuspension()..['moderationCategoryCode'] = 'zzz');
      await tester.pumpWidget(_app(environment: env, gateway: _FakeGateway()));
      await tester.pumpAndSettle();

      expect(
        find.text(accountSanctionCategoryCopy['policy_violation']!),
        findsOneWidget,
      );
      expect(find.textContaining('zzz'), findsNothing);
    });

    testWidgets('a permanent ban shows no end time', (tester) async {
      final env = _FakeEnvironment()
        ..account = <String, dynamic>{
          'status': 'banned',
          'moderationActionType': 'permanent_ban',
          'moderationCategoryCode': 'impersonation',
        };
      await tester.pumpWidget(_app(environment: env, gateway: _FakeGateway()));
      await tester.pumpAndSettle();

      expect(find.text('계정 이용이 영구적으로 제한되었어요'), findsOneWidget);
      expect(
        find.byKey(const ValueKey('account-sanction-ends-at')),
        findsNothing,
      );
    });

    // REPLACED (OWNER-Q-08 / T02). Before: "an ended timed suspension is
    // not shown: back to the launch routing" — the screen compared the stored
    // end with the device clock and unlocked by itself. That is forbidden
    // now: only the server's answer unlocks.
    testWidgets('a stored end that looks passed on this device does NOT '
        'unlock: the screen stays locked until the server answers', (
      tester,
    ) async {
      // The stored end is far in the past of any device clock; the server
      // (unreachable in this fake) has not said the restriction is over.
      final env = _FakeEnvironment()
        ..account = _timedSuspension(endsAt: DateTime(2020, 1, 1));
      await tester.pumpWidget(_app(environment: env, gateway: _FakeGateway()));
      await tester.pumpAndSettle();

      expect(_pushedRoutes, isEmpty, reason: 'never back to the app');
      expect(find.byType(AccountSanctionScreen), findsOneWidget);
      expect(find.text('계정 이용이 일시 정지되었어요'), findsOneWidget);
      expect(
        find.byKey(const ValueKey('account-sanction-unconfirmed')),
        findsOne,
      );
      // No countdown is computed on this device.
      expect(
        find.byKey(const ValueKey('account-sanction-remaining')),
        findsNothing,
      );
    });

    // REPLACED. Before: "a failed read offers a retry, never a way in" with
    // a retry of the DOCUMENT read. The document no longer decides anything;
    // the retry asks the server.
    testWidgets('a failed read and an unanswered server: a re-check, never a '
        'way in', (tester) async {
      final env = _FakeEnvironment()..readError = StateError('offline');
      await tester.pumpWidget(_app(environment: env, gateway: _FakeGateway()));
      await tester.pumpAndSettle();

      expect(
        find.byKey(const ValueKey('account-sanction-unconfirmed')),
        findsOne,
      );
      expect(find.byKey(const ValueKey('account-sanction-recheck')), findsOne);
      expect(find.text('지금은 이 계정을 이용할 수 없어요'), findsOneWidget);
      expect(_pushedRoutes, isEmpty);

      await tester.tap(find.byKey(const ValueKey('account-sanction-recheck')));
      await tester.pumpAndSettle();
      // Still unanswered: still locked.
      expect(find.byType(AccountSanctionScreen), findsOneWidget);
      expect(_pushedRoutes, isEmpty);
    });

    testWidgets('only the settings, withdrawal and sign-out leave the screen', (
      tester,
    ) async {
      final env = _FakeEnvironment()..account = _timedSuspension();
      await tester.pumpWidget(_app(environment: env, gateway: _FakeGateway()));
      await tester.pumpAndSettle();

      // Back does not leave.
      final popped = await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(popped, isTrue, reason: 'the pop is consumed, not passed on');
      expect(find.byType(AccountSanctionScreen), findsOneWidget);

      // No tab bar, and no link other than the allowed ones.
      expect(find.byType(BottomNavigationBar), findsNothing);
      expect(find.byType(NavigationBar), findsNothing);

      await tester.ensureVisible(
        find.byKey(const ValueKey('account-sanction-notification-settings')),
      );
      await tester.pumpAndSettle();
      await tester.tap(
        find.byKey(const ValueKey('account-sanction-notification-settings')),
      );
      await tester.pumpAndSettle();
      expect(_pushedRoutes, [RouteNames.notificationSettings]);
      Navigator.of(tester.element(find.byType(Scaffold).last)).pop();
      await tester.pumpAndSettle();

      await tester.ensureVisible(
        find.byKey(const ValueKey('account-sanction-account-management')),
      );
      await tester.pumpAndSettle();
      await tester.tap(
        find.byKey(const ValueKey('account-sanction-account-management')),
      );
      await tester.pumpAndSettle();
      expect(_pushedRoutes, [
        RouteNames.notificationSettings,
        RouteNames.accountManagement,
      ]);
      Navigator.of(tester.element(find.byType(Scaffold).last)).pop();
      await tester.pumpAndSettle();

      await tester.ensureVisible(
        find.byKey(const ValueKey('account-sanction-leave')),
      );
      await tester.pumpAndSettle();
      expect(find.text('로그아웃'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('account-sanction-leave')));
      await tester.pumpAndSettle();
      expect(env.signOuts, 1);
      expect(env.refusedSessionDrops, 0);
      expect(find.text('route:${RouteNames.terms}'), findsOneWidget);
    });

    testWidgets('the appeal form validates 10..1000 and calls '
        'submitSafetyAppeal', (tester) async {
      final env = _FakeEnvironment()..account = _timedSuspension();
      final gateway = _FakeGateway();
      await tester.pumpWidget(_app(environment: env, gateway: gateway));
      await tester.pumpAndSettle();
      await _openForm(tester);

      await _submit(tester, '123456789');
      expect(find.byKey(const ValueKey('safety-appeal-error')), findsOne);
      expect(gateway.signedInTexts, isEmpty);

      // Whitespace does not count toward the minimum.
      await _submit(tester, '   1234     5678   ');
      expect(find.byKey(const ValueKey('safety-appeal-error')), findsOne);
      expect(gateway.signedInTexts, isEmpty);

      // The field itself holds at most 1000 characters.
      await tester.enterText(
        find.byKey(const ValueKey('safety-appeal-text')),
        'a' * 1200,
      );
      await tester.pump();
      expect(find.text('1000 / 1000'), findsOneWidget);

      await _submit(tester, '  조치가 잘못되었다고 생각해요.  ');
      expect(gateway.signedInTexts, ['조치가 잘못되었다고 생각해요.']);
      expect(gateway.ticketCalls, isEmpty);
      expect(find.byKey(const ValueKey('safety-appeal-sent')), findsOne);
      expect(find.byKey(const ValueKey('safety-appeal-submit')), findsNothing);

      await tester.tap(find.byKey(const ValueKey('safety-appeal-done')));
      await tester.pumpAndSettle();
      expect(find.byType(SafetyAppealFormScreen), findsNothing);
      expect(
        find.byKey(const ValueKey('account-sanction-appeal-sent')),
        findsOne,
      );
      expect(
        find.byKey(const ValueKey('account-sanction-appeal')),
        findsNothing,
      );
    });

    testWidgets('a server refusal shows fixed copy and keeps the form', (
      tester,
    ) async {
      final env = _FakeEnvironment()..account = _timedSuspension();
      final gateway = _FakeGateway();
      await tester.pumpWidget(_app(environment: env, gateway: gateway));
      await tester.pumpAndSettle();
      await _openForm(tester);

      for (final failure in SafetyAppealFailure.values) {
        gateway.failure = SafetyAppealException(failure);
        await _submit(tester, '충분히 긴 이의 신청 내용이에요.');
        expect(
          find.text(SafetyAppealException(failure).userMessage),
          findsOneWidget,
        );
        expect(find.byKey(const ValueKey('safety-appeal-sent')), findsNothing);
      }
      expect(gateway.signedInTexts, isEmpty);

      expect(
        safetyAppealFailureForCode('invalid-argument'),
        SafetyAppealFailure.invalidText,
      );
      expect(
        safetyAppealFailureForCode('unauthenticated'),
        SafetyAppealFailure.sessionExpired,
      );
      expect(
        safetyAppealFailureForCode('failed-precondition'),
        SafetyAppealFailure.notAvailable,
      );
      expect(
        safetyAppealFailureForCode('resource-exhausted'),
        SafetyAppealFailure.rateLimited,
      );
      expect(
        safetyAppealFailureForCode('unavailable'),
        SafetyAppealFailure.retryLater,
      );
    });
  });

  group('refused sign-in / registration', () {
    testWidgets('shows the refusal notice and offers no account actions', (
      tester,
    ) async {
      final env = _FakeEnvironment();
      await tester.pumpWidget(
        _app(environment: env, gateway: _FakeGateway(), refusal: _refusal()),
      );
      await tester.pumpAndSettle();

      expect(env.reads, 0, reason: 'there is no account to read');
      expect(find.text('계정 이용이 영구적으로 제한되었어요'), findsOneWidget);
      expect(
        find.text(accountSanctionCategoryCopy['spam_or_fraud']!),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey('account-sanction-notification-settings')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey('account-sanction-account-management')),
        findsNothing,
      );
      expect(find.textContaining(_ticketValue), findsNothing);

      await tester.ensureVisible(
        find.byKey(const ValueKey('account-sanction-leave')),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('account-sanction-leave')));
      await tester.pumpAndSettle();
      expect(env.refusedSessionDrops, 1);
      expect(env.signOuts, 0);
      expect(find.text('route:${RouteNames.terms}'), findsOneWidget);
    });

    testWidgets('the appeal calls submitSafetyAppealWithTicket and the ticket '
        'is never persisted or put in a route', (tester) async {
      final gateway = _FakeGateway();
      await tester.pumpWidget(
        _app(
          environment: _FakeEnvironment(),
          gateway: gateway,
          refusal: _refusal(),
        ),
      );
      await tester.pumpAndSettle();
      await _openForm(tester);
      await _submit(tester, '가입이 거절된 이유를 다시 확인해 주세요.');

      expect(gateway.ticketCalls, [(_ticketValue, '가입이 거절된 이유를 다시 확인해 주세요.')]);
      expect(gateway.signedInTexts, isEmpty);
      expect(find.byKey(const ValueKey('safety-appeal-sent')), findsOne);
      expect(find.textContaining(_ticketValue), findsNothing);

      // Nothing was written to local storage, and no named route was used.
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getKeys(), isEmpty);
      expect(_pushedRoutes, isEmpty);

      await tester.tap(find.byKey(const ValueKey('safety-appeal-done')));
      await tester.pumpAndSettle();
      // Single use: no second form from the same refusal.
      expect(
        find.byKey(const ValueKey('account-sanction-appeal')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey('account-sanction-appeal-sent')),
        findsOne,
      );
    });

    testWidgets('no ticket: the notice without an appeal form', (tester) async {
      await tester.pumpWidget(
        _app(
          environment: _FakeEnvironment(),
          gateway: _FakeGateway(),
          refusal: _refusal(withTicket: false),
        ),
      );
      await tester.pumpAndSettle();

      expect(
        find.byKey(const ValueKey('account-sanction-appeal')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey('account-sanction-ticket-expired')),
        findsNothing,
      );
      expect(find.text('처음으로 돌아가기'), findsOneWidget);
    });

    // REPLACED. Before: the ticket's `expiresAtMs` was compared with the
    // device clock (`now: () => now`). Now its age is measured on the
    // monotonic clock from the moment it was received.
    testWidgets('a ticket older than 30 minutes (monotonic) is not sent', (
      tester,
    ) async {
      final gateway = _FakeGateway();
      await tester.pumpWidget(
        _app(
          environment: _FakeEnvironment(),
          gateway: gateway,
          refusal: _refusal(),
        ),
      );
      await tester.pumpAndSettle();
      await _openForm(tester);

      // The 30 minutes pass while the form is open.
      _monotonic += const Duration(minutes: 31);
      await _submit(tester, '충분히 긴 이의 신청 내용이에요.');
      expect(gateway.ticketCalls, isEmpty);
      expect(
        find.text(SafetyAppealFormScreen.ticketExpiredMessage),
        findsOneWidget,
      );

      await tester.pageBack();
      await tester.pumpAndSettle();
      expect(
        find.byKey(const ValueKey('account-sanction-appeal')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey('account-sanction-ticket-expired')),
        findsOne,
      );
    });

    testWidgets('a wrong `expiresAtMs` (device clock far ahead or behind) '
        'changes nothing: the ticket is offered by its monotonic age', (
      tester,
    ) async {
      for (final expiresAt in [DateTime(2000), DateTime(2100)]) {
        final gateway = _FakeGateway();
        await tester.pumpWidget(
          _app(
            environment: _FakeEnvironment(),
            gateway: gateway,
            refusal: _refusal(ticketExpiresAt: expiresAt),
          ),
        );
        await tester.pumpAndSettle();
        expect(
          find.byKey(const ValueKey('account-sanction-appeal')),
          findsOne,
          reason: 'expiresAtMs=$expiresAt is not compared with the device',
        );
        expect(
          find.byKey(const ValueKey('account-sanction-ticket-expired')),
          findsNothing,
        );
        await tester.pumpWidget(const SizedBox());
        SignInRefusalMemory.clear();
      }
    });
  });

  group('launch gate', () {
    testWidgets('a sanctioned session is kept and resolves to the sanction '
        'rung', (tester) async {
      final h = AuthHarness()
        ..signedInAs(
          'u1',
          profile: {
            ...verifiedProfile,
            'status': 'suspended',
            'loginDisabled': true,
            'moderationActionType': 'indefinite_suspension',
            'moderationCategoryCode': 'harassment',
          },
        );
      final provider = h.start();
      await settleAsync(tester);

      expect(h.auth.signOutCalls, 0);
      expect(provider.isAuthenticated, isTrue);
      expect(provider.setupState, AccountSetupState.accountSanctioned);
      // Withdrawal and the notification settings read the id from here.
      expect(await h.storage.getAppUserId(), 'u1');
      expect(await h.storage.consumePendingRejoinRestrictionNotice(), isFalse);
      provider.dispose();
    });
  });

  group('source contract', () {
    final sources = Directory('lib/features/account_sanction')
        .listSync(recursive: true)
        .whereType<File>()
        .where((file) => file.path.endsWith('.dart'))
        .toList();

    test('the feature never stores or logs anything', () {
      // The model, three screens, four services and the app-level gate.
      expect(sources, hasLength(9));
      // OWNER-Q-08 / T02: nothing in the feature reads the wall clock.
      for (final file in sources) {
        expect(
          file.readAsStringSync(),
          isNot(contains('DateTime.now')),
          reason: '${file.path} must not read the device clock',
        );
      }
      for (final file in sources) {
        final source = file.readAsStringSync();
        for (final banned in const [
          'SharedPreferences',
          'StorageService',
          'FlutterSecureStorage',
          'debugPrint',
          'print(',
          'developer.log',
          'FirebaseAnalytics',
          'FirebaseCrashlytics',
          'CrashReporting',
        ]) {
          expect(
            source,
            isNot(contains(banned)),
            reason: '${file.path} must not reference $banned',
          );
        }
      }
    });

    test('the refusal reaches the screen as a route argument only', () {
      final screen = File(
        'lib/features/auth/screens/student_verification_screen.dart',
      ).readAsStringSync();
      final start = screen.indexOf('SanctionSignInRefusal.fromError(e)');
      expect(start, isNonNegative);
      final hook = screen.substring(start, screen.indexOf('finally', start));
      expect(hook, contains('RouteNames.accountSanction'));
      expect(hook, contains('AccountSanctionRouteArgs.refusedSignIn(refusal)'));
      expect(hook, contains('clearTemporaryEmailLinkSession()'));
      // The refusal branch returns before the generic dialog, which prints
      // the error.
      expect(
        hook.indexOf('return;'),
        lessThan(hook.indexOf("_showDialogMessage('인증 실패'")),
      );

      final router = File('lib/router/app_router.dart').readAsStringSync();
      expect(router, contains('case RouteNames.accountSanction:'));
      expect(RouteNames.accountSanction.contains(':'), isFalse);
    });
  });
}
