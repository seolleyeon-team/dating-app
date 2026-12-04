// RES-16: a failed read of users/{uid} is never resolved as a setup state.
//
// The resolver used to turn any read error into "no document", which the
// ladder answers with `emailVerificationPending` -> the student-verification
// route. A transient failure therefore sent a fully set-up user to
// re-verification (and, in the push-tap gate, dropped the deep link).
import 'dart:async';
import 'dart:io';

import 'package:firebase_auth/firebase_auth.dart';
import 'package:firebase_core/firebase_core.dart';
// ignore: depend_on_referenced_packages
import 'package:firebase_core_platform_interface/test.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/constants/legal_texts.dart';
import 'package:seolleyeon/models/account_setup_state.dart';
import 'package:seolleyeon/router/route_names.dart';
import 'package:seolleyeon/services/account_setup_flow.dart';
import 'package:seolleyeon/services/adult_verification_service.dart';
import 'package:seolleyeon/services/auth_service.dart';
import 'package:seolleyeon/services/user_service.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _User extends Fake implements User {
  @override
  String get uid => 'uid-1';
}

class _Auth extends Fake implements FirebaseAuth {
  _Auth({this.signedIn = true});

  final bool signedIn;

  @override
  User? get currentUser => signedIn ? _User() : null;
}

/// A users-document read that returns [profile] or throws [error].
class _UserService extends UserService {
  Map<String, dynamic>? profile;
  Object? error;
  int reads = 0;

  @override
  Future<Map<String, dynamic>?> getUserProfile(String kakaoUserId) async {
    reads += 1;
    final failure = error;
    if (failure != null) throw failure;
    return profile;
  }
}

FirebaseException _firestoreError(String code) =>
    FirebaseException(plugin: 'cloud_firestore', code: code);

Map<String, dynamic> _completeDoc([Map<String, dynamic>? overrides]) {
  return <String, dynamic>{
    'isStudentVerified': true,
    'termsAcceptance': <String, dynamic>{'version': LegalTexts.version},
    'adultVerified': true,
    'realNameVerified': true,
    'kakaoFriendConnection': <String, dynamic>{'connected': true},
    'kakaoFriendSnapshot': <String, dynamic>{'status': 'completed'},
    'initialSetupComplete': true,
    'hasSeenTutorial': true,
    ...?overrides,
  };
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUpAll(() async {
    setupFirebaseCoreMocks();
    if (Firebase.apps.isEmpty) await Firebase.initializeApp();
  });

  late _UserService users;

  AccountSetupFlow flow({bool signedIn = true}) => AccountSetupFlow(
    authService: AuthService(userService: users),
    firebaseAuth: _Auth(signedIn: signedIn),
  );

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    users = _UserService();
  });

  group('a failed users read is not a state', () {
    final cases = <String, (Object, AccountSetupRead)>{
      'offline (unavailable)': (
        _firestoreError('unavailable'),
        AccountSetupRead.networkFailure,
      ),
      'deadline exceeded': (
        _firestoreError('deadline-exceeded'),
        AccountSetupRead.networkFailure,
      ),
      'timeout': (
        TimeoutException('users read'),
        AccountSetupRead.networkFailure,
      ),
      'permission denied': (
        _firestoreError('permission-denied'),
        AccountSetupRead.permissionDenied,
      ),
      'unauthenticated': (
        _firestoreError('unauthenticated'),
        AccountSetupRead.permissionDenied,
      ),
      'backend error': (
        _firestoreError('internal'),
        AccountSetupRead.retryableFailure,
      ),
      'unexpected error': (
        StateError('boom'),
        AccountSetupRead.retryableFailure,
      ),
    };

    for (final entry in cases.entries) {
      test('${entry.key}: unresolved, and no route', () async {
        users.error = entry.value.$1;
        final setup = flow();

        final resolution = await setup.resolve();
        expect(resolution.isResolved, isFalse);
        expect(resolution.state, isNull);
        expect(resolution.read, entry.value.$2);
        expect(resolution.read.isFailure, isTrue);

        await expectLater(
          setup.resolveCurrentState(),
          throwsA(
            isA<AccountSetupReadException>().having(
              (e) => e.read,
              'read',
              entry.value.$2,
            ),
          ),
        );
        // The old resolver answered RouteNames.studentVerification here.
        await expectLater(
          setup.resolveNextRoute(),
          throwsA(isA<AccountSetupReadException>()),
        );
      });
    }

    test('every failure kind has a user message', () {
      for (final read in AccountSetupRead.values) {
        expect(accountSetupReadFailureMessage(read), isNotEmpty);
      }
      expect(
        const AccountSetupReadException(
          AccountSetupRead.networkFailure,
        ).userMessage,
        accountSetupReadFailureMessage(AccountSetupRead.networkFailure),
      );
    });

    test('the failure is not remembered: the next attempt resolves', () async {
      users.error = _firestoreError('unavailable');
      final setup = flow();
      await expectLater(
        setup.resolveNextRoute(),
        throwsA(isA<AccountSetupReadException>()),
      );

      users
        ..error = null
        ..profile = _completeDoc();
      expect(await setup.resolveNextRoute(), RouteNames.main);
    });

    test('app restart after a failure: a new flow resolves the account as '
        'it is', () async {
      users.error = _firestoreError('unavailable');
      await expectLater(
        flow().resolveNextRoute(),
        throwsA(isA<AccountSetupReadException>()),
      );

      users
        ..error = null
        ..profile = _completeDoc();
      final restarted = await flow().resolve();
      expect(restarted.state, AccountSetupState.complete);
      expect(restarted.read, AccountSetupRead.loaded);
    });
  });

  group('what the document says is still the state', () {
    test('no session: unauthenticated, nothing is read', () async {
      final setup = flow(signedIn: false);
      final resolution = await setup.resolve();

      expect(resolution.state, AccountSetupState.unauthenticated);
      expect(resolution.read, AccountSetupRead.notNeeded);
      expect(users.reads, 0);
      expect(await setup.resolveNextRoute(), RouteNames.terms);
    });

    test('no session while an email link is consumed: verification', () async {
      final setup = flow(signedIn: false);
      expect(
        await setup.resolveCurrentState(emailLinkPending: true),
        AccountSetupState.emailVerificationPending,
      );
      expect(
        await setup.resolveNextRoute(emailLinkPending: true),
        RouteNames.studentVerification,
      );
    });

    test('users document missing: fail closed to verification, and told '
        'apart from a failed read', () async {
      users.profile = null;
      final setup = flow();
      final resolution = await setup.resolve();

      expect(resolution.state, AccountSetupState.emailVerificationPending);
      expect(resolution.read, AccountSetupRead.profileMissing);
      expect(resolution.read.isFailure, isFalse);
      expect(await setup.resolveNextRoute(), RouteNames.studentVerification);
    });

    test('the document says not verified: verification pending', () async {
      users.profile = _completeDoc({'isStudentVerified': false});
      final setup = flow();
      final resolution = await setup.resolve();

      expect(resolution.state, AccountSetupState.emailVerificationPending);
      expect(resolution.read, AccountSetupRead.loaded);
      expect(await setup.resolveNextRoute(), RouteNames.studentVerification);
    });

    test('verified, fully set-up account: main', () async {
      users.profile = _completeDoc();
      final setup = flow();
      final resolution = await setup.resolve();

      expect(resolution.state, AccountSetupState.complete);
      expect(resolution.read, AccountSetupRead.loaded);
      expect(await setup.resolveNextRoute(), RouteNames.main);
    });

    final ladder = <String, (Map<String, dynamic>, AccountSetupState, String)>{
      'stale terms': (
        _completeDoc({
          'termsAcceptance': <String, dynamic>{'version': 'old'},
        }),
        AccountSetupState.termsAcceptanceRequired,
        RouteNames.terms,
      ),
      'Kakao not connected': (
        _completeDoc({
          'kakaoFriendConnection': <String, dynamic>{'connected': false},
        }),
        AccountSetupState.kakaoConnectionRequired,
        RouteNames.kakaoFriendConnect,
      ),
      'friend snapshot not completed': (
        _completeDoc({
          'kakaoFriendSnapshot': <String, dynamic>{'status': 'failed'},
        }),
        AccountSetupState.kakaoFriendSnapshotRequired,
        RouteNames.kakaoFriendConnect,
      ),
      'onboarding not started': (
        _completeDoc({'initialSetupComplete': false, 'hasSeenTutorial': false}),
        AccountSetupState.onboardingRequired,
        RouteNames.onboardingBasicInfo,
      ),
      'tutorial not seen': (
        _completeDoc({'hasSeenTutorial': false}),
        AccountSetupState.tutorialRequired,
        RouteNames.welcomeTutorial,
      ),
    };

    for (final entry in ladder.entries) {
      test('${entry.key}: ${entry.value.$2.name}', () async {
        users.profile = entry.value.$1;
        final setup = flow();

        expect(await setup.resolveCurrentState(), entry.value.$2);
        users.reads = 0;
        expect(await setup.resolveNextRoute(), entry.value.$3);
        expect(
          users.reads,
          1,
          reason: 'the route comes from the document that was just read',
        );
      });
    }

    test('adult verification missing: the adult gate (unless the debug '
        'bypass is on)', () async {
      users.profile = _completeDoc({'adultVerified': false});
      final setup = flow();

      if (AdultVerificationService.isTemporarilyDisabled) {
        expect(await setup.resolveNextRoute(), RouteNames.main);
      } else {
        expect(
          await setup.resolveCurrentState(),
          AccountSetupState.adultVerificationRequired,
        );
        expect(await setup.resolveNextRoute(), RouteNames.adultVerification);
      }
    });

    test('routeForState without a document: a failed onboarding read is a '
        'read failure too, not a default route', () async {
      users.error = _firestoreError('unavailable');
      await expectLater(
        flow().routeForState(AccountSetupState.onboardingRequired),
        throwsA(
          isA<AccountSetupReadException>().having(
            (e) => e.read,
            'read',
            AccountSetupRead.networkFailure,
          ),
        ),
      );
    });
  });

  group('every caller of the resolver handles the read failure', () {
    String read(String path) => File(path).readAsStringSync();

    String section(String source, String from, String to) {
      final start = source.indexOf(from);
      expect(start, isNonNegative, reason: 'missing "$from"');
      final end = source.indexOf(to, start + from.length);
      expect(end, isNonNegative, reason: 'missing "$to" after "$from"');
      return source.substring(start, end);
    }

    test('the resolver no longer swallows the read error into a null '
        'document', () {
      final flowSource = read('lib/services/account_setup_flow.dart');
      final resolve = section(
        flowSource,
        'Future<AccountSetupResolution> resolve(',
        'Future<AccountSetupState> resolveCurrentState(',
      );
      expect(resolve, contains('AccountSetupResolution.unresolved('));
      expect(resolve, isNot(contains('userDoc = null;')));
    });

    final gates = <String, (String, String, String)>{
      'adult verification gate': (
        'lib/features/auth/screens/adult_verification_gate_screen.dart',
        'Future<void> _continueThroughResolver(',
        'Future<void> _retrySetupRoute(',
      ),
      'student verification': (
        'lib/features/auth/screens/student_verification_screen.dart',
        'Future<void> _continueAfterPrimaryAuth(',
        '\n  @override',
      ),
      'terms': (
        'lib/features/onboarding/screens/terms_screen.dart',
        'Future<void> _onSubmit(',
        '\n  @override',
      ),
      'Kakao friend connection': (
        'lib/features/auth/screens/kakao_friend_connection_screen.dart',
        'void _showSetupReadFailure(',
        '\n  @override',
      ),
    };

    for (final entry in gates.entries) {
      test('${entry.key}: stays and reports instead of routing', () {
        final body = section(
          read(entry.value.$1),
          entry.value.$2,
          entry.value.$3,
        );
        expect(body, contains('on AccountSetupReadException catch (failure)'));
        expect(body, contains('failure.userMessage'));

        final handler = body.substring(
          body.indexOf('on AccountSetupReadException catch (failure)'),
        );
        final handlerEnd = handler.indexOf('\n    }');
        expect(
          handler.substring(0, handlerEnd),
          isNot(contains('Navigator')),
          reason: 'a read failure is not a destination',
        );
      });
    }

    test('Kakao friend connection: the resume check reports the failure and '
        'the retry does not run the Kakao flow again', () {
      final source = read(
        'lib/features/auth/screens/kakao_friend_connection_screen.dart',
      );
      final resume = section(
        source,
        'Future<void> _resumeIfAlreadyResolved(',
        'Future<void> _navigateAfterConnection(',
      );
      expect(resume, contains('on AccountSetupReadException catch (failure)'));

      final connect = section(
        source,
        'Future<void> _connect(',
        '\n  @override',
      );
      expect(connect, contains('final routeOnly = _setupReadFailed;'));
      expect(
        connect.indexOf('if (!routeOnly)'),
        lessThan(connect.indexOf('runFullConnectionFlow()')),
      );
    });

    test('push tap gate: the read failure is rethrown, held, and never '
        'becomes the terms route', () {
      final source = read('lib/services/push_notification_service.dart');
      final gate = section(
        source,
        'Future<String?> _resolveSetupGateRoute(',
        '\n  void ',
      );
      expect(
        gate.indexOf('on AccountSetupReadException {'),
        lessThan(gate.indexOf('} catch (e) {')),
      );

      final guard = section(
        source,
        'Future<void> _navigateFromDataGuarded(',
        'void _holdPendingOpen(',
      );
      expect(guard, contains('on AccountSetupReadException catch (e)'));
      expect(guard, contains('_holdPendingOpen(data);'));
    });
  });
}
