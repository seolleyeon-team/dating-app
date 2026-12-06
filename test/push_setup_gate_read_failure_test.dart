// RES-16 (push half): a notification tap made while the users document
// cannot be read is neither routed on a guess nor lost. It is held and
// delivered once the setup gate can be resolved.
import 'dart:async';

import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/models/account_setup_state.dart';
import 'package:seolleyeon/router/route_names.dart';
import 'package:seolleyeon/services/navigation_service.dart';
import 'package:seolleyeon/services/push_notification_service.dart';
import 'package:seolleyeon/shared/layouts/main_scaffold_args.dart';
import 'package:shared_preferences/shared_preferences.dart';

PushPlatformHooks _inertHooks() => PushPlatformHooks(
  onMessage: const Stream<RemoteMessage>.empty(),
  onMessageOpenedApp: const Stream<RemoteMessage>.empty(),
  onTokenRefresh: const Stream<String>.empty(),
  getInitialMessage: () async => null,
  requestPermission: () async => AuthorizationStatus.authorized,
  authorizationStatus: () async => AuthorizationStatus.authorized,
  initLocalNotifications: () async {},
  loadSettings: () async => Map<String, bool>.from(
    PushNotificationService.defaultNotificationSettings,
  ),
  syncToken: () async => true,
  openMessage: (_) {},
);

class _Pushed {
  _Pushed(this.name, this.arguments);

  final String? name;
  final Object? arguments;
}

void main() {
  final service = PushNotificationService.instance;
  late List<_Pushed> pushed;
  late int resolutions;
  Object? resolverError;
  String resolvedRoute = RouteNames.main;

  const chatTap = {'type': 'chat', 'roomId': 'room-1', 'messageId': 'm-1'};

  Future<void> pumpApp(WidgetTester tester) async {
    await tester.pumpWidget(
      MaterialApp(
        navigatorKey: NavigationService.navigatorKey,
        home: const Scaffold(body: Text('current screen')),
        onGenerateRoute: (settings) {
          pushed.add(_Pushed(settings.name, settings.arguments));
          return MaterialPageRoute<void>(
            settings: settings,
            builder: (_) => Scaffold(body: Text('route:${settings.name}')),
          );
        },
      ),
    );
  }

  Future<void> settle(WidgetTester tester, [Duration? advance]) async {
    if (advance != null) await tester.pump(advance);
    for (var i = 0; i < 6; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }
  }

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    pushed = [];
    resolutions = 0;
    resolverError = null;
    resolvedRoute = RouteNames.main;
    service.resetForTest(hooks: _inertHooks());
    service.setupRouteResolverForTest = () async {
      resolutions += 1;
      final error = resolverError;
      if (error != null) throw error;
      return resolvedRoute;
    };
  });

  tearDown(() {
    service.resetForTest();
  });

  testWidgets('a complete account: the tap opens its target', (tester) async {
    await pumpApp(tester);

    await service.openNotificationDataForTest(chatTap);
    await settle(tester);

    expect(pushed.single.name, RouteNames.main);
    expect((pushed.single.arguments! as MainScaffoldArgs).initialTabIndex, 1);
    expect(service.hasPendingOpen, isFalse);
  });

  testWidgets('an incomplete account: the tap goes to the gate, not to its '
      'target', (tester) async {
    resolvedRoute = RouteNames.kakaoFriendConnect;
    await pumpApp(tester);

    await service.openNotificationDataForTest(chatTap);
    await settle(tester);

    expect(pushed.single.name, RouteNames.kakaoFriendConnect);
    expect(service.hasPendingOpen, isFalse);
  });

  testWidgets('users document unreadable: no navigation, the link is held '
      'and delivered after recovery', (tester) async {
    resolverError = const AccountSetupReadException(
      AccountSetupRead.networkFailure,
    );
    await pumpApp(tester);

    await service.openNotificationDataForTest(chatTap);
    await settle(tester);

    expect(pushed, isEmpty, reason: 'not student verification, not terms');
    expect(find.text('current screen'), findsOneWidget);
    expect(service.hasPendingOpen, isTrue);

    // The read works again before the first timed retry.
    resolverError = null;
    await settle(tester, PushNotificationService.pendingOpenRetryDelays.first);

    expect(pushed.single.name, RouteNames.main);
    expect((pushed.single.arguments! as MainScaffoldArgs).initialTabIndex, 1);
    expect(service.hasPendingOpen, isFalse);

    // Delivered once: nothing more happens later.
    await settle(tester, const Duration(minutes: 5));
    expect(pushed, hasLength(1));
  });

  testWidgets('a lasting failure does not loop: the retries are bounded and '
      'the link is still delivered on app resume', (tester) async {
    resolverError = const AccountSetupReadException(
      AccountSetupRead.permissionDenied,
    );
    await pumpApp(tester);

    await service.openNotificationDataForTest(chatTap);
    await settle(tester, const Duration(minutes: 30));

    expect(
      resolutions,
      1 + PushNotificationService.pendingOpenRetryDelays.length,
    );
    expect(pushed, isEmpty);
    expect(service.hasPendingOpen, isTrue);

    // Still failing on resume: one more attempt, no timer chain restarts.
    service.didChangeAppLifecycleState(AppLifecycleState.paused);
    service.didChangeAppLifecycleState(AppLifecycleState.resumed);
    await settle(tester, const Duration(minutes: 30));
    expect(
      resolutions,
      2 + PushNotificationService.pendingOpenRetryDelays.length,
    );
    expect(pushed, isEmpty);
    expect(service.hasPendingOpen, isTrue);

    resolverError = null;
    service.didChangeAppLifecycleState(AppLifecycleState.paused);
    service.didChangeAppLifecycleState(AppLifecycleState.resumed);
    await settle(tester);

    expect(pushed.single.name, RouteNames.main);
    expect(service.hasPendingOpen, isFalse);
  });

  testWidgets('a newer tap replaces the held one', (tester) async {
    resolverError = const AccountSetupReadException(
      AccountSetupRead.networkFailure,
    );
    await pumpApp(tester);

    await service.openNotificationDataForTest(chatTap);
    await settle(tester);
    expect(service.hasPendingOpen, isTrue);

    resolverError = null;
    await service.openNotificationDataForTest(const {
      'type': 'community_comment',
      'postId': 'post-9',
    });
    await settle(tester, const Duration(minutes: 5));

    expect(pushed, hasLength(1), reason: 'the held chat tap is not replayed');
    expect((pushed.single.arguments! as MainScaffoldArgs).initialTabIndex, 3);
    expect(service.hasPendingOpen, isFalse);
  });

  testWidgets('any other resolver failure keeps the existing fail-closed '
      'answer (terms) and holds nothing', (tester) async {
    resolverError = StateError('unexpected');
    await pumpApp(tester);

    await service.openNotificationDataForTest(chatTap);
    await settle(tester);

    expect(pushed.single.name, RouteNames.terms);
    expect(service.hasPendingOpen, isFalse);
  });
}
