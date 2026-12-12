// =============================================================================
// 3:3 블라인드 취향 미팅 — 추천 결과 / 확정 / 진행 화면
// 경로: lib/features/blind_meeting/presentation/screens/blind_meeting_result_screen.dart
//
// 여섯 명을 `우리 팀 3명`과 `상대 팀 3명`으로 명확히 구분해서 보여주고,
// 미팅 상태에 따라 매칭 안내 → 채팅 → 참석 확인 → 안전도장 → 후속 선택으로
// 이어지는 다음 행동을 제시한다. 매칭이 확정되면 서버가 같은 트랜잭션에서
// 6인 채팅방을 만든다 — 참가 수락/거절 단계는 없다 (2026-09-03).
// 상태 전환 자체는 모두 서버가 수행한다.
// =============================================================================

import 'dart:async';

import 'package:flutter/foundation.dart' show defaultTargetPlatform;
import 'package:flutter/material.dart';

import '../../../../router/route_names.dart';
import '../../../../shared/utils/keyed_stream.dart';
import '../../../chat/models/chat_room_data.dart';
import '../../../chat/services/safety_stamp_verification_service.dart';
import '../../data/blind_meeting_analytics.dart';
import '../../data/blind_meeting_repository.dart';
import '../../domain/blind_meeting_enums.dart';
import '../../domain/blind_meeting_public_profile.dart';
import '../../domain/blind_meeting_session.dart';
import '../../domain/blind_meeting_availability.dart';
import '../blind_meeting_route_args.dart';
import '../theme/blind_meeting_palette.dart';
import '../widgets/blind_meeting_action_sheets.dart';
import '../widgets/blind_meeting_common.dart';
import '../widgets/blind_meeting_profile_card.dart';
import '../widgets/blind_meeting_recommendation_banner.dart';

class BlindMeetingResultScreen extends StatefulWidget {
  final BlindMeetingMeetingArgs args;
  final BlindMeetingRepository? repository;
  final BlindMeetingAnalytics? analytics;

  /// Test seam (FND-STAMP-1): builds the proximity check around this
  /// meeting's beacon source, so a test can supply a fake radio.
  final SafetyStampVerificationService Function(
    SafetyStampBeaconSource beaconSource,
  )?
  stampVerificationBuilder;

  const BlindMeetingResultScreen({
    super.key,
    required this.args,
    this.repository,
    this.analytics,
    this.stampVerificationBuilder,
  });

  @override
  State<BlindMeetingResultScreen> createState() =>
      _BlindMeetingResultScreenState();
}

class _BlindMeetingResultScreenState extends State<BlindMeetingResultScreen> {
  late final BlindMeetingRepository _repository =
      widget.repository ?? BlindMeetingRepository();
  late final BlindMeetingAnalytics _analytics =
      widget.analytics ?? BlindMeetingAnalytics();

  BlindMeetingRecommendationView? _view;
  bool _loading = true;
  String? _error;
  bool _busy = false;
  String? _actionError;
  String? _actionNotice;

  // One meeting listener for the lifetime of this meeting id. Every action
  // reloads the view (`_loading` goes true and back) and several flags
  // rebuild the screen; neither may reopen the listener.
  final _meetingStream = KeyedStream<String, BlindMeetingSession?>();

  /// The last stream event the builder saw, and whether the view was loaded
  /// after it. A view loaded after the latest event is at least as new as
  /// that event, so its session is shown until the next event arrives.
  BlindMeetingSession? _seenStreamSession;
  bool _viewIsNewerThanStream = true;

  /// FND-STAMP-1: the meeting's own stamp uses the proximity check of the
  /// 1:1 stamp (same service, same radio code). Only the beacon source
  /// differs: the plan comes from this meeting's action, where the server
  /// lists the beacons of the OPPOSING team. Created on first use.
  late final SafetyStampVerificationService _stampVerification =
      widget.stampVerificationBuilder?.call(_stampBeaconPlan) ??
      SafetyStampVerificationService(beaconSource: _stampBeaconPlan);

  /// The service wants a (room, promise) pair. The meeting id is the room;
  /// the meeting has one stamp scope, named like the server's.
  static const String _stampBeaconScope = 'blind_meeting_stamp';

  /// Whether this screen asked to be discoverable, and whether it put
  /// anything on the shared presence (only then may it release it).
  bool _stampPresenceWanted = false;
  bool _stampPresenceUsed = false;

  Future<SafetyStampBeaconPlan> _stampBeaconPlan({
    required String roomId,
    required String promiseId,
  }) async {
    final plan = SafetyStampBeaconPlan.fromServer(
      await _repository.prepareSafetyStampProximity(
        meetingId: roomId,
        platform: defaultTargetPlatform == TargetPlatform.iOS
            ? 'ios'
            : 'android',
      ),
    );
    if (plan == null) throw StateError('invalid safety stamp beacon plan');
    return plan;
  }

  /// Keeps this device discoverable while the stamp buttons are shown, so a
  /// member of the other team can stamp before this user has tapped. Silent:
  /// it never prompts and only advertises when Bluetooth is already
  /// permitted and on. Leaving the screen does not stop it (the other team
  /// may still be looking); it ends by its own timeout or when the meeting
  /// leaves the stamp phase.
  void _syncStampPresence(BlindMeetingSession session) {
    final wanted =
        session.status == BlindMeetingStatus.scheduleConfirmed ||
        session.status == BlindMeetingStatus.checkinOpen ||
        session.status == BlindMeetingStatus.inProgress;
    if (wanted == _stampPresenceWanted) return;
    _stampPresenceWanted = wanted;
    if (wanted) {
      unawaited(_startStampPresence(session));
    } else if (_stampPresenceUsed) {
      _stampPresenceUsed = false;
      unawaited(_stampVerification.completePresence());
    }
  }

  Future<void> _startStampPresence(BlindMeetingSession session) async {
    try {
      final userId = await _repository.currentUserId();
      if (!mounted || userId == null || userId.isEmpty) return;
      if (!_stampPresenceWanted) return;
      _stampPresenceUsed = true;
      await _stampVerification.startPresence(
        roomId: session.meetingId,
        promiseId: _stampBeaconScope,
        currentUserId: userId,
        promiseTime: session.scheduledStartAt,
      );
    } catch (_) {
      // Being discoverable early is a convenience; the tap still verifies.
    }
  }

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final view = await _repository.loadRecommendation(widget.args.meetingId);
      if (!mounted) return;
      setState(() {
        _view = view;
        _viewIsNewerThanStream = true;
        _loading = false;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _error = '$error';
        _loading = false;
      });
    }
  }

  Future<void> _run(
    Future<void> Function() action, {
    String? successNotice,
  }) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _actionError = null;
      _actionNotice = null;
    });
    try {
      await action();
      if (!mounted) return;
      setState(() => _actionNotice = successNotice);
      await _load();
    } catch (error) {
      if (!mounted) return;
      setState(() => _actionError = '$error');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final palette = BlindMeetingPalette.of(context);

    return Scaffold(
      backgroundColor: palette.background,
      body: Column(
        children: [
          BlindMeetingAppBar(
            title: '블라인드 취향 미팅',
            onBack: () => Navigator.of(context).maybePop(),
          ),
          Expanded(child: _buildBody(palette)),
        ],
      ),
    );
  }

  Widget _buildBody(BlindMeetingPalette palette) {
    final view = _view;
    if (view == null) return _buildStatus(palette) ?? _notFound();

    // Stays mounted while the view reloads, so the listener survives it.
    final meetingId = widget.args.meetingId;
    return StreamBuilder<BlindMeetingSession?>(
      stream: _meetingStream.of(
        meetingId,
        () => _repository.watchMeeting(meetingId),
      ),
      builder: (context, snapshot) {
        if (!identical(snapshot.data, _seenStreamSession)) {
          _seenStreamSession = snapshot.data;
          _viewIsNewerThanStream = false;
        }
        final status = _buildStatus(palette);
        if (status != null) return status;
        final session = _viewIsNewerThanStream
            ? view.session
            : snapshot.data ?? view.session;
        _syncStampPresence(session);
        return _wrap(_buildContent(palette, view, session));
      },
    );
  }

  /// The loading or error body, or null when the content should be shown.
  Widget? _buildStatus(BlindMeetingPalette palette) {
    if (_loading) {
      return const Center(child: CircularProgressIndicator());
    }
    final error = _error;
    if (error != null) {
      return _wrap(BlindMeetingErrorState(message: error, onRetry: _load));
    }
    return null;
  }

  Widget _notFound() => _wrap(
    const BlindMeetingEmptyState(
      title: '미팅 정보를 찾을 수 없어요',
      description: '참가 중인 미팅이 아니거나 이미 종료되었어요.',
    ),
  );

  Widget _wrap(Widget child) => SingleChildScrollView(
    physics: const BouncingScrollPhysics(),
    padding: const EdgeInsets.only(top: 8, bottom: 48),
    child: BlindMeetingResponsiveBody(child: child),
  );

  Widget _buildContent(
    BlindMeetingPalette palette,
    BlindMeetingRecommendationView view,
    BlindMeetingSession session,
  ) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (widget.args.showRecommendationBanner)
          _RecommendationBannerSlot(
            alcoholFree: session.isAlcoholFree,
            onShown: () => _analytics.log(
              BlindMeetingAnalyticsEvent.recommendationBannerShown,
              params: {
                'meetingId': session.meetingId,
                'isAlcoholFree': session.isAlcoholFree,
              },
            ),
          ),
        _summaryCard(palette, session),
        const SizedBox(height: 16),
        _actionCard(palette, view, session),
        if (_actionNotice != null) ...[
          const SizedBox(height: 12),
          Text(
            _actionNotice!,
            style: BlindMeetingText.caption(palette.positive),
          ),
        ],
        if (_actionError != null) ...[
          const SizedBox(height: 12),
          BlindMeetingErrorState(message: _actionError!),
        ],
        // FND-BLINDX-7: a cancelled meeting keeps no participant profile
        // snapshots (the server deletes them at cancellation), so there is
        // no team to show.
        if (session.status != BlindMeetingStatus.cancelled) ...[
          const SizedBox(height: 24),
          _teamSection(palette, '우리 팀 3명', view.myTeam, isMyTeam: true),
          const SizedBox(height: 8),
          _teamSection(palette, '상대 팀 3명', view.opponentTeam, isMyTeam: false),
          const SizedBox(height: 12),
          Text(
            '블라인드 미팅에서는 얼굴 사진과 비공개 답변을 공개하지 않아요.',
            style: BlindMeetingText.caption(palette.inkFaint),
          ),
        ],
      ],
    );
  }

  Widget _summaryCard(
    BlindMeetingPalette palette,
    BlindMeetingSession session,
  ) {
    final slot = session.slot;
    final venue = session.venue;

    return BlindMeetingCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              BlindMeetingBadge(
                label: session.isAlcoholFree ? '무알코올 미팅' : '3:3 블라인드',
                icon: session.isAlcoholFree
                    ? Icons.local_cafe_outlined
                    : Icons.people_outline,
                color: session.isAlcoholFree
                    ? palette.positive
                    : palette.accent,
              ),
              const SizedBox(width: 6),
              BlindMeetingBadge(
                label: _statusLabel(session.status),
                icon: Icons.timelapse_outlined,
                color: palette.accentDeep,
              ),
            ],
          ),
          const SizedBox(height: 14),
          _infoRow(palette, '일정', slot?.label ?? '단체 채팅에서 함께 정해요'),
          if (slot == null && session.scheduleDateCandidates.isNotEmpty)
            _infoRow(
              palette,
              '가능한 날짜',
              BlindMeetingAvailability.selectionSummary(
                session.scheduleDateCandidates,
                visibleCount: 3,
              ),
            ),
          _infoRow(palette, '장소', venue?.name ?? '단체 채팅에서 함께 정해요'),
          _infoRow(palette, '인원', '3:3 (여섯 명)'),
        ],
      ),
    );
  }

  Widget _infoRow(BlindMeetingPalette palette, String label, String value) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 52,
            child: Text(
              label,
              style: BlindMeetingText.caption(palette.inkFaint),
            ),
          ),
          Expanded(
            child: Text(value, style: BlindMeetingText.body(palette.ink)),
          ),
        ],
      ),
    );
  }

  Widget _actionCard(
    BlindMeetingPalette palette,
    BlindMeetingRecommendationView view,
    BlindMeetingSession session,
  ) {
    final me = view.me;
    final meetingId = session.meetingId;

    switch (session.status) {
      // LEGACY_COMPATIBILITY_ONLY: 수락 단계가 있던 시절의 미팅 문서. 서버
      // 스케줄러가 곧 확정하고 채팅방을 연다. 수락/거절 액션은 없다.
      case BlindMeetingStatus.awaitingAcceptance:
        return BlindMeetingCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                '3:3 미팅이 매칭됐어요!',
                style: BlindMeetingText.sectionTitle(palette.ink),
              ),
              const SizedBox(height: 8),
              Text(
                '미팅 확정을 준비하고 있어요. 잠시 후 3:3 채팅방이 열리면 알림을 보내드려요.',
                style: BlindMeetingText.caption(palette.inkSoft),
              ),
            ],
          ),
        );

      case BlindMeetingStatus.confirmed:
      case BlindMeetingStatus.chatOpen:
      case BlindMeetingStatus.scheduleConfirmed:
      case BlindMeetingStatus.checkinOpen:
      case BlindMeetingStatus.inProgress:
        final showCheckin =
            session.status == BlindMeetingStatus.scheduleConfirmed ||
            session.status == BlindMeetingStatus.checkinOpen ||
            session.status == BlindMeetingStatus.inProgress;
        final showCheckout =
            (session.status == BlindMeetingStatus.checkinOpen ||
                session.status == BlindMeetingStatus.inProgress) &&
            (me?.checkedIn ?? false);

        return BlindMeetingCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                session.status == BlindMeetingStatus.confirmed ||
                        session.status == BlindMeetingStatus.chatOpen
                    ? '3:3 미팅이 매칭됐어요!'
                    : '단체 채팅에서 약속을 정해주세요',
                style: BlindMeetingText.sectionTitle(palette.ink),
              ),
              const SizedBox(height: 8),
              Text(
                '새로운 3:3 채팅방이 열렸어요.\n채팅방에서 약속을 잡고 서로 안전하게 만남을 준비해보세요.',
                style: BlindMeetingText.caption(palette.inkSoft),
              ),
              const SizedBox(height: 16),
              BlindMeetingPrimaryButton(
                key: const ValueKey('blind-meeting-open-group-chat'),
                label: '3:3 채팅으로 이동',
                icon: Icons.forum_outlined,
                onPressed: session.groupChatId == null
                    ? null
                    : () => Navigator.of(context).pushNamed(
                        RouteNames.chatRoom,
                        arguments: ChatRoomData(
                          chatRoomId: session.groupChatId!,
                          partnerId: '',
                          partnerName: '블라인드 취향 미팅',
                          partnerUniversity: '3:3 단체 채팅',
                        ),
                      ),
              ),
              if (session.groupChatId == null) ...[
                const SizedBox(height: 8),
                Text(
                  '3:3 채팅방을 준비하고 있어요. 잠시 후 다시 눌러주세요.',
                  style: BlindMeetingText.caption(palette.inkFaint),
                ),
              ],
              const SizedBox(height: 10),
              BlindMeetingSecondaryButton(
                label: '약속 시간·장소 투표하기',
                onPressed: _busy ? null : () => _openScheduleVote(session),
              ),
              if (session.status == BlindMeetingStatus.scheduleConfirmed) ...[
                const SizedBox(height: 10),
                _attendanceRow(palette, session, me),
              ],
              if (showCheckin) ...[
                const SizedBox(height: 10),
                BlindMeetingSecondaryButton(
                  label: (me?.checkedIn ?? false) ? '도착 안전도장 완료' : '도착 안전도장 찍기',
                  onPressed: (_busy || (me?.checkedIn ?? false))
                      ? null
                      : () => _markStamp(session, isCheckout: false),
                ),
              ],
              if (showCheckout) ...[
                const SizedBox(height: 10),
                BlindMeetingSecondaryButton(
                  label: (me?.checkedOut ?? false)
                      ? '종료 안전도장 완료'
                      : '종료 안전도장 찍기',
                  onPressed: (_busy || (me?.checkedOut ?? false))
                      ? null
                      : () => _markStamp(session, isCheckout: true),
                ),
              ],
              if (session.fivePersonVoteOpen) ...[
                const SizedBox(height: 16),
                Text(
                  '참가자 한 분이 참석하지 못했어요.',
                  style: BlindMeetingText.body(palette.ink),
                ),
                const SizedBox(height: 8),
                BlindMeetingSecondaryButton(
                  label: '다섯 명이서 미팅을 계속 진행할게요',
                  onPressed: _busy
                      ? null
                      : () => _run(
                          () => _repository.voteFivePersonException(
                            meetingId: meetingId,
                            agree: true,
                          ),
                          successNotice: '5인 진행에 동의했어요.',
                        ),
                ),
                const SizedBox(height: 8),
                BlindMeetingSecondaryButton(
                  label: '오늘은 진행하지 않고 재매칭을 받을게요',
                  onPressed: _busy
                      ? null
                      : () => _run(
                          () => _repository.voteFivePersonException(
                            meetingId: meetingId,
                            agree: false,
                          ),
                          successNotice: '재매칭으로 처리할게요.',
                        ),
                ),
              ],
              const SizedBox(height: 10),
              BlindMeetingSecondaryButton(
                label: '참가 취소 요청',
                onPressed: _busy
                    ? null
                    : () => _run(
                        () => _repository.requestCancellation(
                          meetingId: meetingId,
                        ),
                        successNotice: '취소 요청을 접수했어요. 대체 참가자를 찾아볼게요.',
                      ),
              ),
            ],
          ),
        );

      case BlindMeetingStatus.completed:
      case BlindMeetingStatus.followupOpen:
        return BlindMeetingCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                '미팅이 마무리됐어요',
                style: BlindMeetingText.sectionTitle(palette.ink),
              ),
              const SizedBox(height: 8),
              Text(
                '만족도를 남기고, 다시 대화해보고 싶은 사람을 조용히 선택해보세요.',
                style: BlindMeetingText.caption(palette.inkSoft),
              ),
              const SizedBox(height: 16),
              BlindMeetingPrimaryButton(
                label: '후속 대화 선택하기',
                onPressed: () => Navigator.of(context).pushNamed(
                  RouteNames.blindTasteMeetingFollowUp,
                  arguments: BlindMeetingMeetingArgs(meetingId: meetingId),
                ),
              ),
              const SizedBox(height: 10),
              BlindMeetingSecondaryButton(
                label: '만족도 남기기',
                onPressed: () => Navigator.of(context).pushNamed(
                  RouteNames.blindTasteMeetingFeedback,
                  arguments: BlindMeetingMeetingArgs(meetingId: meetingId),
                ),
              ),
            ],
          ),
        );

      case BlindMeetingStatus.cancelled:
        return BlindMeetingCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                '이번 미팅은 진행되지 않았어요',
                style: BlindMeetingText.sectionTitle(palette.ink),
              ),
              const SizedBox(height: 8),
              Text(
                '정상 참석 예정이던 분께는 다음 미팅 우선 재매칭을 드려요.',
                style: BlindMeetingText.caption(palette.inkSoft),
              ),
            ],
          ),
        );

      default:
        return BlindMeetingCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                _statusLabel(session.status),
                style: BlindMeetingText.sectionTitle(palette.ink),
              ),
              const SizedBox(height: 8),
              Text(
                '진행 상황이 바뀌면 알림을 보내드려요.',
                style: BlindMeetingText.caption(palette.inkSoft),
              ),
            ],
          ),
        );
    }
  }

  /// 24시간 / 3시간 전 참석 재확인.
  Widget _attendanceRow(
    BlindMeetingPalette palette,
    BlindMeetingSession session,
    BlindMeetingParticipant? me,
  ) {
    final startAt = session.scheduledStartAt;
    final now = DateTime.now();
    final untilStart = startAt == null
        ? const Duration(days: 365)
        : startAt.difference(now);
    final isFinalPhase = untilStart <= const Duration(hours: 3);
    final phase = isFinalPhase ? '3h' : '24h';
    final answered = isFinalPhase
        ? me?.attendanceConfirmation3h != AttendanceConfirmation.pending
        : me?.attendanceConfirmation24h != AttendanceConfirmation.pending;

    if (answered) {
      return Text(
        isFinalPhase ? '오늘 참석 확인을 완료했어요.' : '참석 확인을 완료했어요.',
        style: BlindMeetingText.caption(palette.positive),
      );
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          isFinalPhase ? '오늘 미팅 참석 준비는 괜찮으신가요?' : '내일 블라인드 취향 미팅에 참석할 수 있나요?',
          style: BlindMeetingText.body(palette.ink),
        ),
        const SizedBox(height: 8),
        BlindMeetingSecondaryButton(
          label: isFinalPhase ? '예정대로 참석해요' : '참석할게요',
          onPressed: _busy
              ? null
              : () => _run(
                  () => _repository.confirmAttendance(
                    meetingId: session.meetingId,
                    phase: phase,
                    attending: true,
                  ),
                  successNotice: '참석 확인을 보냈어요.',
                ),
        ),
        const SizedBox(height: 8),
        BlindMeetingSecondaryButton(
          label: isFinalPhase ? '문제가 생겼어요' : '참석이 어려워요',
          onPressed: _busy
              ? null
              : () => _run(
                  () => _repository.confirmAttendance(
                    meetingId: session.meetingId,
                    phase: phase,
                    attending: false,
                  ),
                  successNotice: '대체 참가자를 찾아볼게요.',
                ),
        ),
      ],
    );
  }

  Future<void> _openScheduleVote(BlindMeetingSession session) async {
    final venues = await _repository.loadVenueOptions(
      alcoholFreeOnly: session.isAlcoholFree,
    );
    if (!mounted) return;

    // 날짜 후보는 여섯 명이 신청 단계에서 공통으로 고른 날짜만 쓴다.
    // 세부 시간은 이 시트에서 정한다.
    final candidateDateKeys = session.scheduleDateCandidates;
    // analytics는 UI를 막지 않도록 await 하지 않는다.
    _analytics.log(
      BlindMeetingAnalyticsEvent.scheduleVoteOpened,
      params: {
        'meetingId': session.meetingId,
        'candidateDateCount': candidateDateKeys.length,
      },
    );
    final vote = await showBlindMeetingScheduleVoteSheet(
      context,
      candidateDateKeys: candidateDateKeys,
      venueOptions: venues
          .map(
            (v) => BlindMeetingVenueOption(
              placeId: v.placeId,
              name: v.name,
              category: v.category,
              alcoholFreeFriendly: v.alcoholFreeFriendly,
            ),
          )
          .toList(),
      initialSlotIds: session.slot == null
          ? const <String>[]
          : <String>[session.slot!.slotId],
    );
    if (vote == null || !mounted) return;

    await _run(
      () => _repository.voteSchedule(
        meetingId: session.meetingId,
        preferredSlotIds: vote.preferredSlotIds,
        preferredPlaceId: vote.preferredPlaceId,
      ),
      successNotice: '투표를 보냈어요. 전원이 투표하면 확정돼요.',
    );
    _analytics.log(
      BlindMeetingAnalyticsEvent.scheduleVoteSubmitted,
      params: {
        'meetingId': session.meetingId,
        'votedDateCount': vote.preferredSlotIds
            .map((s) => s.split('#').first)
            .toSet()
            .length,
      },
    );
  }

  Future<void> _markStamp(
    BlindMeetingSession session, {
    required bool isCheckout,
  }) async {
    final meetingId = session.meetingId;
    final confirmed = await confirmBlindMeetingSafetyStamp(
      context,
      isCheckout: isCheckout,
    );
    if (!confirmed || !mounted) return;
    var stamped = false;
    await _run(() async {
      // FND-STAMP-1: a member of the OPPOSING team has to be nearby. The
      // device does not decide who that is: it scans for the beacons the
      // server listed and sends what it observed; the server checks it.
      final userId = await _repository.currentUserId() ?? '';
      _stampPresenceUsed = true;
      final verification = await _stampVerification
          .verifyNearbyAndCaptureLocation(
            roomId: meetingId,
            promiseId: _stampBeaconScope,
            currentUserId: userId,
            promiseTime: session.scheduledStartAt,
          );
      if (!verification.isSuccess) {
        throw _StampNotVerified(verification.message);
      }
      // Only the observed beacon is sent. The location the shared check
      // captured stays on the device: the seat this stamp is written to is
      // readable by the other participants.
      await _repository.markSafetyStamp(
        meetingId: meetingId,
        phase: isCheckout ? 'goodbye' : 'meetup',
        proximity: verification.proximity?.toRequestMap(),
      );
      stamped = true;
    }, successNotice: isCheckout ? '종료 안전도장을 찍었어요.' : '도착 안전도장을 찍었어요.');
    // A refused stamp is not a completed one.
    if (!mounted || !stamped) return;
    await _analytics.log(
      isCheckout
          ? BlindMeetingAnalyticsEvent.checkoutCompleted
          : BlindMeetingAnalyticsEvent.checkinCompleted,
      params: {'meetingId': meetingId},
    );
  }

  Widget _teamSection(
    BlindMeetingPalette palette,
    String title,
    List<BlindMeetingPublicProfile> profiles, {
    required bool isMyTeam,
  }) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            Container(
              width: 6,
              height: 6,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: isMyTeam ? palette.accent : palette.accentDeep,
              ),
            ),
            const SizedBox(width: 8),
            Text(title, style: BlindMeetingText.sectionTitle(palette.ink)),
          ],
        ),
        const SizedBox(height: 12),
        if (profiles.isEmpty)
          BlindMeetingEmptyState(
            title: '프로필을 준비하고 있어요',
            description: '잠시 후 다시 확인해주세요.',
          )
        else
          for (final profile in profiles)
            BlindMeetingProfileCard(
              profile: profile,
              isMe: isMyTeam && profile.userId == _view?.me?.userId,
            ),
      ],
    );
  }

  String _statusLabel(BlindMeetingStatus status) => switch (status) {
    BlindMeetingStatus.applicationOpen => '신청 접수',
    BlindMeetingStatus.forming => '팀 구성 중',
    BlindMeetingStatus.awaitingAcceptance => '확정 준비 중',
    BlindMeetingStatus.confirmed => '미팅 확정',
    BlindMeetingStatus.chatOpen => '3:3 채팅 진행',
    BlindMeetingStatus.scheduleConfirmed => '일정 확정',
    BlindMeetingStatus.checkinOpen => '도착 안전도장',
    BlindMeetingStatus.inProgress => '미팅 진행 중',
    BlindMeetingStatus.completed => '미팅 종료',
    BlindMeetingStatus.followupOpen => '후속 선택 진행',
    BlindMeetingStatus.readOnly => '읽기 전용',
    BlindMeetingStatus.archived => '보관됨',
    BlindMeetingStatus.cancelled => '취소됨',
  };
}

/// The device-side proximity check did not pass. Shown as the action error,
/// so it prints as the check's own message.
class _StampNotVerified implements Exception {
  const _StampNotVerified(this.message);

  final String message;

  @override
  String toString() => message;
}

/// 추천 안내 배너를 한 번 노출하고 analytics 이벤트를 기록한다.
class _RecommendationBannerSlot extends StatefulWidget {
  final bool alcoholFree;
  final VoidCallback onShown;

  const _RecommendationBannerSlot({
    required this.alcoholFree,
    required this.onShown,
  });

  @override
  State<_RecommendationBannerSlot> createState() =>
      _RecommendationBannerSlotState();
}

class _RecommendationBannerSlotState extends State<_RecommendationBannerSlot> {
  @override
  void initState() {
    super.initState();
    widget.onShown();
  }

  @override
  Widget build(BuildContext context) {
    return BlindMeetingRecommendationBanner(alcoholFree: widget.alcoholFree);
  }
}
