import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/foundation.dart';
import 'package:uuid/uuid.dart';

import '../features/matching/services/recommendation_privacy_watch.dart';
import '../shared/utils/privacy_log_utils.dart';
import '../shared/utils/recommendation_eligibility.dart';
import 'block_edge_visibility.dart';
import 'firebase_runtime.dart';
import 'play_review_access_service.dart';

// =============================================================================
// 공통 AI 추천 프로필 모델
// =============================================================================
class AiRecommendedProfile {
  final String candidateUid;
  final String name;
  final int age;
  final String major;
  final String bio;
  final String university;
  final List<String> imageUrls;
  final List<String> tags;
  final int rank;
  final String primaryAlgo;
  final num? sourceScores; // SVD, KNN 등에서 넘어온 스코어
  final String dateKey;
  final num? finalScore;
  final Map<String, dynamic>? flags;
  final String exposureId;

  const AiRecommendedProfile({
    required this.candidateUid,
    required this.name,
    required this.age,
    required this.major,
    this.bio = '',
    this.university = '',
    required this.imageUrls,
    this.tags = const [],
    required this.rank,
    required this.primaryAlgo,
    this.sourceScores,
    required this.dateKey,
    this.finalScore,
    this.flags,
    required this.exposureId,
  });
}

enum RecommendationFeedStatus {
  ready,
  notGenerated,
  noEligibleCandidates,
  campusLifeZoneRequired,
  signedOut,
}

class RecommendationFeedResult {
  const RecommendationFeedResult({
    required this.status,
    this.profiles = const <AiRecommendedProfile>[],
    this.dateKey,
    this.source,
    this.privacyFingerprint,
    this.servedCandidateUids,
  });

  final RecommendationFeedStatus status;
  final List<AiRecommendedProfile> profiles;
  final String? dateKey;
  final String? source;

  /// `items[].uid` of the served source document this feed was built from
  /// (see [servedCandidateUidsOf]). Only compared with the live document.
  /// Null when the feed was not built from such a document (nothing to
  /// follow).
  final List<String>? servedCandidateUids;

  /// The viewer-side inputs this feed was filtered with (see
  /// [RecommendationPrivacyFingerprint]). Null when the load ended before it
  /// read them.
  final String? privacyFingerprint;
}

// =============================================================================
// 실제 AI 추천 피드 패치 및 프로필 병합 서비스
// =============================================================================
class AiRecommendationService {
  final FirebaseFirestore _firestore = FirebaseFirestore.instance;
  final FirebaseFunctions _functions = FirebaseFunctions.instanceFor(
    region: firebaseFunctionsRegion,
  );

  /// blocks/{uid}/targets/* 에서 내가 직접 차단한 UID 세트를 가져온다.
  ///
  /// G11 / AUD-05: only the edges this user chose are readable (Rules refuse
  /// every other list). A contact match, the reverse edge of a report and a
  /// block carried over to a re-registered account are server-only; the
  /// server excludes those pairs itself: in the daily batch and, for
  /// documents that already exist, at the moment the edge is written.
  Future<Set<String>> _fetchBlockedUids(String uid) async {
    // Safety/privacy filters must never fall back to an empty set. Requiring a
    // server response also prevents an offline stale cache from reopening a
    // recommendation that was excluded on another device.
    final snap = await _firestore
        .collection('blocks')
        .doc(uid)
        .collection('targets')
        .where(ownerVisibleBlockField, isEqualTo: true)
        .get(const GetOptions(source: Source.server));
    return snap.docs.map((d) => d.id).toSet();
  }

  /// Same-department avoidance, materialised by the server for this viewer.
  /// Separate from safety blocks because a recommendation-only exclusion must
  /// not disable chat, push, or other meeting flows. A read failure is
  /// allowed to propagate so the feed fails closed.
  ///
  /// MATCH-C1: the Kakao-friend exclusion (`recommendationExclusions`) is NOT
  /// read here or anywhere in the client — Rules refuse every client read of
  /// it. The server removes those pairs from the feed documents themselves.
  Future<Set<String>> _fetchDepartmentExcludedUids(String uid) async {
    final snapshot = await _firestore
        .collection('departmentRecommendationExclusions')
        .doc(uid)
        .collection('targets')
        .get(const GetOptions(source: Source.server));
    return _activeExclusionIds(snapshot);
  }

  static Set<String> _activeExclusionIds(
    QuerySnapshot<Map<String, dynamic>> snapshot,
  ) {
    final excluded = <String>{};
    for (final doc in snapshot.docs) {
      final enabledBy = doc.data()['enabledBy'];
      final active = doc.data()['active'] == true;
      if (active ||
          (enabledBy is Map &&
              enabledBy.values.any((value) => value == true))) {
        excluded.add(doc.id);
      }
    }
    return excluded;
  }

  /// The fields of the viewer's own `users/{uid}` document that decide which
  /// cards the feed may show: exactly what [_hydrateProfiles] and
  /// [fetchMysteryFeedResult] read from it, plus the whole `privacySettings`
  /// map so that any privacy toggle counts.
  ///
  /// Everything else in that document (heart balance, last active time, push
  /// token, ...) changes often and never changes the feed.
  static String viewerRecommendationInputs(
    Map<String, dynamic>? viewerProfile,
  ) {
    final zones = RecommendationEligibility.campusLifeZonesOf(
      viewerProfile,
    ).toList()..sort();
    return RecommendationPrivacyFingerprint.canonical({
      'campusLifeZones': zones,
      'department': _departmentOf(viewerProfile),
      'avoidSameDepartment': _avoidSameDepartmentEnabled(viewerProfile),
      // MATCH-C1: the avoidance switch is written by the server
      // (`setKakaoFriendAvoidanceEnabled`); when it flips, the feed is read
      // again. It is a preference of the viewer, not a friend.
      'kakaoFriendAvoidanceEnabled':
          viewerProfile?['kakaoFriendAvoidanceEnabled'] == true,
      'privacySettings': viewerProfile?['privacySettings'],
    });
  }

  /// Keeps already-rendered cards from surviving an ON/OFF change made in a
  /// different tab or on the other member's device.
  ///
  /// Emits the current [RecommendationPrivacyFingerprint] once the two
  /// sources have loaded, and again only when it changes. A snapshot of the
  /// viewer document that touches no recommendation input emits nothing.
  Stream<String> watchRecommendationPrivacyChanges(String uid) {
    return watchRecommendationPrivacyFingerprints(
      viewerInputs: _firestore
          .collection('users')
          .doc(uid)
          .snapshots()
          .map((snapshot) => viewerRecommendationInputs(snapshot.data())),
      departmentExclusions: _firestore
          .collection('departmentRecommendationExclusions')
          .doc(uid)
          .collection('targets')
          .snapshots()
          .map(_activeExclusionIds),
    );
  }

  /// MATCH-C1: follows the served source document the feed was built from.
  /// Emits its candidate uids ([servedCandidateUidsOf]) on every snapshot;
  /// the screen re-reads the feed from the server when they are no longer
  /// the ones it rendered (a pair the server has just excluded disappears
  /// from this document).
  Stream<List<String>> watchServedCandidateUids({
    required String uid,
    required String dateKey,
    required String source,
  }) {
    return _firestore
        .collection('modelRecs')
        .doc(uid)
        .collection('daily')
        .doc(dateKey)
        .collection('sources')
        .doc(source)
        .snapshots()
        // Only what the server confirmed: a cached copy is never compared
        // with (or preferred to) the feed that was just read from the server.
        .where((snapshot) => !snapshot.metadata.isFromCache)
        .map((snapshot) => servedCandidateUidsOf(snapshot.data()));
  }

  /// Watches only the small set of cards currently rendered. An account that
  /// becomes hidden, suspended, or privacy-not-ready is removed without
  /// waiting for the tab to be recreated.
  Stream<void> watchCandidateRecommendationChanges(Iterable<String> uids) {
    final candidateUids = uids
        .map((uid) => uid.trim())
        .where((uid) => uid.isNotEmpty)
        .toSet();
    late final StreamController<void> controller;
    final subscriptions =
        <StreamSubscription<DocumentSnapshot<Map<String, dynamic>>>>[];

    controller = StreamController<void>(
      onListen: () {
        for (final uid in candidateUids) {
          var receivedInitialEligibleSnapshot = false;
          final subscription = _firestore
              .collection('publicProfiles')
              .doc(uid)
              .snapshots()
              .listen((snapshot) {
                final data = snapshot.data();
                final eligible =
                    data != null &&
                    data['status'] != 'withdrawn' &&
                    data['isWithdrawn'] != true &&
                    data['profileVisible'] != false &&
                    RecommendationEligibility.isCandidateDisplayable(data);
                if (!receivedInitialEligibleSnapshot) {
                  receivedInitialEligibleSnapshot = eligible;
                  if (eligible) return;
                }
                controller.add(null);
              }, onError: controller.addError);
          subscriptions.add(subscription);
        }
      },
      onCancel: () async {
        for (final subscription in subscriptions) {
          await subscription.cancel();
        }
      },
    );
    return controller.stream;
  }

  /// KST 기준 YYYYMMDD 날짜 키 생성
  String _generateKstDateKey(DateTime dateTime) {
    // Dart의 DateTime은 시스템 로케일을 따르거나 UTC입니다.
    // KST(UTC+9)로 안전하게 변환
    final kst = dateTime.toUtc().add(const Duration(hours: 9));
    final y = kst.year.toString();
    final m = kst.month.toString().padLeft(2, '0');
    final d = kst.day.toString().padLeft(2, '0');
    return '$y$m$d';
  }

  /// 실제 Firestore 경로에서 추천 배열을 가져옵니다.
  /// 없으면 어제 날짜로 폴백.
  Future<Map<String, dynamic>?> _fetchRawRecs(String uid, String algo) async {
    final today = DateTime.now();
    final todayKey = _generateKstDateKey(today);

    // 1순위: 오늘자 추천 피드
    DocumentSnapshot snap = await _firestore
        .collection('modelRecs')
        .doc(uid)
        .collection('daily')
        .doc(todayKey)
        .collection('sources')
        .doc(algo)
        .get(const GetOptions(source: Source.server));

    if (snap.exists && snap.data() != null) {
      final data = snap.data() as Map<String, dynamic>;
      if (data['status'] == 'ready') {
        return {'dateKey': todayKey, 'data': data};
      }
    }

    // 2순위: 어제자 추천 피드 fallback
    final yesterday = today.subtract(const Duration(days: 1));
    final yesterdayKey = _generateKstDateKey(yesterday);

    snap = await _firestore
        .collection('modelRecs')
        .doc(uid)
        .collection('daily')
        .doc(yesterdayKey)
        .collection('sources')
        .doc(algo)
        .get(const GetOptions(source: Source.server));

    if (snap.exists && snap.data() != null) {
      final data = snap.data() as Map<String, dynamic>;
      if (data['status'] == 'ready') {
        return {'dateKey': yesterdayKey, 'data': data};
      }
    }

    return null;
  }

  static String? _departmentOf(Map<String, dynamic>? profile) {
    if (profile == null) return null;
    final onboarding = profile['onboarding'];
    final values = <dynamic>[
      if (onboarding is Map) onboarding['department'],
      profile['department'],
    ];
    for (final value in values) {
      final text = value?.toString().trim();
      if (text != null && text.isNotEmpty) return text;
    }
    return null;
  }

  static bool _avoidSameDepartmentEnabled(Map<String, dynamic>? profile) {
    final privacySettings = profile?['privacySettings'];
    return privacySettings is Map &&
        privacySettings['avoidSameDepartment'] == true;
  }

  /// 후보자 UID 리스트를 순회하며 User 프로필(이미지, 기본 정보)을 Hydrate
  Future<List<AiRecommendedProfile>> _hydrateProfiles({
    required List<dynamic> rawItems,
    required String algo,
    required String dateKey,
    required int limit,
    required String viewerUid,
    Set<String> blockedUids = const {},
    Map<String, dynamic>? prefetchedViewerProfile,
  }) async {
    final List<AiRecommendedProfile> results = [];
    final uuid = const Uuid();

    // Final serving guard: the campus life zone is a hard eligibility and is
    // applied UNCONDITIONALLY. The server has no rollout switch any more
    // (same-zone only for every recommendation and match), so nothing a
    // recommendation document says about the policy it was built with, and
    // no config read, can turn this off: a stale or fallback document never
    // shows a candidate from another zone, and a missing value on either
    // side fails closed.
    //
    // Own users/{uid} is private but readable by the signed-in user. Reading it
    // here gives the viewer-side guard zero trigger latency when the toggle is
    // switched on; the server materialized pair collection protects the other
    // direction without exposing another user's privacySettings.
    final viewerProfile =
        prefetchedViewerProfile ??
        (await _firestore
                .collection('users')
                .doc(viewerUid)
                .get(const GetOptions(source: Source.server)))
            .data();
    final viewerZones = RecommendationEligibility.campusLifeZonesOf(
      viewerProfile,
    );
    final viewerDepartment = _departmentOf(viewerProfile);
    final viewerAvoidsSameDepartment = _avoidSameDepartmentEnabled(
      viewerProfile,
    );

    // 순위를 보장하기 위해 items 안의 rank나 순서를 기반으로 정렬 (Python 스크립트는 이미 rank 순 정렬)
    final sortedItems = List.from(rawItems);
    sortedItems.sort((a, b) {
      final rankA = (a['rank'] as num?)?.toInt() ?? 999;
      final rankB = (b['rank'] as num?)?.toInt() ?? 999;
      return rankA.compareTo(rankB);
    });

    for (final item in sortedItems) {
      if (results.length >= limit) break;

      if (item is! Map) continue;
      final candUid = item['uid']?.toString().trim();
      if (candUid == null || candUid.isEmpty) continue;

      // 차단된 사용자 제외
      if (blockedUids.contains(candUid)) continue;

      // 1. 추천 문서 자체에 이미지가 있는지 확인 (미래 확장성)
      List<String> images = [];
      if (item['imageUrls'] != null) {
        images = List<String>.from(item['imageUrls']);
      }

      // 2. Fallback: users/{uid} 문서에서 onboarding.photoUrls 조회
      // Candidate eligibility is privacy-sensitive, so never trust an offline
      // public-profile cache that may predate consent revocation or suspension.
      final publicSnapshot = await _firestore
          .collection('publicProfiles')
          .doc(candUid)
          .get(const GetOptions(source: Source.server));
      final userProfile = publicSnapshot.data();
      if (userProfile == null) continue; // 삭제/탈퇴된 유저 패스
      // Kakao friend privacy is pair-based and applied by the server to the
      // served document (MATCH-C1); the client holds no Kakao gate and no
      // whole-user pending flag on either side.
      final schemaVersion =
          (userProfile['schemaVersion'] as num?)?.toInt() ?? 1;
      final isDisplayable = schemaVersion >= 2
          ? RecommendationEligibility.isCandidateDisplayable(userProfile)
          : RecommendationEligibility.isAccountActive(userProfile) &&
                userProfile['isStudentVerified'] == true;
      if (!isDisplayable) {
        continue;
      }

      if (viewerAvoidsSameDepartment &&
          viewerDepartment != null &&
          _departmentOf(userProfile) == viewerDepartment) {
        continue;
      }

      // 생활권 교집합이 없으면 제외한다 (값이 없으면 fail-closed).
      if (!RecommendationEligibility.hasCompatibleCampusLifeZone(
        viewerZones,
        RecommendationEligibility.campusLifeZonesOf(userProfile),
      )) {
        continue;
      }

      final onboarding = userProfile['onboarding'];
      if (images.isEmpty && onboarding is Map) {
        final photos = onboarding['photoUrls'];
        if (photos is List && photos.isNotEmpty) {
          images = List<String>.from(photos);
        } else {
          // 사진이 한장도 없으면 렌더링에 문제가 생길 수 있으므로 최소 Fallback
          // images = ['https://placeholder.com/default']; // 기획에 따라 처리 가능. 여기선 빈 리스트 허용
        }
      }

      // 데이터 매핑
      final nickname =
          userProfile['nickname'] as String? ??
          (onboarding is Map ? onboarding['nickname'] as String? : null) ??
          '익명';

      // 나이 계산 (출생년도 기준 대략적 나이 또는 직접 입력값 반영)
      int age = 20;
      if (onboarding is Map && onboarding['birthYear'] != null) {
        final birthYear = int.tryParse(onboarding['birthYear'].toString());
        if (birthYear != null) {
          age = DateTime.now().year - birthYear;
        }
      }

      final major = (onboarding is Map)
          ? (onboarding['major'] as String? ?? '전공 미상')
          : '전공 미상';
      final bio = (onboarding is Map)
          ? (onboarding['bio'] as String? ?? '')
          : '';
      final university = (onboarding is Map)
          ? (onboarding['university'] as String? ?? '')
          : '';

      List<String> tags = [];
      if (onboarding is Map) {
        if (onboarding['keywords'] is List) {
          tags.addAll(List<String>.from(onboarding['keywords']));
        }
        if (onboarding['interests'] is List) {
          tags.addAll(List<String>.from(onboarding['interests']));
        }
      }

      results.add(
        AiRecommendedProfile(
          candidateUid: candUid,
          name: nickname,
          age: age,
          major: major,
          bio: bio,
          university: university,
          imageUrls: images,
          tags: tags,
          rank: (item['rank'] as num?)?.toInt() ?? 999,
          primaryAlgo: algo,
          sourceScores: item['score'] as num?,
          dateKey: dateKey,
          exposureId: uuid.v4(),
        ),
      );
    }

    return results;
  }

  /// modelRecs가 없을 때의 안전한 동작: 빈 피드.
  ///
  /// 과거 `/users` collection scan 폴백은 인증된 클라이언트의 전체 roster 조회를
  /// 유도했고, 차단·탈퇴 정책을 우회할 위험도 있어 제거했다.
  Future<List<AiRecommendedProfile>> _emptyFeedBecauseNoModelRecs(
    String reason,
  ) async {
    debugPrint('[AI] refusing users-collection fallback ($reason)');
    return const <AiRecommendedProfile>[];
  }

  /// Mystery Card 피드. modelRecs 없으면 빈 목록 (users 스캔 폴백 없음).
  Future<List<AiRecommendedProfile>> fetchMysteryFeed({
    int limit = 3,
    String? userId,
  }) async {
    final result = await fetchMysteryFeedResult(limit: limit, userId: userId);
    return result.profiles;
  }

  /// Mystery Card 피드와 빈 결과의 원인을 함께 반환한다.
  ///
  /// 빈 List 하나만 반환하면 아직 배치가 생성되지 않은 상태, 정책 필터로
  /// 후보가 모두 제외된 상태, 로그인 세션이 없는 상태를 화면에서 구분할 수
  /// 없다. 결제 CTA 역시 이 상태를 근거로 안전하게 숨겨야 한다.
  Future<RecommendationFeedResult> fetchMysteryFeedResult({
    int limit = 3,
    String? userId,
  }) async {
    final uid = userId ?? await _resolveUid();
    if (uid == null || uid.isEmpty) {
      return const RecommendationFeedResult(
        status: RecommendationFeedStatus.signedOut,
      );
    }

    try {
      // Firebase Auth uid가 Firestore users/{uid}의 canonical id다. 호출자가
      // 넘긴 캐시 id가 현재 인증 세션과 다르면 다른 사용자의 추천 문서를
      // 조회하지 않고 signedOut 상태로 닫는다.
      final firebaseUid = FirebaseAuth.instance.currentUser?.uid.trim();
      if (firebaseUid == null || firebaseUid.isEmpty || firebaseUid != uid) {
        return const RecommendationFeedResult(
          status: RecommendationFeedStatus.signedOut,
        );
      }

      if (uid == PlayReviewAccessService.reviewerUid) {
        final response = await _functions
            .httpsCallable('getPlayReviewFeed')
            .call(const <String, dynamic>{});
        final payload = response.data is Map
            ? Map<String, dynamic>.from(response.data as Map)
            : const <String, dynamic>{};
        final items = payload['items'] is List
            ? List<dynamic>.from(payload['items'] as List)
            : const <dynamic>[];
        final dateKey = payload['dateKey']?.toString() ?? '';
        if (payload['ok'] != true || dateKey.isEmpty || items.isEmpty) {
          return const RecommendationFeedResult(
            status: RecommendationFeedStatus.notGenerated,
          );
        }
        final profiles = await _hydrateProfiles(
          rawItems: items,
          algo: 'play_review',
          dateKey: dateKey,
          limit: limit,
          viewerUid: uid,
        );
        return RecommendationFeedResult(
          status: profiles.isEmpty
              ? RecommendationFeedStatus.noEligibleCandidates
              : RecommendationFeedStatus.ready,
          profiles: profiles,
          dateKey: dateKey,
          source: 'play_review',
        );
      }

      final viewerProfile =
          (await _firestore
                  .collection('users')
                  .doc(uid)
                  .get(const GetOptions(source: Source.server)))
              .data();
      final viewerZones = RecommendationEligibility.campusLifeZonesOf(
        viewerProfile,
      );
      // A viewer without a valid zone is not matchable (unconditional): the
      // repair prompt is the only thing shown, whatever a document says.
      if (viewerZones.isEmpty) {
        return const RecommendationFeedResult(
          status: RecommendationFeedStatus.campusLifeZoneRequired,
        );
      }

      final excludedUids = await _fetchDepartmentExcludedUids(uid);
      final blockedUids = <String>{
        ...await _fetchBlockedUids(uid),
        ...excludedUids,
      };
      final privacyFingerprint = RecommendationPrivacyFingerprint.combine(
        viewerRecommendationInputs(viewerProfile),
        excludedUids,
      );

      var result = await _fetchRawRecs(uid, 'rrf');
      var algoUsed = 'rrf';

      if (result == null) {
        result = await _fetchRawRecs(uid, 'clip');
        algoUsed = 'clip';
      }
      if (result == null) {
        result = await _fetchRawRecs(uid, 'svd');
        algoUsed = 'svd';
      }

      if (result != null) {
        final data = result['data'] as Map<String, dynamic>;
        final dateKey = result['dateKey'] as String;
        final items = data['items'] as List<dynamic>? ?? [];
        final profiles = await _hydrateProfiles(
          rawItems: items,
          algo: algoUsed,
          dateKey: dateKey,
          limit: limit,
          viewerUid: uid,
          blockedUids: blockedUids,
          prefetchedViewerProfile: viewerProfile,
        );
        return RecommendationFeedResult(
          status: profiles.isEmpty
              ? RecommendationFeedStatus.noEligibleCandidates
              : RecommendationFeedStatus.ready,
          profiles: profiles,
          dateKey: dateKey,
          source: algoUsed,
          privacyFingerprint: privacyFingerprint,
          servedCandidateUids: servedCandidateUidsOf(data),
        );
      }
      await _emptyFeedBecauseNoModelRecs('mystery_feed_no_modelRecs');
      return RecommendationFeedResult(
        status: RecommendationFeedStatus.notGenerated,
        privacyFingerprint: privacyFingerprint,
      );
    } catch (e) {
      debugPrint('fetchMysteryFeed Error: ${PrivacyLogUtils.errorSummary(e)}');
      rethrow;
    }
  }

  Future<String?> _resolveUid() async {
    final firebaseUid = FirebaseAuth.instance.currentUser?.uid;
    if (firebaseUid != null && firebaseUid.isNotEmpty) return firebaseUid;
    // The cached appUserId is not authentication proof and must never be used
    // to read owner-scoped recommendation documents without a Firebase session.
    return null;
  }
}
