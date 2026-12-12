// =============================================================================
// 커뮤니티(대나무숲) 게시글 상세 화면
// 경로: lib/features/community/screens/post_detail_screen.dart
//
// postId 기반 Firestore 상세 조회 + 댓글/답글/좋아요
// =============================================================================

import 'dart:async';
import 'dart:math' as math;

import 'package:cloud_functions/cloud_functions.dart'
    show FirebaseFunctionsException;
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:provider/provider.dart';

import '../../../data/models/community/post_model.dart';
import '../../../data/repositories/firestore_community_repository.dart';
import '../../../data/repositories/community_repository.dart';
import '../../../core/constants/app_colors.dart';
import '../providers/community_provider.dart';
import '../widgets/community_post_delete_flow.dart';
import '../widgets/community_report_block_flow.dart';

// =============================================================================
// 색상 상수
// =============================================================================
class _AppColors {
  static const Color primary = Color(0xFFF0428B);
  static const Color softPink = Color(0xFFFFE4E6);
  static const Color softLavender = Color(0xFFE9D5FF);

  static const Color textMain = Color(0xFF181114);
  static const Color textSub = Color(0xFF9CA3AF);
  static const Color cardBg = Color(0xE6FFFFFF);
}

// =============================================================================
// 메인 화면
// =============================================================================
class PostDetailScreen extends StatefulWidget {
  final String postId;

  /// Tests inject a fake; production reads Firestore.
  @visibleForTesting
  final CommunityRepository? repository;

  /// Tests supply the signed-in uid instead of FirebaseAuth.
  @visibleForTesting
  final String? Function()? currentUserId;

  const PostDetailScreen({
    super.key,
    required this.postId,
    this.repository,
    this.currentUserId,
  });

  /// What a reader sees for a post that is gone. The same words whether the
  /// author deleted it or it was taken down: the two are indistinguishable
  /// on purpose.
  static const String unavailableMessage = '삭제된 게시글이에요';

  @override
  State<PostDetailScreen> createState() => _PostDetailScreenState();
}

class _PostDetailScreenState extends State<PostDetailScreen> {
  late final CommunityRepository _repository =
      widget.repository ?? FirestoreCommunityRepository();
  final TextEditingController _commentController = TextEditingController();
  final ScrollController _scrollController = ScrollController();
  Map<String, bool> _likedComments = {};

  PostModel? _post;
  List<CommunityCommentModel> _comments = [];

  bool _isLoading = true;
  bool _isSubmittingComment = false;

  /// The post was deleted, taken down or is missing. Final for this screen:
  /// once set nothing of the post or its comments is held or rendered, and
  /// no later result of a read that was already in flight is applied.
  bool _postGone = false;

  /// Server push for "this post may still be shown" (FND-MOD-1). The rules
  /// do not re-evaluate what this screen already loaded, so the screen
  /// watches the post document for as long as it shows the post.
  StreamSubscription<bool>? _availabilitySub;

  /// The author is deleting this post right now (see [_deletePost]).
  bool _deletingOwnPost = false;

  /// P0-3: 내 글/댓글 여부는 비공개 소유권 매핑으로만 안다 (public 문서에는
  /// 작성자가 없다). 실패하면 false — 삭제 대신 신고 버튼이 보일 뿐이다.
  bool _isMyPost = false;
  Set<String> _myCommentIds = const {};
  bool _isPostLiked = false;
  bool _didMutate = false;

  String? _currentUserId;
  String? _replyTargetCommentId;
  String? _replyTargetPreview;

  @override
  void initState() {
    super.initState();
    _watchAvailability();
    _initialize();
  }

  @override
  void dispose() {
    unawaited(_availabilitySub?.cancel());
    _availabilitySub = null;
    _commentController.dispose();
    _scrollController.dispose();
    super.dispose();
  }

  void _watchAvailability() {
    final Stream<bool> availability;
    try {
      availability = _repository.watchPostAvailable(widget.postId);
    } catch (_) {
      // No listener could be attached; the one-shot reads still refuse a
      // post that is gone.
      return;
    }
    _availabilitySub = availability.listen((available) {
      if (!available) _handlePostGone();
    }, onError: (Object _) {});
  }

  /// Drops everything this screen holds of the post and leaves.
  ///
  /// Called when the post listener reports the post gone, and when a read
  /// finds it gone. Idempotent.
  void _handlePostGone() {
    if (_postGone) return;
    _postGone = true;
    unawaited(_availabilitySub?.cancel());
    _availabilitySub = null;
    _commentController.clear();
    if (!mounted) return;

    setState(() {
      _post = null;
      _comments = [];
      _likedComments = {};
      _myCommentIds = const {};
      _isMyPost = false;
      _isPostLiked = false;
      _replyTargetCommentId = null;
      _replyTargetPreview = null;
      _isSubmittingComment = false;
      _isLoading = false;
    });

    // The feed, "my posts" and the "mine" marks drop it too.
    try {
      context.read<CommunityProvider>().removePost(widget.postId);
    } catch (_) {
      // No provider above this route (a deep link opened the screen alone).
    }

    if (_deletingOwnPost) return;

    ScaffoldMessenger.maybeOf(context)
      ?..hideCurrentSnackBar()
      ..showSnackBar(
        const SnackBar(content: Text(PostDetailScreen.unavailableMessage)),
      );

    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final route = ModalRoute.of(context);
      if (route == null || !route.isActive) return;
      final navigator = Navigator.of(context);
      if (route.isCurrent) {
        // `true`: the list this screen was opened from reloads.
        navigator.pop(true);
      } else {
        // Something is open above (a sheet or a dialog): take this screen
        // out from under it instead of closing that.
        navigator.removeRoute(route);
      }
    });
  }

  String? _resolveCurrentUserId() {
    final override = widget.currentUserId;
    final uid =
        (override != null ? override() : FirebaseAuth.instance.currentUser?.uid)
            ?.trim() ??
        '';
    return uid.isEmpty ? null : uid;
  }

  Future<void> _initialize() async {
    try {
      final userId = _resolveCurrentUserId();
      final post = await _repository.fetchPostDetail(widget.postId);

      if (post == null) {
        // Deleted, taken down or missing: the read is refused the same way.
        _handlePostGone();
        return;
      }

      final comments = await _repository.fetchComments(widget.postId);
      final ownership = await _loadOwnership();
      bool isLiked = false;
      final likedComments = <String, bool>{};

      if (userId != null && userId.isNotEmpty) {
        isLiked = await _repository.hasLikedPost(
          postId: widget.postId,
          userId: userId,
        );

        for (final comment in comments) {
          final liked = await _repository.hasLikedComment(
            postId: widget.postId,
            commentId: comment.commentId,
            userId: userId,
          );
          likedComments[comment.commentId] = liked;
        }
      }

      // The post went away while this was loading: nothing is applied.
      if (!mounted || _postGone) return;

      setState(() {
        _currentUserId = userId;
        _post = post;
        _comments = comments;
        _isMyPost = ownership.$1;
        _myCommentIds = ownership.$2;
        _isPostLiked = isLiked;
        _likedComments = likedComments;
        _isLoading = false;
      });
    } on CommunityPostUnavailableException {
      _handlePostGone();
    } catch (e) {
      if (!mounted || _postGone) return;

      setState(() {
        _isLoading = false;
      });

      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text('게시글을 불러오지 못했어요: $e')));
    }
  }

  /// (내 글인가, 내가 쓴 댓글 id) — 각각 매핑 쿼리 1번.
  Future<(bool, Set<String>)> _loadOwnership() async {
    // 두 조회는 서로 독립이다. 한쪽이 실패해도 다른 쪽 결과는 쓴다 (예전에는
    // 글 소유 조회 실패가 내 댓글 표시까지 지웠다).
    final results = await Future.wait([
      _repository
          .fetchMyPostIds([widget.postId])
          .then((ids) => ids.contains(widget.postId))
          .catchError((_) => false),
      _repository
          .fetchMyCommentIds(widget.postId)
          .catchError((_) => const <String>{}),
    ]);
    return (results[0] as bool, results[1] as Set<String>);
  }

  Future<void> _refreshDetail() async {
    if (_postGone) return;
    final PostModel? post;
    final List<CommunityCommentModel> comments;
    try {
      post = await _repository.fetchPostDetail(widget.postId);
      if (post == null) {
        _handlePostGone();
        return;
      }
      comments = await _repository.fetchComments(widget.postId);
    } on CommunityPostUnavailableException {
      _handlePostGone();
      return;
    }
    final ownership = await _loadOwnership();

    bool isLiked = _isPostLiked;
    if (_currentUserId != null && _currentUserId!.isNotEmpty) {
      isLiked = await _repository.hasLikedPost(
        postId: widget.postId,
        userId: _currentUserId!,
      );
    }

    final likedComments = <String, bool>{};

    if (_currentUserId != null && _currentUserId!.isNotEmpty) {
      for (final comment in comments) {
        final liked = await _repository.hasLikedComment(
          postId: widget.postId,
          commentId: comment.commentId,
          userId: _currentUserId!,
        );
        likedComments[comment.commentId] = liked;
      }
    }

    if (!mounted || _postGone) return;
    setState(() {
      _post = post;
      _comments = comments;
      _isMyPost = ownership.$1;
      _myCommentIds = ownership.$2;
      _isPostLiked = isLiked;
      _likedComments = likedComments;
    });
  }

  Future<void> _togglePostLike() async {
    if (_currentUserId == null || _currentUserId!.isEmpty || _post == null) {
      return;
    }
    if (_postGone) return;

    HapticFeedback.lightImpact();

    final previousPost = _post!;
    final previousLiked = _isPostLiked;
    final willLike = !_isPostLiked;

    final nextLikeCount = willLike
        ? previousPost.likeCount + 1
        : (previousPost.likeCount > 0 ? previousPost.likeCount - 1 : 0);

    final nextScore7d = willLike
        ? previousPost.score7d + 1
        : (previousPost.score7d > 0 ? previousPost.score7d - 1 : 0);

    setState(() {
      _isPostLiked = willLike;
      _post = previousPost.copyWith(
        likeCount: nextLikeCount,
        score7d: nextScore7d,
        updatedAt: DateTime.now(),
      );
    });

    try {
      await _repository.togglePostLike(
        postId: previousPost.postId,
        userId: _currentUserId!,
      );
      _didMutate = true;
    } catch (e) {
      // Never put a held copy back once the post is gone.
      if (!mounted || _postGone) return;

      setState(() {
        _isPostLiked = previousLiked;
        _post = previousPost;
      });

      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text('좋아요 처리에 실패했어요: $e')));
    }
  }

  Future<void> _deletePost() async {
    final post = _post;
    if (post == null || !_isMyPost) return;

    final confirmed = await confirmCommunityPostDeletion(context);
    if (!confirmed || !mounted || _postGone) return;

    // The post listener will report this very deletion. The delete flow owns
    // the exit, so the listener only clears the screen.
    _deletingOwnPost = true;
    try {
      await _repository.softDeletePost(postId: post.postId);
      if (!mounted) return;
      Navigator.of(context).pop(true);
    } catch (_) {
      _deletingOwnPost = false;
      if (!mounted || _postGone) return;
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('게시글을 삭제하지 못했어요. 잠시 후 다시 시도해주세요.')),
      );
    }
  }

  Future<void> _reportPost() async {
    final post = _post;
    final userId = _currentUserId;
    if (post == null || userId == null || userId.isEmpty) return;
    final reported = await showCommunityReportFlow(
      context: context,
      targetLabel: '글',
      submit: (reason) => _repository.reportContent(
        contentType: 'bamboo_post',
        postId: post.postId,
        reason: reason,
      ),
    );
    // A post that went away meanwhile already took this screen out.
    if (reported && mounted && !_postGone) Navigator.of(context).pop(true);
  }

  Future<void> _reportComment(CommunityCommentModel comment) async {
    final userId = _currentUserId;
    if (userId == null || userId.isEmpty) return;
    final reported = await showCommunityReportFlow(
      context: context,
      targetLabel: '댓글',
      submit: (reason) => _repository.reportContent(
        contentType: 'bamboo_comment',
        postId: widget.postId,
        commentId: comment.commentId,
        reason: reason,
      ),
    );
    if (reported && mounted) {
      _didMutate = true;
      await _refreshDetail();
    }
  }

  Future<void> _submitComment() async {
    final text = _commentController.text.trim();
    if (text.isEmpty || _isSubmittingComment) return;
    if (_postGone || _post == null) return;
    if (_currentUserId == null || _currentUserId!.isEmpty) return;

    setState(() {
      _isSubmittingComment = true;
    });

    try {
      await _repository.addComment(
        postId: widget.postId,
        content: text,
        parentCommentId: _replyTargetCommentId,
      );
      _didMutate = true;

      _commentController.clear();

      if (!mounted) return;
      setState(() {
        _replyTargetCommentId = null;
        _replyTargetPreview = null;
      });

      await _refreshDetail();

      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!_scrollController.hasClients) return;
        _scrollController.animateTo(
          _scrollController.position.maxScrollExtent,
          duration: const Duration(milliseconds: 250),
          curve: Curves.easeOut,
        );
      });
    } on CommunityPostUnavailableException {
      _handlePostGone();
    } catch (e) {
      if (!mounted || _postGone) return;
      if (e is FirebaseFunctionsException && e.code == 'not-found') {
        // Nothing can be written under a post that is gone. A fresh read
        // decides whether that is what happened.
        try {
          await _refreshDetail();
        } catch (_) {
          // The read failed for another reason; the message below stands.
        }
        if (!mounted || _postGone) return;
      }
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text('댓글 등록에 실패했어요: $e')));
    } finally {
      if (mounted && !_postGone) {
        setState(() {
          _isSubmittingComment = false;
        });
      }
    }
  }

  Future<void> _toggleCommentLike(String commentId) async {
    if (_currentUserId == null || _currentUserId!.isEmpty) return;
    if (_postGone) return;

    final previousLikedMap = Map<String, bool>.from(_likedComments);
    final previousComments = List<CommunityCommentModel>.from(_comments);

    final isCurrentlyLiked = _likedComments[commentId] ?? false;
    final willLike = !isCurrentlyLiked;

    final targetIndex = _comments.indexWhere((c) => c.commentId == commentId);
    if (targetIndex == -1) return;

    final targetComment = _comments[targetIndex];
    final nextLikeCount = willLike
        ? targetComment.likeCount + 1
        : (targetComment.likeCount > 0 ? targetComment.likeCount - 1 : 0);

    final nextComments = List<CommunityCommentModel>.from(_comments);
    nextComments[targetIndex] = targetComment.copyWith(
      likeCount: nextLikeCount,
      updatedAt: DateTime.now(),
    );

    setState(() {
      _likedComments[commentId] = willLike;
      _comments = nextComments;
    });

    try {
      await _repository.toggleCommentLike(
        postId: widget.postId,
        commentId: commentId,
        userId: _currentUserId!,
      );
    } catch (e) {
      // Never put the held comments back once the post is gone.
      if (!mounted || _postGone) return;

      setState(() {
        _likedComments = previousLikedMap;
        _comments = previousComments;
      });

      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text('댓글 좋아요 처리에 실패했어요: $e')));
    }
  }

  void _startReply(CommunityCommentModel comment) {
    HapticFeedback.selectionClick();
    setState(() {
      _replyTargetCommentId = comment.commentId;
      _replyTargetPreview = comment.content;
    });
  }

  void _cancelReply() {
    setState(() {
      _replyTargetCommentId = null;
      _replyTargetPreview = null;
    });
  }

  List<CommunityCommentModel> _rootComments(List<CommunityCommentModel> all) {
    return all.where((c) => c.parentCommentId == null).toList();
  }

  List<CommunityCommentModel> _childComments(
    List<CommunityCommentModel> all,
    String parentId,
  ) {
    return all.where((c) => c.parentCommentId == parentId).toList();
  }

  String _timeAgo(DateTime? dateTime) {
    if (dateTime == null) return '';
    final diff = DateTime.now().difference(dateTime);
    if (diff.inMinutes < 1) return '방금 전';
    if (diff.inMinutes < 60) return '${diff.inMinutes}분 전';
    if (diff.inHours < 24) return '${diff.inHours}시간 전';
    if (diff.inDays < 7) return '${diff.inDays}일 전';
    return '${dateTime.month}/${dateTime.day}';
  }

  Color _getCategoryColor(String category) {
    switch (category) {
      case '설렘':
        return const Color(0xFFFCE7F3);
      case '고민':
        return const Color(0xFFF3F4F6);
      case '일상':
        return const Color(0xFFF3E8FF);
      case '질문':
        return const Color(0xFFFEF3C7);
      case '인기':
        return const Color(0xFFFFEDD5);
      default:
        return const Color(0xFFF3F4F6);
    }
  }

  Color _getCategoryTextColor(String category) {
    switch (category) {
      case '설렘':
        return const Color(0xFFEC4899);
      case '고민':
        return const Color(0xFF4B5563);
      case '일상':
        return const Color(0xFF9333EA);
      case '질문':
        return const Color(0xFFD97706);
      case '인기':
        return const Color(0xFFEA580C);
      default:
        return const Color(0xFF4B5563);
    }
  }

  @override
  Widget build(BuildContext context) {
    final bottomInset = MediaQuery.of(context).viewInsets.bottom;
    final bottomSafe = MediaQuery.of(context).padding.bottom;
    final dark = Theme.of(context).brightness == Brightness.dark;

    return PopScope<bool>(
      canPop: false,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop) Navigator.of(context).pop(_didMutate);
      },
      child: Scaffold(
        backgroundColor: dark ? AppColorsDark.background : Colors.white,
        body: Stack(
          children: [
            const _BackgroundDecoration(),
            SafeArea(
              bottom: false,
              child: Column(
                children: [
                  _Header(onBack: () => Navigator.of(context).pop(_didMutate)),
                  Expanded(
                    child: _isLoading
                        ? const Center(child: CupertinoActivityIndicator())
                        : _post == null
                        ? Center(
                            child: Text(
                              _postGone
                                  ? PostDetailScreen.unavailableMessage
                                  : '게시글을 찾을 수 없어요',
                              key: const ValueKey('post-detail-empty-state'),
                              style: const TextStyle(
                                fontFamily: 'NanumSquareRound',
                                fontSize: 16,
                                fontWeight: FontWeight.w700,
                                color: _AppColors.textMain,
                              ),
                            ),
                          )
                        : RefreshIndicator.adaptive(
                            onRefresh: _refreshDetail,
                            child: ListView(
                              controller: _scrollController,
                              physics: const BouncingScrollPhysics(
                                parent: AlwaysScrollableScrollPhysics(),
                              ),
                              padding: EdgeInsets.fromLTRB(
                                16,
                                12,
                                16,
                                bottomInset + bottomSafe + 120,
                              ),
                              children: [
                                _DetailPostCard(
                                  post: _post!,
                                  isOwner: _isMyPost,
                                  onDelete: _deletePost,
                                  onReport: _reportPost,
                                  categoryColor: _getCategoryColor(
                                    _post!.category,
                                  ),
                                  categoryTextColor: _getCategoryTextColor(
                                    _post!.category,
                                  ),
                                  isLiked: _isPostLiked,
                                  onLikeTap: _togglePostLike,
                                  timeAgo: _timeAgo(_post!.createdAt),
                                ),
                                const SizedBox(height: 18),
                                _CommentHeader(count: _comments.length),
                                const SizedBox(height: 12),
                                if (_comments.isEmpty)
                                  const _EmptyCommentState()
                                else
                                  ..._buildCommentWidgets(),
                              ],
                            ),
                          ),
                  ),
                ],
              ),
            ),

            Positioned(
              left: 0,
              right: 0,
              bottom: 0,
              child: _CommentInputBar(
                controller: _commentController,
                isSubmitting: _isSubmittingComment,
                replyPreview: _replyTargetPreview,
                onCancelReply: _cancelReply,
                onSubmit: _submitComment,
              ),
            ),
          ],
        ),
      ),
    );
  }

  List<Widget> _buildCommentWidgets() {
    final roots = _rootComments(_comments);
    final widgets = <Widget>[];

    for (final root in roots) {
      widgets.add(
        _CommentCard(
          comment: root,
          timeAgo: _timeAgo(root.createdAt),
          onReplyTap: () => _startReply(root),
          onLikeTap: () => _toggleCommentLike(root.commentId),
          onReportTap: () => _reportComment(root),
          isOwner: _myCommentIds.contains(root.commentId),
          isLiked: _likedComments[root.commentId] ?? false,
          indent: 0,
        ),
      );

      final children = _childComments(_comments, root.commentId);
      for (final child in children) {
        widgets.add(const SizedBox(height: 10));
        widgets.add(
          _CommentCard(
            comment: child,
            timeAgo: _timeAgo(child.createdAt),
            onReplyTap: () => _startReply(root),
            onLikeTap: () => _toggleCommentLike(child.commentId),
            onReportTap: () => _reportComment(child),
            isOwner: _myCommentIds.contains(child.commentId),
            isLiked: _likedComments[child.commentId] ?? false,
            indent: 20,
            isReply: true,
          ),
        );
      }

      widgets.add(const SizedBox(height: 14));
    }

    return widgets;
  }
}

// =============================================================================
// 배경
// =============================================================================
class _BackgroundDecoration extends StatelessWidget {
  const _BackgroundDecoration();

  @override
  Widget build(BuildContext context) {
    final dark = Theme.of(context).brightness == Brightness.dark;
    return Stack(
      children: [
        Container(
          decoration: BoxDecoration(
            gradient: LinearGradient(
              begin: Alignment.topLeft,
              end: Alignment.bottomRight,
              colors: [
                dark ? const Color(0xFF281923) : _AppColors.softPink,
                dark ? AppColorsDark.background : Colors.white,
                dark ? const Color(0xFF241C30) : _AppColors.softLavender,
              ],
            ),
          ),
        ),
        Positioned(
          top: 80,
          left: 40,
          child: _PetalIcon(
            size: 32,
            color: _AppColors.primary.withValues(alpha: 0.18),
            rotation: 45,
          ),
        ),
        Positioned(
          top: 170,
          right: 36,
          child: _PetalIcon(
            size: 44,
            color: _AppColors.primary.withValues(alpha: 0.10),
            rotation: -18,
          ),
        ),
      ],
    );
  }
}

class _PetalIcon extends StatelessWidget {
  final double size;
  final Color color;
  final double rotation;

  const _PetalIcon({
    required this.size,
    required this.color,
    required this.rotation,
  });

  @override
  Widget build(BuildContext context) {
    return Transform.rotate(
      angle: rotation * math.pi / 180,
      child: Icon(CupertinoIcons.drop_fill, size: size, color: color),
    );
  }
}

// =============================================================================
// 헤더
// =============================================================================
class _Header extends StatelessWidget {
  final VoidCallback onBack;

  const _Header({required this.onBack});

  @override
  Widget build(BuildContext context) {
    final dark = Theme.of(context).brightness == Brightness.dark;
    final surface = dark ? AppColorsDark.surface : Colors.white;
    final text = dark ? AppColorsDark.textPrimary : _AppColors.textMain;
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 8),
      child: Row(
        children: [
          CupertinoButton(
            padding: EdgeInsets.zero,
            minimumSize: const Size(40, 40),
            onPressed: () {
              HapticFeedback.lightImpact();
              onBack();
            },
            child: Container(
              width: 40,
              height: 40,
              decoration: BoxDecoration(
                color: surface.withValues(alpha: 0.88),
                shape: BoxShape.circle,
              ),
              child: Icon(CupertinoIcons.back, color: text, size: 20),
            ),
          ),
          Expanded(
            child: Text(
              '대나무숲',
              textAlign: TextAlign.center,
              style: TextStyle(
                fontFamily: 'NanumSquareRound',
                fontSize: 18,
                fontWeight: FontWeight.w800,
                color: text,
              ),
            ),
          ),
          const SizedBox(width: 40),
        ],
      ),
    );
  }
}

// =============================================================================
// 게시글 카드
// =============================================================================
class _DetailPostCard extends StatelessWidget {
  final PostModel post;
  final bool isOwner;
  final Future<void> Function() onDelete;
  final Future<void> Function() onReport;
  final Color categoryColor;
  final Color categoryTextColor;
  final bool isLiked;
  final VoidCallback onLikeTap;
  final String timeAgo;

  const _DetailPostCard({
    required this.post,
    required this.isOwner,
    required this.onDelete,
    required this.onReport,
    required this.categoryColor,
    required this.categoryTextColor,
    required this.isLiked,
    required this.onLikeTap,
    required this.timeAgo,
  });

  @override
  Widget build(BuildContext context) {
    final dark = Theme.of(context).brightness == Brightness.dark;
    return Container(
      padding: const EdgeInsets.all(20),
      decoration: BoxDecoration(
        color: dark
            ? AppColorsDark.surface.withValues(alpha: 0.94)
            : _AppColors.cardBg,
        borderRadius: BorderRadius.circular(24),
        border: Border.all(
          color: dark ? AppColorsDark.border : Colors.white,
          width: 1.5,
        ),
        boxShadow: [
          BoxShadow(
            color: _AppColors.primary.withValues(alpha: 0.05),
            blurRadius: 20,
            offset: const Offset(0, 4),
          ),
        ],
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                padding: const EdgeInsets.symmetric(
                  horizontal: 10,
                  vertical: 4,
                ),
                decoration: BoxDecoration(
                  color: categoryColor,
                  borderRadius: BorderRadius.circular(12),
                ),
                child: Text(
                  post.category,
                  style: TextStyle(
                    fontFamily: 'NanumSquareRound',
                    fontSize: 12,
                    fontWeight: FontWeight.bold,
                    color: categoryTextColor,
                  ),
                ),
              ),
              const SizedBox(width: 8),
              Text(
                timeAgo,
                style: const TextStyle(
                  fontSize: 12,
                  fontWeight: FontWeight.w500,
                  color: _AppColors.textSub,
                ),
              ),
              const Spacer(),
              const Text(
                '익명',
                style: TextStyle(
                  fontFamily: 'NanumSquareRound',
                  fontSize: 13,
                  fontWeight: FontWeight.w700,
                  color: _AppColors.textMain,
                ),
              ),
              const SizedBox(width: 4),
              CupertinoButton(
                key: ValueKey('community-post-detail-more-${post.postId}'),
                padding: EdgeInsets.zero,
                minimumSize: const Size(40, 40),
                onPressed: isOwner ? onDelete : onReport,
                child: const Icon(
                  CupertinoIcons.ellipsis,
                  color: _AppColors.textSub,
                  size: 20,
                ),
              ),
            ],
          ),
          const SizedBox(height: 16),
          Text(
            post.content,
            style: const TextStyle(
              fontSize: 16,
              height: 1.65,
              fontWeight: FontWeight.w500,
              color: _AppColors.textMain,
              letterSpacing: -0.2,
            ),
          ),
          if (post.tags.isNotEmpty) ...[
            const SizedBox(height: 14),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: post.tags.map((tag) {
                return Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 10,
                    vertical: 5,
                  ),
                  decoration: BoxDecoration(
                    color: _AppColors.primary.withValues(alpha: 0.08),
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: Text(
                    tag,
                    style: const TextStyle(
                      fontFamily: 'NanumSquareRound',
                      fontSize: 12,
                      fontWeight: FontWeight.w700,
                      color: _AppColors.primary,
                    ),
                  ),
                );
              }).toList(),
            ),
          ],
          const SizedBox(height: 16),
          Divider(color: Colors.grey[100], height: 1),
          const SizedBox(height: 12),
          Row(
            children: [
              GestureDetector(
                onTap: onLikeTap,
                child: Row(
                  children: [
                    Icon(
                      isLiked ? Icons.favorite : Icons.favorite_border_rounded,
                      size: 20,
                      color: isLiked ? _AppColors.primary : Colors.grey[400],
                    ),
                    const SizedBox(width: 4),
                    Text(
                      '${post.likeCount}',
                      style: TextStyle(
                        fontSize: 14,
                        fontWeight: FontWeight.w600,
                        color: isLiked ? _AppColors.primary : Colors.grey[500],
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 20),
              Row(
                children: [
                  Icon(
                    Icons.chat_bubble_outline_rounded,
                    size: 19,
                    color: Colors.grey[400],
                  ),
                  const SizedBox(width: 4),
                  Text(
                    '${post.commentCount}',
                    style: TextStyle(
                      fontSize: 14,
                      fontWeight: FontWeight.w600,
                      color: Colors.grey[500],
                    ),
                  ),
                ],
              ),
            ],
          ),
        ],
      ),
    );
  }
}

// =============================================================================
// 댓글 헤더
// =============================================================================
class _CommentHeader extends StatelessWidget {
  final int count;

  const _CommentHeader({required this.count});

  @override
  Widget build(BuildContext context) {
    return Row(
      children: [
        const Text(
          '댓글',
          style: TextStyle(
            fontFamily: 'NanumSquareRound',
            fontSize: 17,
            fontWeight: FontWeight.w800,
            color: _AppColors.textMain,
          ),
        ),
        const SizedBox(width: 6),
        Text(
          '$count',
          style: const TextStyle(
            fontFamily: 'NanumSquareRound',
            fontSize: 15,
            fontWeight: FontWeight.w700,
            color: _AppColors.primary,
          ),
        ),
      ],
    );
  }
}

// =============================================================================
// 댓글 카드
// =============================================================================
class _CommentCard extends StatelessWidget {
  final CommunityCommentModel comment;
  final String timeAgo;
  final VoidCallback onReplyTap;
  final VoidCallback onLikeTap;
  final VoidCallback onReportTap;
  final bool isOwner;
  final double indent;
  final bool isReply;
  final bool isLiked;

  const _CommentCard({
    required this.comment,
    required this.timeAgo,
    required this.onReplyTap,
    required this.onLikeTap,
    required this.onReportTap,
    required this.isOwner,
    this.indent = 0,
    this.isReply = false,
    required this.isLiked,
  });

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: EdgeInsets.only(left: indent),
      child: Container(
        padding: const EdgeInsets.all(16),
        decoration: BoxDecoration(
          color: Colors.white.withValues(alpha: 0.86),
          borderRadius: BorderRadius.circular(20),
          border: Border.all(color: Colors.white),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                if (isReply)
                  const Padding(
                    padding: EdgeInsets.only(right: 6),
                    child: Icon(
                      CupertinoIcons.arrow_turn_down_right,
                      size: 14,
                      color: _AppColors.primary,
                    ),
                  ),
                const Text(
                  '익명',
                  style: TextStyle(
                    fontFamily: 'NanumSquareRound',
                    fontSize: 13,
                    fontWeight: FontWeight.w800,
                    color: _AppColors.textMain,
                  ),
                ),
                const SizedBox(width: 8),
                Text(
                  timeAgo,
                  style: const TextStyle(
                    fontFamily: 'NanumSquareRound',
                    fontSize: 12,
                    fontWeight: FontWeight.w500,
                    color: _AppColors.textSub,
                  ),
                ),
                if (!isOwner) ...[
                  const Spacer(),
                  CupertinoButton(
                    padding: EdgeInsets.zero,
                    minimumSize: const Size(32, 32),
                    onPressed: onReportTap,
                    child: const Icon(CupertinoIcons.ellipsis, size: 18),
                  ),
                ],
              ],
            ),
            const SizedBox(height: 10),
            Text(
              comment.content,
              style: const TextStyle(
                fontFamily: 'NanumSquareRound',
                fontSize: 14,
                height: 1.55,
                color: _AppColors.textMain,
                fontWeight: FontWeight.w500,
              ),
            ),
            const SizedBox(height: 12),
            Row(
              children: [
                GestureDetector(
                  onTap: onReplyTap,
                  child: Text(
                    '답글',
                    style: TextStyle(
                      fontFamily: 'NanumSquareRound',
                      fontSize: 12,
                      fontWeight: FontWeight.w700,
                      color: Colors.grey[600],
                    ),
                  ),
                ),
                const SizedBox(width: 16),
                GestureDetector(
                  onTap: onLikeTap,
                  child: Row(
                    children: [
                      Icon(
                        isLiked
                            ? Icons.favorite
                            : Icons.favorite_border_rounded,
                        size: 16,
                        color: isLiked ? _AppColors.primary : Colors.grey[500],
                      ),
                      const SizedBox(width: 4),
                      Text(
                        '${comment.likeCount}',
                        style: TextStyle(
                          fontFamily: 'NanumSquareRound',
                          fontSize: 12,
                          fontWeight: FontWeight.w700,
                          color: isLiked
                              ? _AppColors.primary
                              : Colors.grey[600],
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

// =============================================================================
// 댓글 비어있음
// =============================================================================
class _EmptyCommentState extends StatelessWidget {
  const _EmptyCommentState();

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(vertical: 28),
      alignment: Alignment.center,
      child: const Text(
        '첫 댓글을 남겨보세요.',
        style: TextStyle(
          fontFamily: 'NanumSquareRound',
          fontSize: 14,
          fontWeight: FontWeight.w600,
          color: _AppColors.textSub,
        ),
      ),
    );
  }
}

// =============================================================================
// 입력창
// =============================================================================
class _CommentInputBar extends StatelessWidget {
  final TextEditingController controller;
  final bool isSubmitting;
  final String? replyPreview;
  final VoidCallback onCancelReply;
  final VoidCallback onSubmit;

  const _CommentInputBar({
    required this.controller,
    required this.isSubmitting,
    required this.replyPreview,
    required this.onCancelReply,
    required this.onSubmit,
  });

  @override
  Widget build(BuildContext context) {
    final bottomInset = MediaQuery.of(context).viewInsets.bottom;
    final bottomSafe = MediaQuery.of(context).padding.bottom;
    final dark = Theme.of(context).brightness == Brightness.dark;
    final surface = dark ? AppColorsDark.surface : Colors.white;

    return Container(
      padding: EdgeInsets.fromLTRB(
        12,
        10,
        12,
        bottomInset > 0 ? bottomInset + 10 : bottomSafe + 10,
      ),
      decoration: BoxDecoration(
        color: surface.withValues(alpha: 0.92),
        border: Border(
          top: BorderSide(
            color: (dark ? AppColorsDark.border : Colors.white).withValues(
              alpha: 0.8,
            ),
          ),
        ),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (replyPreview != null)
            Container(
              margin: const EdgeInsets.only(bottom: 8),
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
              decoration: BoxDecoration(
                color: _AppColors.primary.withValues(alpha: 0.08),
                borderRadius: BorderRadius.circular(14),
              ),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      '답글 작성 중: $replyPreview',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontFamily: 'NanumSquareRound',
                        fontSize: 12,
                        fontWeight: FontWeight.w700,
                        color: _AppColors.primary,
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  GestureDetector(
                    onTap: onCancelReply,
                    child: const Icon(
                      CupertinoIcons.xmark_circle_fill,
                      size: 18,
                      color: _AppColors.primary,
                    ),
                  ),
                ],
              ),
            ),
          Row(
            children: [
              Expanded(
                child: Container(
                  decoration: BoxDecoration(
                    color: surface,
                    borderRadius: BorderRadius.circular(22),
                    border: Border.all(
                      color: _AppColors.primary.withValues(alpha: 0.15),
                    ),
                  ),
                  child: CupertinoTextField(
                    controller: controller,
                    minLines: 1,
                    maxLines: 4,
                    padding: const EdgeInsets.symmetric(
                      horizontal: 14,
                      vertical: 12,
                    ),
                    placeholder: '댓글을 남겨보세요',
                    placeholderStyle: const TextStyle(
                      fontFamily: 'NanumSquareRound',
                      fontSize: 14,
                      color: _AppColors.textSub,
                    ),
                    style: const TextStyle(
                      fontFamily: 'NanumSquareRound',
                      fontSize: 14,
                      color: _AppColors.textMain,
                    ),
                    decoration: null,
                    onSubmitted: (_) => onSubmit(),
                  ),
                ),
              ),
              const SizedBox(width: 8),
              GestureDetector(
                onTap: isSubmitting ? null : onSubmit,
                child: Container(
                  width: 44,
                  height: 44,
                  decoration: BoxDecoration(
                    color: _AppColors.primary,
                    shape: BoxShape.circle,
                    boxShadow: [
                      BoxShadow(
                        color: _AppColors.primary.withValues(alpha: 0.25),
                        blurRadius: 10,
                        offset: const Offset(0, 4),
                      ),
                    ],
                  ),
                  child: Center(
                    child: isSubmitting
                        ? const SizedBox(
                            width: 18,
                            height: 18,
                            child: CircularProgressIndicator(
                              strokeWidth: 2,
                              color: Colors.white,
                            ),
                          )
                        : const Icon(
                            CupertinoIcons.arrow_up,
                            color: Colors.white,
                            size: 20,
                          ),
                  ),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}
