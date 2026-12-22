// K6 / T07: the iOS permission texts say what the code does with the
// permission. The final wording is the owner's; this pins only the
// technical statements.

import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

String _usage(String plist, String key) {
  final match = RegExp(
    '<key>$key</key>\\s*<string>([^<]*)</string>',
  ).firstMatch(plist);
  expect(match, isNotNull, reason: key);
  return match!.group(1)!;
}

Iterable<File> _dartFiles() => Directory('lib')
    .listSync(recursive: true)
    .whereType<File>()
    .where((file) => file.path.endsWith('.dart'));

void main() {
  final plist = File('ios/Runner/Info.plist').readAsStringSync();

  test('contacts: hashed on the device, not "encrypted"; hashes are sent', () {
    final text = _usage(plist, 'NSContactsUsageDescription');
    // lib/utils/phone_hash_utils.dart: SHA-256 of the normalised number;
    // lib/services/contact_block_service.dart sends `contactHashes` only.
    expect(text, contains('해시'));
    expect(text, contains('전화번호만'));
    expect(text, contains('전송'));
    expect(text, isNot(contains('암호화')));

    final service = File(
      'lib/services/contact_block_service.dart',
    ).readAsStringSync();
    expect(service, contains('properties: {ContactProperty.phone}'));
    expect(service, contains("{'contactHashes': hashes}"));
  });

  test('Bluetooth: the device scans AND advertises for the safety stamp', () {
    for (final key in [
      'NSBluetoothAlwaysUsageDescription',
      'NSBluetoothPeripheralUsageDescription',
    ]) {
      final text = _usage(plist, key);
      expect(text, contains('안전도장'), reason: key);
      expect(text, contains('가까이에 있는지 확인'), reason: key);
      expect(text, contains('신호를 보내'), reason: key);
    }
  });

  test('location: recorded with the stamp and used for the meeting place', () {
    final text = _usage(plist, 'NSLocationWhenInUseUsageDescription');
    expect(text, contains('안전도장'));
    expect(text, contains('위치를 기록'));
    expect(text, contains('약속 장소'));
  });

  test('no camera text is declared because no code opens the camera', () {
    expect(plist, isNot(contains('NSCameraUsageDescription')));
    final offenders = [
      for (final file in _dartFiles())
        if (file.readAsStringSync().contains('ImageSource.camera')) file.path,
    ];
    expect(offenders, isEmpty);
  });
}
