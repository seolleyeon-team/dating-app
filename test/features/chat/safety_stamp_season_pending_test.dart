import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/chat/utils/safety_stamp_season_pending.dart';
import 'package:seolleyeon/features/chat/utils/safety_stamp_submit_failure.dart';

// The arrival stamp of a season meeting while a schedule replacement is
// pending: when the chat room offers it, and what the stamp screen shows.
//
// The server lock that holds the active schedule is not readable by clients,
// so everything here is about what the client may OFFER; the decision is the
// server's (functions/src/safetyStamp.ts resolveSafetyStampSchedule).

const _seasonRoom = 'season_match1';
final DateTime _confirmedTime = DateTime.utc(2026, 12, 5, 9).toLocal();

Map<String, dynamic> _promise({
  String id = 'p1',
  required String status,
  bool isEdited = true,
  Map<String, dynamic>? safetyStamp,
  String? cancelledReason,
  DateTime? updatedAt,
}) => {
  'promiseId': id,
  'status': status,
  'isEdited': isEdited,
  // The PROPOSED time: never the active one.
  'dateTime': DateTime.utc(2026, 12, 9, 9),
  if (safetyStamp != null) 'safetyStamp': safetyStamp,
  if (cancelledReason != null) 'cancelledReason': cancelledReason,
  if (updatedAt != null) 'updatedAt': updatedAt,
};

Map<String, dynamic> _confirmedMirror({String id = 'p1', DateTime? time}) => {
  'promiseId': id,
  'status': 'confirmed',
  'dateTime': time ?? _confirmedTime,
};

void main() {
  group('offering the arrival stamp', () {
    for (final status in ['requested', 'rejected', 'cancelled']) {
      test('season room, replacement $status: offered, the server decides', () {
        final pending = evaluateSeasonPendingArrivalStamp(
          roomId: _seasonRoom,
          activePromise: null,
          promises: [_promise(status: status)],
          memory: SeasonConfirmedScheduleMemory(),
          now: _confirmedTime,
        );

        expect(pending, isNotNull);
        expect(pending!.promiseId, 'p1');
        expect(pending.canOpen, isTrue);
        expect(pending.activeTime, isNull, reason: 'the lock is unreadable');
        expect(pending.message, seasonPendingArrivalStampMessage);
        expect(pending.message, contains('이전에 확정된 일정이 유지'));
      });
    }

    test('never in an ordinary 1:1 or blind room', () {
      for (final roomId in ['a_b', 'blind_meeting_1', 'season_', '']) {
        expect(
          evaluateSeasonPendingArrivalStamp(
            roomId: roomId,
            activePromise: null,
            promises: [_promise(status: 'requested')],
            memory: SeasonConfirmedScheduleMemory()
              ..observeMirror(_confirmedMirror()),
            now: _confirmedTime,
          ),
          isNull,
          reason: roomId,
        );
      }
    });

    test('not for a first proposal that was never confirmed', () {
      expect(
        evaluateSeasonPendingArrivalStamp(
          roomId: _seasonRoom,
          activePromise: null,
          promises: [_promise(status: 'requested', isEdited: false)],
          memory: SeasonConfirmedScheduleMemory(),
          now: _confirmedTime,
        ),
        isNull,
      );
    });

    test('not while the room mirror shows an openable promise (the ordinary '
        'button covers it)', () {
      for (final status in ['confirmed', 'in_progress', 'completed']) {
        expect(
          evaluateSeasonPendingArrivalStamp(
            roomId: _seasonRoom,
            activePromise: {..._confirmedMirror(), 'status': status},
            promises: [_promise(status: 'requested')],
            memory: SeasonConfirmedScheduleMemory(),
            now: _confirmedTime,
          ),
          isNull,
          reason: status,
        );
      }
    });

    test('not for confirmed / running / finished / timed-out promises', () {
      for (final promise in [
        _promise(status: 'confirmed'),
        _promise(status: 'in_progress'),
        _promise(status: 'completed'),
        _promise(status: 'cancelled', cancelledReason: 'safety_stamp_timeout'),
      ]) {
        expect(
          evaluateSeasonPendingArrivalStamp(
            roomId: _seasonRoom,
            activePromise: null,
            promises: [promise],
            memory: SeasonConfirmedScheduleMemory(),
            now: _confirmedTime,
          ),
          isNull,
          reason: '$promise',
        );
      }
    });

    test('a server-recorded stamp is evidence of an earlier confirmation', () {
      final pending = evaluateSeasonPendingArrivalStamp(
        roomId: _seasonRoom,
        activePromise: null,
        promises: [
          _promise(
            status: 'requested',
            isEdited: false,
            safetyStamp: {
              'stampedForDateTimeMs': _confirmedTime.millisecondsSinceEpoch,
              'meetupStampedUserIds': ['user-b'],
            },
          ),
        ],
        memory: SeasonConfirmedScheduleMemory(),
        now: _confirmedTime,
      );
      expect(pending, isNotNull);
      expect(
        pending!.activeTime,
        isNull,
        reason: 'a stored stamp may belong to an older schedule',
      );
    });

    test('the latest replaced promise is the one offered', () {
      final pending = evaluateSeasonPendingArrivalStamp(
        roomId: _seasonRoom,
        activePromise: null,
        promises: [
          _promise(
            id: 'old',
            status: 'cancelled',
            updatedAt: DateTime.utc(2026, 12, 1),
          ),
          _promise(
            id: 'new',
            status: 'requested',
            updatedAt: DateTime.utc(2026, 12, 4),
          ),
        ],
        memory: SeasonConfirmedScheduleMemory(),
        now: _confirmedTime,
      );
      expect(pending!.promiseId, 'new');
    });
  });

  group('when this session saw the confirmed time', () {
    late SeasonConfirmedScheduleMemory memory;

    setUp(() {
      memory = SeasonConfirmedScheduleMemory()
        ..observeMirror(_confirmedMirror());
    });

    SeasonPendingArrivalStamp? at(Duration offset) =>
        evaluateSeasonPendingArrivalStamp(
          roomId: _seasonRoom,
          activePromise: null,
          promises: [_promise(status: 'requested', isEdited: false)],
          memory: memory,
          now: _confirmedTime.add(offset),
        );

    test('the stamp follows the PREVIOUS time, not the proposed one', () {
      final pending = at(Duration.zero)!;
      expect(pending.activeTime, _confirmedTime);
      expect(pending.canOpen, isTrue);
    });

    test('same client window as the ordinary arrival stamp', () {
      expect(at(const Duration(minutes: -11))!.canOpen, isFalse);
      expect(
        at(const Duration(minutes: -11))!.message,
        seasonPendingArrivalStampOutsideWindowMessage,
      );
      expect(at(const Duration(minutes: -10))!.canOpen, isTrue);
      expect(at(const Duration(minutes: 60))!.canOpen, isTrue);
      expect(at(const Duration(minutes: 61)), isNull, reason: 'window over');
    });

    test('a mirror that is not confirmed teaches nothing', () {
      final fresh = SeasonConfirmedScheduleMemory()
        ..observeMirror({..._confirmedMirror(), 'status': 'requested'})
        ..observeMirror(null);
      expect(fresh.confirmedTimeOf('p1'), isNull);
    });

    test('a final refusal of the server stops the offer, a new confirmation '
        'brings it back', () {
      memory.markClosed('p1');
      expect(at(Duration.zero), isNull);

      memory.observeMirror(
        _confirmedMirror(time: _confirmedTime.add(const Duration(days: 1))),
      );
      expect(at(const Duration(days: 1)), isNotNull);
    });
  });

  group('who is shown as stamped', () {
    final activeMs = _confirmedTime.millisecondsSinceEpoch;
    final stored = _promise(
      status: 'requested',
      safetyStamp: {
        'stampedForDateTimeMs': activeMs,
        'meetupStampedUserIds': ['user-a', 'user-b'],
      },
    );

    test('stored stamps count only for the time known to be active', () {
      expect(
        seasonPendingArrivalStampedUserIds(
          promise: stored,
          trustedActiveTimeMs: activeMs,
        ),
        {'user-a', 'user-b'},
      );
      // Stamps of an older schedule, or an unknown active time: nobody is
      // shown as stamped, so the user can always press.
      expect(
        seasonPendingArrivalStampedUserIds(
          promise: stored,
          trustedActiveTimeMs: activeMs + 60000,
        ),
        isEmpty,
      );
      expect(
        seasonPendingArrivalStampedUserIds(
          promise: stored,
          trustedActiveTimeMs: null,
        ),
        isEmpty,
      );
      expect(
        seasonPendingArrivalStampedUserIds(
          promise: _promise(status: 'requested'),
          trustedActiveTimeMs: activeMs,
        ),
        isEmpty,
      );
    });

    test('the stored values are readable as they are', () {
      expect(seasonPendingStampedForDateTimeMs(stored), activeMs);
      expect(seasonPendingStoredArrivalStampedUserIds(stored), {
        'user-a',
        'user-b',
      });
      expect(seasonPendingStampedForDateTimeMs(null), isNull);
    });
  });

  group('server refusals while a replacement is pending', () {
    FirebaseFunctionsException refusal(String? reason) =>
        FirebaseFunctionsException(
          code: 'failed-precondition',
          message: 'refused',
          details: reason == null ? null : {'reason': reason},
        );

    test('too early / too late speak about the previous schedule', () {
      final early = describeSafetyStampSubmitFailure(
        refusal('too_early'),
        pendingSeasonReplacement: true,
      );
      expect(early.reason, 'too_early');
      expect(early.message, contains('이전에 확정된 약속'));

      final late = describeSafetyStampSubmitFailure(
        refusal('too_late'),
        pendingSeasonReplacement: true,
      );
      expect(late.reason, 'too_late');
      expect(late.message, contains('이전에 확정된 약속'));
    });

    test('no reason means the server holds no active schedule', () {
      final notice = describeSafetyStampSubmitFailure(
        refusal(null),
        pendingSeasonReplacement: true,
      );
      expect(notice.reason, 'no_active_schedule');
      expect(notice.message, isNot(contains('잠시 후 다시')));
    });

    test('the ordinary mapping is unchanged', () {
      expect(
        describeSafetyStampSubmitFailure(refusal('too_early')).message,
        '약속 시간이 가까워지면 안전도장을 찍을 수 있어요.',
      );
      expect(
        describeSafetyStampSubmitFailure(refusal('too_late')).message,
        '이 약속은 안전도장을 찍을 수 있는 시간이 지나 더 이상 기록할 수 없어요.',
      );
      final generic = describeSafetyStampSubmitFailure(refusal(null));
      expect(generic.reason, isNull);
      expect(generic.message, '잠시 후 다시 시도해주세요.');
      // Network failures are never a decision, pending or not.
      expect(
        describeSafetyStampSubmitFailure(
          FirebaseFunctionsException(code: 'unavailable', message: 'x'),
          pendingSeasonReplacement: true,
        ).reason,
        isNull,
      );
    });
  });
}
