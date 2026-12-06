import 'dart:async';

import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/chat/screens/safety_stamp_screen.dart';
import 'package:seolleyeon/features/chat/services/safety_stamp_verification_service.dart';
import 'package:seolleyeon/features/chat/utils/safety_stamp_season_pending.dart';
import 'package:seolleyeon/features/profile/models/safety_stamp_log_entry.dart';

import 'safety_stamp_test_fakes.dart';

// The stamp screen with fakes: the ordinary flow (regression for the seam
// refactor), the arrival and goodbye stamps while a season replacement is
// pending, and a group room where only a member of the OPPOSING team nearby
// counts (the fake server knows the teams; the screen does not).
//
// LOGIC VERIFIED WITH FAKES: no Firestore, no callable, no radio.

const _roomId = 'season_match1';
const _promiseId = 'p1';
const _me = 'user-a';
final DateTime _activeTime = DateTime.utc(2026, 12, 5, 9);

class _Harness {
  _Harness() {
    presence = SafetyStampPresence.detached();
    transport = FakeStampTransport(air);
    service = SafetyStampVerificationService(
      transport: transport,
      presence: presence,
      beaconSource: server.sourceFor(_me),
      captureLocation: () async => fakeLocationFix(),
    );
  }

  final air = FakeAir();

  /// The teams as the server knows them: a + c against b + d.
  final server = FakeBeaconServer(const {
    _me: 'left',
    'user-c': 'left',
    'user-b': 'right',
    'user-d': 'right',
  });
  late final SafetyStampPresence presence;
  late final FakeStampTransport transport;
  late final SafetyStampVerificationService service;
  final room = StreamController<Map<String, dynamic>?>.broadcast(sync: true);
  final promise = StreamController<Map<String, dynamic>?>.broadcast(sync: true);
  final submitted = <Map<String, Object?>>[];
  final proximities = <Map<String, dynamic>?>[];
  final logs = <SafetyStampLogEntry>[];
  final refusals = <String>[];
  Object? submitError;

  final _others = <SafetyStampPresence>[];

  /// Another participant with the stamp screen open nearby.
  Future<void> nearby(String userId) async {
    final presence = SafetyStampPresence.detached();
    _others.add(presence);
    final service = SafetyStampVerificationService(
      transport: FakeStampTransport(air),
      presence: presence,
      beaconSource: server.sourceFor(userId),
    );
    expect(
      await service.startPresence(
        roomId: _roomId,
        promiseId: _promiseId,
        currentUserId: userId,
      ),
      isTrue,
    );
  }

  SafetyStampScreenSeams get seams => SafetyStampScreenSeams(
    verificationService: service,
    roomData: (_) => room.stream,
    promiseData: (_, _) => promise.stream,
    submitStamp:
        ({
          required roomId,
          required promiseId,
          required phase,
          verification,
          proximity,
        }) async {
          proximities.add(proximity);
          submitted.add({
            'roomId': roomId,
            'promiseId': promiseId,
            'phase': phase,
            'verifier': verification?['verifierUserId'],
          });
          final error = submitError;
          if (error != null) throw error;
        },
    saveLog: (userId, entry) async => logs.add(entry),
  );

  Future<void> open(
    WidgetTester tester, {
    String partnerId = 'user-b',
    bool pending = false,
    DateTime? promiseTime,
  }) async {
    tester.view.physicalSize = const Size(1170, 2532);
    tester.view.devicePixelRatio = 3;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      MaterialApp(
        home: SafetyStampScreen(
          roomId: _roomId,
          promiseId: _promiseId,
          currentUserId: _me,
          partnerId: partnerId,
          partnerName: '상대방',
          myName: '나',
          promiseTime: promiseTime,
          pendingSeasonReplacement: pending,
          motion3dEnabled: false,
          onSubmitRefused: refusals.add,
          seams: seams,
        ),
      ),
    );
    await tester.pump();
  }

  /// Taps the stamp button and lets the scan, the submit and the stamp
  /// animation run. (The screen floats forever: never pumpAndSettle.)
  Future<void> tapStamp(WidgetTester tester) async {
    await tester.tap(find.text('도장 찍기'));
    for (var i = 0; i < 12; i++) {
      await tester.pump(const Duration(seconds: 1));
    }
  }

  Future<void> close(WidgetTester tester) async {
    await tester.pumpWidget(const SizedBox.shrink());
    await presence.resetForTest();
    for (final other in _others) {
      await other.resetForTest();
    }
    await room.close();
    await promise.close();
  }
}

FirebaseFunctionsException _refusal(String? reason) =>
    FirebaseFunctionsException(
      code: 'failed-precondition',
      message: 'refused',
      details: reason == null ? null : {'reason': reason},
    );

void main() {
  testWidgets('ordinary confirmed promise: stamps through the room mirror, '
      'as before', (tester) async {
    final h = _Harness();
    await h.nearby('user-b');
    await h.open(tester, promiseTime: _activeTime);
    h.room.add({
      'participantIds': [_me, 'user-b'],
      'activePromise': {
        'promiseId': _promiseId,
        'status': 'confirmed',
        'dateTime': _activeTime,
        'place': '신촌역',
        'participantIds': [_me, 'user-b'],
      },
    });
    await tester.pump();
    expect(find.text(safetyStampPendingReplacementNotice), findsNothing);

    await h.tapStamp(tester);

    expect(h.submitted.single, {
      'roomId': _roomId,
      'promiseId': _promiseId,
      'phase': 'meetup',
      'verifier': _me,
    });
    expect(h.logs.single.placeName, '신촌역');
    expect(h.refusals, isEmpty);
    // What was observed goes to the server as evidence: the counterpart's
    // beacon and its current token - never a user id, never a team.
    expect(h.proximities.single, {
      'serviceUuid': h.server.uuidOf(_promiseId, 'user-b'),
      'token': h.server.tokenOf(_promiseId, 'user-b'),
    });

    // The server's write comes back through the mirror.
    h.room.add({
      'participantIds': [_me, 'user-b'],
      'activePromise': {
        'promiseId': _promiseId,
        'status': 'confirmed',
        'dateTime': _activeTime,
        'participantIds': [_me, 'user-b'],
        'safetyStamp': {
          'meetupStampedUserIds': [_me],
        },
      },
    });
    await tester.pump(const Duration(seconds: 3));
    expect(find.text('도장 완료'), findsOneWidget);
    expect(h.presence.heldPromiseTime, isNotNull);
    await h.close(tester);
  });

  testWidgets('pending season replacement: the arrival stamp is offered '
      'with the notice and submitted for the meetup phase', (tester) async {
    final h = _Harness();
    await h.nearby('user-b');
    await h.open(tester, pending: true);
    // No room mirror exists while the replacement is pending.
    h.room.add({
      'participantIds': [_me, 'user-b'],
    });
    h.promise.add({'promiseId': _promiseId, 'status': 'requested'});
    await tester.pump();

    expect(find.text(safetyStampPendingReplacementNotice), findsOneWidget);
    expect(find.text('도장 찍기'), findsOneWidget);

    await h.tapStamp(tester);

    expect(h.submitted.single['phase'], 'meetup');
    expect(h.submitted.single['promiseId'], _promiseId);
    expect(h.refusals, isEmpty);
    // Shown without a mirror snapshot (an "already stamped" answer writes
    // nothing).
    expect(find.text('도장 완료'), findsOneWidget);

    // The server's write names the active time; from then on the stored
    // stamps count and the presence knows the time.
    h.promise.add({
      'promiseId': _promiseId,
      'status': 'requested',
      'safetyStamp': {
        'stampedForDateTimeMs': _activeTime.millisecondsSinceEpoch,
        'meetupStampedUserIds': [_me, 'user-b'],
      },
    });
    await tester.pump(const Duration(seconds: 3));
    expect(
      h.presence.isHeld,
      isFalse,
      reason: 'both arrived: nobody needs to find this device',
    );
    await h.close(tester);
  });

  testWidgets('pending: stale stamps of an older schedule do not block the '
      'button', (tester) async {
    final h = _Harness();
    await h.nearby('user-b');
    await h.open(tester, pending: true);
    h.room.add({
      'participantIds': [_me, 'user-b'],
    });
    h.promise.add({
      'promiseId': _promiseId,
      'status': 'requested',
      'safetyStamp': {
        'stampedForDateTimeMs': 1,
        'meetupStampedUserIds': [_me, 'user-b'],
      },
    });
    await tester.pump();

    expect(find.text('도장 찍기'), findsOneWidget);
    expect(find.text('도장 완료'), findsNothing);
    await h.close(tester);
  });

  for (final entry in <String?, String>{
    'too_early': '이전에 확정된 약속 시간 10분 전부터 만남 도장을 찍을 수 있어요.',
    'too_late': '이전에 확정된 약속의 만남 도장을 찍을 수 있는 시간이 지났어요.',
    null: '유지되고 있는 이전 확정 일정이 없어요. 새 일정이 확정되면 다시 시도해주세요.',
  }.entries) {
    testWidgets('pending: the server refuses (${entry.key}): said plainly, '
        'nothing recorded, the button works again', (tester) async {
      final h = _Harness()..submitError = _refusal(entry.key);
      await h.nearby('user-b');
      await h.open(tester, pending: true);
      h.promise.add({'promiseId': _promiseId, 'status': 'rejected'});
      await tester.pump();

      await h.tapStamp(tester);

      expect(find.text(entry.value), findsOneWidget);
      expect(h.refusals, [entry.key ?? 'no_active_schedule']);
      expect(h.logs, isEmpty);
      expect(tester.takeException(), isNull);

      await tester.tap(find.text('확인'));
      await tester.pump(const Duration(seconds: 1));
      expect(find.text('도장 찍기'), findsOneWidget);
      expect(find.text('도장 완료'), findsNothing);
      await h.close(tester);
    });
  }

  testWidgets('pending: the replacement is confirmed while the screen is '
      'open: the ordinary flow takes over', (tester) async {
    final h = _Harness();
    await h.nearby('user-b');
    await h.open(tester, pending: true);
    h.promise.add({'promiseId': _promiseId, 'status': 'requested'});
    await tester.pump();
    expect(find.text(safetyStampPendingReplacementNotice), findsOneWidget);

    h.room.add({
      'participantIds': [_me, 'user-b'],
      'activePromise': {
        'promiseId': _promiseId,
        'status': 'confirmed',
        'dateTime': _activeTime,
        'participantIds': [_me, 'user-b'],
      },
    });
    await tester.pump();

    expect(find.text(safetyStampPendingReplacementNotice), findsNothing);
    await h.close(tester);
  });

  testWidgets('group room: a member of the opposing team nearby confirms the '
      'arrival; done only when everybody stamped', (tester) async {
    final h = _Harness();
    // Only one of the others is nearby, and it is an opponent.
    await h.nearby('user-d');
    await h.open(tester, partnerId: '', pending: true);
    final participants = [_me, 'user-b', 'user-c', 'user-d'];
    h.room.add({'participantIds': participants});
    h.promise.add({'promiseId': _promiseId, 'status': 'requested'});
    await tester.pump();

    await h.tapStamp(tester);

    expect(h.submitted, hasLength(1));
    expect(
      h.proximities.single?['serviceUuid'],
      h.server.uuidOf(_promiseId, 'user-d'),
    );
    expect(find.text('도장 완료'), findsOneWidget);
    expect(
      h.presence.isHeld,
      isTrue,
      reason: 'the others still need to find this device',
    );

    h.promise.add({
      'promiseId': _promiseId,
      'status': 'requested',
      'safetyStamp': {
        'stampedForDateTimeMs': _activeTime.millisecondsSinceEpoch,
        'meetupStampedUserIds': participants,
      },
    });
    await tester.pump(const Duration(seconds: 3));
    expect(h.presence.isHeld, isFalse);
    await h.close(tester);
  });

  testWidgets('group room: only a teammate nearby is "not nearby", nothing '
      'is submitted', (tester) async {
    final h = _Harness();
    await h.nearby('user-c');
    await h.open(tester, partnerId: '', pending: true);
    h.room.add({
      'participantIds': [_me, 'user-b', 'user-c', 'user-d'],
    });
    h.promise.add({'promiseId': _promiseId, 'status': 'requested'});
    await tester.pump();

    await h.tapStamp(tester);

    expect(h.submitted, isEmpty);
    expect(h.transport.lastScanTargets, {
      h.server.uuidOf(_promiseId, 'user-b'),
      h.server.uuidOf(_promiseId, 'user-d'),
    });
    expect(find.text('안전도장을 찍을 수 없어요'), findsOneWidget);
    await h.close(tester);
  });

  testWidgets('pending, everybody arrived for the active schedule: the '
      'goodbye stamp is offered and submitted (no dead end)', (tester) async {
    final h = _Harness();
    await h.nearby('user-b');
    await h.open(tester, pending: true, promiseTime: _activeTime);
    h.room.add({
      'participantIds': [_me, 'user-b'],
    });
    h.promise.add({
      'promiseId': _promiseId,
      'status': 'requested',
      'safetyStamp': {
        'stampedForDateTimeMs': _activeTime.millisecondsSinceEpoch,
        'meetupStampedUserIds': [_me, 'user-b'],
        'meetupCompletedAt': _activeTime.add(const Duration(minutes: 5)),
      },
    });
    await tester.pump(const Duration(seconds: 3));

    // The notice speaks of the arrival stamp: not shown for the goodbye.
    expect(find.text(safetyStampPendingReplacementNotice), findsNothing);
    expect(find.text('도장 찍기'), findsOneWidget);

    await h.tapStamp(tester);

    expect(h.submitted.single['phase'], 'goodbye');
    expect(h.submitted.single['promiseId'], _promiseId);
    expect(h.refusals, isEmpty);
    expect(tester.takeException(), isNull);

    // The server recorded both goodbye stamps for the active schedule.
    h.promise.add({
      'promiseId': _promiseId,
      'status': 'requested',
      'safetyStamp': {
        'stampedForDateTimeMs': _activeTime.millisecondsSinceEpoch,
        'meetupStampedUserIds': [_me, 'user-b'],
        'goodbyeStampedUserIds': [_me, 'user-b'],
        'meetupCompletedAt': _activeTime.add(const Duration(minutes: 5)),
        'completedAt': _activeTime.add(const Duration(hours: 2)),
      },
    });
    await tester.pump(const Duration(seconds: 3));
    expect(h.presence.isHeld, isFalse);
    expect(tester.takeException(), isNull);
    await h.close(tester);
  });

  testWidgets('group room: nobody nearby is an ordinary "not nearby", '
      'nothing is submitted', (tester) async {
    final h = _Harness();
    await h.open(tester, partnerId: '', pending: true);
    h.room.add({
      'participantIds': [_me, 'user-b', 'user-c'],
    });
    h.promise.add({'promiseId': _promiseId, 'status': 'requested'});
    await tester.pump();

    await h.tapStamp(tester);

    expect(h.submitted, isEmpty);
    expect(find.text('안전도장을 찍을 수 없어요'), findsOneWidget);
    await h.close(tester);
  });
}
