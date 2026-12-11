import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/chat/models/safety_stamp_verification.dart';
import 'package:seolleyeon/features/chat/services/safety_stamp_ble_transport.dart';
import 'package:seolleyeon/features/chat/services/safety_stamp_verification_service.dart';
import 'package:seolleyeon/features/chat/utils/safety_stamp_background_window.dart';

import 'safety_stamp_test_fakes.dart';

// RES-15 (owner decision): on iOS the safety-stamp advertisement may stay on
// air in the BACKGROUND only from ten minutes before to ten minutes after the
// promise time, as an aid for the partner's foreground attempt.
//
// LOGIC VERIFIED WITH FAKES / DEVICE NOT VERIFIED: the radio, the clock and
// the app lifecycle are fakes. Whether iOS really keeps the advertisement on
// air while the app is suspended, and whether another phone finds it, is not
// exercised here and cannot be on this machine (no macOS / Xcode / iPhone).

/// The promise instant used throughout: 2026-12-05 18:00 KST.
final DateTime _promise = DateTime.utc(2026, 12, 5, 9);

class _Clock {
  _Clock(this.now);
  DateTime now;
  DateTime call() => now;
}

class _Device {
  _Device(
    FakeAir air,
    this.clock,
    this.userId,
    this.partnerId, {
    TargetPlatform platform = TargetPlatform.iOS,
  }) : transport = FakeStampTransport(air),
       presence = SafetyStampPresence.detached(
         now: clock.call,
         platform: platform,
       ) {
    service = SafetyStampVerificationService(
      transport: transport,
      presence: presence,
      beaconSource: server.sourceFor(userId),
      captureLocation: () async => fakeLocationFix(),
    );
  }

  static const promiseId = 'promise-1';
  static const roomId = 'room-1';

  /// Stands in for the server: the two users are each other's counterpart.
  static final FakeBeaconServer server = FakeBeaconServer(const {
    'user-a': 'a',
    'user-b': 'b',
  });

  final _Clock clock;
  final String userId;
  final String partnerId;
  final FakeStampTransport transport;
  final SafetyStampPresence presence;
  late final SafetyStampVerificationService service;

  Future<bool> openScreen({DateTime? promiseTime, bool withTime = true}) =>
      service.startPresence(
        roomId: roomId,
        promiseId: promiseId,
        currentUserId: userId,
        promiseTime: withTime ? (promiseTime ?? _promise) : null,
      );

  /// The platform only moves between neighbouring lifecycle states.
  void background() {
    for (final state in [
      AppLifecycleState.inactive,
      AppLifecycleState.hidden,
      AppLifecycleState.paused,
    ]) {
      presence.didChangeAppLifecycleState(state);
    }
  }

  void foreground() {
    for (final state in [
      AppLifecycleState.hidden,
      AppLifecycleState.inactive,
      AppLifecycleState.resumed,
    ]) {
      presence.didChangeAppLifecycleState(state);
    }
  }

  /// Taps "stamp" in the foreground and waits for the result.
  Future<SafetyStampVerificationResult> stamp(WidgetTester tester) async {
    SafetyStampVerificationResult? result;
    unawaited(
      service
          .verifyNearbyAndCaptureLocation(
            roomId: roomId,
            promiseId: promiseId,
            currentUserId: userId,
            promiseTime: _promise,
          )
          .then<void>((value) => result = value),
    );
    for (var i = 0; i < 10 && result == null; i++) {
      clock.now = clock.now.add(const Duration(seconds: 1));
      await tester.pump(const Duration(seconds: 1));
    }
    return result!;
  }
}

void main() {
  late FakeAir air;
  late _Clock clock;
  late _Device a;
  late _Device b;

  /// Sets the device clock relative to the promise time.
  void at(Duration offset) => clock.now = _promise.add(offset);

  /// Time passes while the process RUNS: the clock and the timers move.
  Future<void> elapse(WidgetTester tester, Duration duration) async {
    clock.now = clock.now.add(duration);
    await tester.pump(duration);
    await tester.pump();
  }

  /// Time passes while the app is SUSPENDED: the clock moves, no timer runs.
  void suspendFor(Duration duration) => clock.now = clock.now.add(duration);

  setUp(() {
    air = FakeAir();
    clock = _Clock(_promise);
    a = _Device(air, clock, 'user-a', 'user-b');
    b = _Device(air, clock, 'user-b', 'user-a');
  });

  Future<void> releaseAll() async {
    await a.presence.resetForTest();
    await b.presence.resetForTest();
  }

  group('the window', () {
    test('is ten minutes either side of the promise instant, ends '
        'included', () {
      bool inside(Duration offset) =>
          SafetyStampBackgroundWindow.contains(_promise, _promise.add(offset));

      expect(inside(const Duration(minutes: -11)), isFalse);
      expect(inside(const Duration(minutes: -10, seconds: -1)), isFalse);
      expect(inside(const Duration(minutes: -10)), isTrue);
      expect(inside(Duration.zero), isTrue);
      expect(inside(const Duration(minutes: 10)), isTrue);
      expect(inside(const Duration(minutes: 10, seconds: 1)), isFalse);
      expect(inside(const Duration(minutes: 11)), isFalse);
    });

    test('an unknown promise time is never inside', () {
      expect(SafetyStampBackgroundWindow.contains(null, _promise), isFalse);
      expect(
        SafetyStampBackgroundWindow.remaining(null, _promise),
        Duration.zero,
      );
    });

    test('follows the promise instant, not the wall-clock zone', () {
      // The same instant written in three zones.
      final seoul = DateTime.parse('2026-12-05T18:00:00+09:00');
      final newYork = DateTime.parse('2026-12-05T04:00:00-05:00');
      expect(seoul.isAtSameMomentAs(_promise), isTrue);
      expect(newYork.isAtSameMomentAs(_promise), isTrue);

      for (final promise in [seoul, newYork, _promise, _promise.toLocal()]) {
        final justInside = _promise.add(const Duration(minutes: 10));
        final justOutside = _promise.add(const Duration(minutes: 11));
        for (final now in [justInside, justInside.toLocal()]) {
          expect(SafetyStampBackgroundWindow.contains(promise, now), isTrue);
        }
        for (final now in [justOutside, justOutside.toLocal()]) {
          expect(SafetyStampBackgroundWindow.contains(promise, now), isFalse);
        }
        expect(
          SafetyStampBackgroundWindow.endOf(promise),
          _promise.add(const Duration(minutes: 10)),
        );
      }
    });
  });

  group('iOS: entering the background', () {
    testWidgets('11 minutes before: nothing stays on air, and the foreground '
        'gets it back', (tester) async {
      at(const Duration(minutes: -11));
      expect(await a.openScreen(), isTrue, reason: 'foreground is unaffected');

      a.background();
      await tester.pump();
      expect(a.transport.advertising, isFalse);
      expect(a.presence.isHeld, isTrue, reason: 'the hold itself survives');

      a.foreground();
      await tester.pump();
      expect(a.transport.advertising, isTrue);
      expect(a.transport.permissionPrompts, 0);
      await releaseAll();
    });

    for (final entry in <String, Duration>{
      '10 minutes before': const Duration(minutes: -10),
      'at the promise time': Duration.zero,
      '10 minutes after': const Duration(minutes: 10),
    }.entries) {
      testWidgets('${entry.key}: the advertisement stays on air', (
        tester,
      ) async {
        at(entry.value);
        await a.openScreen();
        final starts = a.transport.startCalls;

        a.background();
        await tester.pump();

        expect(a.transport.advertising, isTrue);
        expect(a.transport.stopCalls, 0);
        expect(a.transport.startCalls, starts, reason: 'kept, not restarted');
        await releaseAll();
      });
    }

    testWidgets('11 minutes after: stopped', (tester) async {
      at(const Duration(minutes: 11));
      await a.openScreen();

      a.background();
      await tester.pump();

      expect(a.transport.advertising, isFalse);
      await releaseAll();
    });

    testWidgets('inside the window it stays until the window ends, then is '
        'torn down', (tester) async {
      // Opened at T-10: the idle hold alone would end at T+0.
      at(const Duration(minutes: -10));
      await a.openScreen();
      a.background();
      await tester.pump();

      await elapse(tester, const Duration(minutes: 15)); // T+5
      expect(a.transport.advertising, isTrue);

      await elapse(tester, const Duration(minutes: 5)); // T+10
      expect(a.transport.advertising, isTrue, reason: 'the end is included');

      await elapse(tester, const Duration(minutes: 1)); // T+11
      expect(a.transport.advertising, isFalse);
      expect(a.presence.isHeld, isFalse, reason: 'session torn down');

      // No timer is left behind.
      final stops = a.transport.stopCalls;
      await elapse(tester, const Duration(hours: 1));
      expect(a.transport.stopCalls, stops);
    });

    testWidgets('a hold that outlives the window only loses the radio at '
        'the window end', (tester) async {
      at(const Duration(minutes: 8));
      await a.openScreen(); // idle hold until T+18
      a.background();
      await tester.pump();
      expect(a.transport.advertising, isTrue);

      await elapse(tester, const Duration(minutes: 3)); // T+11
      expect(a.transport.advertising, isFalse);
      expect(a.presence.isHeld, isTrue);

      // Back in the foreground the stamp flow continues as before.
      a.foreground();
      await tester.pump();
      expect(a.transport.advertising, isTrue);
      await releaseAll();
    });

    testWidgets('an unknown promise time: nothing stays on air', (
      tester,
    ) async {
      at(Duration.zero);
      expect(await a.openScreen(withTime: false), isTrue);

      a.background();
      await tester.pump();
      expect(a.transport.advertising, isFalse);

      // The time arrives later (room snapshot) while in the foreground.
      a.foreground();
      await tester.pump();
      a.service.updatePresenceSchedule(promiseTime: _promise);
      a.background();
      await tester.pump();
      expect(a.transport.advertising, isTrue);
      await releaseAll();
    });

    testWidgets('nothing is started from the background outside the window', (
      tester,
    ) async {
      at(const Duration(minutes: -30));
      await a.openScreen();
      a.background();
      await tester.pump();
      expect(a.transport.advertising, isFalse);
      final starts = a.transport.startCalls;

      expect(await a.openScreen(), isFalse);
      await a.presence.reassert();

      expect(a.transport.startCalls, starts);
      expect(a.transport.advertising, isFalse);
      expect(a.transport.permissionPrompts, 0);
      expect(a.transport.bluetoothPrompts, 0);
      await releaseAll();
    });

    testWidgets('never scans in the background', (tester) async {
      at(const Duration(minutes: -5));
      await a.openScreen();
      a.background();
      await tester.pump();
      await elapse(tester, const Duration(minutes: 20));

      expect(a.transport.scanStarts, 0);
      expect(a.transport.activeScans, 0);
    });
  });

  group('iOS: suspension and resume', () {
    testWidgets('suspended inside the window, resumed after it: stopped and '
        'not restarted', (tester) async {
      at(const Duration(minutes: -5));
      await a.openScreen();
      a.background();
      await tester.pump();
      final starts = a.transport.startCalls;

      // iOS suspends the app: no timer runs, the system may keep the
      // advertisement on air.
      suspendFor(const Duration(minutes: 35)); // T+30
      expect(a.transport.advertising, isTrue);

      a.foreground();
      await tester.pump();

      expect(a.transport.advertising, isFalse);
      expect(a.presence.isHeld, isFalse);
      expect(a.transport.startCalls, starts);
      await releaseAll();
    });

    testWidgets('suspended and woken in the background after the window: '
        'the first callback stops it', (tester) async {
      at(const Duration(minutes: -5));
      await a.openScreen();
      a.background();
      await tester.pump();

      suspendFor(const Duration(minutes: 20)); // T+15
      a.presence.didChangeAppLifecycleState(AppLifecycleState.paused);
      await tester.pump();

      expect(a.transport.advertising, isFalse);
      await releaseAll();
    });

    testWidgets('dropped by the OS and resumed inside the hold: put back, '
        'without prompting', (tester) async {
      at(const Duration(minutes: -5));
      await a.openScreen();
      a.background();
      await tester.pump();
      a.transport.dropAdvertisement();
      suspendFor(const Duration(minutes: 3));

      a.foreground();
      await tester.pump();

      expect(a.transport.advertising, isTrue);
      expect(a.transport.permissionPrompts, 0);
      await releaseAll();
    });

    testWidgets('Bluetooth turned off meanwhile: not restarted, no prompt, '
        'and it recovers when Bluetooth is back', (tester) async {
      at(const Duration(minutes: -5));
      await a.openScreen();
      a.background();
      await tester.pump();
      a.transport
        ..bluetoothOn = false
        ..dropAdvertisement();
      final starts = a.transport.startCalls;

      a.foreground();
      await tester.pump();
      expect(a.transport.advertising, isFalse);
      expect(a.transport.startCalls, starts);
      expect(a.transport.bluetoothPrompts, 0);

      a.transport.bluetoothOn = true;
      a.background();
      a.foreground();
      await tester.pump();
      expect(a.transport.advertising, isTrue);
      await releaseAll();
    });

    testWidgets('permission revoked meanwhile: not restarted, no prompt', (
      tester,
    ) async {
      at(const Duration(minutes: -5));
      await a.openScreen();
      a.background();
      await tester.pump();
      a.transport
        ..permissionGranted = false
        ..dropAdvertisement();
      final starts = a.transport.startCalls;

      a.foreground();
      await tester.pump();

      expect(a.transport.advertising, isFalse);
      expect(a.transport.startCalls, starts);
      expect(a.transport.permissionPrompts, 0);
      await releaseAll();
    });

    testWidgets('permission denied from the start: nothing in the '
        'background either', (tester) async {
      at(const Duration(minutes: -5));
      a.transport
        ..permissionGranted = false
        ..grantOnRequest = false;
      expect(await a.openScreen(), isFalse);

      a.background();
      a.foreground();
      await tester.pump();

      expect(a.transport.advertising, isFalse);
      expect(a.transport.permissionPrompts, 0);
    });
  });

  group('iOS: the device clock changes', () {
    testWidgets('set forward past the window while in the background: the '
        'next callback stops it', (tester) async {
      at(const Duration(minutes: -5));
      await a.openScreen();
      a.background();
      await tester.pump();

      at(const Duration(hours: 3));
      a.presence.didChangeAppLifecycleState(AppLifecycleState.inactive);
      await tester.pump();

      expect(a.transport.advertising, isFalse);
      await releaseAll();
    });

    testWidgets('set back to before the window: stopped as well', (
      tester,
    ) async {
      at(const Duration(minutes: -5));
      await a.openScreen();
      a.background();
      await tester.pump();

      at(const Duration(hours: -2));
      a.presence.didChangeAppLifecycleState(AppLifecycleState.paused);
      await tester.pump();

      expect(a.transport.advertising, isFalse);
      await releaseAll();
    });

    testWidgets('the end-of-window timer re-reads the clock', (tester) async {
      at(const Duration(minutes: -5));
      await a.openScreen();
      a.background(); // timer armed for the 15 minutes left
      await tester.pump();

      // The clock is set back three minutes; no lifecycle callback follows.
      at(const Duration(minutes: -8));
      await elapse(tester, const Duration(minutes: 15, seconds: 2)); // T+7
      expect(
        a.transport.advertising,
        isTrue,
        reason: 'still inside the window by the corrected clock',
      );

      await elapse(tester, const Duration(minutes: 4)); // T+11
      expect(a.transport.advertising, isFalse);
      await releaseAll();
    });

    testWidgets('a time-zone change does not move the window', (tester) async {
      // The promise is the same instant however the zone renders it.
      at(const Duration(minutes: -5));
      await a.openScreen(promiseTime: _promise.toLocal());
      a.background();
      await tester.pump();
      expect(a.transport.advertising, isTrue);
      expect(a.presence.heldPromiseTime!.isAtSameMomentAs(_promise), isTrue);

      // Same instant, now reported as local time.
      clock.now = _promise.add(const Duration(minutes: 11)).toLocal();
      a.presence.didChangeAppLifecycleState(AppLifecycleState.paused);
      await tester.pump();
      expect(a.transport.advertising, isFalse);
      await releaseAll();
    });
  });

  group('two devices', () {
    testWidgets('inside the window a backgrounded device is found by the '
        'partner in the foreground', (tester) async {
      at(const Duration(minutes: -2));
      await a.openScreen();
      a.background();
      await tester.pump();

      final result = await b.stamp(tester);

      expect(result.isSuccess, isTrue);
      // The backgrounded side did nothing but advertise: it scanned for
      // nobody and its own stamp still needs its own foreground attempt.
      expect(a.transport.scanStarts, 0);

      a.foreground();
      await tester.pump();
      expect((await a.stamp(tester)).isSuccess, isTrue);
      await releaseAll();
    });

    testWidgets('outside the window the partner simply does not find it, '
        'and a foreground retry works', (tester) async {
      at(const Duration(minutes: 20));
      await a.openScreen();
      a.background();
      await tester.pump();
      expect(a.transport.advertising, isFalse);

      // A background miss is an ordinary "not nearby": it decides nothing.
      final miss = await b.stamp(tester);
      expect(miss.failure, SafetyStampVerificationFailure.partnerNotNearby);

      a.foreground();
      await tester.pump();
      expect((await b.stamp(tester)).isSuccess, isTrue);
      expect((await a.stamp(tester)).isSuccess, isTrue);
      await releaseAll();
    });

    testWidgets('both sides done: torn down at once, also in the '
        'background', (tester) async {
      at(const Duration(minutes: -2));
      await a.openScreen();
      await b.openScreen();
      a.background();
      await tester.pump();

      await a.service.completePresence();
      await b.service.completePresence();
      expect(a.transport.advertising, isFalse);
      expect(b.transport.advertising, isFalse);

      final stops = a.transport.stopCalls;
      await elapse(tester, const Duration(minutes: 30));
      expect(a.transport.stopCalls, stops, reason: 'no timer left behind');
    });
  });

  group('Android is left as it was', () {
    testWidgets('backgrounding far outside the window keeps the presence '
        'until the idle hold ends', (tester) async {
      final android = _Device(
        air,
        clock,
        'user-c',
        'user-a',
        platform: TargetPlatform.android,
      );
      at(const Duration(minutes: 40));
      await android.openScreen();

      android.background();
      await tester.pump();
      expect(android.transport.advertising, isTrue);
      expect(android.transport.stopCalls, 0);

      await elapse(
        tester,
        SafetyStampPresence.holdDuration - const Duration(seconds: 30),
      );
      expect(android.transport.advertising, isTrue);

      await elapse(tester, const Duration(minutes: 1));
      expect(android.transport.advertising, isFalse);
    });
  });

  group('what is advertised', () {
    // The values come from the server (here: the fake one). What this
    // checks is that the device puts on air exactly what it was issued, in
    // the beacon format, and nothing of its own.
    testWidgets('the server-issued beacon: a promise-scoped UUID and a short '
        'token, no user id, no promise id, nothing stable across promises', (
      tester,
    ) async {
      at(const Duration(minutes: -2));
      await a.openScreen();
      final uuid = a.transport.serviceUuid!;
      final name = SafetyStampBeaconFormat.localName(a.transport.token!);
      expect(uuid, _Device.server.uuidOf(_Device.promiseId, 'user-a'));
      expect(
        a.transport.token,
        _Device.server.tokenOf(_Device.promiseId, 'user-a'),
      );

      expect(
        RegExp(
          r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
        ).hasMatch(uuid),
        isTrue,
      );
      expect(RegExp(r'^SYN[0-9a-f]{7}$').hasMatch(name), isTrue);
      for (final secret in ['user-a', 'user-b', _Device.promiseId]) {
        expect(uuid, isNot(contains(secret)));
        expect(name, isNot(contains(secret)));
      }

      await a.service.startPresence(
        roomId: _Device.roomId,
        promiseId: 'another-promise',
        currentUserId: 'user-a',
        promiseTime: _promise,
      );
      expect(a.transport.serviceUuid, isNot(uuid));
      expect(
        SafetyStampBeaconFormat.localName(a.transport.token!),
        isNot(name),
      );
      await releaseAll();
    });
  });
}
