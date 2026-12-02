// B-16 / RES-23: the 3:3 season / event team screens keep one Firestore
// listener across rebuilds and reopen it only when the user, team, invite or
// tab changes. The fakes hand out single-subscription streams (the request
// service's real streams are `async*`), so a screen that listens to a kept
// stream twice fails here.

import 'package:firebase_core/firebase_core.dart';
// ignore: depend_on_referenced_packages
import 'package:firebase_core_platform_interface/test.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:provider/provider.dart';
import 'package:seolleyeon/core/constants/app_colors.dart';
import 'package:seolleyeon/data/models/event/team_meeting_request_model.dart';
import 'package:seolleyeon/features/chat/providers/chat_unread_provider.dart';
import 'package:seolleyeon/features/event/models/event_team_route_args.dart';
import 'package:seolleyeon/features/event/screens/event_screen.dart';
import 'package:seolleyeon/features/event/screens/event_team_invite_response_screen.dart';
import 'package:seolleyeon/features/event/screens/team_friend_picker_screen.dart';
import 'package:seolleyeon/features/event/screens/team_requests_screen.dart';
import 'package:seolleyeon/features/event/screens/team_setup_screen.dart';
import 'package:seolleyeon/services/auth_service.dart';
import 'package:seolleyeon/services/event_team_service.dart';
import 'package:seolleyeon/services/friend_service.dart';
import 'package:seolleyeon/services/storage_service.dart';
import 'package:seolleyeon/services/team_meeting_request_service.dart';
import 'package:seolleyeon/services/user_service.dart';

import '../../support/counting_stream_source.dart';

EventTeamSetupState _team(
  String teamSetupId, {
  List<String> accepted = const ['u1'],
}) => EventTeamSetupState(
  teamSetupId: teamSetupId,
  leaderUserId: 'u1',
  acceptedUserIds: accepted,
  pendingInviteeIds: const [],
);

EventTeamInviteDoc _invite(String inviteId, {String status = 'pending'}) =>
    EventTeamInviteDoc(
      inviteId: inviteId,
      teamSetupId: 't1',
      // Empty: the invite card then needs no profile read.
      inviterUserId: '',
      inviteeUserId: 'u1',
      status: status,
    );

class _Storage extends StorageService {
  _Storage(this.userId);

  final String? userId;

  @override
  Future<String?> getAppUserId() async => userId;

  @override
  Future<String?> getEventTeamSetupDraftId(String kakaoUserId) async => null;

  @override
  Future<void> saveEventTeamSetupDraftId(
    String kakaoUserId,
    String teamSetupId,
  ) async {}

  @override
  Future<void> clearEventTeamSetupDraftId(String kakaoUserId) async {}
}

class _Auth extends AuthService {
  @override
  Future<bool> ensureCanonicalAppSession() async => true;
}

class _Users extends UserService {
  @override
  Future<Map<String, dynamic>?> getUserProfile(String kakaoUserId) async =>
      null;
}

class _EventTeam extends EventTeamService {
  final setup = CountingStreamSource<EventTeamSetupState?>();
  final invite = CountingStreamSource<EventTeamInviteDoc?>();
  final pending = CountingStreamSource<List<EventTeamInviteDoc>>();
  int profileLoads = 0;

  @override
  Stream<EventTeamSetupState?> watchTeamSetup(String teamSetupId) =>
      setup.open(first: _team(teamSetupId), emitFirst: true);

  @override
  Stream<EventTeamInviteDoc?> watchInvite(String inviteId) => invite.open(
    first: _invite(inviteId, status: 'accepted'),
    emitFirst: true,
  );

  @override
  Stream<List<EventTeamInviteDoc>> watchPendingInvitesForUser(String userId) =>
      pending.open(first: const [], emitFirst: true);

  @override
  Future<EventTeamSetupState?> resolveCurrentTeamSetupForUser(
    String userId, {
    String? preferredTeamSetupId,
  }) async => _team('t1');

  @override
  Future<List<EventTeamMemberProfile>> buildMemberProfiles({
    required EventTeamSetupState state,
    required String currentUserId,
  }) async {
    profileLoads += 1;
    return [
      for (final id in state.acceptedUserIds)
        EventTeamMemberProfile(userId: id, name: '멤버-$id', mbti: 'ENFP'),
    ];
  }

  @override
  Future<List<EventTeamMemberProfile>> buildPendingInviteProfiles({
    required EventTeamSetupState state,
  }) async => const [];
}

class _Requests extends TeamMeetingRequestService {
  final received = CountingStreamSource<List<TeamMeetingRequestDoc>>();
  final sent = CountingStreamSource<List<TeamMeetingRequestDoc>>();
  final pendingCount = CountingStreamSource<int>();

  @override
  Future<String?> resolveCurrentTeamId() async => 't1';

  @override
  Stream<List<TeamMeetingRequestDoc>> watchReceivedRequests(String teamId) =>
      received.open(first: const [], emitFirst: true);

  @override
  Stream<List<TeamMeetingRequestDoc>> watchSentRequests(String teamId) =>
      sent.open(first: const [], emitFirst: true);

  @override
  Stream<int> watchPendingReceivedCount(String teamId) =>
      pendingCount.open(first: 0, emitFirst: true);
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

  final Widget Function() builder;

  @override
  State<_Host> createState() => _HostState();
}

class _HostState extends State<_Host> {
  bool shown = true;
  final _unread = ChatUnreadProvider(roomsSource: (_) => const Stream.empty());

  void rebuild() => setState(() {});
  void show(bool value) => setState(() => shown = value);

  @override
  void dispose() {
    _unread.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) =>
      ChangeNotifierProvider<ChatUnreadProvider>.value(
        value: _unread,
        child: MaterialApp(
          theme: ThemeData(
            extensions: const <ThemeExtension<dynamic>>[SeolThemeColors.light],
          ),
          home: shown ? widget.builder() : const SizedBox.shrink(),
        ),
      );
}

// These screens show activity indicators: pumpAndSettle would never return.
Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 8; i++) {
    await tester.pump(const Duration(milliseconds: 50));
  }
}

Future<_HostState> _pump(WidgetTester tester, Widget Function() builder) async {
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

  testWidgets('event tab: rebuilds and tab switches keep one invite query', (
    tester,
  ) async {
    final eventTeam = _EventTeam();
    final host = await _pump(
      tester,
      () => EventScreen(
        onNavTap: (_) {},
        storageService: _Storage('u1'),
        eventTeamService: eventTeam,
      ),
    );
    expect(eventTeam.pending.listens, 1);

    await _rebuild(tester, host, 5);
    // The segment switch is a `setState` on the screen.
    await tester.tap(find.text('3:3 시즌 미팅'));
    await _settle(tester);
    await tester.tap(find.text('블라인드 취향 미팅'));
    await _settle(tester);
    expect(eventTeam.pending.created, 1, reason: '${eventTeam.pending}');
    expect(eventTeam.pending.listens, 1);
    expect(eventTeam.pending.cancels, 0);

    // A new invite still arrives; dismissing it rebuilds without a new query.
    eventTeam.pending.add([_invite('i1')]);
    await _settle(tester);
    expect(find.text('나중에 보기'), findsOneWidget);
    await tester.tap(find.text('나중에 보기'));
    await _settle(tester);
    expect(find.text('나중에 보기'), findsNothing);
    expect(eventTeam.pending.listens, 1, reason: '${eventTeam.pending}');

    host.show(false);
    await _settle(tester);
    expect(eventTeam.pending.active, 0);

    host.show(true);
    await _settle(tester);
    expect(eventTeam.pending.created, 2);
    expect(eventTeam.pending.active, 1);
  });

  testWidgets('event tab: no invite query without a signed-in user', (
    tester,
  ) async {
    final eventTeam = _EventTeam();
    await _pump(
      tester,
      () => EventScreen(
        onNavTap: (_) {},
        storageService: _Storage(null),
        eventTeamService: eventTeam,
      ),
    );
    expect(eventTeam.pending.created, 0);
  });

  testWidgets('invite response: one listener per invite id', (tester) async {
    final eventTeam = _EventTeam();
    var inviteId = 'i1';
    final host = await _pump(
      tester,
      () => EventTeamInviteResponseScreen(
        args: EventTeamInviteResponseArgs(inviteId: inviteId),
        eventTeamService: eventTeam,
        storageService: _Storage('u1'),
      ),
    );
    expect(find.text('이미 수락한 초대예요.'), findsOneWidget);

    await _rebuild(tester, host, 5);
    expect(eventTeam.invite.created, 1, reason: '${eventTeam.invite}');
    expect(eventTeam.invite.listens, 1);
    expect(eventTeam.invite.cancels, 0);

    eventTeam.invite.add(_invite('i1', status: 'declined'));
    await _settle(tester);
    expect(find.text('거절한 초대예요.'), findsOneWidget);

    inviteId = 'i2';
    host.rebuild();
    await _settle(tester);
    expect(eventTeam.invite.created, 2);
    expect(eventTeam.invite.cancels, 1);
    expect(eventTeam.invite.active, 1);

    host.show(false);
    await _settle(tester);
    expect(eventTeam.invite.active, 0);
  });

  testWidgets('team friend picker: selections keep the team and friend '
      'listeners', (tester) async {
    final eventTeam = _EventTeam();
    final friends = _Friends();
    var teamSetupId = 't1';
    final host = await _pump(
      tester,
      () => TeamFriendPickerScreen(
        args: TeamFriendPickerArgs(teamSetupId: teamSetupId),
        authService: _Auth(),
        storageService: _Storage('u1'),
        friendService: friends,
        eventTeamService: eventTeam,
      ),
    );
    expect(find.text('친구f1'), findsOneWidget);

    await _rebuild(tester, host, 5);
    await tester.tap(find.text('친구f1'));
    await _settle(tester);
    await tester.tap(find.text('친구f2'));
    await _settle(tester);
    expect(eventTeam.setup.created, 1, reason: '${eventTeam.setup}');
    expect(eventTeam.setup.listens, 1);
    expect(eventTeam.setup.cancels, 0);
    expect(friends.items.created, 1, reason: '${friends.items}');
    expect(friends.items.listens, 1);

    teamSetupId = 't2';
    host.rebuild();
    await _settle(tester);
    expect(eventTeam.setup.created, 2);
    expect(eventTeam.setup.cancels, 1);
    expect(eventTeam.setup.active, 1);
    expect(friends.items.listens, 1, reason: 'same user, same friend list');

    host.show(false);
    await _settle(tester);
    expect(eventTeam.setup.active, 0);
    expect(friends.items.active, 0);
  });

  testWidgets('team requests: one listener for the tab on screen', (
    tester,
  ) async {
    final requests = _Requests();
    final host = await _pump(
      tester,
      () => TeamRequestsScreen(service: requests),
    );
    expect(find.textContaining('받은 요청이 아직 없어요'), findsOneWidget);

    await _rebuild(tester, host, 5);
    expect(requests.received.created, 1, reason: '${requests.received}');
    expect(requests.received.listens, 1);
    expect(requests.sent.created, 0, reason: 'the hidden tab is not queried');

    // The other tab is another query: the first one is closed.
    await tester.tap(find.text('보낸 요청'));
    await _settle(tester);
    expect(find.textContaining('보낸 요청이 아직 없어요'), findsOneWidget);
    expect(requests.received.active, 0);
    expect(requests.sent.created, 1);
    expect(requests.sent.active, 1);

    await _rebuild(tester, host, 5);
    expect(requests.sent.listens, 1, reason: '${requests.sent}');

    // Back again: a new stream, never a second listen on the closed one.
    await tester.tap(find.text('받은 요청'));
    await _settle(tester);
    expect(requests.received.created, 2);
    expect(requests.received.active, 1);
    expect(requests.sent.active, 0);

    host.show(false);
    await _settle(tester);
    expect(requests.received.active, 0);
  });

  testWidgets('team setup: rebuilds keep the team listeners, the badge query '
      'and the loaded profiles', (tester) async {
    final eventTeam = _EventTeam();
    final requests = _Requests();
    final host = await _pump(
      tester,
      () => TeamSetupScreen(
        storageService: _Storage('u1'),
        authService: _Auth(),
        userService: _Users(),
        eventTeamService: eventTeam,
        requestService: requests,
      ),
    );
    expect(find.text('멤버-u1'), findsOneWidget);
    // The member slots and the bottom button each follow the team document.
    expect(eventTeam.setup.listens, 2);
    expect(requests.pendingCount.listens, 1);
    expect(eventTeam.profileLoads, 1);

    await _rebuild(tester, host, 5);
    expect(eventTeam.setup.created, 2, reason: '${eventTeam.setup}');
    expect(eventTeam.setup.listens, 2);
    expect(eventTeam.setup.cancels, 0);
    expect(
      requests.pendingCount.created,
      1,
      reason: '${requests.pendingCount}',
    );
    expect(requests.pendingCount.listens, 1);
    expect(eventTeam.profileLoads, 1, reason: 'one load per team state');

    // A member joins: both listeners get it and the profiles load once more.
    eventTeam.setup.add(_team('t1', accepted: const ['u1', 'u2']));
    await _settle(tester);
    expect(find.text('멤버-u2'), findsOneWidget);
    expect(eventTeam.profileLoads, 2);
    expect(eventTeam.setup.listens, 2);

    host.show(false);
    await _settle(tester);
    expect(eventTeam.setup.active, 0);
    expect(requests.pendingCount.active, 0);
  });
}
