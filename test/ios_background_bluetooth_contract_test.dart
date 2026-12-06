import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

// RES-15 contract (static): the iOS app may ADVERTISE in the background for
// the safety stamp and nothing more. It does not scan in the background and
// does not track location in the background.
//
// STATIC ONLY: this reads Info.plist and the Dart sources. Whether the built
// app carries the mode, and how iOS behaves with it, needs Xcode / a device.

String _read(String path) => File(path).readAsStringSync();

List<String> _plistArray(String plist, String key) {
  final match = RegExp(
    '<key>${RegExp.escape(key)}</key>'
    r'\s*<array>(.*?)</array>',
    dotAll: true,
  ).firstMatch(plist);
  if (match == null) return const <String>[];
  return RegExp(
    r'<string>(.*?)</string>',
  ).allMatches(match.group(1)!).map((m) => m.group(1)!.trim()).toList();
}

String? _plistString(String plist, String key) => RegExp(
  '<key>${RegExp.escape(key)}</key>'
  r'\s*<string>(.*?)</string>',
  dotAll: true,
).firstMatch(plist)?.group(1);

void main() {
  final plist = _read('ios/Runner/Info.plist');
  final backgroundModes = _plistArray(plist, 'UIBackgroundModes');

  test('Info.plist declares the peripheral background mode', () {
    expect(backgroundModes, contains('bluetooth-peripheral'));
  });

  test('no background scanning and no background location', () {
    expect(
      backgroundModes,
      isNot(contains('bluetooth-central')),
      reason: 'the app never scans in the background',
    );
    expect(backgroundModes, isNot(contains('location')));
    expect(backgroundModes.toSet(), {
      'remote-notification',
      'bluetooth-peripheral',
    }, reason: 'a new background mode needs its own review');
  });

  test('the Bluetooth usage strings state the real purpose', () {
    for (final key in [
      'NSBluetoothAlwaysUsageDescription',
      'NSBluetoothPeripheralUsageDescription',
    ]) {
      final text = _plistString(plist, key);
      expect(text, isNotNull, reason: key);
      expect(text, contains('안전도장'), reason: key);
      expect(text, contains('가까이'), reason: key);
    }
  });

  test('the presence only advertises: scanning belongs to a foreground '
      'attempt', () {
    final service = _read(
      'lib/features/chat/services/safety_stamp_verification_service.dart',
    );
    final presenceStart = service.indexOf('class SafetyStampPresence');
    final serviceStart = service.indexOf(
      'class SafetyStampVerificationService',
    );
    expect(presenceStart, greaterThanOrEqualTo(0));
    expect(serviceStart, greaterThan(presenceStart));
    final presence = service.substring(presenceStart, serviceStart);
    expect(presence, isNot(contains('scanForBeacons')));
    expect(presence, isNot(contains('requestPermission')));
    expect(presence, isNot(contains('ensureBluetoothOn')));
    expect(presence, isNot(contains('Geolocator')));

    // One scan call site in the service (the user's attempt), one platform
    // scan in the transport.
    expect('.scanForBeacons('.allMatches(service).length, 1);
    final transport = _read(
      'lib/features/chat/services/safety_stamp_ble_transport.dart',
    );
    expect('FlutterBluePlus.startScan('.allMatches(transport).length, 1);
  });

  test('the background window is ten minutes either side', () {
    final window = _read(
      'lib/features/chat/utils/safety_stamp_background_window.dart',
    );
    expect(
      window,
      contains('static const Duration before = Duration(minutes: 10);'),
    );
    expect(
      window,
      contains('static const Duration after = Duration(minutes: 10);'),
    );
  });
}
