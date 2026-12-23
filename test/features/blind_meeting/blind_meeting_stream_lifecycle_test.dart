// B-16 / RES-23: the 3:3 blind preference meeting screens keep one Firestore
// listener across rebuilds and reopen it only when the party / meeting id
// changes. The fakes hand out single-subscription streams, so a screen that
// listens to a kept stream twice fails here.

import 'dart:async';

import 'package:firebase_core/firebase_core.dart';
// ignore: depend_on_referenced_packages
import 'package:firebase_core_platform_interface/test.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/blind_meeting/data/blind_meeting_repository.dart';
import 'package:seolleyeon/features/blind_meeting/domain/blind_meeting_application.dart';
import 'package:seolleyeon/features/blind_meeting/domain/blind_meeting_enums.dart';
import 'package:seolleyeon/features/blind_meeting/domain/blind_meeting_party.dart';
import 'package:seolleyeon/features/blind_meeting/domain/blind_meeting_session.dart';
import 'package:seolleyeon/features/blind_meeting/presentation/blind_meeting_route_args.dart';
import 'package:seolleyeon/features/blind_meeting/presentation/screens/blind_meeting_party_friend_picker_screen.dart';
import 'package:seolleyeon/features/blind_meeting/presentation/screens/blind_meeting_party_screen.dart';
import 'package:seolleyeon/features/blind_meeting/presentation/screens/blind_meeting_result_screen.dart';
import 'package:seolleyeon/features/blind_meeting/presentation/screens/blind_meeting_waiting_screen.dart';
import 'package:seolleyeon/services/auth_service.dart';
import 'package:seolleyeon/services/friend_service.dart';

import '../../support/counting_stream_source.dart';

BlindMeetingParty _party(
  String partyId, {
  List<String> accepted = const ['u1'],
  List<String> completed = const [],
}) => BlindMeetingParty(
  partyId: partyId,
  leaderUserId: 'u1',
  acceptedUserIds: accepted,
  pendingInviteeIds: const [],
  completedApplicationUserIds: completed,
  status: BlindMeetingPartyStatus.forming,
  rosterVersion: 1,
  meetingId: null,
  memberProfiles: {
    for (final id in accepted)
      id: BlindMeetingPartyMemberProfile(
        userId: id,
        nickname: '멤버$id',
        profileImageUrl: '',
        mbti: 'ENFP',
      ),
  },
);

BlindMeetingSession _session(String meetingId, BlindMeetingStatus status) =>
    BlindMeetingSession(
      meetingId: meetingId,
      status: status,
      teamAUserIds: const ['u1'],
      participantIds: const ['u1'],
    );

BlindMeetingApplication _application({
  required BlindMeetingMatchingStage stage,
  String? partyId,
  int waitedMinutes = 0,
}) => BlindMeetingApplication(
  userId: 'u1',
  status: BlindMeetingParticipantStatus.applied,
  stage: stage,
  requestedDateKeys: const ['2026-08-11'],
  partyId: partyId,
  partyMemberIds: const ['u1', 'u2'],
  waitedMinutes: waitedMinutes,
);

class _Repository extends BlindMeetingRepository {
  final party = CountingStreamSource<BlindMeetingParty?>();
  final meeting = CountingStreamSource<BlindMeetingSession?>();
  final applications = StreamController<BlindMeetingApplication?>.broadcast();

  String currentPartyId = 'p1';
  int recommendationLoads = 0;
  BlindMeetingStatus loadedStatus = BlindMeetingStatus.confirmed;
  Object? lockError;

  @override
  Future<String?> currentUserId() async => 'u1';

  @override
  Future<BlindMeetingApplication?> loadMyApplication() async => null;

  @override
  Stream<BlindMeetingApplication?> watchMyApplication() => applications.stream;

  @override
  Stream<List<BlindMeetingPartyInvite>> watchPendingPartyInvites() =>
      Stream.value(const []);

  @override
  Future<BlindMeetingParty?> loadCurrentParty() async => _party(currentPartyId);

  @override
  Stream<BlindMeetingParty?> watchParty(String partyId) =>
      party.open(first: _party(partyId), emitFirst: true);

  @override
  Future<void> lockParty(String partyId) async {
    final error = lockError;
    if (error != null) throw error;
  }

  @override
  Stream<BlindMeetingSession?> watchMeeting(String meetingId) => meeting.open();

  @override
  Future<BlindMeetingRecommendationView?> loadRecommendation(
    String meetingId,
  ) async {
    recommendationLoads += 1;
    return BlindMeetingRecommendationView(
      session: _session(meetingId, loadedStatus),
      viewerTeam: BlindMeetingTeam.teamA,
      myTeam: const [],
      opponentTeam: const [],
      // A seat whose attendance reminder is still unanswered: "참석할게요" is
      // the action the result-screen tests run.
      me: const BlindMeetingParticipant(
        userId: 'u1',
        team: BlindMeetingTeam.teamA,
        status: BlindMeetingParticipantStatus.confirmed,
      ),
    );
  }

  int attendanceConfirmations = 0;

  @override
  Future<void> confirmAttendance({
    required String meetingId,
    required String phase,
  }) async {
    attendanceConfirmations += 1;
  }
}

class _Auth extends AuthService {
  @override
  Future<bool> ensureCanonicalAppSession() async => true;
}

class _Friends extends FriendService {
  final items = CountingStreamSource<List<FriendListItem>>();

  @override
  Stream<List<FriendListItem>> watchFriendItems(String userId) => items.open(
    first: [
      for (final id in ['f1', 'f2'])
        FriendListItem(
          friendUserId: id,
          pairId: 'pair-$id',
          createdAt: DateTime(2026, 9, 5),
          name: '친구$id',
          imageUrl: '',
          universityName: '연세대학교',
          major: '컴퓨터과학',
        ),
    ],
    emitFirst: true,
  );
}

/// Rebuilds its child with a fresh widget instance, as a parent `setState`
/// does.
class _Host extends StatefulWidget {
  const _Host({required this.builder});

  final Widget Function(int generation) builder;

  @override
  State<_Host> createState() => _HostState();
}

class _HostState extends State<_Host> {
  int generation = 0;
  bool shown = true;

  void rebuild() => setState(() {});
  void bump() => setState(() => generation += 1);
  void show(bool value) => setState(() => shown = value);

  @override
  Widget build(BuildContext context) => MaterialApp(
    home: shown ? widget.builder(generation) : const SizedBox.shrink(),
  );
}

// These screens show progress indicators: pumpAndSettle would never return.
Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 8; i++) {
    await tester.pump(const Duration(milliseconds: 50));
  }
}

Future<_HostState> _pump(
  WidgetTester tester,
  Widget Function(int generation) builder,
) async {
  await tester.pumpWidget(_Host(builder: builder));
  await _settle(tester);
  return tester.state<_HostState>(find.byType(_Host));
}

Future<void> _rebuild(WidgetTester tester, _HostState host, int times) async {
  for (var i = 0; i < times; i++) {
    host.rebuild();
    await tester.pump();
  }
}

void main() {
  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    setupFirebaseCoreMocks();
    await Firebase.initializeApp();
  });

  group('party screen', () {
    testWidgets('rebuilds and the busy flag keep one party listener', (
      tester,
    ) async {
      final repository = _Repository()..lockError = StateError('잠금 실패');
      addTearDown(repository.applications.close);
      final host = await _pump(
        tester,
        (_) => BlindMeetingPartyScreen(repository: repository),
      );
      expect(find.text('혼자 DNA 작성하기'), findsOneWidget);

      await _rebuild(tester, host, 5);
      expect(repository.party.created, 1, reason: '${repository.party}');
      expect(repository.party.listens, 1);
      expect(repository.party.cancels, 0);

      // `_busy` goes true and back, `_error` is set.
      await tester.tap(find.text('혼자 DNA 작성하기'));
      await _settle(tester);
      expect(find.textContaining('잠금 실패'), findsOneWidget);
      expect(repository.party.listens, 1, reason: '${repository.party}');
      expect(repository.party.cancels, 0);

      // Data still arrives on the kept listener.
      repository.party.add(_party('p1', accepted: const ['u1', 'u2']));
      await _settle(tester);
      expect(find.text('2명으로 DNA 작성하기'), findsOneWidget);

      host.show(false);
      await _settle(tester);
      expect(repository.party.active, 0, reason: 'dispose cancels');

      // Re-entry opens a listener of its own.
      host.show(true);
      await _settle(tester);
      expect(repository.party.created, 2);
      expect(repository.party.active, 1);
    });
  });

  group('party friend picker', () {
    testWidgets('selecting friends keeps the party and friend listeners', (
      tester,
    ) async {
      final repository = _Repository();
      addTearDown(repository.applications.close);
      final friends = _Friends();
      var partyId = 'p1';
      final host = await _pump(
        tester,
        (_) => BlindMeetingPartyFriendPickerScreen(
          partyId: partyId,
          repository: repository,
          authService: _Auth(),
          friendService: friends,
          firebaseUid: () => 'u1',
        ),
      );
      expect(find.text('친구f1'), findsOneWidget);
      expect(repository.party.listens, 1);
      expect(friends.items.listens, 1);

      await _rebuild(tester, host, 5);
      // Each selection is a `setState` on the screen.
      await tester.tap(find.text('친구f1'));
      await _settle(tester);
      await tester.tap(find.text('친구f2'));
      await _settle(tester);

      expect(repository.party.created, 1, reason: '${repository.party}');
      expect(repository.party.listens, 1);
      expect(repository.party.cancels, 0);
      expect(friends.items.created, 1, reason: '${friends.items}');
      expect(friends.items.listens, 1);
      expect(friends.items.cancels, 0);

      // Another party is another document: the old listener must go.
      partyId = 'p2';
      host.rebuild();
      await _settle(tester);
      expect(repository.party.created, 2);
      expect(repository.party.cancels, 1);
      expect(repository.party.active, 1);
      expect(friends.items.listens, 1, reason: 'same user, same friend list');

      host.show(false);
      await _settle(tester);
      expect(repository.party.active, 0);
      expect(friends.items.active, 0);
    });
  });

  // REPLACED (MEET-A-C1 / AUD-02): both tests used the "참가 취소 요청" button
  // of a matched meeting as their visibility probe and as the action that
  // reloads the view (`find.text('참가 취소 요청')`, tap ->
  // `requestCancellation`). A matched meeting has no cancellation entry any
  // more, so the probe is the group-chat button of the same card and the
  // action is the attendance confirmation ("참석할게요"). Every listener /
  // reload assertion is unchanged; the first test now also pins that the
  // cancellation entry is gone.
  const groupChatButton = ValueKey('blind-meeting-open-group-chat');

  group('result screen', () {
    testWidgets('rebuilds and the reload after an action keep one listener', (
      tester,
    ) async {
      final repository = _Repository()
        ..loadedStatus = BlindMeetingStatus.scheduleConfirmed;
      addTearDown(repository.applications.close);
      var meetingId = 'm1';
      final host = await _pump(
        tester,
        (_) => BlindMeetingResultScreen(
          args: BlindMeetingMeetingArgs(meetingId: meetingId),
          repository: repository,
        ),
      );
      expect(find.byKey(groupChatButton), findsOneWidget);
      expect(find.text('참가 취소 요청'), findsNothing);
      expect(repository.meeting.listens, 1);

      await _rebuild(tester, host, 5);
      expect(repository.meeting.created, 1, reason: '${repository.meeting}');
      expect(repository.meeting.listens, 1);

      // The action reloads the view: `_loading` goes true (spinner) and back.
      await tester.ensureVisible(find.text('참석할게요'));
      await tester.tap(find.text('참석할게요'));
      await tester.pump();
      await _settle(tester);
      expect(repository.attendanceConfirmations, 1);
      expect(repository.recommendationLoads, 2);
      expect(repository.meeting.created, 1, reason: '${repository.meeting}');
      expect(repository.meeting.listens, 1);
      expect(repository.meeting.cancels, 0);

      // A status change still arrives on the kept listener.
      repository.meeting.add(_session('m1', BlindMeetingStatus.archived));
      await _settle(tester);
      expect(find.byKey(groupChatButton), findsNothing);

      // Another meeting id: the old listener is cancelled, a new one opened.
      meetingId = 'm2';
      host.rebuild();
      await _settle(tester);
      expect(repository.meeting.created, 2);
      expect(repository.meeting.cancels, 1);
      expect(repository.meeting.active, 1);

      host.show(false);
      await _settle(tester);
      expect(repository.meeting.active, 0);
    });

    testWidgets('a view reloaded after the last event is not shown stale', (
      tester,
    ) async {
      final repository = _Repository()
        ..loadedStatus = BlindMeetingStatus.scheduleConfirmed;
      addTearDown(repository.applications.close);
      await _pump(
        tester,
        (_) => BlindMeetingResultScreen(
          args: const BlindMeetingMeetingArgs(meetingId: 'm1'),
          repository: repository,
        ),
      );
      repository.meeting.add(
        _session('m1', BlindMeetingStatus.scheduleConfirmed),
      );
      await _settle(tester);
      expect(find.byKey(groupChatButton), findsOneWidget);

      // The action changes the meeting; the reload reads the new state before
      // the listener reports it. The kept listener's older event must not
      // win over the reloaded view.
      repository.loadedStatus = BlindMeetingStatus.archived;
      await tester.ensureVisible(find.text('참석할게요'));
      await tester.tap(find.text('참석할게요'));
      await tester.pump();
      await _settle(tester);
      expect(repository.recommendationLoads, 2);
      expect(find.byKey(groupChatButton), findsNothing);

      // A later event is newer than the view again.
      repository.meeting.add(
        _session('m1', BlindMeetingStatus.scheduleConfirmed),
      );
      await _settle(tester);
      expect(find.byKey(groupChatButton), findsOneWidget);
      expect(repository.meeting.listens, 1);
    });
  });

  group('waiting screen', () {
    testWidgets('application events keep one party listener', (tester) async {
      final repository = _Repository();
      addTearDown(repository.applications.close);
      final host = await _pump(
        tester,
        (_) => BlindMeetingWaitingScreen(repository: repository),
      );

      repository.applications.add(
        _application(
          stage: BlindMeetingMatchingStage.waitingForPartyMembers,
          partyId: 'p1',
        ),
      );
      await _settle(tester);
      expect(find.text('0/1명 날짜 신청 완료'), findsOneWidget);
      expect(repository.party.listens, 1);

      // Every application event rebuilds the content around the card.
      for (var minutes = 1; minutes <= 5; minutes++) {
        repository.applications.add(
          _application(
            stage: BlindMeetingMatchingStage.waitingForPartyMembers,
            partyId: 'p1',
            waitedMinutes: minutes,
          ),
        );
        await _settle(tester);
      }
      await _rebuild(tester, host, 5);
      expect(repository.party.created, 1, reason: '${repository.party}');
      expect(repository.party.listens, 1);
      expect(repository.party.cancels, 0);

      repository.party.add(
        _party('p1', accepted: const ['u1', 'u2'], completed: const ['u1']),
      );
      await _settle(tester);
      expect(find.text('1/2명 날짜 신청 완료'), findsOneWidget);

      // Another party id is another document.
      repository.applications.add(
        _application(
          stage: BlindMeetingMatchingStage.waitingForPartyMembers,
          partyId: 'p2',
        ),
      );
      await _settle(tester);
      expect(repository.party.created, 2);
      expect(repository.party.cancels, 1);
      expect(repository.party.active, 1);

      // The card leaves the screen: nothing keeps listening to the party.
      repository.applications.add(
        _application(
          stage: BlindMeetingMatchingStage.searchingCandidates,
          partyId: 'p2',
        ),
      );
      await _settle(tester);
      expect(repository.party.active, 0);

      // It comes back: a new listener, never a second listen on the old
      // stream.
      repository.applications.add(
        _application(
          stage: BlindMeetingMatchingStage.waitingForPartyMembers,
          partyId: 'p2',
        ),
      );
      await _settle(tester);
      expect(repository.party.created, 3);
      expect(repository.party.active, 1);

      host.show(false);
      await _settle(tester);
      expect(repository.party.active, 0);
    });
  });
}
