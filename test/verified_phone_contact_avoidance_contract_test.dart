import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/services/block_edge_visibility.dart';
import 'package:seolleyeon/services/contact_block_service.dart';

String _read(String path) => File(path).readAsStringSync();

void main() {
  test('AUD-05: one sync is split into bounded, deterministic requests', () {
    String hash(int i) => i.toRadixString(16).padLeft(64, '0');
    final hashes = [for (var i = 5199; i >= 0; i--) hash(i)];

    final requests = ContactBlockService.planSyncRequests([
      ...hashes,
      hashes.first,
    ]);

    expect(requests.length, 5);
    for (final request in requests) {
      expect(request.length, ContactBlockService.maxHashesPerCall);
    }
    final sent = requests.expand((request) => request).toList();
    expect(sent.length, ContactBlockService.maxHashesPerSync);
    expect(sent.toSet().length, sent.length);
    expect(sent, [...sent]..sort());
    expect(
      ContactBlockService.planSyncRequests(hashes.reversed),
      requests,
      reason: 'the same contact list always produces the same requests',
    );
    expect(ContactBlockService.planSyncRequests(const <String>[]), isEmpty);
    expect(ContactBlockService.planSyncRequests([hash(1), hash(1)]), [
      [hash(1)],
    ]);
  });

  test(
    'AUD-05: the client matches the server limits and shows no match result',
    () {
      final server = _read('functions/src/contactBlocks.ts');
      final client = _read('lib/services/contact_block_service.dart');
      final screen = _read(
        'lib/features/profile/screens/contact_block_screen.dart',
      );

      expect(
        server,
        contains(
          'CONTACT_SYNC_MAX_HASHES_PER_CALL = '
          '${ContactBlockService.maxHashesPerCall};',
        ),
      );
      expect(server, contains('CONTACT_SYNC_MAX_HASHES_PER_DAY = 10000;'));
      expect(
        ContactBlockService.maxHashesPerSync,
        lessThanOrEqualTo(10000 ~/ 2),
      );
      expect(client, contains("data['acceptedHashCount']"));
      for (final source in [client, screen]) {
        expect(source, isNot(contains('matchedUserCount')));
        expect(source, isNot(contains('alreadyBlockedPairCount')));
        expect(source, isNot(contains('skippedSelfCount')));
      }
      expect(screen, isNot(contains('설레연 사용자 매칭')));
      expect(screen, isNot(contains('상호 차단')));
    },
  );

  test(
    'AUD-05: block edges are read only through the client-visible filter',
    () {
      const filter = ".where('source', whereIn: clientVisibleBlockSources)";
      for (final path in [
        'lib/services/ai_recommendation_service.dart',
        'lib/services/contact_block_service.dart',
      ]) {
        final source = _read(path);
        expect(
          RegExp(r"collection\('blocks'\)").allMatches(source).length,
          1,
          reason: path,
        );
        final query = source.substring(source.indexOf("collection('blocks')"));
        expect(
          query.substring(0, query.indexOf('.get(')),
          contains(filter),
          reason: path,
        );
      }
      // Contact-sourced edges are never client-visible; the server's source
      // value for them must not be in the list.
      final server = _read('functions/src/contactBlocks.ts');
      expect(server, contains('CONTACT_BLOCK_SOURCE = "contacts"'));
      expect(clientVisibleBlockSources, isNot(contains('contacts')));
      expect(clientVisibleBlockSources, ['report', 'report_mutual', 'block']);
    },
  );

  test('Kakao login does not read or submit a phone number', () {
    final source = _read('lib/services/auth_service.dart');

    expect(source, isNot(contains('kakaoAccount?.phoneNumber')));
    expect(source, isNot(contains('saveUserPhoneHash')));
    expect(source, isNot(contains('PhoneHashUtils')));
  });

  test('device contacts are hashed locally and matched only on the server', () {
    final client = _read('lib/services/contact_block_service.dart');
    final server = _read('functions/src/index.ts');

    expect(client, contains('PhoneHashUtils.normalizeAndHash(phone.number)'));
    expect(client, contains("httpsCallable('syncContactBlocks')"));
    final matcher = _read('functions/src/contactBlocks.ts');
    expect(server, contains('const VERIFIED_PHONE_HASH_INDEX'));
    expect(server, contains('collection("userPrivateVerifications")'));
    expect(
      matcher,
      contains('.collection(VERIFIED_PHONE_HASH_INDEX_COLLECTION)'),
    );
    // AUD-05: the match result never reaches the caller, neither in the
    // response nor in a document the caller can read.
    for (final source in [client, server, matcher]) {
      expect(source, isNot(contains('matchedUserIds')));
      expect(source, isNot(contains('isMatchedToAppUser')));
      expect(source, isNot(contains('newlyBlockedPairCount')));
    }
  });

  test(
    'verified phone matches feed the existing block-based recommendation filter',
    () {
      final recommendation = _read(
        'lib/services/ai_recommendation_service.dart',
      );
      final rules = _read('firestore.rules');
      final contactScreen = _read(
        'lib/features/profile/screens/contact_block_screen.dart',
      );

      expect(recommendation, contains("collection('blocks')"));
      expect(rules, contains('match /userPrivateVerifications/{uid}'));
      expect(rules, contains('match /verifiedPhoneHashIndex/{phoneHash}'));
      expect(rules, contains('allow read, write: if false;'));
      expect(contactScreen, contains('KG이니시스 본인인증을 완료한 가입자 정보와만 대조돼요.'));
    },
  );
}
