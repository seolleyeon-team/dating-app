// FND-STAMP-1: the blind 3:3 meeting's own safety stamp needs a member of the
// OPPOSING team nearby. The screen uses the 1:1 stamp's proximity service
// (no second copy of the radio code); only the beacon plan comes from the
// meeting's own action.
//
// LOGIC VERIFIED WITH FAKES / REAL DEVICE NOT VERIFIED: the radio is the fake
// shared "air" of the 1:1 stamp tests and the plan is FakeBeaconServer's.
// Who is eligible and whether the evidence is valid is the server's decision,
// covered by functions/src/blindMeeting/stampProximity.emulator-test.ts.

import 'package:firebase_core/firebase_core.dart';
// ignore: depend_on_referenced_packages
import 'package:firebase_core_platform_interface/test.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/blind_meeting/data/blind_meeting_analytics.dart';
import 'package:seolleyeon/features/blind_meeting/data/blind_meeting_repository.dart';
import 'package:seolleyeon/features/blind_meeting/domain/blind_meeting_enums.dart';
import 'package:seolleyeon/features/blind_meeting/domain/blind_meeting_session.dart';
import 'package:seolleyeon/features/blind_meeting/presentation/blind_meeting_route_args.dart';
import 'package:seolleyeon/features/blind_meeting/presentation/screens/blind_meeting_result_screen.dart';
import 'package:seolleyeon/features/chat/services/safety_stamp_verification_service.dart';

import '../chat/safety_stamp_test_fakes.dart';

const _meeting = 'm1';

/// The scope the screen asks its plan for (the server's name for it).
const _scope = 'blind_meeting_stamp';

/// 3:3: a1 a2 a3 against b1 b2 b3. The screen under test is a1's.
const Map<String, String> _teams = {
  'a1': 'A',
  'a2': 'A',
  'a3': 'A',
  'b1': 'B',
  'b2': 'B',
  'b3': 'B',
};

class _Sink implements BlindMeetingAnalyticsSink {
  final events = <String>[];

  @override
  Future<void> send(String event, Map<String, dynamic> params) async {
    events.add(event);
  }
}

class _Repository extends BlindMeetingRepository {
  _Repository(this.server);

  final FakeBeaconServer server;
  BlindMeetingStatus status = BlindMeetingStatus.scheduleConfirmed;
  bool checkedIn = false;
  Object? stampError;
  final prepareCalls = <Map<String, String>>[];
  final stampCalls = <Map<String, dynamic>>[];

  @override
  Future<String?> currentUserId() async => 'a1';

  @override
  Stream<BlindMeetingSession?> watchMeeting(String meetingId) =>
      const Stream<BlindMeetingSession?>.empty();

  @override
  Future<BlindMeetingRecommendationView?> loadRecommendation(
    String meetingId,
  ) async {
    return BlindMeetingRecommendationView(
      session: BlindMeetingSession(
        meetingId: meetingId,
        status: status,
        teamAUserIds: const ['a1', 'a2', 'a3'],
        participantIds: _teams.keys.toList(),
      ),
      viewerTeam: BlindMeetingTeam.teamA,
      myTeam: const [],
      opponentTeam: const [],
      me: BlindMeetingParticipant(
        userId: 'a1',
        team: BlindMeetingTeam.teamA,
        status: BlindMeetingParticipantStatus.confirmed,
        checkedIn: checkedIn,
      ),
    );
  }

  /// The server's answer, in the shape the callable returns it.
  @override
  Future<Map<String, dynamic>> prepareSafetyStampProximity({
    required String meetingId,
    required String platform,
  }) async {
    prepareCalls.add({'meetingId': meetingId, 'platform': platform});
    final plan = server.planFor(_scope, 'a1');
    return {
      'ok': true,
      'version': 1,
      'mode': 'team',
      'self': {'serviceUuid': plan.selfServiceUuid, 'token': plan.selfToken},
      'targets': plan.targetServiceUuids.toList(),
      'refreshAfterMs': plan.refreshAfter.inMilliseconds,
    };
  }

  @override
  Future<void> markSafetyStamp({
    required String meetingId,
    required String phase,
    Map<String, dynamic>? verification,
    Map<String, dynamic>? proximity,
  }) async {
    stampCalls.add({
      'meetingId': meetingId,
      'phase': phase,
      'verification': verification,
      'proximity': proximity,
    });
    final error = stampError;
    if (error != null) throw error;
    checkedIn = true;
  }
}

/// Another participant's phone with the meeting screen open.
class _Phone {
  _Phone(FakeAir air, FakeBeaconServer server, this.userId)
    : transport = FakeStampTransport(air) {
    service = SafetyStampVerificationService(
      transport: transport,
      presence: SafetyStampPresence.detached(),
      beaconSource: server.sourceFor(userId),
      captureLocation: () async => fakeLocationFix(),
    );
  }

  final String userId;
  final FakeStampTransport transport;
  late final SafetyStampVerificationService service;

  Future<bool> open() => service.startPresence(
    roomId: _meeting,
    promiseId: _scope,
    currentUserId: userId,
  );
}

class _Scene {
  _Scene() {
    repository = _Repository(server);
    mine = FakeStampTransport(air);
    analytics = BlindMeetingAnalytics(sink: sink);
  }

  final air = FakeAir();
  final server = FakeBeaconServer(_teams);
  final sink = _Sink();
  final phones = <_Phone>[];
  late final _Repository repository;
  late final FakeStampTransport mine;
  late final BlindMeetingAnalytics analytics;
  SafetyStampVerificationService? service;

  Future<_Phone> nearby(String userId) async {
    final phone = _Phone(air, server, userId);
    phones.add(phone);
    expect(await phone.open(), isTrue);
    return phone;
  }

  Widget screen() => MaterialApp(
    home: BlindMeetingResultScreen(
      args: const BlindMeetingMeetingArgs(meetingId: _meeting),
      repository: repository,
      analytics: analytics,
      stampVerificationBuilder: (beaconSource) =>
          service = SafetyStampVerificationService(
            transport: mine,
            presence: SafetyStampPresence.detached(),
            beaconSource: beaconSource,
            captureLocation: () async => fakeLocationFix(),
            scanTimeout: const Duration(milliseconds: 200),
          ),
    ),
  );

  /// Stops every hold timer, so the test ends without pending timers.
  Future<void> release() async {
    await service?.completePresence();
    for (final phone in phones) {
      await phone.service.completePresence();
    }
  }
}

// The screen shows progress indicators: pumpAndSettle would never return.
Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 10; i++) {
    await tester.pump(const Duration(milliseconds: 50));
  }
}

Future<void> _tapArrivalStamp(WidgetTester tester) async {
  await tester.ensureVisible(find.text('도착 안전도장 찍기'));
  await tester.tap(find.text('도착 안전도장 찍기'));
  await _settle(tester);
  // The confirmation dialog.
  await tester.tap(find.text('안전도장 찍기'));
  await _settle(tester);
}

void main() {
  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    setupFirebaseCoreMocks();
    await Firebase.initializeApp();
  });

  testWidgets('only a teammate nearby: nothing is sent, nothing is counted', (
    tester,
  ) async {
    final scene = _Scene();
    await scene.nearby('a2');
    await tester.pumpWidget(scene.screen());
    await _settle(tester);

    await _tapArrivalStamp(tester);

    // The scan asked for the opposing team's beacons only.
    expect(scene.mine.lastScanTargets, {
      for (final id in ['b1', 'b2', 'b3']) scene.server.uuidOf(_scope, id),
    });
    expect(scene.repository.stampCalls, isEmpty);
    expect(find.textContaining('상대방이 충분히 가까이 있어야'), findsOneWidget);
    expect(find.text('도착 안전도장을 찍었어요.'), findsNothing);
    expect(
      scene.sink.events,
      isNot(contains('blind_meeting_checkin_completed')),
    );
    await scene.release();
  });

  testWidgets(
    'a member of the opposing team nearby: the observed beacon is sent, and nothing else',
    (tester) async {
      final scene = _Scene();
      await scene.nearby('a2');
      await scene.nearby('b2');
      await tester.pumpWidget(scene.screen());
      await _settle(tester);

      await _tapArrivalStamp(tester);

      expect(scene.repository.stampCalls, hasLength(1));
      final call = scene.repository.stampCalls.single;
      expect(call['meetingId'], _meeting);
      expect(call['phase'], 'meetup');
      expect(call['proximity'], {
        'serviceUuid': scene.server.uuidOf(_scope, 'b2'),
        'token': scene.server.tokenOf(_scope, 'b2'),
      });
      // No location and no client verdict: the seat is readable by the
      // other participants, and the server writes its own verdict.
      expect(call['verification'], isNull);
      expect(scene.repository.prepareCalls.first, {
        'meetingId': _meeting,
        'platform': 'android',
      });
      expect(find.text('도착 안전도장을 찍었어요.'), findsOneWidget);
      expect(find.text('도착 안전도장 완료'), findsOneWidget);
      expect(scene.sink.events, contains('blind_meeting_checkin_completed'));
      await scene.release();
    },
  );

  testWidgets('the server refuses: its message is shown, nothing is counted', (
    tester,
  ) async {
    final scene = _Scene();
    scene.repository.stampError = StateError('상대방이 가까이 있는 것이 확인되지 않았어요.');
    await scene.nearby('b1');
    await tester.pumpWidget(scene.screen());
    await _settle(tester);

    await _tapArrivalStamp(tester);

    expect(scene.repository.stampCalls, hasLength(1));
    expect(find.textContaining('상대방이 가까이 있는 것이 확인되지 않았어요.'), findsOneWidget);
    expect(find.text('도착 안전도장을 찍었어요.'), findsNothing);
    expect(find.text('도착 안전도장 찍기'), findsOneWidget);
    expect(
      scene.sink.events,
      isNot(contains('blind_meeting_checkin_completed')),
    );
    await scene.release();
  });

  testWidgets(
    'the device is discoverable while the stamp buttons are shown, without a prompt',
    (tester) async {
      final scene = _Scene();
      await tester.pumpWidget(scene.screen());
      await _settle(tester);

      expect(scene.mine.advertising, isTrue);
      expect(scene.mine.serviceUuid, scene.server.uuidOf(_scope, 'a1'));
      expect(scene.mine.token, scene.server.tokenOf(_scope, 'a1'));
      expect(scene.mine.permissionPrompts, 0);
      expect(scene.mine.bluetoothPrompts, 0);
      expect(scene.mine.scanStarts, 0);
      await scene.release();
    },
  );

  testWidgets('no beacon before the stamp phase, and none without permission', (
    tester,
  ) async {
    final early = _Scene()..repository.status = BlindMeetingStatus.confirmed;
    await tester.pumpWidget(early.screen());
    await _settle(tester);
    expect(early.service, isNull, reason: 'the check is not even created');
    expect(early.repository.prepareCalls, isEmpty);
    expect(early.mine.advertising, isFalse);

    // A new screen (the state of the first one is not reused).
    await tester.pumpWidget(const SizedBox.shrink());
    final denied = _Scene()..mine.permissionGranted = false;
    await tester.pumpWidget(denied.screen());
    await _settle(tester);
    expect(denied.repository.prepareCalls, isEmpty);
    expect(denied.mine.advertising, isFalse);
    expect(denied.mine.permissionPrompts, 0);
    await denied.release();
  });
}
