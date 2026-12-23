import 'dart:async';
import 'dart:io';

import 'package:cloud_firestore/cloud_firestore.dart' show Timestamp;
import 'package:cloud_functions/cloud_functions.dart'
    show FirebaseFunctionsException;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/core/compatibility/app_compatibility.dart';
import 'package:seolleyeon/core/compatibility/app_compatibility_service.dart';
import 'package:seolleyeon/features/account_sanction/models/account_sanction.dart';
import 'package:seolleyeon/features/account_sanction/services/account_sanction_monitor.dart';
import 'package:seolleyeon/features/account_sanction/services/account_state_refresh_service.dart';
import 'package:seolleyeon/features/account_sanction/services/sign_in_refusal_memory.dart';
import 'package:seolleyeon/features/account_sanction/widgets/account_sanction_gate.dart';
import 'package:seolleyeon/models/account_setup_state.dart';
import 'package:seolleyeon/models/primary_student_email_auth_completion.dart';
import 'package:seolleyeon/providers/auth_provider.dart';
import 'package:seolleyeon/router/route_names.dart';
import 'package:seolleyeon/services/current_route_observer.dart';
import 'package:seolleyeon/services/navigation_service.dart';
import 'package:seolleyeon/services/storage_service.dart';
import 'package:seolleyeon/shared/widgets/app_compatibility_gate.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../support/fake_auth_session.dart';

// CLIENT_CONTRACT §3 / §4.4 / §8: a sanction applied while the app is in use
// reaches the user at once; a refused sign-in is shown even when no
// verification screen is open; the update gate comes before the sanction.

const String _ticketValue = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE';
const String _rightsTicketValue = 'RightsTicket0123456789-_abcdefghijklmnopqrs';
final DateTime _now = DateTime(2026, 12, 6, 12);

Map<String, dynamic> _suspended({String category = 'harassment'}) {
  return <String, dynamic>{
    ...verifiedProfile,
    'status': 'suspended',
    'loginDisabled': true,
    'isActive': false,
    'moderationActionType': 'temporary_suspension',
    'moderationCategoryCode': category,
    'suspensionEndsAt': Timestamp.fromDate(DateTime(2026, 12, 20, 18, 5)),
  };
}

const Map<String, dynamic> _active = <String, dynamic>{
  ...verifiedProfile,
  'status': 'active',
};

FirebaseFunctionsException _denial([String detail = 'account_suspended']) {
  return FirebaseFunctionsException(
    code: 'permission-denied',
    message: 'denied',
    details: <String, Object?>{'detail': detail},
  );
}

class _Refresh implements AccountStateRefreshGateway {
  AccountStateRefreshOutcome answer =
      const AccountStateRefreshOutcome.unknown();
  int calls = 0;

  @override
  Future<AccountStateRefreshOutcome> refresh() async {
    calls += 1;
    return answer;
  }
}

AccountStateRefreshOutcome _knownSuspended() {
  return AccountStateRefreshOutcome.known(
    AccountStateRefresh.fromCallable(<String, Object?>{
      'serverNow': _now.millisecondsSinceEpoch,
      'state': 'suspended',
      'normalised': false,
      'storedStatusActive': false,
      'sanction': <String, Object?>{
        'actionType': 'indefinite_suspension',
        'categoryCode': 'spam_or_fraud',
        'endsAtMs': null,
      },
      'restriction': <String, Object?>{
        'inForce': true,
        'kind': 'indefinite_suspension',
        'endsAtMs': null,
        'remainingMs': null,
      },
      'appeal': null,
    })!,
  );
}

class _Watch {
  final Map<String, StreamController<Map<String, dynamic>?>> controllers = {};
  final List<String> watched = [];

  Stream<Map<String, dynamic>?> call(String uid) {
    watched.add(uid);
    final controller = StreamController<Map<String, dynamic>?>.broadcast(
      sync: true,
    );
    controllers[uid] = controller;
    return controller.stream;
  }

  Future<void> close() async {
    for (final controller in controllers.values) {
      await controller.close();
    }
  }
}

class _RefusingAuthService extends FakeAuthService {
  _RefusingAuthService(super.session);

  Object? completionError;
  int temporarySessionClears = 0;

  @override
  Future<String?> getEmailForStudentEmailLinkToken(String token) async {
    return 'someone@yonsei.ac.kr';
  }

  @override
  Future<PrimaryStudentEmailAuthCompletion> completePrimaryStudentEmailLink({
    required String email,
    required String emailLink,
    required String token,
  }) async {
    emailLinkCompletions += 1;
    throw completionError!;
  }

  @override
  Future<bool> clearTemporaryEmailLinkSession() async {
    temporarySessionClears += 1;
    return true;
  }
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    SignInRefusalMemory.clear();
  });

  group('monitor: the own users document', () {
    late _Watch watch;
    late _Refresh refresh;
    late AccountSanctionMonitor monitor;
    late int notifications;

    setUp(() {
      watch = _Watch();
      refresh = _Refresh();
      notifications = 0;
      monitor = AccountSanctionMonitor(
        watch: watch.call,
        refreshGateway: refresh,
      )..addListener(() => notifications += 1);
    });

    tearDown(() async {
      monitor.dispose();
      await watch.close();
    });

    test('a sanction applied mid-session is seen at once', () {
      monitor.bindUser('u1');
      expect(watch.watched, ['u1']);
      expect(monitor.notice, isNull);

      watch.controllers['u1']!.add(_active);
      expect(monitor.notice, isNull);
      expect(notifications, 0);

      watch.controllers['u1']!.add(_suspended());
      expect(monitor.notice!.kind, AccountSanctionKind.timedSuspension);
      expect(monitor.notice!.categoryCode, 'harassment');
      expect(notifications, 1);

      // The same sanction again is not news.
      watch.controllers['u1']!.add(_suspended());
      expect(notifications, 1);

      watch.controllers['u1']!.add(_suspended(category: 'safety_risk'));
      expect(monitor.notice!.categoryCode, 'safety_risk');
      expect(notifications, 2);
    });

    test('a lifted sanction clears the notice', () {
      monitor.bindUser('u1');
      watch.controllers['u1']!.add(_suspended());
      watch.controllers['u1']!.add(_active);

      expect(monitor.notice, isNull);
      expect(notifications, 2);
    });

    // REPLACED (OWNER-Q-08 / T02). Before: "an ended timed suspension on the
    // document is not a sanction" — the monitor compared the stored end with
    // the device clock.
    test('a stored end that has passed on this device is still a sanction: '
        'the monitor compares no time', () {
      monitor.bindUser('u1');
      watch.controllers['u1']!.add(<String, dynamic>{
        ..._suspended(),
        'suspensionEndsAt': Timestamp.fromDate(DateTime(2000, 1, 1)),
      });
      expect(monitor.notice, isNotNull);

      // The server restored the stored status: only that clears it.
      watch.controllers['u1']!.add(_active);
      expect(monitor.notice, isNull);
    });

    test('the monitor has no clock to be given (source contract)', () {
      final source = File(
        'lib/features/account_sanction/services/account_sanction_monitor.dart',
      ).readAsStringSync();
      expect(source, isNot(contains('DateTime')));
    });

    test('sign-out drops the listener and everything known', () {
      monitor.bindUser('u1');
      final controller = watch.controllers['u1']!;
      controller.add(_suspended());
      expect(controller.hasListener, isTrue);

      monitor.bindUser(null);
      expect(controller.hasListener, isFalse);
      expect(monitor.notice, isNull);
      expect(monitor.document, isNull);

      // A late event of the old account changes nothing.
      controller.add(_suspended());
      expect(monitor.notice, isNull);
    });

    test('an account switch follows the new account only', () {
      monitor.bindUser('u1');
      watch.controllers['u1']!.add(_suspended());
      monitor.bindUser('u2');

      expect(watch.watched, ['u1', 'u2']);
      expect(watch.controllers['u1']!.hasListener, isFalse);
      expect(monitor.notice, isNull);
      watch.controllers['u2']!.add(_active);
      expect(monitor.notice, isNull);
    });

    test('binding the same account again does not re-listen', () {
      monitor.bindUser('u1');
      monitor.bindUser(' u1 ');
      expect(watch.watched, ['u1']);
    });

    test('a listener error keeps what was last seen', () {
      monitor.bindUser('u1');
      watch.controllers['u1']!.add(_suspended());
      watch.controllers['u1']!.addError(StateError('permission-denied'));
      expect(monitor.notice, isNotNull);
    });

    test('nobody signed in: nothing is listened to', () {
      monitor.bindUser(null);
      monitor.bindUser('');
      expect(watch.watched, isEmpty);
    });
  });

  group('monitor: a gated callable refused for the account state', () {
    late _Watch watch;
    late _Refresh refresh;
    late AccountSanctionMonitor monitor;

    setUp(() {
      watch = _Watch();
      refresh = _Refresh();
      monitor = AccountSanctionMonitor(
        watch: watch.call,
        refreshGateway: refresh,
      );
    });

    tearDown(() async {
      monitor.dispose();
      await watch.close();
    });

    test('asks the server once and shows what it says', () async {
      monitor.bindUser('u1');
      watch.controllers['u1']!.add(_active);
      refresh.answer = _knownSuspended();

      await monitor.handleDeniedCall(_denial());
      expect(refresh.calls, 1);
      expect(monitor.notice!.kind, AccountSanctionKind.indefiniteSuspension);
      expect(monitor.notice!.categoryCode, 'spam_or_fraud');

      await monitor.handleDeniedCall(_denial('account_banned'));
      expect(refresh.calls, 1, reason: 'once, not once per refused call');
    });

    test('unknown answer: the document decides, nothing is invented', () async {
      monitor.bindUser('u1');
      watch.controllers['u1']!.add(_active);

      await monitor.handleDeniedCall(_denial());
      expect(refresh.calls, 1);
      expect(monitor.notice, isNull);

      await monitor.handleDeniedCall(_denial());
      expect(refresh.calls, 1, reason: 'never a poll');
    });

    test('only the account-state refusal counts', () async {
      monitor.bindUser('u1');
      await monitor.handleDeniedCall(
        FirebaseFunctionsException(code: 'permission-denied', message: 'no'),
      );
      await monitor.handleDeniedCall(
        FirebaseFunctionsException(
          code: 'permission-denied',
          message: 'no',
          details: const <String, Object?>{'detail': 'not_owner'},
        ),
      );
      await monitor.handleDeniedCall(StateError('account_suspended'));
      expect(refresh.calls, 0);
    });

    test('nobody signed in, or the sanction already known: no call', () async {
      await monitor.handleDeniedCall(_denial());
      expect(refresh.calls, 0);

      monitor.bindUser('u1');
      watch.controllers['u1']!.add(_suspended());
      await monitor.handleDeniedCall(_denial());
      expect(refresh.calls, 0);
    });

    test('a lifted restriction re-arms the one call', () async {
      monitor.bindUser('u1');
      watch.controllers['u1']!.add(_active);
      refresh.answer = _knownSuspended();
      await monitor.handleDeniedCall(_denial());
      expect(refresh.calls, 1);

      watch.controllers['u1']!.add(_active);
      expect(monitor.notice, isNull);
      await monitor.handleDeniedCall(_denial());
      expect(refresh.calls, 2);
    });

    test(
      'an answer for an account that signed out meanwhile is dropped',
      () async {
        monitor.bindUser('u1');
        refresh.answer = _knownSuspended();
        final pending = monitor.handleDeniedCall(_denial());
        monitor.bindUser(null);
        await pending;
        expect(monitor.notice, isNull);
      },
    );

    test(
      'reportingAccountDenial rethrows the same error and reports it',
      () async {
        monitor.bindUser('u1');
        refresh.answer = _knownSuspended();
        final error = _denial();

        Object? caught;
        try {
          await reportingAccountDenial<void>(() async => throw error);
        } catch (e) {
          caught = e;
        }
        await Future<void>.delayed(Duration.zero);

        expect(caught, same(error));
        expect(refresh.calls, 1);
        expect(monitor.notice, isNotNull);

        expect(await reportingAccountDenial(() async => 7), 7);
      },
    );

    test('the Bamboo callables report the refusal', () {
      final source = File(
        'lib/data/repositories/firestore_community_repository.dart',
      ).readAsStringSync();
      for (final name in const [
        'createCommunityPost',
        'deleteCommunityPost',
        'createCommunityComment',
        'deleteCommunityComment',
        'reportBambooContent',
      ]) {
        final call = source.indexOf(".httpsCallable('$name')");
        expect(call, isNonNegative, reason: name);
        final wrapper = source.lastIndexOf('reportingAccountDenial(', call);
        expect(wrapper, isNonNegative, reason: name);
        expect(
          source.substring(wrapper, call),
          isNot(contains(';')),
          reason: '$name is called inside the wrapper',
        );
      }
    });
  });

  group('gate: the sanction screen is shown from wherever the user is', () {
    late _Watch watch;
    late AccountSanctionMonitor monitor;
    late GlobalKey<NavigatorState> navigatorKey;
    late CurrentRouteObserver observer;
    late List<String> generated;
    late List<Map<String, dynamic>> reported;

    setUp(() {
      watch = _Watch();
      monitor = AccountSanctionMonitor(
        watch: watch.call,
        refreshGateway: _Refresh(),
      );
      navigatorKey = GlobalKey<NavigatorState>();
      observer = CurrentRouteObserver();
      generated = <String>[];
      reported = <Map<String, dynamic>>[];
    });

    tearDown(() async {
      monitor.dispose();
      await watch.close();
    });

    AppCompatibilityService compatibility({required int minimumBuild}) {
      return AppCompatibilityService(
        fetchPolicy: (_) async => {
          'android': {
            'minimumSupportedBuild': minimumBuild,
            'storeUrl': 'https://play.google.com/store/apps/details?id=x',
          },
          'requiredCapabilities': <String>[],
        },
        readBuildNumber: () async => 14,
        flavor: 'production',
        platform: CompatibilityPlatform.android,
      );
    }

    // The same nesting as lib/app.dart: compatibility gate outside, sanction
    // gate inside, both above the Navigator.
    Widget app({int minimumBuild = 10}) {
      return MaterialApp(
        navigatorKey: navigatorKey,
        navigatorObservers: [observer],
        initialRoute: RouteNames.splash,
        onGenerateRoute: (settings) {
          generated.add(settings.name ?? '');
          return MaterialPageRoute<void>(
            settings: settings,
            builder: (_) => Scaffold(body: Text('route:${settings.name}')),
          );
        },
        builder: (context, child) => AppCompatibilityGate(
          service: compatibility(minimumBuild: minimumBuild),
          child: AccountSanctionGate(
            monitor: monitor,
            navigatorKey: navigatorKey,
            currentRouteName: observer.currentRouteName,
            onSanctionChanged: reported.add,
            child: child ?? const SizedBox.shrink(),
          ),
        ),
      );
    }

    Future<void> settle(WidgetTester tester) async {
      for (var i = 0; i < 3; i++) {
        await tester.pump();
      }
      await tester.pump(const Duration(milliseconds: 600));
      await tester.pump();
    }

    Future<void> goHome(WidgetTester tester) async {
      navigatorKey.currentState!.pushNamedAndRemoveUntil(
        RouteNames.main,
        (route) => false,
      );
      await settle(tester);
      generated.clear();
    }

    testWidgets('a sanction applied while the app is in use replaces '
        'everything with the sanction screen', (tester) async {
      await tester.pumpWidget(app());
      await settle(tester);
      monitor.bindUser('u1');
      watch.controllers['u1']!.add(_active);
      await goHome(tester);
      navigatorKey.currentState!.pushNamed('/somewhere-deep');
      await settle(tester);
      generated.clear();

      final document = _suspended();
      watch.controllers['u1']!.add(document);
      await settle(tester);

      expect(generated, [RouteNames.accountSanction]);
      expect(find.text('route:${RouteNames.accountSanction}'), findsOneWidget);
      expect(find.text('route:/somewhere-deep'), findsNothing);
      expect(navigatorKey.currentState!.canPop(), isFalse);
      expect(reported, [document]);
    });

    testWidgets('while the launch screen is deciding, the gate waits for it', (
      tester,
    ) async {
      await tester.pumpWidget(app());
      await settle(tester);
      generated.clear();
      monitor.bindUser('u1');
      watch.controllers['u1']!.add(_suspended());
      await settle(tester);
      expect(generated, isEmpty, reason: 'the splash routes by itself');

      // The launch routing went somewhere else than the sanction screen.
      navigatorKey.currentState!.pushReplacementNamed(RouteNames.main);
      await settle(tester);
      expect(generated, [RouteNames.main, RouteNames.accountSanction]);
      expect(find.text('route:${RouteNames.accountSanction}'), findsOneWidget);
    });

    testWidgets('the launch routing already showed it: no second push', (
      tester,
    ) async {
      await tester.pumpWidget(app());
      await settle(tester);
      monitor.bindUser('u1');
      watch.controllers['u1']!.add(_suspended());
      navigatorKey.currentState!.pushNamedAndRemoveUntil(
        RouteNames.accountSanction,
        (route) => false,
      );
      await settle(tester);
      expect(
        generated.where((name) => name == RouteNames.accountSanction),
        hasLength(1),
      );

      // The screens the sanction screen opens are left alone, also when the
      // sanction changes meanwhile.
      navigatorKey.currentState!.pushNamed(RouteNames.accountManagement);
      await settle(tester);
      watch.controllers['u1']!.add(_suspended(category: 'safety_risk'));
      await settle(tester);
      expect(
        find.text('route:${RouteNames.accountManagement}'),
        findsOneWidget,
      );
      expect(
        generated.where((name) => name == RouteNames.accountSanction),
        hasLength(1),
      );
    });

    testWidgets('a lifted sanction and a sign-out are not navigations of the '
        'gate', (tester) async {
      await tester.pumpWidget(app());
      await settle(tester);
      monitor.bindUser('u1');
      watch.controllers['u1']!.add(_active);
      await goHome(tester);
      watch.controllers['u1']!.add(_suspended());
      await settle(tester);
      generated.clear();
      reported.clear();

      watch.controllers['u1']!.add(_active);
      await settle(tester);
      expect(generated, isEmpty);
      expect(reported, [_active], reason: 'the app state follows the lift');

      watch.controllers['u1']!.add(_suspended());
      await settle(tester);
      generated.clear();
      reported.clear();
      monitor.bindUser(null);
      await settle(tester);
      expect(generated, isEmpty);
      expect(reported, isEmpty);
      expect(
        find.text('route:${RouteNames.accountSanction}'),
        findsOneWidget,
        reason: 'the sanction screen stays when the session ends',
      );
    });

    testWidgets('A9: an unsupported build sees the update screen, on top of '
        'the sanction screen', (tester) async {
      await tester.pumpWidget(app(minimumBuild: 20));
      await settle(tester);
      monitor.bindUser('u1');
      watch.controllers['u1']!.add(_active);
      await goHome(tester);
      watch.controllers['u1']!.add(_suspended());
      await settle(tester);

      // The sanction screen is there, under the update screen.
      expect(
        find.text('route:${RouteNames.accountSanction}', skipOffstage: false),
        findsOneWidget,
      );
      expect(find.text('업데이트가 필요해요'), findsOneWidget);
      expect(find.text('업데이트가 필요해요').hitTestable(), findsOneWidget);
      expect(
        find.text('route:${RouteNames.accountSanction}').hitTestable(),
        findsNothing,
      );
    });

    testWidgets('A9: a supported build sees the sanction screen itself', (
      tester,
    ) async {
      await tester.pumpWidget(app());
      await settle(tester);
      monitor.bindUser('u1');
      watch.controllers['u1']!.add(_active);
      await goHome(tester);
      watch.controllers['u1']!.add(_suspended());
      await settle(tester);

      expect(find.text('업데이트가 필요해요'), findsNothing);
      expect(
        find.text('route:${RouteNames.accountSanction}').hitTestable(),
        findsOneWidget,
      );
    });

    test('lib/app.dart: compatibility gate outside, sanction gate inside, '
        'listener bound to an attached session only', () {
      final source = File('lib/app.dart').readAsStringSync();
      final builder = source.indexOf('builder: (context, child) {');
      expect(builder, isNonNegative);
      final compatibilityGate = source.indexOf(
        'AppCompatibilityGate(',
        builder,
      );
      final sanctionGate = source.indexOf('AccountSanctionGate(', builder);
      final navigatorChild = source.indexOf(
        'child: child ?? const SizedBox.shrink()',
        builder,
      );
      expect(compatibilityGate, isNonNegative);
      expect(sanctionGate, greaterThan(compatibilityGate));
      expect(navigatorChild, greaterThan(sanctionGate));
      expect(
        source.substring(compatibilityGate, sanctionGate),
        contains('child: '),
        reason: 'the sanction gate is the child of the compatibility gate',
      );

      expect(
        source,
        contains(
          'ChangeNotifierProxyProvider<AuthProvider, '
          'AccountSanctionMonitor>',
        ),
      );
      expect(
        source,
        contains('bindUser(auth.isAuthenticated ? auth.appUserId : null)'),
      );
      expect(source, contains('applyOwnAccountDocument(document)'));
    });
  });

  group('AuthProvider: the app state follows the document', () {
    testWidgets('a sanction moves the session to the sanction rung without a '
        'token refresh; a lift moves it back', (tester) async {
      final h = AuthHarness()..signedInAs('u1');
      final provider = h.start();
      await settleAsync(tester);
      expect(provider.isAuthenticated, isTrue);
      expect(provider.setupState, isNot(AccountSetupState.accountSanctioned));
      final before = provider.setupState;
      final refreshesBefore = h.session.forcedRefreshCalls;
      final readsBefore = h.auth.profileReads;
      final notificationsBefore = h.notifications;

      provider.applyOwnAccountDocument(_suspended());
      expect(provider.setupState, AccountSetupState.accountSanctioned);
      expect(provider.isAuthenticated, isTrue, reason: 'the session is kept');
      expect(h.notifications, notificationsBefore + 1);

      // The same state again is not a change.
      provider.applyOwnAccountDocument(_suspended(category: 'safety_risk'));
      expect(h.notifications, notificationsBefore + 1);

      provider.applyOwnAccountDocument(_active);
      expect(provider.setupState, before);
      expect(h.notifications, notificationsBefore + 2);

      // The withdrawal / settings window of a sanctioned account depends on
      // the session surviving: no forced refresh, no sign-out, no re-read.
      expect(h.session.forcedRefreshCalls, refreshesBefore);
      expect(h.auth.profileReads, readsBefore);
      expect(h.auth.signOutCalls, 0);
      provider.dispose();
    });

    testWidgets('without a session nothing is applied', (tester) async {
      final h = AuthHarness();
      final provider = h.start();
      await settleAsync(tester);
      expect(provider.isAuthenticated, isFalse);
      final before = provider.setupState;
      final notificationsBefore = h.notifications;

      provider.applyOwnAccountDocument(_suspended());
      provider.applyOwnAccountDocument(null);
      expect(provider.setupState, before);
      expect(h.notifications, notificationsBefore);
      provider.dispose();
    });
  });

  group('A8: a refused sign-in from a link, with no auth screen open', () {
    late FakeSession session;
    late _RefusingAuthService auth;
    late FakeAppLinks appLinks;
    late StreamController<String?> kakaoLinks;
    late List<RouteSettings> pushed;

    setUp(() {
      session = FakeSession();
      auth = _RefusingAuthService(session);
      appLinks = FakeAppLinks();
      kakaoLinks = StreamController<String?>.broadcast();
      pushed = <RouteSettings>[];
    });

    tearDown(() async {
      await kakaoLinks.close();
    });

    AuthProvider start() {
      return AuthProvider(
        authService: auth,
        storageService: StorageService(),
        friendInviteService: FakeFriendInviteService(),
        appLinks: appLinks,
        currentFirebaseUser: () => session.user,
        authStateChanges: session.authStateChanges,
        kakaoSchemeLinks: () => kakaoLinks.stream,
        launchDelay: Duration.zero,
        bootstrapRetryDelays: const [Duration(seconds: 1)],
      );
    }

    Widget app() {
      return MaterialApp(
        navigatorKey: NavigationService.navigatorKey,
        onGenerateRoute: (settings) {
          pushed.add(settings);
          return MaterialPageRoute<void>(
            settings: settings,
            builder: (_) => Scaffold(body: Text('route:${settings.name}')),
          );
        },
        // Any screen that is not the verification screen.
        home: const Scaffold(body: Text('some other screen')),
      );
    }

    final link = Uri.parse(
      'https://seolleyeon-final.web.app/auth/email-link'
      '?t=token_1234567890&oobCode=abc&mode=signIn',
    );

    FirebaseFunctionsException refusal({bool withDetails = true}) {
      return FirebaseFunctionsException(
        code: 'failed-precondition',
        message: 'refused',
        details: <String, Object?>{
          'detail': 'rejoin_restricted',
          if (withDetails) ...<String, Object?>{
            'sanction': <String, Object?>{
              'kind': 'permanent_ban',
              'categoryCode': 'harassment',
              'endsAtMs': null,
            },
            'appeal': <String, Object?>{
              'ticket': _ticketValue,
              'expiresAtMs': DateTime.now()
                  .add(const Duration(minutes: 30))
                  .millisecondsSinceEpoch,
            },
          },
        },
      );
    }

    Future<void> deliver(WidgetTester tester) async {
      appLinks.links.add(link);
      await settleAsync(tester);
      await tester.pump(const Duration(milliseconds: 600));
      await settleAsync(tester);
    }

    testWidgets('the refusal is shown on the sanction screen, with its '
        'ticket as an in-memory argument', (tester) async {
      auth.completionError = refusal();
      await tester.pumpWidget(app());
      final provider = start();
      await settleAsync(tester);

      await deliver(tester);

      expect(auth.emailLinkCompletions, 1);
      expect(auth.temporarySessionClears, 1);
      expect(pushed, hasLength(1));
      expect(pushed.single.name, RouteNames.accountSanction);
      final args = pushed.single.arguments! as AccountSanctionRouteArgs;
      expect(args.withoutDetails, isFalse);
      expect(args.refusal!.notice.kind, AccountSanctionKind.permanentBan);
      expect(args.refusal!.appealTicket!.value, _ticketValue);
      expect(find.text('some other screen'), findsNothing);
      expect(find.text('route:${RouteNames.accountSanction}'), findsOneWidget);
      // Memory only.
      expect(SignInRefusalMemory.held(), same(args.refusal));
      final prefs = await SharedPreferences.getInstance();
      for (final key in prefs.getKeys()) {
        expect(prefs.get(key).toString(), isNot(contains(_ticketValue)));
      }
      expect(pushed.single.name, isNot(contains(_ticketValue)));
      expect(provider.isAuthenticated, isFalse);
      provider.dispose();
    });

    testWidgets('a refusal without details shows the generic refusal', (
      tester,
    ) async {
      auth.completionError = refusal(withDetails: false);
      await tester.pumpWidget(app());
      final provider = start();
      await settleAsync(tester);

      await deliver(tester);

      expect(pushed, hasLength(1));
      final args = pushed.single.arguments! as AccountSanctionRouteArgs;
      expect(args.withoutDetails, isTrue);
      expect(args.refusal, isNull);
      expect(auth.temporarySessionClears, 1);
      provider.dispose();
    });

    testWidgets('a refusal without details keeps an earlier ticket usable', (
      tester,
    ) async {
      final earlier = SanctionSignInRefusal.fromError(refusal())!;
      SignInRefusalMemory.remember(earlier);
      auth.completionError = refusal(withDetails: false);
      await tester.pumpWidget(app());
      final provider = start();
      await settleAsync(tester);

      await deliver(tester);

      final args = pushed.single.arguments! as AccountSanctionRouteArgs;
      expect(args.withoutDetails, isTrue);
      expect(args.refusal, same(earlier));
      provider.dispose();
    });

    testWidgets('the verification screen already showed this very error: no '
        'second screen', (tester) async {
      final error = refusal();
      auth.completionError = error;
      await tester.pumpWidget(app());
      final provider = start();
      await settleAsync(tester);
      expect(SignInRefusalMemory.claimPresentation(error), isTrue);

      await deliver(tester);

      expect(pushed, isEmpty);
      expect(find.text('some other screen'), findsOneWidget);
      provider.dispose();
    });

    testWidgets('any other failure is not turned into a sanction screen', (
      tester,
    ) async {
      auth.completionError = FirebaseFunctionsException(
        code: 'unavailable',
        message: 'try later',
      );
      await tester.pumpWidget(app());
      final provider = start();
      await settleAsync(tester);

      await deliver(tester);

      expect(auth.emailLinkCompletions, 1);
      expect(pushed, isEmpty);
      expect(auth.temporarySessionClears, 0);
      provider.dispose();
    });

    // RIGHTS-C5, case 2: the Auth user itself is disabled (banned /
    // indefinitely suspended). The sign-in never reaches the completion
    // callable; the auth service claims the notice and the tickets with the
    // server token of the same link.
    testWidgets('a disabled account: the claimed notice and rights tickets '
        'reach the sanction screen in memory only', (tester) async {
      final claimed = SanctionSignInRefusal.fromClaim(<String, Object?>{
        'sanction': <String, Object?>{
          'kind': 'permanent_ban',
          'categoryCode': 'harassment',
          'endsAtMs': null,
        },
        'appeal': <String, Object?>{
          'ticket': _ticketValue,
          'expiresAtMs': 1797000000000,
        },
        'rights': <String, Object?>{
          'expiresAtMs': 1797000000000,
          'tickets': <String, Object?>{
            'appeal_result': _rightsTicketValue,
            'privacy_inquiry': _rightsTicketValue,
            'account_withdrawal': _rightsTicketValue,
          },
        },
      })!;
      auth.completionError = DisabledAccountSignInRefusal(claimed);
      await tester.pumpWidget(app());
      final provider = start();
      await settleAsync(tester);

      await deliver(tester);

      expect(pushed, hasLength(1));
      expect(pushed.single.name, RouteNames.accountSanction);
      final args = pushed.single.arguments! as AccountSanctionRouteArgs;
      expect(args.withoutDetails, isFalse);
      expect(args.refusal, same(claimed));
      expect(
        args.refusal!.rightsTickets!.has(RightsTicketPurpose.accountWithdrawal),
        isTrue,
      );
      expect(auth.temporarySessionClears, 1);
      expect(provider.isAuthenticated, isFalse);
      // Memory only, and not in the route name.
      final prefs = await SharedPreferences.getInstance();
      for (final key in prefs.getKeys()) {
        expect(prefs.get(key).toString(), isNot(contains(_ticketValue)));
        expect(prefs.get(key).toString(), isNot(contains(_rightsTicketValue)));
      }
      expect(pushed.single.name, isNot(contains(_rightsTicketValue)));
      provider.dispose();
    });

    testWidgets('a disabled account whose claim is not available: the '
        'generic refusal (ask for a new link), never a way in', (tester) async {
      auth.completionError = const DisabledAccountSignInRefusal(null);
      await tester.pumpWidget(app());
      final provider = start();
      await settleAsync(tester);

      await deliver(tester);

      expect(pushed, hasLength(1));
      final args = pushed.single.arguments! as AccountSanctionRouteArgs;
      expect(args.withoutDetails, isTrue);
      expect(args.refusal, isNull);
      expect(provider.isAuthenticated, isFalse);
      provider.dispose();
    });

    test('the auth service claims only on `user-disabled`, with the token of '
        'the same link, and logs nothing of it', () {
      final source = File('lib/services/auth_service.dart').readAsStringSync();
      final start = source.indexOf(
        'await signInWithEmailLink(email: email, emailLink: emailLink);',
      );
      expect(start, greaterThan(0));
      final hook = source.substring(
        start,
        source.indexOf('return completePrimaryStudentEmailAuth(', start),
      );
      expect(hook, contains("if (error.code != 'user-disabled') rethrow;"));
      expect(
        hook,
        contains('throw await claimRightsOfDisabledAccount(token: token);'),
      );
      final claimStart = source.indexOf(
        'Future<DisabledAccountSignInRefusal> claimRightsOfDisabledAccount(',
      );
      final claim = source.substring(
        claimStart,
        source.indexOf('\n  }\n', claimStart),
      );
      expect(claim, contains('gateway.claim(mailLinkToken: token)'));
      expect(RegExp(r'\b(print|log|debugPrint)\(').hasMatch(claim), isFalse);
    });

    test('the verification screen and the link handler share one presentation '
        'rule', () {
      final screen = File(
        'lib/features/auth/screens/student_verification_screen.dart',
      ).readAsStringSync();
      final start = screen.indexOf('SanctionSignInRefusal.fromError(e)');
      final hook = screen.substring(start, screen.indexOf('finally', start));
      expect(
        hook,
        contains('SanctionSignInRefusal.isRefusalWithoutDetails(e)'),
      );
      expect(hook, contains('SignInRefusalMemory.claimPresentation(e)'));
      expect(hook, contains('AccountSanctionRouteArgs.refusedWithoutDetails('));

      final provider = File(
        'lib/providers/auth_provider.dart',
      ).readAsStringSync();
      final surface = provider.indexOf(
        'Future<void> _surfaceRefusedSignIn(Object error)',
      );
      expect(surface, isNonNegative);
      final body = provider.substring(
        surface,
        provider.indexOf('\n  }\n', surface),
      );
      expect(body, contains('SignInRefusalMemory.claimPresentation(error)'));
      expect(body, contains('clearTemporaryEmailLinkSession()'));
      // The refusal is never logged or stored by the handler.
      for (final banned in const ['debugPrint', '_storageService', 'print(']) {
        expect(body, isNot(contains(banned)), reason: banned);
      }
      // A successful sign-in forgets what a refused one left.
      final applied = provider.indexOf(
        'Future<void> applyPrimaryEmailAuthCompletion(',
      );
      expect(
        provider.substring(applied, provider.indexOf('\n  }\n', applied)),
        contains('SignInRefusalMemory.clear()'),
      );
    });
  });
}
