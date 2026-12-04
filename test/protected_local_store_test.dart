import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/profile/models/safety_stamp_log_entry.dart';
import 'package:seolleyeon/features/profile/services/safety_stamp_log_cache_service.dart';
import 'package:seolleyeon/services/adult_verification_result.dart';
import 'package:seolleyeon/services/protected_local_store.dart';
import 'package:seolleyeon/services/storage_service.dart';
import 'package:shared_preferences/shared_preferences.dart';

// RES-14: personal values move out of user defaults (part of every iOS
// backup) into the backup-excluded store, with a one-time migration.
//
// LOGIC VERIFIED WITH FAKES: the backend is an in-memory fake of the iOS
// file store. The native side (AppDelegate.swift) is covered statically by
// ios_backup_exclusion_contract_test.dart; no iCloud / Finder backup and
// restore was performed.

class _FakeBackend implements ProtectedStorageBackend {
  final Map<String, String> files = {};
  int reads = 0;
  int writes = 0;
  Object? failure;

  void _maybeFail() {
    final failure = this.failure;
    if (failure != null) throw failure;
  }

  @override
  Future<String?> read(String key) async {
    reads += 1;
    _maybeFail();
    return files[key];
  }

  @override
  Future<void> write(String key, String value) async {
    writes += 1;
    _maybeFail();
    files[key] = value;
  }

  @override
  Future<void> delete(String key) async {
    _maybeFail();
    files.remove(key);
  }

  @override
  Future<void> deleteAll() async {
    _maybeFail();
    files.clear();
  }
}

SafetyStampLogEntry _entry(String id, DateTime at) => SafetyStampLogEntry(
  logId: id,
  promiseId: 'p-$id',
  roomId: 'room',
  partnerId: 'partner',
  partnerName: '상대',
  phase: 'meetup',
  placeName: '신촌역',
  stampedAt: at,
  latitude: 37.5559,
  longitude: 126.9368,
);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late _FakeBackend backend;
  late ProtectedLocalStore store;

  setUp(() {
    backend = _FakeBackend();
    store = ProtectedLocalStore(backend: backend);
  });

  tearDown(ProtectedLocalStore.resetInstance);

  group('migration out of user defaults', () {
    test('an old value is read once, written to the protected store, and '
        'the old key is removed', () async {
      SharedPreferences.setMockInitialValues({'k': 'old value'});
      final prefs = await SharedPreferences.getInstance();

      expect(await store.read('k'), 'old value');

      expect(backend.files, {'k': 'old value'});
      expect(prefs.containsKey('k'), isFalse);
    });

    test('is idempotent: later reads come from the protected store and '
        'write nothing', () async {
      SharedPreferences.setMockInitialValues({'k': 'old value'});
      await store.read('k');
      final writes = backend.writes;

      expect(await store.read('k'), 'old value');
      expect(await store.read('k'), 'old value');

      expect(backend.writes, writes);
    });

    test('an interrupted migration is finished: the protected value wins '
        'and the leftover key goes', () async {
      SharedPreferences.setMockInitialValues({'k': 'stale'});
      backend.files['k'] = 'current';
      final prefs = await SharedPreferences.getInstance();

      expect(await store.read('k'), 'current');

      expect(prefs.containsKey('k'), isFalse);
      expect(backend.files['k'], 'current');
    });

    test('a write replaces the old key', () async {
      SharedPreferences.setMockInitialValues({'k': 'old value'});
      final prefs = await SharedPreferences.getInstance();

      expect(await store.write('k', 'new value'), isTrue);

      expect(backend.files, {'k': 'new value'});
      expect(prefs.containsKey('k'), isFalse);
    });

    test('delete removes both copies', () async {
      SharedPreferences.setMockInitialValues({'k': 'old value'});
      backend.files['k'] = 'current';
      final prefs = await SharedPreferences.getInstance();

      await store.delete('k');

      expect(backend.files, isEmpty);
      expect(prefs.containsKey('k'), isFalse);
      expect(await store.read('k'), isNull);
    });

    test('nothing stored: null, and nothing is created', () async {
      SharedPreferences.setMockInitialValues({});
      expect(await store.read('k'), isNull);
      expect(backend.files, isEmpty);
    });
  });

  group('the protected directory is not available', () {
    for (final failure in <Object>[
      PlatformException(code: 'unavailable'),
      MissingPluginException('no native side'),
    ]) {
      test('${failure.runtimeType}: reads keep working from the old key and '
          'do not remove it', () async {
        SharedPreferences.setMockInitialValues({'k': 'old value'});
        backend.failure = failure;
        final prefs = await SharedPreferences.getInstance();

        expect(await store.read('k'), 'old value');
        expect(prefs.getString('k'), 'old value');
      });

      test('${failure.runtimeType}: a flow value falls back to user '
          'defaults; a must-not-leave value is not persisted', () async {
        SharedPreferences.setMockInitialValues({});
        backend.failure = failure;
        final prefs = await SharedPreferences.getInstance();

        expect(await store.write('flow', 'v'), isTrue);
        expect(prefs.getString('flow'), 'v');

        expect(
          await store.write('secret', 'v', fallbackToPreferences: false),
          isFalse,
        );
        expect(prefs.containsKey('secret'), isFalse);
        expect(backend.files, isEmpty);

        // delete / deleteAll do not throw either.
        await store.delete('flow');
        await store.deleteAll();
        expect(prefs.containsKey('flow'), isFalse);
      });
    }
  });

  group('where user defaults are not backed up (Android, tests)', () {
    test('the default store keeps using preferences, unchanged', () async {
      SharedPreferences.setMockInitialValues({'k': 'old value'});
      final prefs = await SharedPreferences.getInstance();
      final plain = ProtectedLocalStore.instance;

      expect(await plain.read('k'), 'old value');
      expect(prefs.getString('k'), 'old value', reason: 'no migration');

      await plain.write('k', 'new value');
      expect(prefs.getString('k'), 'new value');

      await plain.delete('k');
      expect(prefs.containsKey('k'), isFalse);
      await plain.deleteAll();
    });

    test('an explicit null backend behaves the same', () async {
      SharedPreferences.setMockInitialValues({});
      final plain = ProtectedLocalStore();
      await plain.write('k', 'v', fallbackToPreferences: false);
      expect((await SharedPreferences.getInstance()).getString('k'), 'v');
    });
  });

  group('StorageService on iOS', () {
    setUp(() => ProtectedLocalStore.instance = store);

    test('the personal values migrate on first use; flags and ids stay '
        'where they were', () async {
      final adult = jsonEncode(
        const AdultVerificationResult(
          status: AdultVerificationStatus.pendingKakaoLogin,
          sessionId: 's1',
        ).toJson(),
      );
      SharedPreferences.setMockInitialValues({
        'pending_student_email': 'person@yonsei.ac.kr',
        'student_email_u1': 'person@yonsei.ac.kr',
        'onboarding_draft_u1': '{"nickname":"n"}',
        'pending_adult_verification_result': adult,
        'pending_friend_invite': 'invite-token',
        // Not personal: stay in preferences.
        'kakao_user_id': 'u1',
        'student_verified_u1': true,
        'has_seen_tutorial': true,
        'pending_invite_purpose': 'FRIEND_INVITE',
      });
      final prefs = await SharedPreferences.getInstance();
      final storage = StorageService();

      expect(await storage.getPendingStudentEmail(), 'person@yonsei.ac.kr');
      expect(await storage.getStudentEmail('u1'), 'person@yonsei.ac.kr');
      expect(await storage.getOnboardingDraft('u1'), {'nickname': 'n'});
      expect(
        (await storage.getPendingAdultVerificationResult())?.sessionId,
        's1',
      );
      expect(await storage.getPendingFriendInviteToken(), 'invite-token');

      expect(backend.files.keys.toSet(), {
        'pending_student_email',
        'student_email_u1',
        'onboarding_draft_u1',
        'pending_adult_verification_result',
        'pending_friend_invite',
      });
      expect(prefs.getKeys(), {
        'kakao_user_id',
        'student_verified_u1',
        'has_seen_tutorial',
        'pending_invite_purpose',
      });
      expect(await storage.getAppUserId(), 'u1');
      expect(await storage.isStudentVerified('u1'), isTrue);
    });

    test('new values never touch user defaults', () async {
      SharedPreferences.setMockInitialValues({});
      final prefs = await SharedPreferences.getInstance();
      final storage = StorageService();

      await storage.savePendingStudentEmail('a@yonsei.ac.kr');
      await storage.saveStudentEmail('u1', 'a@yonsei.ac.kr');
      await storage.mergeOnboardingDraft('u1', {'nickname': 'n'});
      await storage.mergeOnboardingDraft('u1', {'height': 170});
      await storage.savePendingFriendInviteToken('t');

      expect(prefs.getKeys(), isEmpty);
      expect(await storage.getOnboardingDraft('u1'), {
        'nickname': 'n',
        'height': 170,
      });
    });

    test('a draft still under the old key is merged, not lost', () async {
      SharedPreferences.setMockInitialValues({
        'onboarding_draft_u1': '{"nickname":"n"}',
      });
      final storage = StorageService();

      await storage.mergeOnboardingDraft('u1', {'height': 170});

      expect(await storage.getOnboardingDraft('u1'), {
        'nickname': 'n',
        'height': 170,
      });
      expect(
        (await SharedPreferences.getInstance()).containsKey(
          'onboarding_draft_u1',
        ),
        isFalse,
      );
    });

    test('logout clears the protected copies too', () async {
      SharedPreferences.setMockInitialValues({'kakao_user_id': 'u1'});
      final storage = StorageService();
      await storage.savePendingStudentEmail('a@yonsei.ac.kr');
      await storage.saveStudentEmail('u1', 'a@yonsei.ac.kr');
      await storage.mergeOnboardingDraft('u1', {'nickname': 'n'});
      await storage.savePendingFriendInviteToken('t');

      await storage.clearUserScopedSession('u1');

      expect(backend.files, isEmpty);
      expect(await storage.getPendingStudentEmail(), isNull);
      expect(await storage.getAppUserId(), isNull);
    });

    test('clearAll empties the protected directory', () async {
      SharedPreferences.setMockInitialValues({});
      final storage = StorageService();
      await storage.savePendingStudentEmail('a@yonsei.ac.kr');

      await storage.clearAll();

      expect(backend.files, isEmpty);
    });

    test('sign-in still completes when the native store is missing: the '
        'pending e-mail falls back to preferences', () async {
      SharedPreferences.setMockInitialValues({});
      backend.failure = MissingPluginException('no native side');
      final storage = StorageService();

      await storage.savePendingStudentEmail('a@yonsei.ac.kr');

      expect(await storage.getPendingStudentEmail(), 'a@yonsei.ac.kr');
    });
  });

  group('safety-stamp location log', () {
    final older = _entry('a', DateTime(2026, 11, 1, 18));
    final newer = _entry('b', DateTime(2026, 11, 20, 19));

    test('a log under the old key is moved on first use and the old key is '
        'removed', () async {
      SharedPreferences.setMockInitialValues({
        'safety_stamp_logs_u1': jsonEncode([older.toJson()]),
      });
      final prefs = await SharedPreferences.getInstance();
      final service = SafetyStampLogCacheService(store: store);

      final logs = await service.getLogs('u1');

      expect(logs.single.logId, 'a');
      expect(logs.single.latitude, 37.5559);
      expect(prefs.containsKey('safety_stamp_logs_u1'), isFalse);
      expect(backend.files.keys, ['safety_stamp_logs_u1']);
    });

    test('new entries are added to the migrated log, newest first, and '
        'never written to user defaults', () async {
      SharedPreferences.setMockInitialValues({
        'safety_stamp_logs_u1': jsonEncode([older.toJson()]),
      });
      final prefs = await SharedPreferences.getInstance();
      final service = SafetyStampLogCacheService(store: store);

      await service.saveLog('u1', newer);
      await service.saveLog('u1', newer); // same id: replaced, not doubled

      final logs = await service.getLogs('u1');
      expect(logs.map((log) => log.logId), ['b', 'a']);
      expect(prefs.getKeys(), isEmpty);
    });

    test('if the protected store cannot be written, coordinates are not '
        'persisted anywhere', () async {
      SharedPreferences.setMockInitialValues({});
      backend.failure = PlatformException(code: 'unavailable');
      final prefs = await SharedPreferences.getInstance();
      final service = SafetyStampLogCacheService(store: store);

      await service.saveLog('u1', newer);

      expect(prefs.getKeys(), isEmpty);
      expect(backend.files, isEmpty);
      expect(await service.getLogs('u1'), isEmpty);
    });

    test('each user has their own log', () async {
      SharedPreferences.setMockInitialValues({});
      final service = SafetyStampLogCacheService(store: store);
      await service.saveLog('u1', older);

      expect(await service.getLogs('u2'), isEmpty);
    });
  });
}
