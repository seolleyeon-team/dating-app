import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/constants/legal_texts.dart';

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

  test('the dated revision says the same thing on every page and in the app', () {
    final notice = File('public/privacy.html').readAsStringSync();
    final guide = File('public/account-deletion.html').readAsStringSync();
    final terms = File('public/legal/terms.html').readAsStringSync();
    final signup = File('public/signup-guide.html').readAsStringSync();
    final support = File('public/support.html').readAsStringSync();
    final review = File('public/kakao-review.html').readAsStringSync();
    final home = File('public/index.html').readAsStringSync();
    final inApp = LegalTexts.privacyPolicy.sections
        .map((section) => section.content)
        .join('\n');
    final inAppTerms = LegalTexts.serviceTerms.sections
        .map((section) => section.content)
        .join('\n');

    // Effective date (owner decision): one date on every dated page.
    expect(
      notice,
      contains(
        '<meta name="seolleyeon-policy-effective-date" content="2026-12-12" />',
      ),
    );
    for (final page in [notice, terms, signup]) {
      expect(
        page,
        contains('<span data-policy-effective-date>2026년 12월 12일</span>'),
      );
    }
    expect(LegalTexts.version, '2026-12-12');

    // Report closure: destroyed at closure, with the three narrow exceptions.
    const closure = '신고 내용, 증거 및 관련 개인정보는 지체 없이 파기합니다';
    expect(notice, contains(closure));
    expect(guide, contains(closure));
    expect(inApp, contains(closure));
    for (final text in [notice, guide, inApp]) {
      expect(text, contains('진행 중인 이의신청'));
    }
    expect(notice, contains('위반이 확인되지 않아 종결된 신고는 위반 이력으로 남기지 않습니다'));

    // An accepted appeal lifts that restriction only; nothing promises to
    // erase other valid restrictions or open cases.
    expect(notice, contains('그 이의신청의 대상인 제한을 해제'));
    expect(notice, isNot(contains('제한을 해제하고 관련 기록을 파기합니다')));
    // The appeal screen ships with a later client; the mail channel works now.
    expect(notice, contains('해당 기능이 포함된 앱 버전부터'));
    expect(support, contains('이용 제한에 대한 이의신청'));
    expect(support, contains('개인정보 열람·정정·삭제·처리 정지 요청'));

    // The keyed identifier is described as personal data, never as anonymous.
    expect(notice, contains('개인정보로 취급'));
    for (final text in [notice, guide, terms, inApp]) {
      expect(text, isNot(contains('익명정보')));
    }

    // Sign-up order: school e-mail first, identity verification after.
    for (final text in [notice, terms, signup, review, home, inApp]) {
      expect(text, isNot(contains('연세메일 로그인 전에')));
      expect(text, isNot(contains('카카오 로그인 전에')));
    }
    expect(inAppTerms, isNot(contains('카카오 로그인')));
    for (final text in [review, home]) {
      expect(
        text.indexOf('<li>연세메일 로그인</li>'),
        lessThan(text.indexOf('<li>본인인증 및 성인인증</li>')),
      );
    }

    // Withdrawal does not cancel a report; sanctions follow a re-registration.
    expect(terms, contains('탈퇴로 신고가 취소되지는 않으며'));
    expect(terms, contains('신고 접수만으로 자동 제재하지 않으며'));
    expect(inAppTerms, contains('탈퇴로 신고가 취소되지는 않으며'));

    // Location coordinates never reach the server (stamp contract).
    expect(terms, contains('위치 좌표는 서버로 전송하거나 서버에 저장하지 않습니다'));
    expect(terms, isNot(contains('실시간 위치정보를 수집')));
    expect(notice, contains('위치 좌표는 서버로 전송하지 않으며'));

    // Processors that are actually called.
    for (final name in [
      'Resend',
      'Microsoft Azure OpenAI',
      'PortOne',
      'Kakao',
    ]) {
      expect(notice, contains(name));
    }
  });
}
