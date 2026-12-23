// T11 / FND-C3-2 (MEET-B-C4): closing the stamp screen in the middle of a
// stamp animation cancels the animation's ticker. The three awaited
// `forward(from: 0).orCancel` calls of the screen must not let that
// `TickerCanceled` surface as an unhandled error.
//
// Negative control (observed 2026-12-23, see the K9 entry of the round's
// report): with the `try { ... } catch (_) { return; }` around the awaited
// `.orCancel` of the preview path removed, the first test below fails with
// `TickerCanceled`.

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/chat/screens/safety_stamp_screen.dart';
import 'package:seolleyeon/features/chat/services/safety_stamp_verification_service.dart';

import 'features/chat/safety_stamp_test_fakes.dart';

const _roomId = 'room1';
const _promiseId = 'p1';
const _me = 'user-a';
const _partner = 'user-b';
final DateTime _promiseTime = DateTime.utc(2026, 12, 5, 9);

Map<String, dynamic> _room(List<String> stamped) => <String, dynamic>{
  'participantIds': [_me, _partner],
  'activePromise': <String, dynamic>{
    'promiseId': _promiseId,
    'status': 'confirmed',
    'dateTime': _promiseTime,
    'place': '신촌역',
    'participantIds': [_me, _partner],
    if (stamped.isNotEmpty)
      'safetyStamp': <String, dynamic>{'meetupStampedUserIds': stamped},
  },
};

void _phone(WidgetTester tester) {
  tester.view.physicalSize = const Size(390, 844);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
}

void main() {
  testWidgets('preview path: disposed while the stamp animation runs', (
    tester,
  ) async {
    _phone(tester);
    await tester.pumpWidget(
      const MaterialApp(
        home: SafetyStampScreen(
          roomId: '',
          promiseId: '',
          currentUserId: 'preview-me',
          partnerId: 'preview-partner',
          partnerName: '상대방',
          myName: '나',
          motionPreviewMode: true,
          motion3dEnabled: false,
        ),
      ),
    );

    await tester.tap(find.text('도장 찍기'));
    await tester.pump();
    // The 180 ms delay has passed and `_myStampController.forward` runs.
    await tester.pump(const Duration(milliseconds: 200));
    expect(tester.hasRunningAnimations, isTrue);

    // Dispose mid-animation.
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));

    expect(tester.takeException(), isNull);
  });

  testWidgets('stream path: disposed while the stamps of both sides animate', (
    tester,
  ) async {
    _phone(tester);
    final presence = SafetyStampPresence.detached();
    final server = FakeBeaconServer(const {_me: 'left', _partner: 'right'});
    final service = SafetyStampVerificationService(
      transport: FakeStampTransport(FakeAir()),
      presence: presence,
      beaconSource: server.sourceFor(_me),
      captureLocation: () async => fakeLocationFix(),
    );
    final room = StreamController<Map<String, dynamic>?>.broadcast(sync: true);
    final promise = StreamController<Map<String, dynamic>?>.broadcast(
      sync: true,
    );

    await tester.pumpWidget(
      MaterialApp(
        home: SafetyStampScreen(
          roomId: _roomId,
          promiseId: _promiseId,
          currentUserId: _me,
          partnerId: _partner,
          partnerName: '상대방',
          myName: '나',
          promiseTime: _promiseTime,
          motion3dEnabled: false,
          seams: SafetyStampScreenSeams(
            verificationService: service,
            roomData: (_) => room.stream,
            promiseData: (_, _) => promise.stream,
            submitStamp:
                ({
                  required roomId,
                  required promiseId,
                  required phase,
                  proximity,
                }) async {},
            saveLog: (_, _) async {},
          ),
        ),
      ),
    );
    await tester.pump();

    // Initial hydration: nobody stamped.
    room.add(_room(const []));
    await tester.pump();
    // The current user stamped: one animation nobody waits for.
    room.add(_room(const [_me]));
    await tester.pump();
    // Both stamped: `Future.wait(newStampAnimations)` + success animation.
    room.add(_room(const [_me, _partner]));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(tester.hasRunningAnimations, isTrue);

    // Dispose mid-animation, then let everything run out.
    await tester.pumpWidget(const SizedBox.shrink());
    await presence.resetForTest();
    await tester.pumpAndSettle();

    expect(tester.takeException(), isNull);
    await room.close();
    await promise.close();
    // No pending timer: the binding fails the test otherwise.
  });
}
