import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

void main() {
  test('Firebase Hosting exposes the public account-deletion guide', () {
    final firebase =
        jsonDecode(File('firebase.json').readAsStringSync())
            as Map<String, dynamic>;
    final hosting = firebase['hosting'] as Map<String, dynamic>;
    final rewrites = (hosting['rewrites'] as List<dynamic>)
        .cast<Map<String, dynamic>>();

    for (final source in ['/account-deletion', '/account-deletion/**']) {
      expect(
        rewrites.any(
          (rewrite) =>
              rewrite['source'] == source &&
              rewrite['destination'] == '/account-deletion.html',
        ),
        isTrue,
      );
    }

    final index = File('public/index.html').readAsStringSync();
    expect(
      RegExp('href="/account-deletion"').allMatches(index),
      hasLength(greaterThanOrEqualTo(2)),
    );
  });

  test('the public guide and in-app copy agree on retention boundaries', () {
    final guide = File('public/account-deletion.html').readAsStringSync();
    final accountScreen = File(
      'lib/features/profile/screens/account_management_screen.dart',
    ).readAsStringSync();

    expect(guide, contains('support@seolleyeon.com'));
    expect(guide, contains('기본 90일'));
    expect(guide, contains('최대 30일'));
    expect(accountScreen, contains('기본 90일'));
    expect(accountScreen, contains('최대 30일'));
  });

  test('the guide and the privacy notice state the same safety retention', () {
    final guide = File('public/account-deletion.html').readAsStringSync();
    final notice = File('public/privacy.html').readAsStringSync();

    // Owner policy of 2026-12-04 (functions/src/safety/retentionPolicy.ts).
    expect(notice, contains('탈퇴 완료 후 30일'));
    expect(notice, contains('확정일로부터 1년'));
    expect(notice, contains('정지 종료 후 1년'));
    expect(notice, contains('3년마다 보관 필요성을 재평가'));
    expect(guide, contains('탈퇴 완료 후 30일'));
    expect(guide, contains('확정일로부터 1년'));
    expect(guide, contains('종료 후 1년'));
    expect(guide, contains('3년마다 재평가'));

    // The notice names the chat and festival-team periods the guide gives.
    expect(notice, contains('최대 90일'));
    expect(notice, contains('최대 30일'));

    // Neither page may still promise an unspecified period for these records.
    expect(notice, isNot(contains('일정 기간 보관될 수 있습니다')));
    expect(guide, isNot(contains('필요한 기간 동안 제한적으로 보존될 수 있습니다')));
  });

  test('a privacy notice without an effective date cannot be deployed', () {
    final firebase =
        jsonDecode(File('firebase.json').readAsStringSync())
            as Map<String, dynamic>;
    final hosting = firebase['hosting'] as Map<String, dynamic>;
    expect(hosting['predeploy'], [
      'node scripts/check_policy_pages_publishable.mjs --deploy',
    ]);

    final notice = File('public/privacy.html').readAsStringSync();
    expect(
      RegExp(
        '<meta name="seolleyeon-policy-effective-date" content="[^"]+" />',
      ).allMatches(notice),
      hasLength(1),
    );
    expect(
      RegExp(
        '<span data-policy-effective-date>[^<]+</span>',
      ).allMatches(notice),
      hasLength(1),
    );
  });
}
