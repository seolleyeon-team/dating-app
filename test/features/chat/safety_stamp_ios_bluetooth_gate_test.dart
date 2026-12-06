import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/chat/services/safety_stamp_ble_transport.dart';

// FND-C3-3: iOS must not show the Bluetooth permission prompt before a
// safety-stamp flow. The native plugin that creates the Bluetooth manager is
// registered on demand; this gate decides when.
//
// LOGIC VERIFIED WITH A MOCK CHANNEL / NATIVE NOT COMPILED / DEVICE NOT
// VERIFIED: the Swift side (ios/Runner/AppDelegate.swift) cannot be built on
// this machine, and whether iOS really shows no prompt at first launch and
// shows it on the first stamp tap can only be seen on an iPhone.

const _channel = MethodChannel(SafetyStampIosPeripheralGate.channelName);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;

  late List<String> calls;

  /// Installs a fake runner. [authorization] is read on every call.
  void runner(int Function() authorization) {
    messenger.setMockMethodCallHandler(_channel, (call) async {
      calls.add(call.method);
      switch (call.method) {
        case 'authorization':
          return authorization();
        case 'ensurePeripheralPlugin':
          return true;
      }
      throw MissingPluginException();
    });
  }

  SafetyStampIosPeripheralGate gate({bool isIos = true, int maxPolls = 100}) =>
      SafetyStampIosPeripheralGate(
        isIos: isIos,
        pollInterval: Duration.zero,
        maxPolls: maxPolls,
      );

  setUp(() => calls = <String>[]);
  tearDown(() => messenger.setMockMethodCallHandler(_channel, null));

  test('nothing decided yet: the plugin is left alone, so iOS is not made '
      'to ask (app launch, stamp screen opened)', () async {
    runner(() => SafetyStampIosPeripheralGate.notDetermined);
    final g = gate();

    expect(await g.usable(), isFalse);
    expect(await g.usable(), isFalse);

    expect(calls, isNot(contains('ensurePeripheralPlugin')));
  });

  for (final state in {'restricted': 1, 'denied': 2}.entries) {
    test('${state.key}: not usable, nothing registered', () async {
      runner(() => state.value);
      final g = gate();

      expect(await g.usable(), isFalse);
      expect(calls, ['authorization']);
    });
  }

  test('already allowed: the plugin is registered once and used', () async {
    runner(() => SafetyStampIosPeripheralGate.allowedAlways);
    final g = gate();

    expect(await g.usable(), isTrue);
    expect(calls, ['authorization', 'ensurePeripheralPlugin']);

    calls.clear();
    expect(await g.usable(), isTrue);
    await g.requestAccess();
    expect(calls, isEmpty, reason: 'registered: no more round trips');
  });

  test('the stamp tap: the plugin is registered (iOS asks now) and the '
      'answer is awaited', () async {
    var authorization = SafetyStampIosPeripheralGate.notDetermined;
    var polls = 0;
    runner(() {
      // The user answers the system prompt after a moment.
      if (calls.contains('ensurePeripheralPlugin') && ++polls > 2) {
        authorization = SafetyStampIosPeripheralGate.allowedAlways;
      }
      return authorization;
    });
    final g = gate();

    expect(await g.usable(), isFalse);
    await g.requestAccess();

    expect(calls.where((c) => c == 'ensurePeripheralPlugin'), hasLength(1));
    expect(
      calls.indexOf('ensurePeripheralPlugin'),
      lessThan(calls.lastIndexOf('authorization')),
      reason: 'the decision is read after the prompt could appear',
    );
    expect(authorization, SafetyStampIosPeripheralGate.allowedAlways);
    calls.clear();
    expect(await g.usable(), isTrue);
    expect(calls, isEmpty);
  });

  test('the stamp tap after a refusal: registered, no waiting', () async {
    runner(() => 2);
    final g = gate();

    await g.requestAccess();

    expect(calls, ['authorization', 'ensurePeripheralPlugin']);
  });

  test('the user never answers: the wait is bounded', () async {
    runner(() => SafetyStampIosPeripheralGate.notDetermined);
    final g = gate(maxPolls: 3);

    await g.requestAccess();

    expect(calls.where((c) => c == 'authorization'), hasLength(4));
    expect(calls.where((c) => c == 'ensurePeripheralPlugin'), hasLength(1));
  });

  test('an iOS runner without the channel (older native side): the gate is '
      'open, as before', () async {
    // No handler installed: MissingPluginException.
    final g = gate();

    expect(await g.usable(), isTrue);
    await g.requestAccess();
  });

  test(
    'Android: the gate is always open and the channel is never used',
    () async {
      runner(() => SafetyStampIosPeripheralGate.notDetermined);
      final g = gate(isIos: false);

      expect(await g.usable(), isTrue);
      await g.requestAccess();

      expect(calls, isEmpty);
    },
  );

  group('wiring (source contracts)', () {
    const blindStampScreen =
        'lib/features/blind_meeting/presentation/screens/'
        'blind_meeting_result_screen.dart';
    final transport = File(
      'lib/features/chat/services/safety_stamp_ble_transport.dart',
    ).readAsStringSync().replaceAll('\r\n', '\n');
    final appDelegate = File(
      'ios/Runner/AppDelegate.swift',
    ).readAsStringSync().replaceAll('\r\n', '\n');

    test('every method of the transport that uses the peripheral plugin '
        'passes the gate first', () {
      final body = transport.substring(
        transport.indexOf('class FlutterSafetyStampBleTransport'),
      );
      final methods = body.split('\n  @override\n').skip(1);
      var checked = 0;
      for (final method in methods) {
        final peripheral = method.indexOf('_peripheral.');
        if (peripheral < 0) continue;
        checked += 1;
        final gateCall = method.indexOf('_iosGate.');
        expect(gateCall, greaterThanOrEqualTo(0), reason: method);
        expect(gateCall, lessThan(peripheral), reason: method);
      }
      expect(checked, greaterThanOrEqualTo(7));
      // Only the tap registers unconditionally.
      expect(
        RegExp(r'_iosGate\.requestAccess\(').allMatches(body),
        hasLength(1),
      );
      expect(
        body.substring(
          body.indexOf('Future<bool> requestPermission()'),
          body.indexOf('Future<bool> isBluetoothOn()'),
        ),
        contains('_iosGate.requestAccess()'),
      );
    });

    test('the Dart side creates nothing Bluetooth outside the stamp flow', () {
      final offenders = <String>[];
      for (final entity in Directory('lib').listSync(recursive: true)) {
        if (entity is! File || !entity.path.endsWith('.dart')) continue;
        final path = entity.path.replaceAll('\\', '/');
        final source = entity.readAsStringSync();
        if (!source.contains('flutter_ble_peripheral') &&
            !source.contains('flutter_blue_plus') &&
            !source.contains('SafetyStampVerificationService(')) {
          continue;
        }
        if (path.startsWith('lib/features/chat/services/safety_stamp_') ||
            path == 'lib/features/chat/screens/safety_stamp_screen.dart' ||
            path == blindStampScreen) {
          continue;
        }
        offenders.add(path);
      }
      expect(offenders, isEmpty);
    });

    test('the blind meeting stamp screen creates the service on first use '
        'only (FND-STAMP-1)', () {
      // The blind 3:3 stamp is a stamp flow too. Its screen is also shown
      // long before the meeting, so the service must not exist until the
      // stamp phase touches it: a `late final` field, never built in
      // initState or the constructor, and it imports no radio plugin itself.
      final source = File(blindStampScreen).readAsStringSync();
      expect(
        source,
        contains(
          'late final SafetyStampVerificationService _stampVerification =',
        ),
      );
      expect(
        'SafetyStampVerificationService('.allMatches(source).length,
        1,
        reason: 'one construction site: the lazy field',
      );
      expect(source, isNot(contains('flutter_ble_peripheral')));
      expect(source, isNot(contains('flutter_blue_plus')));
      final initState = RegExp(
        r'void initState\(\) \{([\s\S]*?)\n  \}',
      ).firstMatch(source)!.group(1)!;
      expect(initState, isNot(contains('_stampVerification')));
    });

    test('the runner holds the plugin registration back and exposes the '
        'channel (NOT COMPILED here)', () {
      expect(
        appDelegate,
        contains('"${SafetyStampIosPeripheralGate.channelName}"'),
      );
      final defer = appDelegate.indexOf(
        '    deferBlePeripheralPluginRegistration()\n',
      );
      final register = appDelegate.indexOf(
        'GeneratedPluginRegistrant.register(with: self)',
      );
      expect(defer, greaterThan(0));
      expect(defer, lessThan(register));
      expect(appDelegate, contains('case "authorization":'));
      expect(appDelegate, contains('case "ensurePeripheralPlugin":'));
      expect(appDelegate, contains('CBManager.authorization.rawValue'));
      // Fail safe: without a Flutter view controller the plugin registers at
      // launch, as before.
      expect(
        RegExp(
          r'\} else \{\s*// Nobody could ask for the plugin later[^\n]*\n\s*AppDelegate\.runDeferredBlePeripheralRegistration\(\)',
        ).hasMatch(appDelegate),
        isTrue,
      );
    });
  });
}
