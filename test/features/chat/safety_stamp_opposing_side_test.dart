import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/chat/models/safety_stamp_verification.dart';
import 'package:seolleyeon/features/chat/services/safety_stamp_ble_transport.dart';
import 'package:seolleyeon/features/chat/services/safety_stamp_verification_service.dart';

import 'safety_stamp_test_fakes.dart';

// Owner policy: a participant may stamp when at least one participant of the
// OTHER side is nearby (the counterpart in 1:1, a member of the opposing
// team in a team meeting). A teammate nearby never counts.
//
// The device does not know the sides: the server issues the beacons to look
// for. These tests check the device half - it scans for exactly those, never
// counts anything else, and reports what it observed.
//
// LOGIC VERIFIED WITH FAKES / REAL DEVICE NOT VERIFIED: the radio is a fake
// shared "air" and the server is FakeBeaconServer. Whether two real phones
// see each other's advertisement (and its token) is not exercised here. The
// server half (who is eligible, is the evidence valid) is covered by
// functions/src/safetyStampProximity.test.ts and the emulator suite.

const _room = 'season_match1';
const _promise = 'promise-1';

/// 3:3: a1 a2 a3 against b1 b2 b3.
const Map<String, String> _teams = {
  'a1': 'A',
  'a2': 'A',
  'a3': 'A',
  'b1': 'B',
  'b2': 'B',
  'b3': 'B',
};

class _Device {
  _Device(FakeAir air, FakeBeaconServer server, this.userId, {this.now})
    : transport = FakeStampTransport(air),
      presence = SafetyStampPresence.detached(now: now) {
    service = SafetyStampVerificationService(
      transport: transport,
      presence: presence,
      beaconSource: server.sourceFor(userId),
      captureLocation: () async => fakeLocationFix(),
    );
  }

  final String userId;
  final DateTime Function()? now;
  final FakeStampTransport transport;
  final SafetyStampPresence presence;
  late final SafetyStampVerificationService service;

  /// The stamp screen is open: the device is discoverable.
  Future<bool> open({String promiseId = _promise}) => service.startPresence(
    roomId: _room,
    promiseId: promiseId,
    currentUserId: userId,
  );

  Future<SafetyStampVerificationResult> stamp(WidgetTester tester) async {
    SafetyStampVerificationResult? result;
    unawaited(
      service
          .verifyNearbyAndCaptureLocation(
            roomId: _room,
            promiseId: _promise,
            currentUserId: userId,
          )
          .then<void>((value) => result = value),
    );
    for (var i = 0; i < 10 && result == null; i++) {
      await tester.pump(const Duration(seconds: 1));
    }
    return result!;
  }
}

void main() {
  late FakeAir air;
  late FakeBeaconServer server;
  final devices = <_Device>[];

  _Device device(String userId, {DateTime Function()? now}) {
    final created = _Device(air, server, userId, now: now);
    devices.add(created);
    return created;
  }

  setUp(() {
    air = FakeAir();
    server = FakeBeaconServer(Map<String, String>.of(_teams));
    devices.clear();
  });

  Future<void> releaseAll() async {
    for (final d in devices) {
      await d.presence.resetForTest();
    }
  }

  group('1:1', () {
    setUp(() {
      server = FakeBeaconServer({'me': 'me', 'partner': 'partner'});
    });

    testWidgets('the counterpart nearby: success, and the evidence is the '
        'counterpart\'s beacon with its token', (tester) async {
      final me = device('me');
      await device('partner').open();

      final result = await me.stamp(tester);

      expect(result.isSuccess, isTrue);
      expect(result.proximity?.toRequestMap(), {
        'serviceUuid': server.uuidOf(_promise, 'partner'),
        'token': server.tokenOf(_promise, 'partner'),
      });
      expect(me.transport.lastScanTargets, {
        server.uuidOf(_promise, 'partner'),
      });
      await releaseAll();
    });

    testWidgets('an unrelated user nearby (not a participant) never counts', (
      tester,
    ) async {
      final me = device('me');
      // A stranger advertising a beacon of the same format: the server did
      // not list it, so the scan does not even ask for it.
      final stranger = FakeStampTransport(air);
      await stranger.startAdvertising(
        serviceUuid: server.uuidOf(_promise, 'stranger'),
        token: server.tokenOf(_promise, 'stranger'),
      );

      final result = await me.stamp(tester);

      expect(result.failure, SafetyStampVerificationFailure.partnerNotNearby);
      expect(result.proximity, isNull);
      await releaseAll();
    });

    testWidgets('the counterpart\'s beacon of ANOTHER promise never counts', (
      tester,
    ) async {
      final me = device('me');
      await device('partner').open(promiseId: 'earlier-promise');

      final result = await me.stamp(tester);

      expect(result.failure, SafetyStampVerificationFailure.partnerNotNearby);
      await releaseAll();
    });
  });

  group('3:3', () {
    testWidgets('one teammate nearby: not enough', (tester) async {
      final me = device('a1');
      await device('a2').open();

      final result = await me.stamp(tester);

      expect(result.failure, SafetyStampVerificationFailure.partnerNotNearby);
      expect(
        me.transport.lastScanTargets,
        {'b1', 'b2', 'b3'}.map((uid) => server.uuidOf(_promise, uid)).toSet(),
        reason: 'only the opposing team is looked for',
      );
      await releaseAll();
    });

    testWidgets('two teammates nearby: still not enough', (tester) async {
      final me = device('a1');
      await device('a2').open();
      await device('a3').open();

      final result = await me.stamp(tester);

      expect(result.failure, SafetyStampVerificationFailure.partnerNotNearby);
      expect(result.proximity, isNull);
      await releaseAll();
    });

    testWidgets('one opponent nearby: success', (tester) async {
      final me = device('a1');
      await device('b2').open();

      final result = await me.stamp(tester);

      expect(result.isSuccess, isTrue);
      expect(result.proximity?.serviceUuid, server.uuidOf(_promise, 'b2'));
      expect(result.proximity?.token, server.tokenOf(_promise, 'b2'));
      await releaseAll();
    });

    testWidgets('several opponents nearby: success with one of them', (
      tester,
    ) async {
      final me = device('a1');
      for (final uid in ['b1', 'b2', 'b3']) {
        await device(uid).open();
      }

      final result = await me.stamp(tester);

      expect(result.isSuccess, isTrue);
      final opponents = {
        for (final uid in ['b1', 'b2', 'b3'])
          server.uuidOf(_promise, uid): server.tokenOf(_promise, uid),
      };
      expect(opponents.keys, contains(result.proximity?.serviceUuid));
      expect(result.proximity?.token, opponents[result.proximity?.serviceUuid]);
      await releaseAll();
    });

    testWidgets('teammates and an opponent nearby: the evidence is the '
        'opponent, never a teammate', (tester) async {
      final me = device('a1');
      await device('a2').open();
      await device('a3').open();
      await device('b3').open();

      final result = await me.stamp(tester);

      expect(result.isSuccess, isTrue);
      expect(result.proximity?.serviceUuid, server.uuidOf(_promise, 'b3'));
      await releaseAll();
    });

    testWidgets('the device\'s own signal never counts', (tester) async {
      final me = device('a1');
      me.transport.hearsItself = true;
      await me.open();

      final result = await me.stamp(tester);

      expect(result.failure, SafetyStampVerificationFailure.partnerNotNearby);
      await releaseAll();
    });

    testWidgets('a broken plan that lists the own beacon as a target is not '
        'followed', (tester) async {
      final me = device('a1');
      me.transport.hearsItself = true;
      final own = server.uuidOf(_promise, 'a1');
      final plan = SafetyStampBeaconPlan.fromServer({
        'self': {'serviceUuid': own, 'token': server.tokenOf(_promise, 'a1')},
        'targets': [own],
      });
      expect(plan?.targetServiceUuids, isEmpty);
      await releaseAll();
    });

    testWidgets('a participant of another meeting nearby never counts', (
      tester,
    ) async {
      final me = device('a1');
      // Somebody who is in another meeting and shows that meeting's beacon.
      final other = FakeStampTransport(air);
      await other.startAdvertising(
        serviceUuid: server.uuidOf('other-meeting-promise', 'b1'),
        token: server.tokenOf('other-meeting-promise', 'b1'),
      );

      final result = await me.stamp(tester);

      expect(result.failure, SafetyStampVerificationFailure.partnerNotNearby);
      await releaseAll();
    });

    testWidgets('a withdrawn or replaced opponent still advertising an old '
        'beacon never counts', (tester) async {
      final me = device('a1');
      final left = device('b1');
      await left.open();
      expect(left.transport.advertising, isTrue);
      // The server no longer has b1 as a participant (withdrawn, or the
      // seat was given to somebody else): b1's beacon is not issued as a
      // target any more.
      server.sideByUserId.remove('b1');

      final result = await me.stamp(tester);

      expect(result.failure, SafetyStampVerificationFailure.partnerNotNearby);
      expect(
        me.transport.lastScanTargets,
        isNot(contains(server.uuidOf(_promise, 'b1'))),
      );
      await releaseAll();
    });

    testWidgets('an opponent that is too far (weak signal) is not nearby', (
      tester,
    ) async {
      final me = device('a1');
      me.transport.measuredRssi = -95;
      await device('b1').open();

      final result = await me.stamp(tester);

      expect(result.failure, SafetyStampVerificationFailure.partnerNotNearby);
      await releaseAll();
    });

    testWidgets('an opponent advertising without its token (iOS background) '
        'is reported as such, and a tokened sighting is preferred', (
      tester,
    ) async {
      final me = device('a1');
      final background = device('b1');
      await background.open();
      background.transport.advertisesToken = false;

      final nameless = await me.stamp(tester);
      expect(nameless.isSuccess, isTrue);
      expect(nameless.proximity?.toRequestMap(), {
        'serviceUuid': server.uuidOf(_promise, 'b1'),
      });

      // A second opponent in the foreground: its token wins.
      await device('b2').open();
      final tokened = await me.stamp(tester);
      expect(tokened.proximity?.serviceUuid, server.uuidOf(_promise, 'b2'));
      expect(tokened.proximity?.token, server.tokenOf(_promise, 'b2'));
      await releaseAll();
    });
  });

  group('what the device may assert', () {
    test('the evidence is a beacon and a token: no user id, no team, no '
        '"nearby" flag', () {
      const evidence = SafetyStampProximityEvidence(
        serviceUuid: '00000000-0000-4000-8000-000000000000',
        token: '0a1b2c3',
      );
      expect(evidence.toRequestMap().keys, {'serviceUuid', 'token'});
    });

    test('the stamp request has no field for a team, a side or a '
        'counterpart', () {
      final chatService = File(
        'lib/features/chat/services/chat_service.dart',
      ).readAsStringSync();
      final start = chatService.indexOf('Future<void> markSafetyStamp(');
      expect(start, greaterThan(0));
      final body = chatService.substring(
        start,
        chatService.indexOf('});', start),
      );
      final keys = RegExp(
        r"'([A-Za-z]+)':",
      ).allMatches(body).map((m) => m.group(1)).toSet();
      expect(keys, {'roomId', 'promiseId', 'phase', 'proximity'});
      // FND-BLINDX-12: no location, signal strength or device clock is sent
      // (the stamp record is readable by every participant of the room).
      expect(body, isNot(contains('verification')));
      final screen = File(
        'lib/features/chat/screens/safety_stamp_screen.dart',
      ).readAsStringSync();
      expect(screen, isNot(contains('toFirestoreMap')));
      expect(screen, isNot(contains('verification: verificationMap')));

      final service = File(
        'lib/features/chat/services/safety_stamp_verification_service.dart',
      ).readAsStringSync();
      final prepare = service.substring(
        service.indexOf("httpsCallable('prepareSafetyStampProximity')"),
        service.indexOf('SafetyStampBeaconPlan.fromServer(result.data)'),
      );
      final prepareKeys = RegExp(
        r"'([A-Za-z]+)':",
      ).allMatches(prepare).map((m) => m.group(1)).toSet();
      expect(prepareKeys, {'roomId', 'promiseId', 'platform'});
    });
  });

  group('failures before anything is observed', () {
    testWidgets('Bluetooth permission denied: said so, the server is not '
        'asked, nothing is on air', (tester) async {
      final me = device('a1');
      me.transport
        ..permissionGranted = false
        ..grantOnRequest = false;
      await device('b1').open();
      final callsBefore = server.prepareCalls;

      expect(await me.open(), isFalse, reason: 'never prompts on open');
      expect(me.transport.permissionPrompts, 0);
      final result = await me.stamp(tester);

      expect(
        result.failure,
        SafetyStampVerificationFailure.bluetoothPermissionDenied,
      );
      expect(result.proximity, isNull);
      expect(me.transport.permissionPrompts, 1);
      expect(server.prepareCalls, callsBefore);
      expect(me.transport.advertising, isFalse);
      expect(me.transport.scanStarts, 0);
      await releaseAll();
    });

    testWidgets('the server cannot issue a beacon (not a participant, '
        'offline): no success, no scan', (tester) async {
      final me = device('a1');
      await device('b1').open();
      server.failing = true;

      final result = await me.stamp(tester);

      expect(result.isSuccess, isFalse);
      expect(result.failure, SafetyStampVerificationFailure.unknown);
      expect(me.transport.scanStarts, 0);
      await releaseAll();
    });

    test('a malformed plan is refused', () {
      expect(SafetyStampBeaconPlan.fromServer(null), isNull);
      expect(SafetyStampBeaconPlan.fromServer({'self': 'x'}), isNull);
      expect(
        SafetyStampBeaconPlan.fromServer({
          'self': {'serviceUuid': 'not-a-uuid', 'token': '0a1b2c3'},
        }),
        isNull,
      );
      expect(
        SafetyStampBeaconPlan.fromServer({
          'self': {
            'serviceUuid': '00000000-0000-4000-8000-000000000000',
            'token': 'toolongtoken',
          },
        }),
        isNull,
      );
      final plan = SafetyStampBeaconPlan.fromServer({
        'self': {
          'serviceUuid': '00000000-0000-4000-8000-00000000000A',
          'token': '0A1B2C3',
        },
        'targets': ['11111111-1111-4111-8111-111111111111', 'garbage', 42],
        'refreshAfterMs': 240000,
      });
      expect(plan?.selfServiceUuid, '00000000-0000-4000-8000-00000000000a');
      expect(plan?.selfToken, '0a1b2c3');
      expect(plan?.targetServiceUuids, {
        '11111111-1111-4111-8111-111111111111',
      });
      expect(plan?.refreshAfter, const Duration(minutes: 4));
    });
  });

  group('the token on air', () {
    testWidgets('is replaced after the server\'s refresh interval, counted '
        'by a timer: changing the device clock changes nothing', (
      tester,
    ) async {
      var clock = DateTime.utc(2026, 12, 5, 9);
      final me = device('a1', now: () => clock);
      await me.open();
      final first = server.tokenOf(_promise, 'a1');
      expect(me.transport.token, first);

      // The device clock jumps a day ahead, then two days back: no refresh,
      // no new token (the server slot did not move either).
      clock = clock.add(const Duration(days: 1));
      await tester.pump(const Duration(seconds: 5));
      clock = clock.subtract(const Duration(days: 2));
      await tester.pump(const Duration(seconds: 5));
      expect(me.transport.token, first);
      expect(me.presence.heldToken, first);

      // Real time passes: the server is in its next slot, and the refresh
      // timer asks for the new token.
      server.slot += 1;
      await tester.pump(server.refreshAfter);
      await tester.pump();
      expect(me.transport.token, server.tokenOf(_promise, 'a1'));
      expect(me.transport.token, isNot(first));
      expect(me.transport.serviceUuid, server.uuidOf(_promise, 'a1'));
      await releaseAll();
    });

    testWidgets('an old token is not what an observer reports after the '
        'refresh', (tester) async {
      final me = device('a1');
      final opponent = device('b1');
      await opponent.open();
      final old = server.tokenOf(_promise, 'b1');

      server.slot += 1;
      await tester.pump(server.refreshAfter);
      await tester.pump();
      final result = await me.stamp(tester);

      expect(result.isSuccess, isTrue);
      expect(result.proximity?.token, isNot(old));
      expect(
        server.isCurrentToken(_promise, 'b1', result.proximity?.token),
        isTrue,
      );
      await releaseAll();
    });
  });

  group('Android <-> iOS beacon format parity', () {
    const tokens = ['0000000', 'fffffff', '0a1b2c3', '8000000', '0000001'];

    test('both carriers hold the same token and read back to it', () {
      for (final token in tokens) {
        final name = SafetyStampBeaconFormat.localName(token);
        final data = SafetyStampBeaconFormat.manufacturerData(token);
        // iOS: "SYN" + 7 hex = 10 bytes of local name.
        expect(utf8.encode(name), hasLength(10));
        expect(name, 'SYN$token');
        // Android: four bytes of manufacturer data.
        expect(data, hasLength(4));
        expect(SafetyStampBeaconFormat.tokenFromLocalName(name), token);
        expect(SafetyStampBeaconFormat.tokenFromManufacturerData(data), token);
        // A scanner reads either form into the same value.
        expect(SafetyStampBeaconFormat.tokenOf(localName: name), token);
        expect(
          SafetyStampBeaconFormat.tokenOf(
            manufacturerData: {SafetyStampBeaconFormat.manufacturerId: data},
          ),
          token,
        );
      }
    });

    test('anything else is not a token', () {
      expect(SafetyStampBeaconFormat.tokenFromLocalName(null), isNull);
      expect(SafetyStampBeaconFormat.tokenFromLocalName(''), isNull);
      expect(SafetyStampBeaconFormat.tokenFromLocalName('SYN0a1b2c'), isNull);
      expect(SafetyStampBeaconFormat.tokenFromLocalName('SYN0a1b2c3d'), isNull);
      expect(SafetyStampBeaconFormat.tokenFromLocalName('ABC0a1b2c3'), isNull);
      expect(SafetyStampBeaconFormat.tokenFromLocalName('SYNzzzzzzz'), isNull);
      expect(SafetyStampBeaconFormat.tokenFromManufacturerData(null), isNull);
      expect(
        SafetyStampBeaconFormat.tokenFromManufacturerData([1, 2, 3]),
        isNull,
      );
      // More than 28 bits is not a token the server issues.
      expect(
        SafetyStampBeaconFormat.tokenFromManufacturerData([0x10, 0, 0, 0]),
        isNull,
      );
      // Manufacturer data of another company id is ignored.
      expect(
        SafetyStampBeaconFormat.tokenOf(
          manufacturerData: {
            0x004C: [0, 0, 0, 1],
          },
        ),
        isNull,
      );
      expect(SafetyStampBeaconFormat.isToken('0A1B2C3'), isFalse);
    });

    test('the server issues and accepts the same shapes', () {
      final source = File(
        'functions/src/safetyStampProximity.ts',
      ).readAsStringSync();
      // 28-bit token as seven lowercase hex characters.
      expect(source, contains('& 0x0fffffff).toString(16).padStart(7, "0")'));
      expect(source, contains(r'const TOKEN = /^[0-9a-f]{7}$/;'));
      expect(
        source,
        contains(
          r'const SERVICE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;',
        ),
      );
    });
  });
}
