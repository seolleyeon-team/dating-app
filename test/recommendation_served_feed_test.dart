// K7 (MATCH-C1 / OWNER-Q-06, RIGHTS-C8 / OWNER-Q-05): the recommendation list
// is whatever the server serves. The client reads no friend exclusion, keeps
// no friend uid and no copy of a previous list, and lists only the block
// edges the server marks visible to their owner.

import 'dart:async';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/matching/services/recommendation_privacy_watch.dart';
import 'package:seolleyeon/features/matching/services/recommendation_refresh_service.dart';
import 'package:seolleyeon/services/ai_recommendation_service.dart';

String _read(String path) => File(path).readAsStringSync();

Iterable<File> _dartFilesUnder(String dir) => Directory(dir)
    .listSync(recursive: true)
    .whereType<File>()
    .where((file) => file.path.endsWith('.dart'));

AiRecommendedProfile _profile(int rank) => AiRecommendedProfile(
  candidateUid: 'cand_$rank',
  name: 'n$rank',
  age: 22,
  major: 'm',
  imageUrls: const [],
  rank: rank,
  primaryAlgo: 'rrf',
  dateKey: '20261223',
  exposureId: 'exp_$rank',
);

void main() {
  group('the served document', () {
    test('its candidate uids are read in order', () {
      expect(
        servedCandidateUidsOf({
          'status': 'ready',
          'items': [
            {'uid': 'a', 'rank': 1},
            {'uid': ' b ', 'rank': 2},
            {'rank': 3},
            'junk',
            {'uid': ''},
            {'uid': 'c'},
          ],
        }),
        ['a', 'b', 'c'],
      );
      expect(servedCandidateUidsOf(null), isEmpty);
      expect(servedCandidateUidsOf(const {'items': 'x'}), isEmpty);
    });

    test(
      'a candidate the server removed is a change; the same list is not',
      () {
        const loaded = ['a', 'b', 'c'];
        expect(servedCandidatesChanged(loaded, const ['a', 'b', 'c']), isFalse);
        expect(servedCandidatesChanged(loaded, const ['a', 'c']), isTrue);
        expect(servedCandidatesChanged(loaded, const <String>[]), isTrue);
        expect(servedCandidatesChanged(loaded, const ['a', 'c', 'b']), isTrue);
        expect(servedCandidatesChanged(const [], const []), isFalse);
      },
    );
  });

  group('the served document is followed', () {
    late Map<String, StreamController<List<String>>> documents;
    late List<String> opened;
    late int reloads;
    late int errors;
    late ServedFeedFollower follower;

    setUp(() {
      documents = <String, StreamController<List<String>>>{};
      opened = <String>[];
      reloads = 0;
      errors = 0;
      follower = ServedFeedFollower(
        watch: ({required uid, required dateKey, required source}) {
          final path = '$uid/$dateKey/$source';
          opened.add(path);
          return (documents[path] = StreamController<List<String>>()).stream;
        },
        onCandidatesChanged: () => reloads += 1,
        onError: () => errors += 1,
      );
      addTearDown(() async {
        follower.dispose();
        for (final controller in documents.values) {
          await controller.close();
        }
      });
    });

    Future<void> flush() => Future<void>.delayed(Duration.zero);

    test('a candidate excluded by the server while the screen is open '
        'leaves the screen: the cards are cleared and the feed is read '
        'again, once', () async {
      // The screen as wired: `onCandidatesChanged` clears the cards and
      // reloads; the reload follows the document again with what it read.
      var shown = <String>['friend', 'b', 'c'];
      var server = <String>['friend', 'b', 'c'];
      late ServedFeedFollower screen;
      final docs = <StreamController<List<String>>>[];
      void load() {
        shown = List<String>.of(server);
        screen.follow(
          uid: 'viewer',
          dateKey: '20261223',
          source: 'rrf',
          loaded: List<String>.of(server),
        );
      }

      var loads = 0;
      screen = ServedFeedFollower(
        watch: ({required uid, required dateKey, required source}) {
          docs.add(StreamController<List<String>>());
          return docs.last.stream;
        },
        onCandidatesChanged: () {
          shown = <String>[];
          loads += 1;
          load();
        },
        onError: () => shown = <String>[],
      );
      addTearDown(() async {
        screen.dispose();
        for (final doc in docs) {
          await doc.close();
        }
      });

      load();
      // The listener's first snapshot is what was just loaded: no reload.
      docs.last.add(['friend', 'b', 'c']);
      await flush();
      expect(loads, 0);
      expect(shown, ['friend', 'b', 'c']);

      // The server excludes the friend and rewrites the document.
      server = ['b', 'c'];
      docs.last.add(['b', 'c']);
      await flush();
      expect(loads, 1);
      expect(shown, ['b', 'c'], reason: 'shorter, not back-filled');
      expect(shown, isNot(contains('friend')));

      // The new listener reports the same document: nothing loops.
      docs.last.add(['b', 'c']);
      await flush();
      expect(loads, 1);
      // The first document is no longer listened to.
      expect(docs.first.hasListener, isFalse);
      expect(docs, hasLength(2));
    });

    test('the same candidates change nothing; a removed, added or reordered '
        'candidate asks for a reload', () async {
      follower.follow(
        uid: 'viewer',
        dateKey: '20261223',
        source: 'rrf',
        loaded: const ['a', 'b', 'c'],
      );
      expect(opened, ['viewer/20261223/rrf']);
      final doc = documents['viewer/20261223/rrf']!;

      doc.add(['a', 'b', 'c']);
      await flush();
      expect(reloads, 0);
      doc.add(['a', 'c']);
      await flush();
      expect(reloads, 1);
      doc.add(['a', 'c', 'b']);
      await flush();
      expect(reloads, 2);
      doc.add(<String>[]);
      await flush();
      expect(reloads, 3);
      expect(errors, 0);
    });

    test('following another feed ends the previous listener; dispose ends '
        'the last one', () async {
      follower.follow(
        uid: 'viewer',
        dateKey: '20261222',
        source: 'rrf',
        loaded: const ['a'],
      );
      follower.follow(
        uid: 'viewer',
        dateKey: '20261223',
        source: 'rrf',
        loaded: const ['a'],
      );
      expect(documents['viewer/20261222/rrf']!.hasListener, isFalse);
      expect(documents['viewer/20261223/rrf']!.hasListener, isTrue);
      expect(follower.isFollowing, isTrue);

      follower.dispose();
      expect(documents['viewer/20261223/rrf']!.hasListener, isFalse);
      expect(follower.isFollowing, isFalse);
    });

    test('a feed that was not built from a served document is not followed '
        '(and ends an earlier listener)', () async {
      follower.follow(
        uid: 'viewer',
        dateKey: '20261223',
        source: 'rrf',
        loaded: const ['a'],
      );
      for (final (dateKey, source, loaded)
          in <(String?, String?, List<String>?)>[
            (null, 'rrf', const ['a']),
            ('20261223', null, const ['a']),
            ('20261223', 'play_review', null),
          ]) {
        follower.follow(
          uid: 'viewer',
          dateKey: dateKey,
          source: source,
          loaded: loaded,
        );
        expect(follower.isFollowing, isFalse);
      }
      expect(opened, ['viewer/20261223/rrf']);
      expect(documents['viewer/20261223/rrf']!.hasListener, isFalse);
    });

    test('a listener error empties the surface; it is not a reload', () async {
      follower.follow(
        uid: 'viewer',
        dateKey: '20261223',
        source: 'rrf',
        loaded: const ['a'],
      );
      documents['viewer/20261223/rrf']!.addError(StateError('permission'));
      await flush();
      expect(errors, 1);
      expect(reloads, 0);
    });
  });

  group('a shorter list is rendered as it is', () {
    test('fewer than three cards in the first window', () {
      final shown = RecommendationRefreshService.selectDisplayedRecommendations(
        [_profile(1), _profile(2)],
        refreshed: false,
      );
      expect(shown.map((p) => p.candidateUid), ['cand_1', 'cand_2']);
    });

    test('fewer than three paid cards: the removed one is not replaced', () {
      // The server left `cand_5` out of the feed and of the paid list.
      final eligible = [
        for (final rank in [1, 2, 3, 4, 6, 7]) _profile(rank),
      ];
      final shown = RecommendationRefreshService.selectDisplayedRecommendations(
        eligible,
        refreshed: true,
        purchasedCandidateUids: const ['cand_4', 'cand_6'],
      );
      expect(shown.map((p) => p.candidateUid), ['cand_4', 'cand_6']);

      // A paid uid that is no longer served is dropped, not back-filled.
      final afterRemoval =
          RecommendationRefreshService.selectDisplayedRecommendations(
            eligible,
            refreshed: true,
            purchasedCandidateUids: const ['cand_4', 'cand_5', 'cand_6'],
          );
      expect(afterRemoval.map((p) => p.candidateUid), ['cand_4', 'cand_6']);
    });
  });

  group('source contract', () {
    final service = _read('lib/services/ai_recommendation_service.dart');
    final screen = _read(
      'lib/features/matching/screens/mystery_card_screen.dart',
    );
    final kakao = _read('lib/services/kakao_friend_connection_service.dart');

    test('the feed is read from the server; nothing of it is stored', () {
      // Every read of the served documents asks the server.
      final rawRecs = service.substring(
        service.indexOf('Future<Map<String, dynamic>?> _fetchRawRecs('),
        service.indexOf('static String? _departmentOf('),
      );
      expect(
        'GetOptions(source: Source.server)'.allMatches(rawRecs),
        hasLength(2),
      );
      expect(service, isNot(contains('SharedPreferences')));
      expect(service, isNot(contains('Source.cache')));
      expect(screen, isNot(contains('Source.cache')));
      // The served-document listener compares confirmed server data only.
      expect(service, contains('!snapshot.metadata.isFromCache'));
    });

    test('a removed card is cleared before the reload, never merged back', () {
      final watch = screen.substring(
        screen.indexOf('void _watchServedFeed('),
        screen.indexOf('void _invalidateRecommendations()'),
      );
      // CHANGED (review, served-feed seam). Before: the screen's own stream
      // listener called `_invalidateAndReloadRecommendations()`. The
      // listener is `ServedFeedFollower` now (driven by the tests of the
      // group "the served document is followed" below); the screen gives
      // it the same reload and the same error handling.
      expect(
        watch,
        contains('onCandidatesChanged: _invalidateAndReloadRecommendations'),
      );
      expect(watch, contains('onError: _invalidateRecommendations'));
      expect(watch, contains('loaded: feed.servedCandidateUids'));
      expect(screen, contains('_servedFeed?.dispose();'));
      final invalidate = screen.substring(
        screen.indexOf('void _invalidateAndReloadRecommendations()'),
        screen.indexOf('void _watchRecommendationPrivacy('),
      );
      expect(invalidate, contains('_profiles = [];'));
      expect(invalidate, contains('_eligibleProfiles = [];'));
    });

    test('the avoidance switch re-reads the feed', () {
      // The server writes the preference; the viewer inputs carry it, so the
      // watcher reloads the feed when `setKakaoFriendAvoidanceEnabled` took
      // effect, and the served document is followed for the removal itself.
      expect(service, contains("'kakaoFriendAvoidanceEnabled':"));
      expect(
        kakao,
        contains("httpsCallable('setKakaoFriendAvoidanceEnabled')"),
      );
    });

    test('no count and no uid of a Kakao friend reaches the client', () {
      final offenders = <String>[
        for (final file in _dartFilesUnder('lib'))
          if (file.readAsStringSync().contains('pairCount')) file.path,
      ];
      expect(offenders, isEmpty);
      expect(kakao, isNot(contains('activePairCount')));
      expect(kakao, isNot(contains('friendUserIds')));
      final result = kakao.substring(
        kakao.indexOf('class KakaoFriendSnapshotResult'),
        kakao.indexOf('/// Kakao friend connection service'),
      );
      expect(
        RegExp(r'final \w+ (\w+);').allMatches(result).map((m) => m.group(1)),
        ['completed', 'alreadyCompleted'],
      );
    });

    test('block edges are listed only with the owner-visible filter', () {
      final listings = <String>[];
      for (final file in _dartFilesUnder('lib')) {
        final source = file.readAsStringSync();
        var from = 0;
        while (true) {
          final at = source.indexOf(".collection('blocks')", from);
          if (at < 0) break;
          final end = source.indexOf(';', at);
          listings.add(source.substring(at, end));
          from = end;
        }
      }
      expect(listings, isNotEmpty);
      for (final listing in listings) {
        expect(listing, contains(".collection('targets')"));
        expect(
          listing,
          contains('.where(ownerVisibleBlockField, isEqualTo: true)'),
        );
      }
      expect(
        _read('lib/services/block_edge_visibility.dart'),
        contains("const String ownerVisibleBlockField = 'ownerVisible';"),
      );
    });
  });
}
