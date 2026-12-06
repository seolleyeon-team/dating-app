// =============================================================================
// 3:3 블라인드 취향 미팅 — 데이터 레이어
// 경로: lib/features/blind_meeting/data/blind_meeting_repository.dart
//
// 읽기는 Firestore 구독, 쓰기와 상태 전환은 전부 Cloud Functions callable.
// 클라이언트는 미팅 상태·팀 배열·참석 상태를 직접 쓰지 않는다.
// =============================================================================

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';

import '../../../services/auth_service.dart';
import '../../../services/campus_life_zone_repair_service.dart';
import '../../../services/storage_service.dart';
import '../domain/blind_meeting_application.dart';
import '../domain/blind_meeting_dna.dart';
import '../domain/blind_meeting_dna_progress.dart';
import '../domain/blind_meeting_enums.dart';
import '../domain/blind_meeting_feedback.dart';
import '../domain/blind_meeting_followup.dart';
import '../domain/blind_meeting_public_profile.dart';
import '../domain/blind_meeting_party.dart';
import '../domain/blind_meeting_session.dart';
import 'blind_meeting_profile_snapshot.dart';

/// Firestore 컬렉션 이름 (서버 구현과 동일해야 한다).
class BlindMeetingCollections {
  BlindMeetingCollections._();

  static const String meetings = 'blindMeetings';
  static const String applications = 'blindMeetingApplications';
  static const String dna = 'blindMeetingDna';
  static const String dnaDrafts = 'blindMeetingDnaDrafts';
  static const String parties = 'blindMeetingParties';
  static const String partyInvites = 'blindMeetingPartyInvites';
  static const String participants = 'participants';
  static const String publicProfiles = 'publicProfiles';
  static const String followUpChoices = 'followUpChoices';
  static const String replacementOffers = 'blindMeetingReplacementOffers';
  static const String feedback = 'feedback';
}

/// 약속 장소 후보.
class BlindMeetingVenueCandidate {
  final String placeId;
  final String name;
  final String? category;
  final bool alcoholFreeFriendly;

  const BlindMeetingVenueCandidate({
    required this.placeId,
    required this.name,
    this.category,
    this.alcoholFreeFriendly = false,
  });
}

/// 참가 신청 제출 결과.
class BlindMeetingApplicationResult {
  final bool accepted;
  final BlindMeetingMatchingStage stage;
  final String? meetingId;
  final String? message;

  const BlindMeetingApplicationResult({
    required this.accepted,
    required this.stage,
    this.meetingId,
    this.message,
  });

  static BlindMeetingApplicationResult fromMap(Map<String, dynamic> data) {
    return BlindMeetingApplicationResult(
      accepted: data['accepted'] == true || data['ok'] == true,
      stage: enumFromName(
        BlindMeetingMatchingStage.values,
        data['stage'],
        fallback: BlindMeetingMatchingStage.searchingCandidates,
      ),
      meetingId: _nullableString(data['meetingId']),
      message: _nullableString(data['message']),
    );
  }
}

/// 신청 취소 결과 (서버 `cancelBlindMeetingApplication` 응답).
class BlindMeetingCancelResult {
  /// `cancelled` / `already_cancelled` / `not_active` / `not_found`
  final String outcome;

  /// 이번 취소로 돌려받은 하트. 0 이면 환불 없음(이미 환불됐거나 대상 아님).
  final int heartRefunded;
  final int? heartBalance;

  const BlindMeetingCancelResult({
    required this.outcome,
    this.heartRefunded = 0,
    this.heartBalance,
  });

  bool get cancelled => outcome == 'cancelled';

  static BlindMeetingCancelResult fromMap(Map<String, dynamic> data) {
    final refunded = data['heartRefunded'];
    final balance = data['heartBalance'];
    return BlindMeetingCancelResult(
      outcome: _nullableString(data['outcome']) ?? 'cancelled',
      heartRefunded: refunded is num ? refunded.toInt() : 0,
      heartBalance: balance is num ? balance.toInt() : null,
    );
  }
}

/// 후속 선택 제출을 서버가 예외가 아니라 값(`{ok: false, code}`)으로 거절했을 때.
///
/// 이 응답을 버리면 거절된 제출이 성공처럼 지나가고 화면의 선택만 사라진다.
class BlindMeetingFollowUpRejectedException implements Exception {
  const BlindMeetingFollowUpRejectedException(this.code);

  /// 서버 코드: `not_open` / `window_closed` / `already_submitted`.
  final String code;

  /// `ok: true` 가 아니면 거절이다 (응답 형태를 알 수 없을 때도 성공으로 보지 않는다).
  static BlindMeetingFollowUpRejectedException? fromResponse(
    Map<String, dynamic> response,
  ) {
    if (response['ok'] == true) return null;
    return BlindMeetingFollowUpRejectedException(
      response['code']?.toString() ?? '',
    );
  }

  String get message => switch (code) {
    'not_open' => '아직 후속 선택이 열리지 않았어요. 잠시 후 다시 시도해주세요.',
    'window_closed' => '후속 선택 기간이 끝났어요.',
    'already_submitted' => '이미 선택을 제출했어요.',
    _ => '선택을 제출하지 못했어요. 잠시 후 다시 시도해주세요.',
  };

  @override
  String toString() => message;
}

/// 신청 취소가 이미 매칭된 뒤에 도착했을 때 (서버 deterministic 코드).
///
/// 앱은 이 예외를 "취소 실패" 가 아니라 "매칭 결과로 복구" 로 처리한다.
class BlindMeetingAlreadyMatchedException implements Exception {
  static const String code = 'CANNOT_CANCEL_ALREADY_MATCHED';

  /// 서버가 함께 내려준 미팅 id (없을 수 있음).
  final String? meetingId;

  const BlindMeetingAlreadyMatchedException({this.meetingId});

  /// callable 오류가 이 코드를 담고 있으면 변환한다.
  static BlindMeetingAlreadyMatchedException? fromFunctionsException(
    FirebaseFunctionsException error,
  ) {
    final details = error.details;
    final detailCode = details is Map ? details['code']?.toString() : null;
    if (detailCode != code && !(error.message ?? '').contains(code)) {
      return null;
    }
    final meetingId = details is Map ? details['meetingId']?.toString() : null;
    return BlindMeetingAlreadyMatchedException(
      meetingId: meetingId == null || meetingId.isEmpty ? null : meetingId,
    );
  }

  @override
  String toString() => '이미 매칭된 미팅이 있어 신청을 취소할 수 없어요.';
}

/// DNA 작성 진입 결제 결과.
class BlindMeetingDnaStartResult {
  final bool charged;
  final int heartBalance;
  final int heartChargeCount;

  const BlindMeetingDnaStartResult({
    required this.charged,
    required this.heartBalance,
    required this.heartChargeCount,
  });

  static BlindMeetingDnaStartResult fromMap(Map<String, dynamic> data) {
    final balance = data['heartBalance'];
    final chargeCount = data['heartChargeCount'];
    return BlindMeetingDnaStartResult(
      charged: data['charged'] == true,
      heartBalance: balance is num ? balance.toInt() : 0,
      heartChargeCount: chargeCount is num ? chargeCount.toInt() : 0,
    );
  }
}

/// 블라인드 취향 미팅 저장소.
class BlindMeetingRepository {
  BlindMeetingRepository({
    FirebaseFirestore? firestore,
    FirebaseFunctions? functions,
    AuthService? authService,
    StorageService? storageService,
  }) : _firestore = firestore ?? FirebaseFirestore.instance,
       _functions = functions ?? FirebaseFunctions.instanceFor(region: _region),
       _authService = authService ?? AuthService(),
       _storageService = storageService ?? StorageService();

  static const String _region = 'asia-northeast3';

  final FirebaseFirestore _firestore;
  final FirebaseFunctions _functions;
  final AuthService _authService;
  final StorageService _storageService;

  // ---------------------------------------------------------------------------
  // 인증
  // ---------------------------------------------------------------------------

  /// 현재 설레연 계정 id. `getKakaoUserId`는 같은 저장 키를 읽는 legacy
  /// 별칭이지만, 블라인드 미팅은 카카오 연결 여부와 무관하므로 canonical
  /// 이름을 사용한다.
  Future<String?> currentUserId() => _storageService.getAppUserId();

  /// 생활권 hard filter 의 rollout activation 상태.
  ///
  /// 서버(Admin SDK)만 쓰는 `recommendationConfig/current` 문서를 따른다.
  /// 클라이언트는 값을 판단하지 않고 읽기만 하며, 문서·필드가 없거나 읽기에
  /// 실패하면 아직 적용 전(OFF)으로 본다. OFF 동안에는 생활권이 없어도
  /// 기존처럼 신청할 수 있어야 하므로 자격 차단에 쓰지 않는다.
  Future<bool> loadCampusLifeZoneEnforced() async =>
      (await loadCampusLifeZoneActivation()) ==
      CampusLifeZoneActivation.enforced;

  /// activation 상태 (off / enforced / unknown).
  ///
  /// 조회 실패를 OFF 와 구분한다. 다만 이 화면이 보여주는 것은 안내일 뿐이고
  /// 실제 매칭 자격은 서버가 다시 판정하므로, 호출부는 unknown 을 차단이
  /// 아니라 안내로 처리해도 안전하다.
  Future<CampusLifeZoneActivation> loadCampusLifeZoneActivation() async {
    try {
      final snap = await _firestore
          .collection(
            CampusLifeZoneRepairService.recommendationConfigCollection,
          )
          .doc(CampusLifeZoneRepairService.recommendationConfigDoc)
          .get()
          // 정책 조회가 화면 로딩을 붙잡지 않게 한다.
          .timeout(const Duration(seconds: 3));
      if (CampusLifeZoneRepairService.enforcedFromConfig(snap.data())) {
        CampusLifeZoneRepairService.latchEnforcedObserved();
        return CampusLifeZoneActivation.enforced;
      }
      return CampusLifeZoneActivation.off;
    } catch (_) {
      return CampusLifeZoneActivation.unknown;
    }
  }

  /// 비공개 DNA는 canonical Firebase Auth 세션(uid == appUserId)이 있어야
  /// 읽을 수 있다.
  ///
  /// 세션이 만료되어 있으면 Firestore가 원인을 알 수 없는 permission-denied를
  /// 던지므로, 여기서 먼저 재로그인이 필요하다는 것을 알린다.
  Future<String> _requireSession() async {
    final userId = await currentUserId();
    if (userId == null || userId.isEmpty) {
      throw StateError('로그인이 필요해요.');
    }
    final attached = await _authService.ensureCanonicalAppSession();
    if (!attached) {
      throw StateError('로그인이 만료됐어요. 다시 로그인해주세요.');
    }
    return userId;
  }

  /// 블라인드 미팅 callable은 서버에서 Firebase Auth uid만 검증하므로
  /// 카카오 액세스 토큰을 함께 보내지 않는다. (요청마다 카카오 API를
  /// 왕복하지 않고, 토큰 만료가 미팅 흐름에 영향을 주지도 않는다.)
  Future<Map<String, dynamic>> _callablePayload(
    Map<String, dynamic> extra,
  ) async {
    final userId = await _requireSession();
    return <String, dynamic>{...extra, 'userId': userId};
  }

  /// 서버는 action 하나로 라우팅하는 단일 callable(`blindMeetingAction`)을 쓴다.
  /// (region당 Cloud Run CPU 할당량 때문에 함수를 개별로 배포하지 않는다.)
  static const String _dispatcher = 'blindMeetingAction';

  Future<Map<String, dynamic>> _call(
    String action,
    Map<String, dynamic> data,
  ) async {
    final payload = await _callablePayload({...data, 'action': action});
    final result = await _functions
        .httpsCallable(_dispatcher)
        .call<dynamic>(payload);
    final raw = result.data;
    if (raw is Map) {
      return Map<String, dynamic>.from(raw.cast<String, dynamic>());
    }
    return <String, dynamic>{};
  }

  // ---------------------------------------------------------------------------
  // 온보딩 스냅샷
  // ---------------------------------------------------------------------------

  /// 관심사·음주·흡연·MBTI 등 기존 온보딩 값을 불러온다.
  Future<BlindMeetingProfileSnapshot?> loadProfileSnapshot() async {
    final userId = await currentUserId();
    if (userId == null || userId.isEmpty) return null;
    final snapshot = await _firestore.collection('users').doc(userId).get();
    final data = snapshot.data();
    if (data == null) return null;
    return BlindMeetingProfileSnapshot.fromUserDoc(
      userId,
      normalizeFirestoreMap(data),
    );
  }

  // ---------------------------------------------------------------------------
  // 친구 파티
  // ---------------------------------------------------------------------------

  Future<String> ensureParty() async {
    final result = await _call('ensureBlindMeetingParty', const {});
    final partyId = result['partyId']?.toString().trim() ?? '';
    if (partyId.isEmpty) throw StateError('블라인드 팀을 만들지 못했어요.');
    return partyId;
  }

  Future<BlindMeetingParty?> loadCurrentParty() async {
    final userId = await _requireSession();
    final snapshot = await _firestore
        .collection(BlindMeetingCollections.parties)
        .where('acceptedUserIds', arrayContains: userId)
        .limit(5)
        .get();
    final parties = snapshot.docs
        .map(BlindMeetingParty.fromDoc)
        .where((party) => party.status != BlindMeetingPartyStatus.cancelled)
        .toList();
    if (parties.isEmpty) return null;
    parties.sort((a, b) => b.rosterVersion.compareTo(a.rosterVersion));
    return parties.first;
  }

  Stream<BlindMeetingParty?> watchParty(String partyId) {
    if (partyId.isEmpty) return Stream.value(null);
    return _firestore
        .collection(BlindMeetingCollections.parties)
        .doc(partyId)
        .snapshots()
        .map(
          (snapshot) =>
              snapshot.exists ? BlindMeetingParty.fromDoc(snapshot) : null,
        );
  }

  Stream<List<BlindMeetingPartyInvite>> watchPendingPartyInvites() async* {
    final userId = await _requireSession();
    yield* _firestore
        .collection(BlindMeetingCollections.partyInvites)
        .where('inviteeUserId', isEqualTo: userId)
        .where('status', isEqualTo: 'pending')
        .snapshots()
        .map(
          (snapshot) => snapshot.docs
              .map(BlindMeetingPartyInvite.fromDoc)
              .toList(growable: false),
        );
  }

  Future<void> createPartyInvite({
    required String partyId,
    required String inviteeUserId,
  }) async {
    await _call('createBlindMeetingPartyInvite', {
      'partyId': partyId,
      'inviteeUserId': inviteeUserId,
    });
  }

  Future<void> respondPartyInvite({
    required String inviteId,
    required bool accept,
  }) async {
    await _call('respondBlindMeetingPartyInvite', {
      'inviteId': inviteId,
      'accept': accept,
    });
  }

  Future<void> lockParty(String partyId) async {
    await _call('lockBlindMeetingParty', {'partyId': partyId});
  }

  Future<void> cancelParty(String partyId) async {
    await _call('cancelBlindMeetingParty', {'partyId': partyId});
  }

  // ---------------------------------------------------------------------------
  // 비공개 DNA / 신청
  // ---------------------------------------------------------------------------

  /// 내 비공개 DNA 구독. 다른 사용자의 DNA는 rules에서 차단된다.
  Stream<BlindMeetingDna?> watchMyDna() {
    return _ownerDocStream(BlindMeetingCollections.dna).map((entry) {
      if (entry == null) return null;
      return BlindMeetingDna.fromMap(entry.key, entry.value);
    });
  }

  Future<BlindMeetingDna?> loadMyDna() async {
    final userId = await _requireSession();
    final snapshot = await _firestore
        .collection(BlindMeetingCollections.dna)
        .doc(userId)
        .get();
    final data = snapshot.data();
    if (data == null) return null;
    return BlindMeetingDna.fromMap(userId, normalizeFirestoreMap(data));
  }

  /// 30H를 차감한 DNA 작성 진행 상태를 읽는다.
  Future<BlindMeetingDnaProgress?> loadMyDnaProgress() async {
    final userId = await _requireSession();
    final snapshot = await _firestore
        .collection(BlindMeetingCollections.dnaDrafts)
        .doc(userId)
        .get();
    final data = snapshot.data();
    if (data == null) return null;
    return BlindMeetingDnaProgress.fromMap(userId, normalizeFirestoreMap(data));
  }

  /// DNA 화면 첫 진입. 서버 트랜잭션이 동일 진행 상태의 재호출을 멱등 처리한다.
  Future<BlindMeetingDnaStartResult> startBlindMeetingDna() async {
    final result = await _call('startBlindMeetingDna', const {});
    return BlindMeetingDnaStartResult.fromMap(result);
  }

  /// DNA wizard에서 선택한 답변을 진행 문서에 저장한다.
  Future<void> saveBlindMeetingDnaDraft(Map<String, dynamic> fields) async {
    await _call('saveBlindMeetingDnaDraft', {'fields': fields});
  }

  /// 내 신청 상태 구독 (대기 화면의 단일 소스).
  Stream<BlindMeetingApplication?> watchMyApplication() {
    return _ownerDocStream(BlindMeetingCollections.applications).map((entry) {
      if (entry == null) return null;
      return BlindMeetingApplication.fromMap(entry.key, entry.value);
    });
  }

  /// Reads the current application once for entry screens.
  ///
  /// Entry screens do not need a live listener. Using a one-shot read here
  /// avoids creating a Firestore watch only to cancel it after the first
  /// event, which is especially fragile on the Flutter Web SDK.
  Future<BlindMeetingApplication?> loadMyApplication() async {
    final userId = await _requireSession();
    final snapshot = await _firestore
        .collection(BlindMeetingCollections.applications)
        .doc(userId)
        .get();
    final data = snapshot.data();
    if (data == null) return null;
    return BlindMeetingApplication.fromMap(userId, normalizeFirestoreMap(data));
  }

  /// 참가 신청 제출. 서버가 DNA 검증과 후보군 분리를 수행한다.
  Future<BlindMeetingApplicationResult> submitApplication(
    BlindMeetingDna dna,
  ) async {
    final result = await _call('submitBlindMeetingApplication', {
      'dna': dna.toWritePayload(),
    });
    return BlindMeetingApplicationResult.fromMap(result);
  }

  /// Updates the currently open application without creating another one.
  ///
  /// The callable re-reads and validates the authoritative application
  /// document before changing either the DNA or matching stage.
  Future<BlindMeetingApplicationResult> updateApplication(
    BlindMeetingDna dna,
  ) async {
    final result = await _call('submitBlindMeetingApplication', {
      'dna': dna.toWritePayload(),
      'editExistingApplication': true,
    });
    return BlindMeetingApplicationResult.fromMap(result);
  }

  /// 매칭 전 신청 취소. 성공하면 서버가 신청에 쓴 하트를 정확히 한 번 돌려준다.
  ///
  /// 이미 매칭 tx 가 commit 된 뒤라면 [BlindMeetingAlreadyMatchedException]
  /// 을 던진다 — 호출부는 현재 매칭 결과(채팅)로 복구해야 한다.
  /// 매칭 후 "참가 거절" 은 존재하지 않는다.
  Future<BlindMeetingCancelResult> cancelApplication() async {
    try {
      final result = await _call('cancelBlindMeetingApplication', const {});
      return BlindMeetingCancelResult.fromMap(result);
    } on FirebaseFunctionsException catch (error) {
      final matched =
          BlindMeetingAlreadyMatchedException.fromFunctionsException(error);
      if (matched != null) throw matched;
      rethrow;
    }
  }

  /// 무알코올 조건 완화는 사용자가 직접 선택해야만 적용된다.
  Future<void> applyRelaxationChoice(
    BlindMeetingRelaxationChoice choice, {
    List<String> additionalDateKeys = const <String>[],
  }) async {
    await _call('relaxBlindMeetingConditions', {
      'choice': choice.name,
      'additionalDateKeys': additionalDateKeys,
    });
  }

  // ---------------------------------------------------------------------------
  // 미팅 세션
  // ---------------------------------------------------------------------------

  Stream<BlindMeetingSession?> watchMeeting(String meetingId) {
    if (meetingId.isEmpty) return Stream<BlindMeetingSession?>.value(null);
    return _firestore
        .collection(BlindMeetingCollections.meetings)
        .doc(meetingId)
        .snapshots()
        .map((snapshot) {
          final data = snapshot.data();
          if (data == null) return null;
          return BlindMeetingSession.fromMap(
            snapshot.id,
            normalizeFirestoreMap(data),
          );
        });
  }

  /// 추천 결과 화면 데이터 (우리 팀 / 상대 팀 분리).
  Future<BlindMeetingRecommendationView?> loadRecommendation(
    String meetingId,
  ) async {
    final userId = await currentUserId();
    if (userId == null || userId.isEmpty || meetingId.isEmpty) return null;

    final meetingRef = _firestore
        .collection(BlindMeetingCollections.meetings)
        .doc(meetingId);
    final meetingSnap = await meetingRef.get();
    final meetingData = meetingSnap.data();
    if (meetingData == null) return null;

    final session = BlindMeetingSession.fromMap(
      meetingSnap.id,
      normalizeFirestoreMap(meetingData),
    );
    final viewerTeam = session.teamOf(userId);
    if (viewerTeam == null) return null;

    final profilesSnap = await meetingRef
        .collection(BlindMeetingCollections.publicProfiles)
        .get();
    final profiles = <String, BlindMeetingPublicProfile>{};
    for (final doc in profilesSnap.docs) {
      final profile = BlindMeetingPublicProfile.fromMap({
        'userId': doc.id,
        ...normalizeFirestoreMap(doc.data()),
      });
      profiles[doc.id] = profile;
    }

    final myTeamIds = viewerTeam == BlindMeetingTeam.teamA
        ? session.teamAUserIds
        : session.teamBUserIds;
    final opponentIds = session.opponentIdsOf(userId);

    final participantSnap = await meetingRef
        .collection(BlindMeetingCollections.participants)
        .doc(userId)
        .get();
    final participantData = participantSnap.data();

    return BlindMeetingRecommendationView(
      session: session,
      viewerTeam: viewerTeam,
      myTeam: myTeamIds
          .map((id) => profiles[id])
          .whereType<BlindMeetingPublicProfile>()
          .toList(),
      opponentTeam: opponentIds
          .map((id) => profiles[id])
          .whereType<BlindMeetingPublicProfile>()
          .toList(),
      me: participantData == null
          ? null
          : BlindMeetingParticipant.fromMap(
              userId,
              normalizeFirestoreMap(participantData),
            ),
    );
  }

  Stream<BlindMeetingParticipant?> watchMyParticipant(String meetingId) async* {
    final userId = await currentUserId();
    if (userId == null || userId.isEmpty || meetingId.isEmpty) {
      yield null;
      return;
    }
    yield* _firestore
        .collection(BlindMeetingCollections.meetings)
        .doc(meetingId)
        .collection(BlindMeetingCollections.participants)
        .doc(userId)
        .snapshots()
        .map((snapshot) {
          final data = snapshot.data();
          if (data == null) return null;
          return BlindMeetingParticipant.fromMap(
            userId,
            normalizeFirestoreMap(data),
          );
        });
  }

  /// 약속 장소 후보 (기존 promise 장소 카탈로그 재사용).
  ///
  /// 무알코올 미팅에서는 주류 중심 분류를 후보에서 제외한다.
  Future<List<BlindMeetingVenueCandidate>> loadVenueOptions({
    bool alcoholFreeOnly = false,
    int limit = 12,
  }) async {
    final snapshot = await _firestore
        .collection('place_catalog_items')
        .limit(limit)
        .get();

    final result = <BlindMeetingVenueCandidate>[];
    for (final doc in snapshot.docs) {
      final data = doc.data();
      final name = data['name']?.toString().trim() ?? '';
      if (name.isEmpty) continue;
      final category = _nullableString(data['category']);
      final alcoholFreeFriendly =
          category == null ||
          (category.trim().toLowerCase() != 'bar' &&
              !RegExp(r'술|바|펍|포차').hasMatch(category));
      if (alcoholFreeOnly && !alcoholFreeFriendly) continue;
      result.add(
        BlindMeetingVenueCandidate(
          placeId: doc.id,
          name: name,
          category: category,
          alcoholFreeFriendly: alcoholFreeFriendly,
        ),
      );
    }
    return result;
  }

  // ---------------------------------------------------------------------------
  // 일정 / 참석 / 대체
  //
  // 매칭 후 참가 수락/거절 callable 은 없다 (2026-09-03). 매칭이 commit 되면
  // 미팅은 곧바로 confirmed 이고 서버가 같은 트랜잭션에서 6인 채팅방을 만든다.
  // 매칭 뒤 참여가 어려우면 requestCancellation(참가 취소 요청)만 존재한다.
  // ---------------------------------------------------------------------------

  Future<void> voteSchedule({
    required String meetingId,
    required List<String> preferredSlotIds,
    String? preferredPlaceId,
  }) async {
    await _call('voteBlindMeetingSchedule', {
      'meetingId': meetingId,
      'preferredSlotIds': preferredSlotIds,
      if (preferredPlaceId != null) 'preferredPlaceId': preferredPlaceId,
    });
  }

  Future<void> confirmAttendance({
    required String meetingId,
    required String phase,
    required bool attending,
  }) async {
    await _call('confirmBlindMeetingAttendance', {
      'meetingId': meetingId,
      'phase': phase,
      'attending': attending,
    });
  }

  Future<void> respondReplacementOffer({
    required String offerId,
    required bool accept,
  }) async {
    await _call('respondBlindMeetingReplacementOffer', {
      'offerId': offerId,
      'accept': accept,
    });
  }

  Future<void> voteFivePersonException({
    required String meetingId,
    required bool agree,
  }) async {
    await _call('voteBlindMeetingFivePersonException', {
      'meetingId': meetingId,
      'agree': agree,
    });
  }

  Future<void> requestCancellation({
    required String meetingId,
    String? reason,
    bool emergency = false,
  }) async {
    await _call('requestBlindMeetingCancellation', {
      'meetingId': meetingId,
      if (reason != null) 'reason': reason,
      'emergency': emergency,
    });
  }

  // ---------------------------------------------------------------------------
  // 안전도장 / 만족도
  // ---------------------------------------------------------------------------

  /// FND-STAMP-1: the server's beacon plan for this meeting's own stamp -
  /// this device's beacon and the beacons of the OPPOSING team (the server
  /// decides the teams). The answer has the shape `SafetyStampBeaconPlan`
  /// parses. [platform] is 'ios' or 'android'.
  Future<Map<String, dynamic>> prepareSafetyStampProximity({
    required String meetingId,
    required String platform,
  }) {
    return _call('prepareBlindMeetingSafetyStampProximity', {
      'meetingId': meetingId,
      'platform': platform,
    });
  }

  /// [proximity] is the advertisement this device observed ({serviceUuid,
  /// token}); the server refuses a first stamp without it.
  ///
  /// [verification] is stored on the caller's seat, which the other five
  /// participants can read: never put a location in it.
  Future<void> markSafetyStamp({
    required String meetingId,
    required String phase,
    Map<String, dynamic>? verification,
    Map<String, dynamic>? proximity,
  }) async {
    await _call('markBlindMeetingSafetyStamp', {
      'meetingId': meetingId,
      'phase': phase,
      if (verification != null) 'verification': verification,
      if (proximity != null) 'proximity': proximity,
    });
  }

  Future<void> submitFeedback(BlindMeetingFeedback feedback) async {
    await _call('submitBlindMeetingFeedback', feedback.toWritePayload());
  }

  // ---------------------------------------------------------------------------
  // 후속 선택
  // ---------------------------------------------------------------------------

  /// 내 후속 선택 문서 구독. 다른 참가자의 선택은 rules에서 차단된다.
  Stream<BlindMeetingFollowUpChoice?> watchMyFollowUpChoice(
    String meetingId,
  ) async* {
    final userId = await currentUserId();
    if (userId == null || userId.isEmpty || meetingId.isEmpty) {
      yield null;
      return;
    }
    yield* _firestore
        .collection(BlindMeetingCollections.meetings)
        .doc(meetingId)
        .collection(BlindMeetingCollections.followUpChoices)
        .doc(userId)
        .snapshots()
        .map(
          (snapshot) => BlindMeetingFollowUpChoice.fromMap(
            meetingId,
            userId,
            snapshot.data() == null
                ? null
                : normalizeFirestoreMap(snapshot.data()!),
          ),
        );
  }

  /// Reads the current follow-up choice once for the follow-up entry screen.
  ///
  /// The follow-up screen only needs the initial value while loading. The
  /// live stream remains available above for screens that need realtime
  /// updates.
  Future<BlindMeetingFollowUpChoice?> loadMyFollowUpChoice(
    String meetingId,
  ) async {
    final userId = await _requireSession();
    if (meetingId.isEmpty) return null;

    final snapshot = await _firestore
        .collection(BlindMeetingCollections.meetings)
        .doc(meetingId)
        .collection(BlindMeetingCollections.followUpChoices)
        .doc(userId)
        .get();
    return BlindMeetingFollowUpChoice.fromMap(
      meetingId,
      userId,
      snapshot.data() == null ? null : normalizeFirestoreMap(snapshot.data()!),
    );
  }

  Future<void> submitFollowUpChoice({
    required String meetingId,
    required List<String> selectedUids,
  }) async {
    final response = await _call('submitBlindMeetingFollowUpChoice', {
      'meetingId': meetingId,
      'selectedUids': selectedUids,
    });
    final rejected = BlindMeetingFollowUpRejectedException.fromResponse(
      response,
    );
    if (rejected != null) throw rejected;
  }

  /// 후속 선택에서 실제로 고를 수 있는 상대 uid (서버 판정).
  ///
  /// 상대 팀 전원이 아니다. 교체됐거나 체크인하지 않은 참가자, 안전 조치 대상,
  /// 차단 관계인 상대는 빠진다. 서버는 여기에 없는 uid 가 들어간 제출을
  /// 거절하므로 화면은 이 목록만 선택 대상으로 보여야 한다.
  Future<List<String>> loadFollowUpTargets(String meetingId) async {
    final result = await _call('getBlindMeetingFollowUpTargets', {
      'meetingId': meetingId,
    });
    final raw = result['targets'];
    if (raw is! Iterable) return const <String>[];
    return [
      for (final item in raw)
        if ((item?.toString().trim() ?? '').isNotEmpty) item.toString().trim(),
    ];
  }

  /// 상호 선택 결과 조회. 일방 선택 정보는 서버가 내려주지 않는다.
  Future<List<BlindMeetingMutualMatch>> loadMutualMatches(
    String meetingId,
  ) async {
    final result = await _call('getBlindMeetingMutualMatches', {
      'meetingId': meetingId,
    });
    final raw = result['matches'];
    if (raw is! Iterable) return const <BlindMeetingMutualMatch>[];
    return raw
        .map(BlindMeetingMutualMatch.fromMap)
        .whereType<BlindMeetingMutualMatch>()
        .toList();
  }

  // ---------------------------------------------------------------------------
  // 내부 유틸
  // ---------------------------------------------------------------------------

  Stream<MapEntry<String, Map<String, dynamic>>?> _ownerDocStream(
    String collection,
  ) async* {
    final userId = await _requireSession();
    yield* _firestore.collection(collection).doc(userId).snapshots().map((
      snapshot,
    ) {
      final data = snapshot.data();
      if (data == null) return null;
      return MapEntry(userId, normalizeFirestoreMap(data));
    });
  }
}

/// Firestore [Timestamp]를 [DateTime]으로 재귀 변환한다.
///
/// 도메인 모델이 cloud_firestore에 의존하지 않도록 경계에서 정규화한다.
Map<String, dynamic> normalizeFirestoreMap(Map<String, dynamic> data) {
  final result = <String, dynamic>{};
  data.forEach((key, value) {
    result[key] = _normalizeFirestoreValue(value);
  });
  return result;
}

Object? _normalizeFirestoreValue(Object? value) {
  if (value is Timestamp) return value.toDate();
  if (value is Map) {
    return normalizeFirestoreMap(
      Map<String, dynamic>.from(value.cast<String, dynamic>()),
    );
  }
  if (value is Iterable) {
    return value.map(_normalizeFirestoreValue).toList();
  }
  return value;
}

String? _nullableString(Object? raw) {
  final text = raw?.toString().trim() ?? '';
  return text.isEmpty ? null : text;
}
