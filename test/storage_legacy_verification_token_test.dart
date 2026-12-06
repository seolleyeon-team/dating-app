import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/services/protected_local_store.dart';
import 'package:seolleyeon/services/storage_service.dart';
import 'package:shared_preferences/shared_preferences.dart';

// FND-C3-4: the `student_verification_token_<uid>` accessors of
// StorageService were unused and are removed. A value an older build may
// have stored under that key is still deleted when the account's local
// verification state is cleared.

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  tearDown(ProtectedLocalStore.resetInstance);

  test('a token left by an older build is removed with the account\'s '
      'verification state, and only that account\'s', () async {
    SharedPreferences.setMockInitialValues({
      'student_verification_token_uid-1': 'legacy-token',
      'student_verified_uid-1': true,
      'student_verification_token_uid-2': 'other-account',
    });

    await StorageService().clearStudentVerification('uid-1');

    final prefs = await SharedPreferences.getInstance();
    expect(prefs.containsKey('student_verification_token_uid-1'), isFalse);
    expect(prefs.containsKey('student_verified_uid-1'), isFalse);
    expect(
      prefs.getString('student_verification_token_uid-2'),
      'other-account',
    );
  });

  test('signing out of an account clears it too', () async {
    SharedPreferences.setMockInitialValues({
      'student_verification_token_uid-1': 'legacy-token',
    });

    await StorageService().clearUserScopedSession('uid-1');

    final prefs = await SharedPreferences.getInstance();
    expect(prefs.containsKey('student_verification_token_uid-1'), isFalse);
  });

  test('nothing in the app writes or reads the key any more', () {
    final storage = File(
      'lib/services/storage_service.dart',
    ).readAsStringSync();
    final uses = RegExp(
      r'_studentVerificationTokenKeyPrefix',
    ).allMatches(storage).length;
    // The declaration and the one removal.
    expect(uses, 2);
    expect(
      RegExp(
        r'prefs\.remove\(\s*.\$_studentVerificationTokenKeyPrefix\$kakaoUserId.\s*\)',
      ).allMatches(storage),
      hasLength(1),
    );

    final offenders = <String>[];
    for (final root in ['lib', 'test', 'integration_test']) {
      final dir = Directory(root);
      if (!dir.existsSync()) continue;
      for (final entity in dir.listSync(recursive: true)) {
        if (entity is! File || !entity.path.endsWith('.dart')) continue;
        final path = entity.path.replaceAll(r'\', '/');
        if (path == 'test/storage_legacy_verification_token_test.dart') {
          continue;
        }
        final source = entity.readAsStringSync();
        if (RegExp(
              r'(save|get|clear)StudentVerificationToken\b',
            ).hasMatch(source) ||
            (path != 'lib/services/storage_service.dart' &&
                source.contains('student_verification_token'))) {
          offenders.add(path);
        }
      }
    }
    expect(offenders, isEmpty);
  });
}
