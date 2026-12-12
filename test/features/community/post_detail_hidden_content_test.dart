import 'dart:async';
import 'dart:io';

import 'package:cloud_firestore/cloud_firestore.dart' show FirebaseException;
import 'package:flutter/cupertino.dart' show CupertinoTextField;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:provider/provider.dart';
import 'package:seolleyeon/data/models/community/post_model.dart';
import 'package:seolleyeon/data/repositories/community_repository.dart';
import 'package:seolleyeon/data/repositories/firestore_community_repository.dart';
import 'package:seolleyeon/features/community/providers/community_provider.dart';
import 'package:seolleyeon/features/community/screens/post_detail_screen.dart';

// FND-MOD-1 / FND-MOD-3/4 (client part): a Bamboo post that is deleted or
// taken down while a reader has it open is dropped from the screen and from
// every in-memory list, and is never rendered again from a held copy.

PostModel _post(String id, {String content = '본문 내용'}) =>
    PostModel.empty().copyWith(
      postId: id,
      content: content,
      category: '고민',
      createdAt: DateTime(2026, 12, 1),
    );

CommunityCommentModel _comment(String id, String content) =>
    CommunityCommentModel(
      commentId: id,
      content: content,
      parentCommentId: null,
      createdAt: DateTime(2026, 12, 1, 1),
      updatedAt: null,
      likeCount: 0,
      isDeleted: false,
    );

class _FakeRepo implements CommunityRepository {
  PostModel? post = _post('p1');
  List<CommunityCommentModel> comments = [_comment('c1', '첫 댓글')];
  Object? commentsError;
  Completer<List<CommunityCommentModel>>? pendingComments;
  Completer<void>? pendingLike;

  final List<String> feed = ['p1', 'p2'];
  int detailReads = 0;
  int commentReads = 0;
  int watchers = 0;
  int cancelledWatchers = 0;
  final List<String> addedComments = [];
  StreamController<bool>? _availability;

  void emitAvailable(bool value) => _availability!.add(value);

  @override
  Stream<bool> watchPostAvailable(String postId) {
    watchers += 1;
    final controller = StreamController<bool>(
      onCancel: () => cancelledWatchers += 1,
    );
    _availability = controller;
    return controller.stream;
  }

  @override
  Future<PostModel?> fetchPostDetail(String postId) async {
    detailReads += 1;
    return post;
  }

  @override
  Future<List<CommunityCommentModel>> fetchComments(String postId) async {
    commentReads += 1;
    final error = commentsError;
    if (error != null) throw error;
    final pending = pendingComments;
    if (pending != null) return pending.future;
    return comments;
  }

  @override
  Future<Set<String>> fetchMyPostIds(Iterable<String> postIds) async => {};

  @override
  Future<Set<String>> fetchMyCommentIds(String postId) async => {};

  @override
  Future<bool> hasLikedPost({
    required String postId,
    required String userId,
  }) async => false;

  @override
  Future<bool> hasLikedComment({
    required String postId,
    required String commentId,
    required String userId,
  }) async => false;

  @override
  Future<void> togglePostLike({
    required String postId,
    required String userId,
  }) async {
    final pending = pendingLike;
    if (pending != null) await pending.future;
  }

  @override
  Future<String> addComment({
    required String postId,
    required String content,
    String? parentCommentId,
  }) async {
    addedComments.add(content);
    return 'new';
  }

  @override
  Future<CommunityPostPage> fetchPostsPage({
    required String tab,
    int limit = 5,
    Object? cursor,
  }) async {
    return CommunityPostPage(
      posts: feed.map(_post).toList(),
      cursor: null,
      hasMore: false,
    );
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _Harness {
  _Harness(this.repo)
    : provider = CommunityProvider(repository: repo, currentUid: () => 'me');

  final _FakeRepo repo;
  final CommunityProvider provider;
  Object? popResult = 'not popped';

  Widget app() {
    return ChangeNotifierProvider<CommunityProvider>.value(
      value: provider,
      child: MaterialApp(
        home: Builder(
          builder: (context) => Scaffold(
            body: Center(
              child: TextButton(
                onPressed: () async {
                  popResult = await Navigator.of(context).push<bool>(
                    MaterialPageRoute<bool>(
                      builder: (_) => PostDetailScreen(
                        postId: 'p1',
                        repository: repo,
                        currentUserId: () => 'me',
                      ),
                    ),
                  );
                },
                child: const Text('open'),
              ),
            ),
          ),
        ),
      ),
    );
  }

  Future<void> open(WidgetTester tester) async {
    await tester.pumpWidget(app());
    await provider.initialize();
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
  }
}

/// Lets the snack bar finish so no timer outlives the test.
Future<void> _drainSnackBar(WidgetTester tester) async {
  await tester.pump(const Duration(seconds: 5));
  await tester.pumpAndSettle();
}

void main() {
  setUp(FirestoreCommunityRepository.resetUnavailablePostsForTest);

  group('post detail: the post goes away while it is open', () {
    testWidgets('a visible post is shown and the post document is watched', (
      tester,
    ) async {
      final h = _Harness(_FakeRepo());
      await h.open(tester);

      expect(h.repo.watchers, 1, reason: 'one listener on the post document');
      expect(find.text('본문 내용'), findsOneWidget);
      expect(find.text('첫 댓글'), findsOneWidget);

      h.repo.emitAvailable(true);
      await tester.pumpAndSettle();
      expect(find.text('본문 내용'), findsOneWidget);
      expect(find.byType(PostDetailScreen), findsOneWidget);
    });

    testWidgets('unavailable: listener cancelled, post + comments cleared, '
        'the ordinary deleted state, popped, dropped from the lists', (
      tester,
    ) async {
      final h = _Harness(_FakeRepo());
      await h.open(tester);
      expect(h.provider.postsOf('전체').map((p) => p.postId), ['p1', 'p2']);

      h.repo.emitAvailable(false);
      // First pump delivers the stream event, second draws its frame.
      await tester.pump();
      await tester.pump();

      // Nothing of the post is rendered in the frame the signal produces,
      // before the route has even started to leave.
      expect(find.byType(PostDetailScreen), findsOneWidget);
      expect(find.text('본문 내용'), findsNothing);
      expect(find.text('첫 댓글'), findsNothing);
      expect(find.text(PostDetailScreen.unavailableMessage), findsWidgets);
      expect(h.repo.cancelledWatchers, 1);

      await tester.pumpAndSettle();
      expect(find.byType(PostDetailScreen), findsNothing);
      expect(h.popResult, isTrue, reason: 'the opener reloads its list');
      expect(h.provider.postsOf('전체').map((p) => p.postId), ['p2']);
      expect(h.provider.findPostById('p1'), isNull);

      // The user is told with the ordinary wording only.
      expect(find.text(PostDetailScreen.unavailableMessage), findsOneWidget);
      for (final banned in const ['숨김', '운영', '신고', '제재', '조치']) {
        expect(find.textContaining(banned), findsNothing);
      }
      await _drainSnackBar(tester);
    });

    testWidgets('a read that was in flight is not applied after the post is '
        'gone', (tester) async {
      final repo = _FakeRepo()
        ..pendingComments = Completer<List<CommunityCommentModel>>();
      final h = _Harness(repo);
      await tester.pumpWidget(h.app());
      await tester.tap(find.text('open'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));

      repo.emitAvailable(false);
      await tester.pump();
      repo.pendingComments!.complete([_comment('c9', '늦게 도착한 댓글')]);
      await tester.pumpAndSettle();

      expect(find.text('늦게 도착한 댓글'), findsNothing);
      expect(find.text('본문 내용'), findsNothing);
      expect(find.byType(PostDetailScreen), findsNothing);
      await _drainSnackBar(tester);
    });

    testWidgets('a failed like does not put the held post back', (
      tester,
    ) async {
      final repo = _FakeRepo()..pendingLike = Completer<void>();
      final h = _Harness(repo);
      await h.open(tester);

      await tester.tap(find.byIcon(Icons.favorite_border_rounded).first);
      await tester.pump();
      repo.emitAvailable(false);
      await tester.pump();
      await tester.pump();
      expect(find.text('본문 내용'), findsNothing);
      repo.pendingLike!.completeError(StateError('refused'));
      await tester.pump();
      await tester.pump();

      expect(find.text('본문 내용'), findsNothing);
      await tester.pumpAndSettle();
      expect(find.byType(PostDetailScreen), findsNothing);
      await _drainSnackBar(tester);
    });

    testWidgets('re-entry: a refused read shows the deleted state, never a '
        'held copy', (tester) async {
      final repo = _FakeRepo()..post = null;
      final h = _Harness(repo);
      await h.open(tester);

      expect(repo.detailReads, 1, reason: 'a fresh read on entry');
      expect(repo.commentReads, 0, reason: 'no comment read under a gone post');
      expect(find.byType(PostDetailScreen), findsNothing);
      expect(find.text(PostDetailScreen.unavailableMessage), findsOneWidget);
      expect(find.textContaining('Exception'), findsNothing);
      expect(h.popResult, isTrue);
      await _drainSnackBar(tester);
    });

    testWidgets('comments refused under a gone post: same deleted state', (
      tester,
    ) async {
      final repo = _FakeRepo()
        ..commentsError = const CommunityPostUnavailableException();
      final h = _Harness(repo);
      await h.open(tester);

      expect(find.byType(PostDetailScreen), findsNothing);
      expect(find.text('본문 내용'), findsNothing);
      expect(find.text(PostDetailScreen.unavailableMessage), findsOneWidget);
      await _drainSnackBar(tester);
    });

    testWidgets('pull-to-refresh on a post that went away clears it', (
      tester,
    ) async {
      final repo = _FakeRepo();
      final h = _Harness(repo);
      await h.open(tester);
      expect(find.text('본문 내용'), findsOneWidget);

      repo.post = null;
      await tester.drag(find.text('본문 내용'), const Offset(0, 400));
      await tester.pump();
      await tester.pump(const Duration(seconds: 1));
      await tester.pumpAndSettle();

      expect(repo.detailReads, 2);
      expect(find.text('본문 내용'), findsNothing);
      expect(find.text('첫 댓글'), findsNothing);
      expect(find.byType(PostDetailScreen), findsNothing);
      await _drainSnackBar(tester);
    });

    testWidgets('no comment is sent under a post that is gone', (tester) async {
      final repo = _FakeRepo();
      final h = _Harness(repo);
      await h.open(tester);

      await tester.enterText(find.byType(CupertinoTextField), '보내면 안 되는 댓글');
      repo.emitAvailable(false);
      await tester.pump();
      await tester.pump();
      expect(find.text('보내면 안 되는 댓글'), findsNothing);
      await tester.pumpAndSettle();
      expect(repo.addedComments, isEmpty);
      await _drainSnackBar(tester);
    });
  });

  group('CommunityProvider.removePost', () {
    test('drops the post from every tab and from the "mine" marks', () async {
      final repo = _FakeRepo();
      final provider = CommunityProvider(
        repository: repo,
        currentUid: () => 'me',
      );
      await provider.initialize();
      await provider.changeTab('고민');
      var notified = 0;
      provider.addListener(() => notified += 1);

      provider.removePost('p1');
      expect(notified, 1);
      for (final tab in CommunityProvider.tabs) {
        expect(
          provider.postsOf(tab).where((p) => p.postId == 'p1'),
          isEmpty,
          reason: tab,
        );
      }
      expect(provider.postsOf('전체').map((p) => p.postId), ['p2']);
      expect(provider.isMine('p1'), isFalse);

      // Unknown id: nothing changes, nobody is notified.
      provider.removePost('nope');
      provider.removePost('');
      expect(notified, 1);
    });
  });

  group('post availability signal (repository)', () {
    Future<List<bool>> collect(
      Stream<Map<String, dynamic>?> source, {
      void Function()? onUnavailable,
    }) {
      return FirestoreCommunityRepository.postAvailability(
        source,
        onUnavailable: onUnavailable,
      ).toList();
    }

    test('moderationHidden is read exactly like isDeleted', () {
      expect(FirestoreCommunityRepository.isVisiblePostData(null), isFalse);
      expect(
        FirestoreCommunityRepository.isVisiblePostData({'isDeleted': false}),
        isTrue,
      );
      expect(
        FirestoreCommunityRepository.isVisiblePostData({'isDeleted': true}),
        isFalse,
      );
      expect(
        FirestoreCommunityRepository.isVisiblePostData({
          'isDeleted': false,
          'moderationHidden': true,
        }),
        isFalse,
      );
    });

    test('deleted / hidden / missing: false once, then the stream ends and '
        'the document listener is cancelled', () async {
      for (final gone in <Map<String, dynamic>?>[
        {'isDeleted': true},
        {'isDeleted': true, 'moderationHidden': true},
        {'isDeleted': false, 'moderationHidden': true},
        null,
      ]) {
        var cancelled = 0;
        var marked = 0;
        final source = StreamController<Map<String, dynamic>?>(
          onCancel: () => cancelled += 1,
        );
        final events = collect(source.stream, onUnavailable: () => marked += 1);
        source.add({'isDeleted': false});
        source.add(gone);
        // Anything after the refusal is never delivered.
        source.add({'isDeleted': false});
        expect(await events, [true, false], reason: '$gone');
        expect(cancelled, 1);
        expect(marked, 1);
        await source.close();
      }
    });

    test('permission-denied on the listener is the same "gone"', () async {
      var cancelled = 0;
      var marked = 0;
      final source = StreamController<Map<String, dynamic>?>(
        onCancel: () => cancelled += 1,
      );
      final events = collect(source.stream, onUnavailable: () => marked += 1);
      source.add({'isDeleted': false});
      source.addError(
        FirebaseException(plugin: 'cloud_firestore', code: 'permission-denied'),
      );
      expect(await events, [true, false]);
      expect(cancelled, 1);
      expect(marked, 1);
      await source.close();
    });

    test('another listener error says nothing about the post', () async {
      final source = StreamController<Map<String, dynamic>?>();
      final received = <bool>[];
      var errors = 0;
      final sub = FirestoreCommunityRepository.postAvailability(
        source.stream,
      ).listen(received.add, onError: (Object _) => errors += 1);
      source.add({'isDeleted': false});
      source.addError(
        FirebaseException(plugin: 'cloud_firestore', code: 'unavailable'),
      );
      source.add({'isDeleted': false});
      await Future<void>.delayed(Duration.zero);
      expect(received, [true, true]);
      expect(errors, 0);
      await sub.cancel();
      await source.close();
    });
  });

  group('source contract', () {
    final repository = File(
      'lib/data/repositories/firestore_community_repository.dart',
    ).readAsStringSync();
    final screen = File(
      'lib/features/community/screens/post_detail_screen.dart',
    ).readAsStringSync();

    test("every feed / comment query keeps where('isDeleted', false)", () {
      const filter = ".where('isDeleted', isEqualTo: false)";
      final listQuery = repository.substring(
        repository.indexOf('Query<Map<String, dynamic>> _buildListQuery('),
        repository.indexOf('Future<CommunityPostPage> fetchPostsPage('),
      );
      // One per feed shape: all, popular, category.
      expect(filter.allMatches(listQuery), hasLength(3));
      expect('return _posts'.allMatches(listQuery), hasLength(3));

      final commentQuery = repository.substring(
        repository.indexOf(
          'Future<List<CommunityCommentModel>> fetchComments(',
        ),
        repository.indexOf('Future<void> softDeleteComment('),
      );
      expect(filter.allMatches(commentQuery), hasLength(1));
      expect(".collection('comments')".allMatches(commentQuery), hasLength(1));
    });

    test('a refused post is re-read from the server only', () {
      final read = repository.substring(
        repository.indexOf('_getVisiblePost(\n'),
        repository.indexOf('"내가 쓴 글"'),
      );
      // Refused / missing / deleted: remembered for this process ...
      expect(read, contains('_unavailablePostIds.add(postId);'));
      // ... and from then on the local copy is never consulted.
      expect(
        read,
        contains(
          '_unavailablePostIds.contains(postId)\n'
          '          ? await _posts.doc(postId).get(_serverOnly)',
        ),
      );
      expect(read, contains('GetOptions(source: Source.server)'));
      expect(read, contains('isVisiblePostData(doc.data())'));

      final comments = repository.substring(
        repository.indexOf(
          'Future<List<CommunityCommentModel>> fetchComments(',
        ),
        repository.indexOf('Future<void> softDeleteComment('),
      );
      expect(comments, contains('await query.get(_serverOnly)'));
      expect(
        comments,
        contains('throw const CommunityPostUnavailableException()'),
      );
    });

    test('the client keeps no persistent copy of Bamboo content', () {
      for (final source in [repository, screen]) {
        for (final banned in const [
          'SharedPreferences',
          'StorageService',
          'FlutterSecureStorage',
          'path_provider',
        ]) {
          expect(source, isNot(contains(banned)));
        }
      }
    });

    test('no wording tells a takedown from a deletion', () {
      expect(PostDetailScreen.unavailableMessage, '삭제된 게시글이에요');
      // `moderationHidden` is read by the repository only, never shown.
      expect(screen, isNot(contains('moderationHidden')));
      for (final banned in const ['숨김 처리', '운영 정책', '운영자', '관리자']) {
        expect(screen, isNot(contains(banned)), reason: banned);
      }
    });
  });
}
