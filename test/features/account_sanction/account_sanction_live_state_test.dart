import 'dart:async';
import 'dart:io';

import 'package:cloud_firestore/cloud_firestore.dart' show Timestamp;
import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/account_sanction/models/account_sanction.dart';
import 'package:seolleyeon/features/account_sanction/screens/account_sanction_screen.dart';
import 'package:seolleyeon/features/account_sanction/screens/safety_appeal_form_screen.dart';
import 'package:seolleyeon/features/account_sanction/screens/sanction_privacy_settings_screen.dart';
import 'package:seolleyeon/features/account_sanction/services/account_state_refresh_service.dart';
import 'package:seolleyeon/features/account_sanction/services/safety_appeal_service.dart';
import 'package:seolleyeon/features/account_sanction/services/sign_in_refusal_memory.dart';
import 'package:seolleyeon/features/compatibility/required_update_screen.dart';
import 'package:seolleyeon/router/route_names.dart';
import 'package:shared_preferences/shared_preferences.dart';

// CLIENT_CONTRACT §3–§6: the sanction screen follows the account live, asks
// the server once per trigger, shows the appeal's state, survives the end of
// the session and offers a sessionless user only what works.

const String _ticketValue = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE';
final DateTime _start = DateTime(2026, 12, 6, 12);

class _Env implements AccountSanctionEnvironment {
  Map<String, dynamic>? account;
  final StreamController<Map<String, dynamic>?> documents =
      StreamController<Map<String, dynamic>?>.broadcast(sync: true);
  final StreamController<bool> session = StreamController<bool>.broadcast(
    sync: true,
  );

  /// Answers of `refreshMyAccountState`, in order; the last one repeats.
  final List<AccountStateRefreshOutcome> refreshAnswers = [
    const AccountStateRefreshOutcome.unknown(),
  ];

  /// When set, the next ask waits for it (an answer that is on its way).
  Completer<AccountStateRefreshOutcome>? pending;
  int refreshCalls = 0;
  int reads = 0;
  int signOuts = 0;
  int refusedSessionDrops = 0;

  @override
  Future<Map<String, dynamic>?> readOwnAccount() async {
    reads += 1;
    return account;
  }

  @override
  Stream<Map<String, dynamic>?> watchOwnAccount() => documents.stream;

  @override
  Stream<bool> watchSession() => session.stream;

  @override
  Future<AccountStateRefreshOutcome> refreshAccountState() async {
    final index = refreshCalls < refreshAnswers.length
        ? refreshCalls
        : refreshAnswers.length - 1;
    refreshCalls += 1;
    final waiting = pending;
    if (waiting != null) {
      pending = null;
      return waiting.future;
    }
    return refreshAnswers[index];
  }

  @override
  Future<void> signOut() async => signOuts += 1;

  @override
  Future<void> dropRefusedSession() async => refusedSessionDrops += 1;

  Future<void> close() async {
    await documents.close();
    await session.close();
  }
}

class _Gateway implements SafetyAppealGateway {
  final List<String> signedInTexts = [];
  final List<String> ticketValues = [];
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
    ticketValues.add(ticket.value);
  }
}

Map<String, dynamic> _suspension({
  DateTime? endsAt,
  String actionType = 'temporary_suspension',
  String category = 'harassment',
}) {
  return <String, dynamic>{
    'status': 'suspended',
    'loginDisabled': true,
    'isActive': false,
    'moderationActionType': actionType,
    'moderationCategoryCode': category,
    'moderationActionedAt': Timestamp.fromDate(DateTime(2026, 12, 1, 8)),
    if (actionType != 'indefinite_suspension')
      'suspensionEndsAt': Timestamp.fromDate(
        endsAt ?? DateTime(2026, 12, 20, 18, 5),
      ),
    // Never on the real document; must not surface even if it were.
    'moderationReason': 'operator free text',
    'moderationActionedBy': 'operator-uid-1',
  };
}

const Map<String, dynamic> _activeAccount = <String, dynamic>{
  'status': 'active',
  'loginDisabled': false,
  'isActive': true,
};

/// One answer of `refreshMyAccountState`. `restriction` is the decision:
/// in force for a suspended / banned state unless [inForce] says otherwise.
/// [remaining] is the server's `remainingMs`; [endsAt] is display only and
/// is deliberately independent of it in these tests.
AccountStateRefreshOutcome _known({
  String state = 'suspended',
  String? actionType = 'temporary_suspension',
  DateTime? endsAt,
  Duration? remaining,
  DateTime? serverNow,
  Map<String, Object?>? appeal,
  bool normalised = false,
  bool? storedStatusActive,
  bool? inForce,
  String? kind,
}) {
  final restricted = state == 'suspended' || state == 'banned';
  final held = inForce ?? restricted;
  final shownEnd =
      endsAt ??
      (remaining == null ? null : (serverNow ?? _start).add(remaining));
  return AccountStateRefreshOutcome.known(
    AccountStateRefresh.fromCallable(<String, Object?>{
      'serverNow': (serverNow ?? _start).millisecondsSinceEpoch,
      'state': state,
      'normalised': normalised,
      'storedStatusActive': storedStatusActive ?? !held,
      'sanction': restricted
          ? <String, Object?>{
              'actionType': actionType,
              'categoryCode': 'harassment',
              'endsAtMs': shownEnd?.millisecondsSinceEpoch,
            }
          : null,
      'restriction': <String, Object?>{
        'inForce': held,
        'kind':
            kind ??
            (!held
                ? 'none'
                : state == 'banned'
                ? 'permanent_ban'
                : remaining != null
                ? 'timed_suspension'
                : 'indefinite_suspension'),
        'endsAtMs': shownEnd?.millisecondsSinceEpoch,
        'remainingMs': remaining?.inMilliseconds,
      },
      'appeal': appeal,
    })!,
  );
}

Map<String, Object?> _appeal(String status, {bool today = false}) {
  return <String, Object?>{
    'status': status,
    'submittedAtMs': DateTime(2026, 12, 5, 9).millisecondsSinceEpoch,
    'decidedAtMs': status == 'open'
        ? null
        : DateTime(2026, 12, 6, 9).millisecondsSinceEpoch,
    'submittedToday': today,
  };
}

SanctionSignInRefusal _refusal({bool withTicket = true, DateTime? expiresAt}) {
  return SanctionSignInRefusal.fromDetails(<String, Object?>{
    'detail': 'rejoin_restricted',
    'sanction': <String, Object?>{
      'kind': 'suspension',
      'categoryCode': 'spam_or_fraud',
      'endsAtMs': DateTime(2026, 12, 20, 18, 5).millisecondsSinceEpoch,
    },
    if (withTicket)
      'appeal': <String, Object?>{
        'ticket': _ticketValue,
        'expiresAtMs': (expiresAt ?? _start.add(const Duration(minutes: 30)))
            .millisecondsSinceEpoch,
      },
  })!;
}

class _Harness {
  _Harness(this.tester) {
    // The feature's only time source: monotonic, moved by the test. The
    // wall clock of the test machine plays no part.
    sanctionMonotonicNow = () => mono;
    addTearDown(resetSanctionMonotonicNow);
  }

  final WidgetTester tester;
  final _Env env = _Env();
  final _Gateway gateway = _Gateway();
  final List<String> pushedRoutes = <String>[];
  final List<Uri> opened = <Uri>[];
  Duration mono = Duration.zero;

  Future<void> pump({
    SanctionSignInRefusal? refusal,
    bool refusedWithoutDetails = false,
  }) async {
    addTearDown(env.close);
    await tester.pumpWidget(
      MaterialApp(
        // No `home`: RouteNames.splash is '/', which `home` would answer.
        onGenerateInitialRoutes: (_) => [
          MaterialPageRoute<void>(
            builder: (_) => AccountSanctionScreen(
              refusal: refusal,
              refusedWithoutDetails: refusedWithoutDetails,
              environment: env,
              appealGateway: gateway,
              openExternal: (uri) async => opened.add(uri),
            ),
          ),
        ],
        onGenerateRoute: (settings) {
          pushedRoutes.add(settings.name ?? '');
          return MaterialPageRoute<void>(
            settings: settings,
            builder: (_) => Scaffold(body: Text('route:${settings.name}')),
          );
        },
      ),
    );
    await settle();
  }

  /// Lets futures, stream events and the frames they ask for run. Never
  /// `pumpAndSettle`: the countdown timer is a real pending timer.
  Future<void> settle() async {
    for (var i = 0; i < 4; i++) {
      await tester.pump();
    }
  }

  /// Moves the monotonic clock and the test's fake timers together, in
  /// small steps so that a timer never sees the clock ahead of itself.
  Future<void> advance(Duration by) async {
    var step = by ~/ 600;
    if (step < const Duration(seconds: 1)) step = const Duration(seconds: 1);
    var left = by;
    while (left > Duration.zero) {
      final now = left < step ? left : step;
      mono += now;
      left -= now;
      await tester.pump(now);
    }
    await settle();
  }

  /// A route transition (push / pop) to its end, including the answer that
  /// starts it.
  Future<void> transition() async {
    await settle();
    await tester.pump(const Duration(milliseconds: 600));
    await settle();
  }

  Future<void> tap(String key) async {
    final finder = find.byKey(ValueKey(key));
    await tester.ensureVisible(finder);
    await tester.pump();
    await tester.tap(finder);
    await transition();
  }

  /// The text under [key]: the keyed Text itself, or the Text inside a
  /// keyed notice box.
  String text(String key) {
    final keyed = find.byKey(ValueKey(key));
    final widget = tester.widget(keyed);
    if (widget is Text) return widget.data!;
    return tester
        .widgetList<Text>(
          find.descendant(of: keyed, matching: find.byType(Text)),
        )
        .map((text) => text.data ?? '')
        .join('\n');
  }
}

Finder _key(String key) => find.byKey(ValueKey(key));

/// The wait between the end of the server's remaining time and the ask.
const Duration _endAskDelay = Duration(seconds: 2);

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    SignInRefusalMemory.clear();
  });

  group('A1: the own account document is followed live', () {
    testWidgets('a changed sanction is shown at once, and the server is '
        'asked about it', (tester) async {
      final h = _Harness(tester);
      h.env.account = _suspension();
      await h.pump();
      expect(find.text('계정 이용이 일시 정지되었어요'), findsOneWidget);
      expect(h.env.refreshCalls, 1);

      h.env.documents.add(<String, dynamic>{
        'status': 'banned',
        'moderationActionType': 'permanent_ban',
        'moderationCategoryCode': 'impersonation',
      });
      await h.settle();

      expect(find.text('계정 이용이 영구적으로 제한되었어요'), findsOneWidget);
      expect(
        find.text(accountSanctionCategoryCopy['impersonation']!),
        findsOneWidget,
      );
      expect(_key('account-sanction-ends-at'), findsNothing);
      expect(_key('account-sanction-remaining'), findsNothing);
      expect(h.env.refreshCalls, 2, reason: 'a changed document is a trigger');
      expect(h.pushedRoutes, isEmpty);
    });

    // REPLACED (OWNER-Q-08 / T02). Before: "a lifted sanction returns to the
    // launch routing" — a document snapshot alone unlocked the screen. Now a
    // document that stops reading as a sanction only makes the screen ASK;
    // the answer unlocks.
    testWidgets('a document that stops reading as a sanction asks the server; '
        'its "not in force" answer returns to the launch routing', (
      tester,
    ) async {
      final h = _Harness(tester);
      h.env
        ..account = _suspension()
        ..refreshAnswers[0] = _known(remaining: const Duration(days: 3))
        ..refreshAnswers.add(_known(state: 'active'));
      await h.pump();
      expect(h.env.refreshCalls, 1);

      h.env.documents.add(_activeAccount);
      await h.transition();

      expect(h.env.refreshCalls, 2);
      expect(h.pushedRoutes, [RouteNames.splash]);
      expect(find.byType(AccountSanctionScreen), findsNothing);
      expect(find.text('route:${RouteNames.splash}'), findsOneWidget);
    });

    testWidgets('a document that stops reading as a sanction does NOT unlock '
        'when the server cannot be asked', (tester) async {
      final h = _Harness(tester);
      h.env
        ..account = _suspension()
        ..refreshAnswers[0] = _known(remaining: const Duration(days: 3))
        ..refreshAnswers.add(const AccountStateRefreshOutcome.unknown());
      await h.pump();

      h.env.documents.add(_activeAccount);
      await h.transition();

      expect(h.env.refreshCalls, 2);
      expect(h.pushedRoutes, isEmpty, reason: 'only the server unlocks');
      expect(find.byType(AccountSanctionScreen), findsOneWidget);
      expect(_key('account-sanction-unconfirmed'), findsOneWidget);
      expect(_key('account-sanction-recheck'), findsOneWidget);
    });

    testWidgets('a listener error leaves the notice and asks the server once', (
      tester,
    ) async {
      final h = _Harness(tester);
      h.env.account = _suspension();
      await h.pump();
      expect(h.env.refreshCalls, 1);

      h.env.documents.addError(StateError('permission-denied'));
      await h.settle();
      h.env.documents.addError(StateError('permission-denied'));
      await h.settle();

      expect(h.env.refreshCalls, 2, reason: 'once, not once per error');
      expect(find.text('계정 이용이 일시 정지되었어요'), findsOneWidget);
      expect(h.pushedRoutes, isEmpty);
    });

    testWidgets(
      'operator text and ids on the document never reach the screen',
      (tester) async {
        final h = _Harness(tester);
        h.env.account = _suspension();
        await h.pump();
        h.env.documents.add(_suspension(category: 'safety_risk'));
        await h.settle();

        expect(find.textContaining('operator'), findsNothing);
        expect(find.textContaining('safety_risk'), findsNothing);
        expect(
          find.text(accountSanctionCategoryCopy['safety_risk']!),
          findsOneWidget,
        );
      },
    );
  });

  group('K1: the server decides, never the device clock', () {
    testWidgets('until the first answer the screen shows "checking": neither '
        'the app nor a lock decided from the stored end time', (tester) async {
      final h = _Harness(tester);
      final pending = Completer<AccountStateRefreshOutcome>();
      h.env
        // The stored end is long past on any device clock.
        ..account = _suspension(endsAt: DateTime(2020, 1, 1))
        ..pending = pending;
      await h.pump();

      expect(_key('account-sanction-checking'), findsOneWidget);
      expect(_key('account-sanction-headline'), findsNothing);
      expect(_key('account-sanction-remaining'), findsNothing);
      expect(h.pushedRoutes, isEmpty, reason: 'not unlocked by the stored end');

      pending.complete(_known(remaining: const Duration(minutes: 10)));
      await h.settle();
      expect(_key('account-sanction-checking'), findsNothing);
      expect(find.text('계정 이용이 일시 정지되었어요'), findsOneWidget);
      expect(h.text('account-sanction-remaining'), '10분');
      expect(h.pushedRoutes, isEmpty);
    });

    testWidgets('the device clock set far AHEAD (the end looks long past) '
        'unlocks nothing: the server says "in force"', (tester) async {
      final h = _Harness(tester);
      final longPast = DateTime(2000, 1, 1);
      h.env
        ..account = _suspension(endsAt: longPast)
        ..refreshAnswers[0] = _known(
          endsAt: longPast,
          remaining: const Duration(hours: 5),
        );
      await h.pump();

      expect(h.pushedRoutes, isEmpty);
      expect(find.byType(AccountSanctionScreen), findsOneWidget);
      // The server's remaining time, not `end - device now`.
      expect(h.text('account-sanction-remaining'), '5시간');
    });

    testWidgets('the device clock set far BEHIND (the end looks far away) '
        'holds nothing: the server says "not in force"', (tester) async {
      final h = _Harness(tester);
      h.env
        ..account = _suspension(endsAt: DateTime(2100, 1, 1))
        ..refreshAnswers[0] = _known(state: 'active');
      await h.pump();
      await h.transition();

      expect(h.pushedRoutes, [RouteNames.splash]);
      expect(find.byType(AccountSanctionScreen), findsNothing);
    });

    testWidgets('the remaining time is the server\'s number, drawn down on '
        'the monotonic clock', (tester) async {
      final h = _Harness(tester);
      h.env
        ..account = _suspension()
        ..refreshAnswers[0] = _known(
          remaining: const Duration(hours: 2, minutes: 3, seconds: 30),
        );
      await h.pump();
      expect(h.text('account-sanction-remaining'), '2시간 3분');

      await h.advance(const Duration(seconds: 30));
      expect(h.text('account-sanction-remaining'), '2시간 3분');
      await h.advance(const Duration(seconds: 1));
      expect(h.text('account-sanction-remaining'), '2시간 2분');
      await h.advance(const Duration(minutes: 3));
      expect(h.text('account-sanction-remaining'), '1시간 59분');
      expect(h.env.refreshCalls, 1, reason: 'only the call made on open');
    });

    testWidgets('when the server\'s remaining time has run out the server is '
        'asked again; its "not in force" answer returns to the app', (
      tester,
    ) async {
      final h = _Harness(tester);
      h.env
        ..account = _suspension()
        ..refreshAnswers[0] = _known(remaining: const Duration(seconds: 150))
        ..refreshAnswers.add(_known(state: 'active', normalised: true));
      await h.pump();
      expect(h.text('account-sanction-remaining'), '2분');
      expect(h.env.refreshCalls, 1);

      await h.advance(const Duration(seconds: 149));
      expect(h.env.refreshCalls, 1);
      expect(h.pushedRoutes, isEmpty);

      // The time ran out: NOT unlocked, the server is asked.
      await h.advance(const Duration(seconds: 1));
      expect(h.pushedRoutes, isEmpty);
      expect(h.text('account-sanction-remaining'), contains('서버에서 확인'));
      await h.advance(_endAskDelay);
      await h.transition();
      expect(h.env.refreshCalls, 2);
      expect(h.pushedRoutes, [RouteNames.splash]);
    });

    // REPLACED. Before: "unknown at the end: the ended document returns to
    // the launch routing" — with the server unreachable the screen unlocked
    // from `suspensionEndsAt` and the device clock.
    testWidgets('remaining time ran out and the server cannot be asked: the '
        'restriction stays, with a re-check', (tester) async {
      final h = _Harness(tester);
      h.env
        ..account = _suspension()
        ..refreshAnswers[0] = _known(remaining: const Duration(seconds: 60))
        ..refreshAnswers.add(const AccountStateRefreshOutcome.unknown());
      await h.pump();

      await h.advance(const Duration(seconds: 60));
      await h.advance(_endAskDelay);
      await h.transition();
      expect(h.env.refreshCalls, 2);
      expect(h.pushedRoutes, isEmpty, reason: 'a failed call never unlocks');
      expect(find.byType(AccountSanctionScreen), findsOneWidget);
      expect(_key('account-sanction-unconfirmed'), findsOneWidget);
      expect(_key('account-sanction-remaining'), findsNothing);

      // Never a poll: nothing more is asked by itself.
      await h.advance(const Duration(hours: 5));
      expect(h.env.refreshCalls, 2);
      expect(h.pushedRoutes, isEmpty);

      // The user asks again; the server now answers.
      h.env.refreshAnswers.add(_known(state: 'active'));
      await h.tap('account-sanction-recheck');
      expect(h.env.refreshCalls, 3);
      expect(h.pushedRoutes, [RouteNames.splash]);
    });

    testWidgets('a still-restricted answer keeps the screen and re-arms from '
        'the NEW remaining time (no polling in between)', (tester) async {
      final h = _Harness(tester);
      h.env
        ..account = _suspension()
        ..refreshAnswers[0] = _known(remaining: const Duration(seconds: 60))
        // An operator extended it.
        ..refreshAnswers.add(_known(remaining: const Duration(minutes: 10)));
      await h.pump();

      await h.advance(const Duration(seconds: 60));
      await h.advance(_endAskDelay);
      expect(h.env.refreshCalls, 2);
      expect(h.text('account-sanction-remaining'), '10분');
      expect(h.pushedRoutes, isEmpty);

      await h.advance(const Duration(minutes: 9, seconds: 59));
      expect(h.env.refreshCalls, 2);
      await h.advance(const Duration(seconds: 1));
      await h.advance(_endAskDelay);
      expect(h.env.refreshCalls, 3);
    });

    testWidgets('a failed call keeps what the server last decided', (
      tester,
    ) async {
      final h = _Harness(tester);
      h.env
        ..account = _suspension()
        ..refreshAnswers[0] = _known(remaining: const Duration(hours: 1))
        ..refreshAnswers.add(const AccountStateRefreshOutcome.unknown());
      await h.pump();
      expect(h.text('account-sanction-remaining'), '1시간');

      // Back from the background with no network.
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      await h.settle();
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await h.settle();

      expect(h.env.refreshCalls, 2);
      expect(h.pushedRoutes, isEmpty);
      expect(find.text('계정 이용이 일시 정지되었어요'), findsOneWidget);
      expect(_key('account-sanction-unconfirmed'), findsOneWidget);
      expect(h.text('account-sanction-unconfirmed'), contains('마지막으로 확인된'));
    });

    testWidgets('an answer that arrives after the session ended changes '
        'nothing', (tester) async {
      final h = _Harness(tester);
      final pending = Completer<AccountStateRefreshOutcome>();
      h.env
        ..account = _suspension()
        ..pending = pending;
      await h.pump();
      h.env.session.add(false);
      await h.settle();

      pending.complete(_known(state: 'active'));
      await h.transition();
      expect(h.pushedRoutes, isEmpty, reason: 'a late answer does not unlock');
      expect(_key('account-sanction-session-ended'), findsOneWidget);
    });

    testWidgets('"pending restore": still locked, with a re-check', (
      tester,
    ) async {
      final h = _Harness(tester);
      h.env
        ..account = _suspension(endsAt: DateTime(2020, 1, 1))
        ..refreshAnswers[0] = _known(
          state: 'active',
          inForce: true,
          kind: 'pending_restore',
        )
        ..refreshAnswers.add(_known(state: 'active'));
      await h.pump();

      expect(h.pushedRoutes, isEmpty);
      expect(_key('account-sanction-pending-restore'), findsOneWidget);
      expect(_key('account-sanction-remaining'), findsNothing);

      await h.tap('account-sanction-recheck');
      expect(h.env.refreshCalls, 2);
      expect(h.pushedRoutes, [RouteNames.splash]);
    });

    testWidgets('in force without a sanction notice (deletion in progress, '
        'no account): locked, never a way in', (tester) async {
      final h = _Harness(tester);
      h.env
        ..account = null
        ..refreshAnswers[0] = _known(
          state: 'withdrawn',
          inForce: true,
          kind: 'deletion_pending',
        );
      await h.pump();

      expect(h.pushedRoutes, isEmpty);
      expect(find.text('지금은 이 계정을 이용할 수 없어요'), findsOneWidget);
      expect(_key('account-sanction-leave'), findsOneWidget);
    });

    testWidgets('app resume asks the server once more', (tester) async {
      final h = _Harness(tester);
      h.env.account = _suspension();
      await h.pump();
      expect(h.env.refreshCalls, 1);

      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      await h.settle();
      expect(h.env.refreshCalls, 1);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await h.settle();
      expect(h.env.refreshCalls, 2);
    });

    testWidgets('an indefinite suspension shows no end and arms no timer', (
      tester,
    ) async {
      final h = _Harness(tester);
      h.env
        ..account = _suspension(actionType: 'indefinite_suspension')
        ..refreshAnswers[0] = _known(actionType: 'indefinite_suspension');
      await h.pump();

      expect(find.text('계정 이용이 정지되었어요'), findsOneWidget);
      expect(_key('account-sanction-remaining'), findsNothing);
      await h.advance(const Duration(days: 30));
      expect(h.env.refreshCalls, 1);
    });

    test('no restriction decision in lib/ reads the wall clock', () {
      // The feature, the launch gate and the two services that read the own
      // account state.
      final files = <File>[
        ...Directory('lib/features/account_sanction')
            .listSync(recursive: true)
            .whereType<File>()
            .where((file) => file.path.endsWith('.dart')),
        File('lib/models/account_setup_state.dart'),
        File('lib/services/account_setup_flow.dart'),
      ];
      for (final file in files) {
        expect(
          file.readAsStringSync(),
          isNot(contains('DateTime.now')),
          reason: '${file.path} must not read the device clock',
        );
      }
      final userService = File(
        'lib/services/user_service.dart',
      ).readAsStringSync();
      final start = userService.indexOf('Future<bool> isRejoinRestricted(');
      final rejoin = userService.substring(
        start,
        userService.indexOf('Future<', start + 10),
      );
      expect(rejoin, isNot(contains('DateTime.now')));
      expect(rejoin, isNot(contains("data['rejoinRestrictedUntil']")));
    });
  });

  group('A3: what the screen shows when the server did not answer', () {
    testWidgets('unknown on open: the stored document\'s notice, locked, '
        'never "active"', (tester) async {
      final h = _Harness(tester);
      h.env.account = _suspension();
      await h.pump();

      expect(h.env.refreshCalls, 1);
      expect(find.text('계정 이용이 일시 정지되었어요'), findsOneWidget);
      expect(_key('account-sanction-unconfirmed'), findsOneWidget);
      // The end is shown as a date; no countdown is computed on the device.
      expect(_key('account-sanction-ends-at'), findsOneWidget);
      expect(_key('account-sanction-remaining'), findsNothing);
      expect(h.pushedRoutes, isEmpty);
    });

    testWidgets('a server answer replaces the document reading', (
      tester,
    ) async {
      final h = _Harness(tester);
      h.env
        ..account = _suspension()
        ..refreshAnswers[0] = _known(
          state: 'banned',
          actionType: 'permanent_ban',
        );
      await h.pump();

      expect(find.text('계정 이용이 영구적으로 제한되었어요'), findsOneWidget);
      expect(_key('account-sanction-remaining'), findsNothing);
      // The start is only on the document; it is kept.
      expect(find.text('2026년 12월 1일'), findsOneWidget);
    });

    // REPLACED. Before: '"active" from the server while the stored document
    // still reads as a sanction does not bounce through the launch routing'
    // — the screen waited for the DEVICE clock to reach the stored end. The
    // server's `inForce: false` (which it gives only once the stored status
    // is restored) is the decision now; nothing waits for a device clock.
    testWidgets('"not in force" leaves at once, whatever the stored end reads '
        'on this device', (tester) async {
      final h = _Harness(tester);
      h.env
        ..account = _suspension(endsAt: DateTime(2100, 1, 1))
        ..refreshAnswers[0] = _known(
          state: 'active',
          normalised: true,
          storedStatusActive: true,
        );
      await h.pump();
      await h.transition();

      expect(h.pushedRoutes, [RouteNames.splash]);
    });
  });

  group('A4: the appeal state comes from the server', () {
    testWidgets('open: received and under review, no second appeal today', (
      tester,
    ) async {
      final h = _Harness(tester);
      h.env
        ..account = _suspension()
        ..refreshAnswers[0] = _known(
          endsAt: DateTime(2026, 12, 20, 18, 5),
          appeal: _appeal('open', today: true),
        );
      await h.pump();

      expect(
        h.text('account-sanction-appeal-open'),
        allOf(contains('접수'), contains('검토 중')),
      );
      expect(_key('account-sanction-appeal'), findsNothing);
    });

    testWidgets('open from an earlier day: a new appeal can be sent', (
      tester,
    ) async {
      final h = _Harness(tester);
      h.env
        ..account = _suspension()
        ..refreshAnswers[0] = _known(
          endsAt: DateTime(2026, 12, 20, 18, 5),
          appeal: _appeal('open'),
        );
      await h.pump();

      expect(_key('account-sanction-appeal-open'), findsOneWidget);
      expect(_key('account-sanction-appeal'), findsOneWidget);
    });

    testWidgets('rejected: says so, and when the next appeal is possible', (
      tester,
    ) async {
      final h = _Harness(tester);
      h.env
        ..account = _suspension()
        ..refreshAnswers[0] = _known(
          endsAt: DateTime(2026, 12, 20, 18, 5),
          appeal: _appeal('rejected', today: true),
        );
      await h.pump();

      expect(
        h.text('account-sanction-appeal-rejected'),
        contains('받아들여지지 않았어요'),
      );
      expect(_key('account-sanction-appeal'), findsNothing);
      expect(_key('account-sanction-appeal-tomorrow'), findsOneWidget);
    });

    testWidgets('accepted while still restricted: does not claim the account '
        'is active', (tester) async {
      final h = _Harness(tester);
      h.env
        ..account = _suspension()
        ..refreshAnswers[0] = _known(
          endsAt: DateTime(2026, 12, 20, 18, 5),
          appeal: _appeal('accepted'),
        );
      await h.pump();

      final copy = h.text('account-sanction-appeal-accepted');
      expect(copy, contains('받아들여졌어요'));
      expect(copy, contains('다른 제한'));
      expect(find.byType(AccountSanctionScreen), findsOneWidget);
      expect(h.pushedRoutes, isEmpty);
      expect(find.text('계정 이용이 일시 정지되었어요'), findsOneWidget);
    });

    testWidgets('a sent appeal asks the server once and shows its stored '
        'state', (tester) async {
      final h = _Harness(tester);
      h.env
        ..account = _suspension()
        ..refreshAnswers.add(
          _known(
            endsAt: DateTime(2026, 12, 20, 18, 5),
            appeal: _appeal('open', today: true),
          ),
        );
      await h.pump();
      expect(h.env.refreshCalls, 1);
      expect(_key('account-sanction-appeal-open'), findsNothing);

      await h.tap('account-sanction-appeal');
      expect(find.byType(SafetyAppealFormScreen), findsOneWidget);
      await tester.enterText(_key('safety-appeal-text'), '조치가 잘못되었다고 생각해요.');
      await tester.pump();
      await tester.tap(_key('safety-appeal-submit'));
      await h.settle();

      expect(h.gateway.signedInTexts, ['조치가 잘못되었다고 생각해요.']);
      expect(h.env.refreshCalls, 2);
      expect(
        h.text('safety-appeal-sent-detail'),
        SafetyAppealFormScreen.signedInSentMessage,
      );

      await tester.tap(_key('safety-appeal-done'));
      await h.transition();
      expect(_key('account-sanction-appeal-open'), findsOneWidget);
      expect(_key('account-sanction-appeal'), findsNothing);
      expect(find.textContaining('이번 버전에서는'), findsNothing);
    });

    testWidgets('a sent appeal whose state the server cannot tell says only '
        'that it was sent', (tester) async {
      final h = _Harness(tester);
      h.env.account = _suspension();
      await h.pump();

      await h.tap('account-sanction-appeal');
      await tester.enterText(_key('safety-appeal-text'), '조치가 잘못되었다고 생각해요.');
      await tester.pump();
      await tester.tap(_key('safety-appeal-submit'));
      await h.settle();
      await tester.tap(_key('safety-appeal-done'));
      await h.transition();

      expect(h.env.refreshCalls, 2);
      expect(_key('account-sanction-appeal-sent'), findsOneWidget);
      expect(_key('account-sanction-appeal-open'), findsNothing);
      expect(_key('account-sanction-appeal'), findsNothing);
    });
  });

  group('A5: the session ends under a restricted account', () {
    testWidgets('the notice stays and the screen offers sign-in', (
      tester,
    ) async {
      final h = _Harness(tester);
      h.env.account = _suspension();
      await h.pump();
      expect(_key('account-sanction-account-management'), findsOneWidget);

      h.env.session.add(false);
      await h.settle();

      // The last notice is still there.
      expect(find.text('계정 이용이 일시 정지되었어요'), findsOneWidget);
      expect(
        find.text(accountSanctionCategoryCopy['harassment']!),
        findsOneWidget,
      );
      // CHANGED (T02): without a session nobody answers any more, so no
      // countdown is drawn (it was computed from the device clock before).
      // The end stays on screen as a date.
      expect(_key('account-sanction-ends-at'), findsOneWidget);
      expect(_key('account-sanction-remaining'), findsNothing);
      expect(_key('account-sanction-session-ended'), findsOneWidget);
      // Nothing that needs a session is offered any more.
      expect(_key('account-sanction-account-management'), findsNothing);
      expect(_key('account-sanction-notification-settings'), findsNothing);
      expect(_key('account-sanction-privacy-settings'), findsNothing);
      expect(_key('account-sanction-terms'), findsNothing);
      expect(_key('account-sanction-appeal'), findsNothing);
      expect(_key('account-sanction-leave'), findsNothing);
      expect(_key('account-sanction-sessionless-guidance'), findsOneWidget);
      expect(h.pushedRoutes, isEmpty, reason: 'no silent trip to the splash');

      await h.tap('account-sanction-sign-in');
      expect(h.env.signOuts, 1);
      expect(h.pushedRoutes, [RouteNames.terms]);
    });

    testWidgets('"unauthenticated" from the server is the same transition', (
      tester,
    ) async {
      final h = _Harness(tester);
      h.env
        ..account = _suspension()
        ..refreshAnswers[0] = const AccountStateRefreshOutcome.sessionEnded();
      await h.pump();

      expect(_key('account-sanction-session-ended'), findsOneWidget);
      expect(find.text('계정 이용이 일시 정지되었어요'), findsOneWidget);
      expect(_key('account-sanction-sign-in'), findsOneWidget);
      expect(h.pushedRoutes, isEmpty);
    });

    testWidgets('a later document or timer does not pull the sessionless '
        'screen away', (tester) async {
      final h = _Harness(tester);
      h.env
        ..account = _suspension()
        ..refreshAnswers[0] = _known(remaining: const Duration(seconds: 60));
      await h.pump();
      h.env.session.add(false);
      await h.settle();

      await h.advance(const Duration(seconds: 60));
      await h.advance(_endAskDelay);
      expect(h.env.refreshCalls, 1, reason: 'no session, nothing to ask');
      expect(h.pushedRoutes, isEmpty);
      // CHANGED (T02). Before: 'account-sanction-ended-sign-in' ("the period
      // is over, sign in again") appeared when the DEVICE clock passed the
      // end. The client no longer says a restriction is over; it says what
      // signing in again does.
      expect(_key('account-sanction-ended-sign-in'), findsNothing);
      expect(_key('account-sanction-after-end-sign-in'), findsOneWidget);
      expect(_key('account-sanction-sign-in'), findsOneWidget);
    });

    testWidgets('an appeal refused for the ended session turns the screen '
        'sessionless', (tester) async {
      final h = _Harness(tester);
      h.env.account = _suspension();
      h.gateway.failure = const SafetyAppealException(
        SafetyAppealFailure.sessionExpired,
      );
      await h.pump();

      await h.tap('account-sanction-appeal');
      await tester.enterText(_key('safety-appeal-text'), '조치가 잘못되었다고 생각해요.');
      await tester.pump();
      await tester.tap(_key('safety-appeal-submit'));
      await h.settle();
      expect(_key('safety-appeal-sent'), findsNothing);

      await tester.pageBack();
      await h.transition();
      expect(_key('account-sanction-session-ended'), findsOneWidget);
      expect(_key('account-sanction-sign-in'), findsOneWidget);
    });
  });

  group('A5: refused sign-in', () {
    testWidgets('with details: notice, remaining time and the ticket appeal', (
      tester,
    ) async {
      final h = _Harness(tester);
      await h.pump(refusal: _refusal());

      expect(h.env.reads, 0);
      expect(h.env.refreshCalls, 0, reason: 'no session, nothing to ask');
      expect(find.text('계정 이용이 일시 정지되었어요'), findsOneWidget);
      // CHANGED (T02): a refusal carries an end, not a server "remaining";
      // the end is shown as a date and no countdown is computed here.
      expect(_key('account-sanction-ends-at'), findsOneWidget);
      expect(_key('account-sanction-remaining'), findsNothing);
      expect(find.textContaining(_ticketValue), findsNothing);

      await h.tap('account-sanction-appeal');
      await tester.enterText(
        _key('safety-appeal-text'),
        '가입이 거절된 이유를 확인해 주세요.',
      );
      await tester.pump();
      await tester.tap(_key('safety-appeal-submit'));
      await h.settle();

      expect(h.gateway.ticketValues, [_ticketValue]);
      expect(
        h.text('safety-appeal-sent-detail'),
        SafetyAppealFormScreen.ticketSentMessage,
      );
      // Single use, also for a later refusal without details.
      expect(SignInRefusalMemory.held(), isNull);
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getKeys(), isEmpty);
      expect(h.pushedRoutes, isEmpty);
    });

    testWidgets('showing a refusal keeps its ticket in memory', (tester) async {
      final h = _Harness(tester);
      final refusal = _refusal();
      await h.pump(refusal: refusal);
      expect(SignInRefusalMemory.held(), same(refusal));
    });

    testWidgets('without details: the generic refusal and "try again later"', (
      tester,
    ) async {
      final h = _Harness(tester);
      await h.pump(refusedWithoutDetails: true);

      expect(
        h.text('account-sanction-refused-retry-later'),
        contains('잠시 후 다시 시도'),
      );
      // No notice is invented for it.
      expect(_key('account-sanction-headline'), findsNothing);
      expect(_key('account-sanction-category'), findsNothing);
      expect(_key('account-sanction-appeal'), findsNothing);
      expect(_key('account-sanction-account-management'), findsNothing);
      expect(_key('account-sanction-sessionless-guidance'), findsOneWidget);
      expect(h.env.reads, 0);
      expect(h.env.refreshCalls, 0);

      await h.tap('account-sanction-leave');
      expect(h.env.refusedSessionDrops, 1);
      expect(h.env.signOuts, 0);
      expect(h.pushedRoutes, [RouteNames.terms]);
    });

    testWidgets('without details, with a ticket still held: that ticket stays '
        'usable, its notice is not repeated', (tester) async {
      final h = _Harness(tester);
      final earlier = _refusal();
      SignInRefusalMemory.remember(earlier);
      await h.pump(
        refusal: SignInRefusalMemory.held(),
        refusedWithoutDetails: true,
      );

      expect(_key('account-sanction-refused-retry-later'), findsOneWidget);
      expect(_key('account-sanction-headline'), findsNothing);
      expect(
        h.text('account-sanction-ticket-appeal-intro'),
        contains('앞서 안내받은'),
      );

      await h.tap('account-sanction-appeal');
      await tester.enterText(
        _key('safety-appeal-text'),
        '가입이 거절된 이유를 확인해 주세요.',
      );
      await tester.pump();
      await tester.tap(_key('safety-appeal-submit'));
      await h.settle();
      expect(h.gateway.ticketValues, [_ticketValue]);
    });

    testWidgets('without details, held ticket expired: no form', (
      tester,
    ) async {
      final h = _Harness(tester);
      SignInRefusalMemory.remember(_refusal());
      // 31 minutes on the monotonic clock since the ticket was received.
      h.mono += const Duration(minutes: 31);
      await h.pump(
        refusal: SignInRefusalMemory.held(),
        refusedWithoutDetails: true,
      );

      expect(_key('account-sanction-refused-retry-later'), findsOneWidget);
      expect(_key('account-sanction-appeal'), findsNothing);
    });
  });

  group('A6: a sessionless user is told plainly where to turn', () {
    testWidgets('no in-app withdrawal or settings; the hosted pages and the '
        'support address instead', (tester) async {
      final h = _Harness(tester);
      await h.pump(refusal: _refusal());

      expect(_key('account-sanction-account-management'), findsNothing);
      expect(_key('account-sanction-notification-settings'), findsNothing);
      expect(_key('account-sanction-privacy-settings'), findsNothing);
      expect(_key('account-sanction-terms'), findsNothing);
      expect(find.text('계정 탈퇴'), findsNothing);

      final guidance = h.text('account-sanction-sessionless-guidance');
      expect(guidance, contains('할 수 없어요'));
      expect(guidance, contains('계정 삭제'));
      expect(guidance, contains('동의 철회'));

      expect(
        tester
            .widget<SelectableText>(_key('account-sanction-support-email'))
            .data,
        'support@seolleyeon.com',
      );

      await h.tap('account-sanction-account-deletion-guide');
      await h.tap('account-sanction-support');
      expect(h.opened.map((uri) => uri.toString()), [
        'https://seolleyeon.com/account-deletion',
        'https://seolleyeon.com/support',
      ]);
      expect(h.pushedRoutes, isEmpty, reason: 'external pages, no app route');
    });

    test('the addresses are the ones the required-update screen uses', () {
      expect(
        RequiredUpdateScreen.accountDeletionGuideUrl,
        'https://seolleyeon.com/account-deletion',
      );
      expect(
        RequiredUpdateScreen.supportGuideUrl,
        'https://seolleyeon.com/support',
      );
      expect(RequiredUpdateScreen.supportEmail, 'support@seolleyeon.com');

      final source = File(
        'lib/features/account_sanction/screens/account_sanction_screen.dart',
      ).readAsStringSync();
      // Reused, not retyped.
      expect(source, contains('RequiredUpdateScreen.accountDeletionGuideUrl'));
      expect(source, contains('RequiredUpdateScreen.supportGuideUrl'));
      expect(source, contains('RequiredUpdateScreen.supportEmail'));
      expect(source, isNot(contains('https://')));
      expect(source, contains('LaunchMode.externalApplication'));
    });
  });

  group('A7: a signed-in restricted account keeps its rights', () {
    testWidgets('withdrawal, notification / privacy settings, the terms and '
        'support are reachable; nothing else is', (tester) async {
      final h = _Harness(tester);
      h.env.account = _suspension();
      await h.pump();

      for (final (key, route) in [
        (
          'account-sanction-notification-settings',
          RouteNames.notificationSettings,
        ),
        ('account-sanction-terms', RouteNames.termsWebview),
        ('account-sanction-account-management', RouteNames.accountManagement),
      ]) {
        h.pushedRoutes.clear();
        await h.tap(key);
        expect(h.pushedRoutes, [route], reason: key);
        Navigator.of(tester.element(find.byType(Scaffold).last)).pop();
        await h.transition();
      }

      h.pushedRoutes.clear();
      await h.tap('account-sanction-support');
      expect(h.opened.single.toString(), 'https://seolleyeon.com/support');
      expect(
        tester
            .widget<SelectableText>(_key('account-sanction-support-email'))
            .data,
        'support@seolleyeon.com',
      );
      // The sessionless wording is not shown to someone who can still act.
      expect(_key('account-sanction-sessionless-guidance'), findsNothing);
      expect(_key('account-sanction-account-deletion-guide'), findsNothing);

      await h.tap('account-sanction-privacy-settings');
      expect(find.byType(SanctionPrivacySettingsScreen), findsOneWidget);
      expect(h.pushedRoutes, isEmpty, reason: 'not the app settings route');
    });

    test('the screen links to nothing else of the service', () {
      final source = File(
        'lib/features/account_sanction/screens/account_sanction_screen.dart',
      ).readAsStringSync();
      final routes = RegExp(
        r'RouteNames\.(\w+)',
      ).allMatches(source).map((match) => match.group(1)).toSet();
      expect(routes, {
        'splash',
        'terms',
        'notificationSettings',
        'termsWebview',
        'accountManagement',
      });
    });
  });

  group('privacy settings of a restricted account', () {
    testWidgets('reads and writes the one setting the rules leave open', (
      tester,
    ) async {
      final store = _PrivacyStore()..value = false;
      await tester.pumpWidget(
        CupertinoApp(home: SanctionPrivacySettingsScreen(store: store)),
      );
      await tester.pump();
      await tester.pump();

      final toggle = _key('sanction-privacy-avoid-same-department');
      expect(tester.widget<CupertinoSwitch>(toggle).value, isFalse);

      await tester.tap(toggle);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
      expect(store.saved, [true]);
      expect(tester.widget<CupertinoSwitch>(toggle).value, isTrue);
      expect(_key('sanction-privacy-error'), findsNothing);
    });

    testWidgets('a refused write is rolled back and said so', (tester) async {
      final store = _PrivacyStore()
        ..value = true
        ..saveError = StateError('permission-denied');
      await tester.pumpWidget(
        CupertinoApp(home: SanctionPrivacySettingsScreen(store: store)),
      );
      await tester.pump();
      await tester.pump();

      final toggle = _key('sanction-privacy-avoid-same-department');
      await tester.tap(toggle);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));

      expect(tester.widget<CupertinoSwitch>(toggle).value, isTrue);
      expect(_key('sanction-privacy-error'), findsOneWidget);
      expect(find.textContaining('permission-denied'), findsNothing);
    });

    testWidgets('no session or a failed read: a retry, never a guessed value', (
      tester,
    ) async {
      final store = _PrivacyStore()..loadError = StateError('offline');
      await tester.pumpWidget(
        CupertinoApp(home: SanctionPrivacySettingsScreen(store: store)),
      );
      await tester.pump();
      await tester.pump();

      expect(_key('sanction-privacy-avoid-same-department'), findsNothing);
      store
        ..loadError = null
        ..value = true;
      await tester.tap(_key('sanction-privacy-retry'));
      await tester.pump();
      await tester.pump();
      expect(
        tester
            .widget<CupertinoSwitch>(
              _key('sanction-privacy-avoid-same-department'),
            )
            .value,
        isTrue,
      );
    });

    test(
      'the write touches only the fields a restricted account may write',
      () {
        final screen = File(
          'lib/features/account_sanction/screens/'
          'sanction_privacy_settings_screen.dart',
        ).readAsStringSync();
        expect(screen, contains('savePrivacySettings('));
        expect(screen, contains("{'avoidSameDepartment': value}"));

        final service = File(
          'lib/services/user_service.dart',
        ).readAsStringSync();
        final start = service.indexOf('Future<void> savePrivacySettings(');
        expect(start, isNonNegative);
        final body = service.substring(
          start,
          service.indexOf('\n  }\n', start),
        );
        // firestore.rules restrictedAccountOwnDocUpdateOnly: privacySettings,
        // privacySettingsUpdatedAt, updatedAt (plus consent / notification
        // keys this write does not use).
        final written = RegExp(
          r"'([A-Za-z]+)(?:\.\$[A-Za-z.]+|\.[A-Za-z]+)?'\s*:",
        ).allMatches(body).map((match) => match.group(1)).toSet();
        expect(
          written.difference({
            'privacySettings',
            'privacySettingsUpdatedAt',
            'updatedAt',
          }),
          isEmpty,
          reason: 'savePrivacySettings writes $written',
        );
        expect(body, contains('.update('));
      },
    );
  });
}

class _PrivacyStore implements SanctionPrivacySettingsStore {
  bool? value;
  Object? loadError;
  Object? saveError;
  final List<bool> saved = [];

  @override
  Future<bool?> loadAvoidSameDepartment() async {
    final error = loadError;
    if (error != null) throw error;
    return value;
  }

  @override
  Future<void> saveAvoidSameDepartment(bool value) async {
    final error = saveError;
    if (error != null) throw error;
    saved.add(value);
  }
}
