import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

void main() {
  final hostedPage = File('public/auth-email-link.html').readAsStringSync();

  // FND-SAFE-4 / FND-AUTHX-11 (2026-12-12): the hosted page used to complete a
  // LEGACY token itself — sign in with the e-mail link and write
  // users/{kakaoUserId} through Firestore Rules — which skipped the server's
  // safety lifecycle. It is now a hand-off page only.
  test('hosted page never signs in and never touches Firestore', () {
    expect(hostedPage, isNot(contains('firebase-firestore')));
    expect(hostedPage, isNot(contains('firebase-auth')));
    expect(hostedPage, isNot(contains('firebase-app')));
    expect(hostedPage, isNot(contains('/__/firebase/init.js')));
    expect(hostedPage, isNot(contains('firebase.firestore')));
    expect(hostedPage, isNot(contains('signInWithEmailLink')));
    expect(hostedPage, isNot(contains("collection('users')")));
    expect(hostedPage, isNot(contains("collection('emailLinkTokens')")));
    expect(hostedPage, isNot(contains('studentEmailLinkToken')));
    expect(hostedPage, isNot(contains('isStudentVerified')));
    expect(hostedPage, isNot(contains('kakaoUserId')));
    expect(RegExp(r'<script\s+src=').hasMatch(hostedPage), isFalse);
  });

  test('rules have no hosted-page verification write any more', () {
    final rules = File('firestore.rules').readAsStringSync();

    expect(rules, isNot(contains("'studentEmailLinkToken'")));
    expect(rules, isNot(contains('emailLinkTokenBindsCallerTo(')));
    expect(rules, isNot(contains('studentEmailBindingNamesTarget(')));
    expect(rules, isNot(contains('hashing.sha256(request.auth.token.email')));
  });

  test('legacy issuance and completion callables are not exported', () {
    final functionsIndex = File('functions/src/index.ts').readAsStringSync();

    expect(
      functionsIndex,
      isNot(contains('export const sendStudentVerificationEmail')),
    );
    expect(
      functionsIndex,
      isNot(contains('export const completeStudentEmailLink')),
    );
    expect(File('functions/src/emailLinkCompletion.ts').existsSync(), isFalse);
  });

  test('new primary email links bypass stale hosted-page caches', () {
    final functionsIndex = File('functions/src/index.ts').readAsStringSync();

    expect(functionsIndex, contains('EMAIL_LINK_PAGE_VERSION'));
    expect(
      functionsIndex,
      contains('buildStudentVerificationContinueUrl(token, "primary_auth")'),
    );
    expect(functionsIndex, contains('url.searchParams.set("v",'));
    expect(functionsIndex, contains('url.searchParams.set("flow", flow)'));
  });

  test('hosted page offers a credential-preserving native app fallback', () {
    expect(hostedPage, contains('id="open-app"'));
    expect(hostedPage, contains('seolleyeon://auth/email-link'));
    expect(hostedPage, contains(r'${u.search}${u.hash}'));
    expect(hostedPage, contains('window.setTimeout(openInstalledApp, 100)'));

    // Live action credentials must never be rendered into the document.
    expect(hostedPage, isNot(contains('id="debug"')));
    expect(hostedPage, isNot(contains('openAppButton.href')));
  });

  test('Android accepts the hosted page custom-scheme fallback', () {
    final manifest = File(
      'android/app/src/main/AndroidManifest.xml',
    ).readAsStringSync();

    expect(manifest, contains('android:scheme="seolleyeon"'));
    expect(manifest, contains('android:host="auth"'));
    expect(manifest, contains('android:pathPrefix="/email-link"'));
  });
}
