// MEET-A-C1 / MEET-B-C1 (AUD-02, AUD-04, OWNER-Q-02): once a meeting's room
// is open the app offers no cancel, leave or "cannot attend" entry, and the
// server's stable refusals are shown with their own message.

import 'dart:async';
import 'dart:io';

import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_core/firebase_core.dart';
// ignore: depend_on_referenced_packages
import 'package:firebase_core_platform_interface/test.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/blind_meeting/data/blind_meeting_repository.dart';
import 'package:seolleyeon/features/blind_meeting/domain/blind_meeting_enums.dart';
import 'package:seolleyeon/features/blind_meeting/domain/blind_meeting_session.dart';
import 'package:seolleyeon/features/blind_meeting/presentation/blind_meeting_route_args.dart';
import 'package:seolleyeon/features/blind_meeting/presentation/blind_meeting_stable_refusal.dart';
import 'package:seolleyeon/features/blind_meeting/presentation/screens/blind_meeting_feedback_screen.dart';
import 'package:seolleyeon/features/blind_meeting/presentation/screens/blind_meeting_result_screen.dart';

FirebaseFunctionsException _error(Map<String, Object?>? details) =>
    FirebaseFunctionsException(
      code: 'failed-precondition',
      message: '서버가 보낸 문구',
      details: details,
    );

class _Repository extends BlindMeetingRepository {
  _Repository(this.status);

  final BlindMeetingStatus status;
  final StreamController<BlindMeetingSession?> meeting =
      StreamController<BlindMeetingSession?>.broadcast();
  Object? attendanceError;
  final List<String> attendancePhases = [];

  @override
  Future<String?> currentUserId() async => 'u1';

  @override
  Stream<BlindMeetingSession?> watchMeeting(String meetingId) => meeting.stream;

  @override
  Future<BlindMeetingRecommendationView?> loadRecommendation(
    String meetingId,
  ) async {
    return BlindMeetingRecommendationView(
      session: BlindMeetingSession(
        meetingId: meetingId,
        status: status,
        teamAUserIds: const ['u1'],
        participantIds: const ['u1'],
      ),
      viewerTeam: BlindMeetingTeam.teamA,
      myTeam: const [],
      opponentTeam: const [],
      me: const BlindMeetingParticipant(
        userId: 'u1',
        team: BlindMeetingTeam.teamA,
        status: BlindMeetingParticipantStatus.confirmed,
      ),
    );
  }

  @override
  Future<void> confirmAttendance({
    required String meetingId,
    required String phase,
  }) async {
    attendancePhases.add(phase);
    final error = attendanceError;
    if (error != null) throw error;
  }
}

// The screens show progress indicators: pumpAndSettle would never return.
Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 8; i++) {
    await tester.pump(const Duration(milliseconds: 50));
  }
}

Future<_Repository> _openResult(
  WidgetTester tester,
  BlindMeetingStatus status,
) async {
  final repository = _Repository(status);
  addTearDown(repository.meeting.close);
  await tester.pumpWidget(
    MaterialApp(
      home: BlindMeetingResultScreen(
        args: const BlindMeetingMeetingArgs(meetingId: 'm1'),
        repository: repository,
      ),
    ),
  );
  await _settle(tester);
  return repository;
}

const _exitLabels = ['참가 취소 요청', '참석이 어려워요', '문제가 생겼어요', '미팅 나가기', '나가기'];

void main() {
  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    setupFirebaseCoreMocks();
    await Firebase.initializeApp();
  });

  group('stable refusals', () {
    test('each stable code has its own message', () {
      final cases = <(Map<String, Object?>, MeetingStableRefusal)>[
        (
          {
            'code': 'CANNOT_CANCEL_ALREADY_MATCHED',
            'reason': 'meeting_room_open',
            'meetingId': 'm1',
          },
          MeetingStableRefusal.roomOpenExitForbidden,
        ),
        (
          {'reason': 'meeting_room_open_exit_forbidden'},
          MeetingStableRefusal.roomOpenExitForbidden,
        ),
        (
          {'code': 'NO_SHOW_REPORT_NOT_OPEN'},
          MeetingStableRefusal.noShowReportNotOpen,
        ),
        (
          {
            'code': 'BLIND_REAPPLICATION_BLOCKED_ACTIVE_MEETING',
            'meetingId': 'm1',
          },
          MeetingStableRefusal.reapplicationBlockedActiveMeeting,
        ),
        (
          {'detail': 'student_verification_required'},
          MeetingStableRefusal.studentVerificationRequired,
        ),
      ];
      for (final (details, refusal) in cases) {
        final error = _error(details);
        expect(meetingStableRefusalOf(error), refusal, reason: '$details');
        final message = meetingActionErrorMessage(error, fallback: 'GENERIC');
        expect(message, isNot('GENERIC'));
        expect(message, meetingStableRefusalMessage(refusal));
        // No id of the meeting and no server text in what is shown.
        expect(message, isNot(contains('m1')));
        expect(message, isNot(contains('서버가 보낸 문구')));
      }
      expect(
        MeetingStableRefusal.values
            .map(meetingStableRefusalMessage)
            .toSet()
            .length,
        MeetingStableRefusal.values.length,
      );
    });

    test('the re-application refusal says that no heart was deducted', () {
      expect(
        meetingStableRefusalMessage(
          MeetingStableRefusal.reapplicationBlockedActiveMeeting,
        ),
        contains('하트는 차감되지 않았어요'),
      );
    });

    test('no stable code: the caller keeps its own text', () {
      for (final Object error in [
        StateError('x'),
        _error(null),
        _error(const {'code': 'SOMETHING_ELSE'}),
        // The Korean message is never matched.
        FirebaseFunctionsException(
          code: 'failed-precondition',
          message: 'CANNOT_CANCEL_ALREADY_MATCHED',
        ),
      ]) {
        expect(meetingStableRefusalOf(error), isNull);
        expect(
          meetingActionErrorMessage(error, fallback: 'GENERIC'),
          'GENERIC',
        );
      }
    });
  });

  group('result screen of a matched meeting', () {
    testWidgets('offers no cancel / leave / "cannot attend" entry', (
      tester,
    ) async {
      for (final status in [
        BlindMeetingStatus.confirmed,
        BlindMeetingStatus.chatOpen,
        BlindMeetingStatus.scheduleConfirmed,
        BlindMeetingStatus.checkinOpen,
        BlindMeetingStatus.inProgress,
      ]) {
        await tester.pumpWidget(const SizedBox.shrink());
        await _openResult(tester, status);
        expect(
          find.byKey(const ValueKey('blind-meeting-open-group-chat')),
          findsOneWidget,
          reason: '$status',
        );
        for (final label in _exitLabels) {
          expect(find.text(label), findsNothing, reason: '$status / $label');
        }
      }
    });

    testWidgets('attendance can only be confirmed', (tester) async {
      final repository = await _openResult(
        tester,
        BlindMeetingStatus.scheduleConfirmed,
      );
      await tester.ensureVisible(find.text('참석할게요'));
      await tester.tap(find.text('참석할게요'));
      await tester.pump();
      await _settle(tester);
      expect(repository.attendancePhases, ['24h']);
      expect(find.text('참석 확인을 보냈어요.'), findsOneWidget);
    });

    testWidgets('a stable refusal is shown with its own message', (
      tester,
    ) async {
      final repository = await _openResult(
        tester,
        BlindMeetingStatus.scheduleConfirmed,
      );
      repository.attendanceError = _error(const {
        'code': 'CANNOT_CANCEL_ALREADY_MATCHED',
        'reason': 'meeting_room_open',
        'meetingId': 'm1',
      });
      await tester.ensureVisible(find.text('참석할게요'));
      await tester.tap(find.text('참석할게요'));
      await tester.pump();
      await _settle(tester);
      expect(
        find.text(
          meetingStableRefusalMessage(
            MeetingStableRefusal.roomOpenExitForbidden,
          ),
        ),
        findsOneWidget,
      );
      expect(find.textContaining('firebase_functions'), findsNothing);
      expect(find.textContaining('서버가 보낸 문구'), findsNothing);
    });

    testWidgets('a cancelled meeting promises no re-match', (tester) async {
      await _openResult(tester, BlindMeetingStatus.cancelled);
      expect(find.text('이번 미팅은 진행되지 않았어요'), findsOneWidget);
      expect(find.textContaining('우선 재매칭'), findsNothing);
      expect(find.textContaining('다시 신청할 수 있어요'), findsOneWidget);
    });
  });

  group('feedback screen', () {
    testWidgets('the safety report says what it does; no sanction promised', (
      tester,
    ) async {
      final repository = _Repository(BlindMeetingStatus.followupOpen);
      addTearDown(repository.meeting.close);
      await tester.pumpWidget(
        MaterialApp(
          home: BlindMeetingFeedbackScreen(
            args: const BlindMeetingMeetingArgs(meetingId: 'm1'),
            repository: repository,
          ),
        ),
      );
      await _settle(tester);
      final note = find.byKey(
        const ValueKey('blind-feedback-safety-report-note'),
      );
      await tester.scrollUntilVisible(note, 200);
      final text = tester.widget<Text>(note).data!;
      expect(text, contains('신고가 접수'));
      expect(text, contains('다시 연결되지 않아요'));
      expect(text, contains('자동으로 이루어지지는 않아요'));
      expect(text, isNot(contains('후속 연결을 막아요')));
    });
  });

  group('source contract: no exit path is left in the client', () {
    String read(String path) => File(path).readAsStringSync();

    test('the blind-meeting repository cannot ask for an exit', () {
      final source = read(
        'lib/features/blind_meeting/data/blind_meeting_repository.dart',
      );
      for (final gone in [
        'requestBlindMeetingCancellation',
        'leaveBlindMeeting',
        'respondBlindMeetingReplacementOffer',
        'blindMeetingReplacementOffers',
        "'attending': attending",
        "'attending': false",
      ]) {
        expect(source, isNot(contains(gone)), reason: gone);
      }
      // Before a match the application can still be cancelled.
      expect(source, contains('cancelBlindMeetingApplication'));
    });

    test('the chat has no "leave the meeting" entry or call', () {
      final service = read('lib/features/chat/services/chat_service.dart');
      final screen = read('lib/features/chat/screens/chat_room_screen.dart');
      final repository = read('lib/data/repositories/chat_repository.dart');
      expect(service, isNot(contains('leaveBlindMeeting')));
      expect(screen, isNot(contains('leaveBlindMeeting')));
      expect(screen, isNot(contains('onLeaveBlindMeeting')));
      expect(screen, isNot(contains('나가시겠습니까')));
      expect(screen, isNot(contains('CupertinoIcons.escape')));
      expect(repository, isNot(contains('leaveChatRoom')));
    });

    test('no Dart file calls a meeting cancel / leave callable', () {
      final offenders = <String>[];
      for (final entity in Directory('lib').listSync(recursive: true)) {
        if (entity is! File || !entity.path.endsWith('.dart')) continue;
        final source = entity.readAsStringSync();
        for (final name in [
          'cancelSeasonMeeting',
          'requestBlindMeetingCancellation',
          'leaveBlindMeeting',
          'respondBlindMeetingReplacementOffer',
        ]) {
          if (source.contains(name)) offenders.add('${entity.path}: $name');
        }
      }
      expect(offenders, isEmpty);
    });
  });
}
