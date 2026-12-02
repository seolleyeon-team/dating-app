import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/services/protected_local_store.dart';

// RES-14 contract (static): what the iOS app keeps out of device backups and
// how.
//
// STATIC ONLY. This reads AppDelegate.swift and the Dart sources; it does not
// compile Swift and no iCloud / Finder backup-and-restore was performed.
// Android is covered by android_backup_contract_test.dart (allowBackup=false).

String _read(String path) => File(path).readAsStringSync();

/// Every local preference key of StorageService, classified.
///
/// PROTECTED: personal - kept in the backup-excluded directory on iOS.
/// PLAIN: a flag, an opaque id or a routing hint - harmless in a backup.
const Map<String, String> _storageKeyClassification = {
  // personal -> must not leave the device
  '_pendingStudentEmailKey': 'PROTECTED', // e-mail address
  '_studentEmailKeyPrefix': 'PROTECTED', // e-mail address
  '_onboardingDraftKeyPrefix': 'PROTECTED', // profile draft
  '_pendingAdultVerificationResultKey': 'PROTECTED', // identity-check ids
  '_pendingFriendInviteTokenKey': 'PROTECTED', // invite token
  // harmless
  '_userIdKey': 'PLAIN', // account id cache, not a credential
  '_appUserIdKey': 'PLAIN', // account id cache, not a credential
  '_pendingStudentEmailRequestIdKey': 'PLAIN', // opaque request id
  '_isFirstLaunchKey': 'PLAIN',
  '_hasSeenTutorialKey': 'PLAIN',
  '_studentVerifiedKeyPrefix': 'PLAIN', // UX flag; the server decides
  '_studentVerificationTokenKeyPrefix': 'PLAIN', // legacy: only ever removed
  '_studentVerificationWelcomeKeyPrefix': 'PLAIN',
  '_pendingInvitePurposeKey': 'PLAIN', // routing hint
  '_eventTeamSetupIdKeyPrefix': 'PLAIN', // document id
  '_pendingLegalConsentsKey': 'PLAIN', // document ids + checkboxes
  '_pendingRejoinRestrictionNoticeKey': 'PLAIN',
};

void main() {
  final appDelegate = _read('ios/Runner/AppDelegate.swift');
  final storage = _read('lib/services/storage_service.dart');

  group('native: the backup-excluded directory', () {
    test('is marked with the "excluded from backup" resource value', () {
      expect(appDelegate, contains('values.isExcludedFromBackup = true'));
      expect(appDelegate, contains('try target.setResourceValues(values)'));
    });

    test('lives under Application Support, not Documents', () {
      expect(appDelegate, contains('.applicationSupportDirectory'));
      expect(appDelegate, isNot(contains('.documentDirectory')));
      expect(
        appDelegate,
        contains('protectedStorageDirectoryName = "SeolleyeonProtected"'),
      );
    });

    test('nothing is stored when the directory could not be excluded', () {
      expect(
        appDelegate,
        contains('guard excludeFromBackup(directory) else { return nil }'),
      );
    });

    test('the flag is (re)applied at every launch, also to the Firestore '
        'offline cache', () {
      final launch = appDelegate.substring(
        appDelegate.indexOf('didFinishLaunchingWithOptions launchOptions'),
        appDelegate.indexOf('override func applicationWillResignActive'),
      );
      expect(launch, contains('excludeLocalDataFromBackup()'));
      expect(
        appDelegate,
        contains('firestoreCacheDirectoryName = "firestore"'),
      );
      expect(
        appDelegate,
        contains('backupExcludedDirectory(named: firestoreCacheDirectoryName)'),
      );
    });

    test('the channel name matches the Dart side', () {
      expect(
        appDelegate,
        contains(
          'protectedStorageChannelName = '
          '"${MethodChannelProtectedStorageBackend.channelName}"',
        ),
      );
      for (final method in ['"read"', '"write"', '"delete"', '"deleteAll"']) {
        expect(appDelegate, contains(method), reason: method);
      }
    });

    test('files are written atomically and stay encrypted at rest', () {
      expect(appDelegate, contains('.atomic'));
      expect(
        appDelegate,
        contains('.completeFileProtectionUntilFirstUserAuthentication'),
      );
    });
  });

  group('Dart: what goes where', () {
    test('every StorageService key is classified', () {
      final declared = RegExp(
        r'static const String (_\w+(?:Key|KeyPrefix))\s*=',
      ).allMatches(storage).map((m) => m.group(1)!).toSet();

      expect(
        declared,
        _storageKeyClassification.keys.toSet(),
        reason: 'classify a new local key as PROTECTED or PLAIN here',
      );
    });

    test('a PROTECTED key never reaches SharedPreferences directly', () {
      for (final entry in _storageKeyClassification.entries) {
        final direct = RegExp(
          'prefs\\.(?:setString|getString|setBool|getBool|remove)\\(\\s*'
          "(?:'\\\$)?${RegExp.escape(entry.key)}\\b",
        );
        if (entry.value == 'PROTECTED') {
          expect(direct.hasMatch(storage), isFalse, reason: entry.key);
          expect(
            RegExp(
              '_protected\\.(?:read|write|delete)\\(\\s*'
              "(?:'\\\$)?${RegExp.escape(entry.key)}\\b",
            ).hasMatch(storage),
            isTrue,
            reason: entry.key,
          );
        }
      }
    });

    test('the stamp location log is not kept in SharedPreferences and never '
        'falls back to it', () {
      final log = _read(
        'lib/features/profile/services/safety_stamp_log_cache_service.dart',
      );
      expect(log, isNot(contains('shared_preferences')));
      expect(log, contains('fallbackToPreferences: false'));
    });

    test('the other SharedPreferences users store nothing personal', () {
      // Whoever adds a SharedPreferences user has to look at this list.
      final users = Directory('lib')
          .listSync(recursive: true)
          .whereType<File>()
          .where((file) => file.path.endsWith('.dart'))
          .where(
            (file) => file.readAsStringSync().contains(
              'SharedPreferences.getInstance',
            ),
          )
          .map((file) => file.path.replaceAll('\\', '/'))
          .toSet();
      expect(users, {
        'lib/services/storage_service.dart',
        'lib/services/protected_local_store.dart',
        // public place catalogue + its version
        'lib/features/chat/services/promise_place_service.dart',
        // last contact-sync timestamp
        'lib/services/contact_block_service.dart',
        // dark mode flag
        'lib/providers/theme_provider.dart',
      });
    });
  });
}
