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

  // CHANGED (review F6). Before: 'contacts: hashed on the device, not
  // "encrypted"; hashes are sent' pinned 해시 / 전화번호만 / 전송 and forbade
  // 암호화 — and let "a hash that cannot be reversed is sent and stored"
  // through. That was inaccurate twice: the value sent is an unsalted
  // SHA-256 of the normalised number (enumerable; the server calls it "NOT
  // protection"), and the server never stores the value it receives, only
  // an id made again with a server-side key. The earlier assertions stay;
  // the two inaccurate claims are now forbidden and the server-side
  // conversion is pinned.
  test('contacts: only phone numbers, converted on the device before '
      'sending; the server stores a value converted again with its own '
      'key; no claim of irreversibility or encryption', () {
    final text = _usage(plist, 'NSContactsUsageDescription');
    // lib/utils/phone_hash_utils.dart: SHA-256 of the normalised number;
    // lib/services/contact_block_service.dart sends `contactHashes` only.
    expect(text, contains('해시'));
    expect(text, contains('전화번호만'));
    expect(text, contains('전송'));
    expect(text, isNot(contains('암호화')));
    // Not a protection claim: nothing says the value cannot be reversed.
    expect(text, isNot(contains('되돌릴 수 없')));
    expect(text, isNot(contains('복원할 수 없')));
    // What the server keeps is not the value that was sent.
    expect(text, contains('그대로 저장하지 않'));
    expect(text, contains('서버 전용 키'));
    expect(text, contains('한 번 더 변환'));
    // Names and other contact fields are not sent.
    expect(text, contains('이름 등 다른 연락처 정보는 전송하지 않'));

    final service = File(
      'lib/services/contact_block_service.dart',
    ).readAsStringSync();
    expect(service, contains('properties: {ContactProperty.phone}'));
    expect(service, contains("{'contactHashes': hashes}"));
    // The code facts behind the two server statements.
    final hashUtils = File(
      'lib/utils/phone_hash_utils.dart',
    ).readAsStringSync();
    expect(hashUtils, contains('sha256'));
    final server = File('functions/src/contactBlocks.ts').readAsStringSync();
    expect(server, contains('phoneHashKeyring'));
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
