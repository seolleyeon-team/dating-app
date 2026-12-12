import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/chat/utils/safety_stamp_season_pending.dart';
import 'package:seolleyeon/features/chat/utils/safety_stamp_submit_failure.dart';

// The arrival stamp of a season meeting while a schedule replacement is
// pending: when the chat room offers it, and what the stamp screen shows.
//
// The server lock that holds the active schedule is not readable by clients;
// the server mirrors it onto the match document (`activeSchedule`). That
// mirror is the ONLY thing the offer follows: the client no longer guesses a
// schedule from promise documents (the old-client heuristic is removed). The
// decision itself stays the server's (functions/src/safetyStamp.ts
// resolveSafetyStampSchedule).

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

SeasonActiveScheduleState _mirror({String id = 'p1', DateTime? time}) =>
    SeasonActiveScheduleState.active(
      promiseId: id,
      meetupStartAtMs: (time ?? _confirmedTime).millisecondsSinceEpoch,
      pendingPromiseId: id,
    );

void main() {
  group('offering the arrival stamp', () {
    test('without the server mirror nothing is offered, whatever the promise '
        'documents and this session say (no schedule guessing)', () {
      final stamped = {
        'stampedForDateTimeMs': _confirmedTime.millisecondsSinceEpoch,
        'meetupStampedUserIds': ['user-b'],
      };
      for (final server in [
        SeasonActiveScheduleState.unknown,
        SeasonActiveScheduleState.none,
        // A match document without the field, and a malformed field.
        SeasonActiveScheduleState.fromMatchData(const {'eventType': 'x'}),
        SeasonActiveScheduleState.fromMatchData(const {
          'activeSchedule': {'promiseId': 'p1'},
        }),
        SeasonActiveScheduleState.fromMatchData(null),
      ]) {
        for (final status in ['requested', 'rejected', 'cancelled']) {
          for (final promise in [
            // Everything the removed heuristic took for "was confirmed".
            _promise(status: status),
            _promise(status: status, isEdited: false, safetyStamp: stamped),
          ]) {
            expect(
              evaluateSeasonPendingArrivalStamp(
                roomId: _seasonRoom,
                activePromise: null,
                promises: [promise],
                memory: SeasonConfirmedScheduleMemory()
                  ..observeMirror(_confirmedMirror()),
                serverSchedule: server,
                now: _confirmedTime,
              ),
              isNull,
              reason: '$status ${server.isNone ? 'none' : 'unknown'}',
            );
          }
        }
      }
      // The default argument is "unknown" as well.
      expect(
        evaluateSeasonPendingArrivalStamp(
          roomId: _seasonRoom,
          activePromise: null,
          promises: [_promise(status: 'requested')],
          memory: SeasonConfirmedScheduleMemory(),
          now: _confirmedTime,
        ),
        isNull,
      );
    });

    for (final status in ['requested', 'rejected', 'cancelled']) {
      test('season room, replacement $status: offered for the promise and '
          'the time of the server mirror', () {
        final pending = evaluateSeasonPendingArrivalStamp(
          roomId: _seasonRoom,
          activePromise: null,
          // Never edited, no stamp: only the mirror says it is in force.
          promises: [_promise(status: status, isEdited: false)],
          memory: SeasonConfirmedScheduleMemory(),
          serverSchedule: _mirror(),
          now: _confirmedTime,
        );

        expect(pending, isNotNull);
        expect(pending!.promiseId, 'p1');
        expect(pending.canOpen, isTrue);
        expect(pending.activeTime, _confirmedTime);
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
            memory: SeasonConfirmedScheduleMemory(),
            serverSchedule: _mirror(),
            now: _confirmedTime,
          ),
          isNull,
          reason: roomId,
        );
      }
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
            serverSchedule: _mirror(),
            now: _confirmedTime,
          ),
          isNull,
          reason: status,
        );
      }
    });

    test('not for a confirmed / running / finished promise document', () {
      for (final status in ['confirmed', 'in_progress', 'completed']) {
        expect(
          evaluateSeasonPendingArrivalStamp(
            roomId: _seasonRoom,
            activePromise: null,
            promises: [_promise(status: status)],
            memory: SeasonConfirmedScheduleMemory(),
            serverSchedule: _mirror(),
            now: _confirmedTime,
          ),
          isNull,
          reason: status,
        );
      }
    });

    test('the promise the server names is the one offered, not the most '
        'recently changed document', () {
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
        serverSchedule: _mirror(id: 'old'),
        now: _confirmedTime,
      );
      expect(pending!.promiseId, 'old');
    });
  });

  group('the window follows the server mirror', () {
    late SeasonConfirmedScheduleMemory memory;

    setUp(() => memory = SeasonConfirmedScheduleMemory());

    SeasonPendingArrivalStamp? at(Duration offset, {DateTime? mirrorTime}) =>
        evaluateSeasonPendingArrivalStamp(
          roomId: _seasonRoom,
          activePromise: null,
          promises: [_promise(status: 'requested', isEdited: false)],
          memory: memory,
          serverSchedule: _mirror(time: mirrorTime),
          now: _confirmedTime.add(offset),
        );

    test('the stamp follows the ACTIVE time, not the proposed one', () {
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

    test('a final refusal of the server stops the offer, a new confirmation '
        'brings it back', () {
      memory.markClosed('p1');
      expect(at(Duration.zero), isNull);

      // A mirror that is not confirmed changes nothing.
      memory
        ..observeMirror({..._confirmedMirror(), 'status': 'requested'})
        ..observeMirror(null);
      expect(at(Duration.zero), isNull);

      final nextDay = _confirmedTime.add(const Duration(days: 1));
      memory.observeMirror(_confirmedMirror(time: nextDay));
      expect(at(const Duration(days: 1), mirrorTime: nextDay), isNotNull);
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
