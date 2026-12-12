import 'dart:async';
import 'dart:io';

import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/chat/services/safety_stamp_season_schedule_service.dart';
import 'package:seolleyeon/features/chat/utils/safety_stamp_availability.dart';
import 'package:seolleyeon/features/chat/utils/safety_stamp_season_pending.dart';
import 'package:seolleyeon/features/chat/utils/safety_stamp_submit_failure.dart';

// S3: the server mirrors the active schedule of a season meeting onto the
// match document (`eventThreeVsThreeMatches/{id}.activeSchedule`). With the
// mirror the chat room knows which promise / time / phase the stamp is for.
// It is the only source: without it nothing is offered (the heuristic that
// guessed a schedule from promise documents is removed).
//
// LOGIC VERIFIED WITH PLAIN DATA: no Firestore. That the server really writes
// the mirror in the lock transaction is covered by
// functions/src/seasonMeetingScheduleLock.emulator-test.ts (M1, M2).

const _room = 'season_match1';
final DateTime _active = DateTime.utc(2026, 12, 5, 9).toLocal();
final int _activeMs = _active.millisecondsSinceEpoch;

SeasonActiveScheduleState _mirror({
  String promiseId = 'p1',
  String? pending = 'p1',
}) => SeasonActiveScheduleState.active(
  promiseId: promiseId,
  meetupStartAtMs: _activeMs,
  pendingPromiseId: pending,
);

Map<String, dynamic> _promise({
  String id = 'p1',
  String status = 'requested',
  bool isEdited = false,
  Map<String, dynamic>? safetyStamp,
  String? cancelledReason,
}) => {
  'promiseId': id,
  'status': status,
  'isEdited': isEdited,
  // The PROPOSED time: never the active one.
  'dateTime': DateTime.utc(2026, 12, 9, 9),
  if (safetyStamp != null) 'safetyStamp': safetyStamp,
  if (cancelledReason != null) 'cancelledReason': cancelledReason,
};

SeasonPendingArrivalStamp? _evaluate({
  required SeasonActiveScheduleState server,
  required List<Map<String, dynamic>> promises,
  Map<String, dynamic>? activePromise,
  SeasonConfirmedScheduleMemory? memory,
  DateTime? now,
}) => evaluateSeasonPendingArrivalStamp(
  roomId: _room,
  activePromise: activePromise,
  promises: promises,
  memory: memory ?? SeasonConfirmedScheduleMemory(),
  serverSchedule: server,
  now: now ?? _active,
);

void main() {
  group('reading the mirror', () {
    test('no document, or a document from before the mirror: unknown', () {
      expect(SeasonActiveScheduleState.fromMatchData(null).isUnknown, isTrue);
      expect(
        SeasonActiveScheduleState.fromMatchData({
          'eventType': 'season_meeting',
        }).isUnknown,
        isTrue,
      );
    });

    test('an explicit null: the server holds no active schedule', () {
      expect(
        SeasonActiveScheduleState.fromMatchData({
          'activeSchedule': null,
        }).isNone,
        isTrue,
      );
    });

    test('a schedule', () {
      final state = SeasonActiveScheduleState.fromMatchData({
        'activeSchedule': {
          'promiseId': 'p1',
          'meetupStartAtMs': _activeMs,
          'pendingPromiseId': 'p2',
        },
      });
      expect(state.isActive, isTrue);
      expect(state.promiseId, 'p1');
      expect(state.meetupStartAtMs, _activeMs);
      expect(state.pendingPromiseId, 'p2');
      expect(state.activeTime.millisecondsSinceEpoch, _activeMs);

      final confirmed = SeasonActiveScheduleState.fromMatchData({
        'activeSchedule': {
          'promiseId': 'p1',
          'meetupStartAtMs': _activeMs,
          'pendingPromiseId': null,
        },
      });
      expect(confirmed.pendingPromiseId, isNull);
    });

    test('a shape this client does not understand: unknown, not "none"', () {
      for (final raw in <Object>[
        'p1',
        42,
        {'promiseId': 'p1'},
        {'promiseId': '', 'meetupStartAtMs': _activeMs},
        {'promiseId': 7, 'meetupStartAtMs': _activeMs},
        {'promiseId': 'p1', 'meetupStartAtMs': '9'},
      ]) {
        expect(
          SeasonActiveScheduleState.fromMatchData({
            'activeSchedule': raw,
          }).isUnknown,
          isTrue,
          reason: '$raw',
        );
      }
    });

    test('season rooms only', () {
      expect(seasonMatchIdOfRoom('season_match1'), 'match1');
      expect(seasonMatchIdOfRoom('season_'), isNull);
      expect(seasonMatchIdOfRoom('blind_abc'), isNull);
      expect(seasonMatchIdOfRoom('uidA_uidB'), isNull);
      expect(SafetyStampSeasonScheduleService().watch('uidA_uidB'), isNull);
    });

    test('a read error is "unknown" and the stream goes on', () async {
      final source = StreamController<Map<String, dynamic>?>();
      final seen = <SeasonActiveScheduleState>[];
      final subscription = seasonActiveScheduleStates(
        source.stream,
      ).listen(seen.add);

      source.add({'activeSchedule': null});
      source.addError(StateError('permission-denied'));
      source.add({
        'activeSchedule': {'promiseId': 'p1', 'meetupStartAtMs': _activeMs},
      });
      await source.close();
      await subscription.cancel();

      expect(seen, hasLength(3));
      expect(seen[0].isNone, isTrue);
      expect(seen[1].isUnknown, isTrue);
      expect(seen[2].isActive, isTrue);
    });
  });

  group('the stamp button with the mirror', () {
    test('NOT MISSING: a confirmed schedule whose promise was cancelled '
        'outright is still offered', () {
      final promises = [_promise(status: 'cancelled')];
      // Without the mirror there is nothing to go by.
      expect(
        _evaluate(
          server: SeasonActiveScheduleState.unknown,
          promises: promises,
        ),
        isNull,
      );

      final pending = _evaluate(
        server: _mirror(pending: null),
        promises: promises,
      );
      expect(pending, isNotNull);
      expect(pending!.promiseId, 'p1');
      expect(pending.activeTime, _active);
      expect(pending.canOpen, isTrue);
      expect(pending.phase, SafetyStampPhase.meetup);
      expect(pending.message, seasonPendingArrivalStampMessage);
    });

    test('NOT WRONGLY SHOWN: an edited promise that was never confirmed is '
        'not offered when the server holds no schedule', () {
      final promises = [_promise(isEdited: true)];
      // "Edited" is not "was confirmed before": no guess without the mirror.
      expect(
        _evaluate(
          server: SeasonActiveScheduleState.unknown,
          promises: promises,
        ),
        isNull,
      );
      expect(
        _evaluate(server: SeasonActiveScheduleState.none, promises: promises),
        isNull,
      );
    });

    test('the mirror names the promise: another edited promise is not '
        'offered in its place', () {
      final pending = _evaluate(
        server: _mirror(promiseId: 'p1', pending: 'p2'),
        promises: [
          _promise(id: 'p2', isEdited: true),
          _promise(id: 'p1', status: 'cancelled'),
        ],
      );
      expect(pending?.promiseId, 'p1');
    });

    test('old schedule while a change is pending: the ACTIVE time decides '
        'the window, not the proposed one', () {
      final promises = [_promise(isEdited: true)];
      final early = _evaluate(
        server: _mirror(),
        promises: promises,
        now: _active.subtract(const Duration(hours: 3)),
      );
      expect(early?.canOpen, isFalse);
      expect(early?.message, seasonPendingArrivalStampOutsideWindowMessage);

      final open = _evaluate(
        server: _mirror(),
        promises: promises,
        now: _active.subtract(const Duration(minutes: 9)),
      );
      expect(open?.canOpen, isTrue);

      expect(
        _evaluate(
          server: _mirror(),
          promises: promises,
          now: _active.add(const Duration(hours: 1, minutes: 1)),
        ),
        isNull,
        reason: 'the arrival window of the active schedule is over',
      );
    });

    test('new schedule confirmed: the ordinary button covers it, the pending '
        'one is gone', () {
      // The room mirror shows the confirmed promise.
      expect(
        _evaluate(
          server: _mirror(pending: null),
          promises: [_promise(status: 'confirmed')],
          activePromise: {
            'promiseId': 'p1',
            'status': 'confirmed',
            'dateTime': _active,
          },
        ),
        isNull,
      );
      // Even before the room mirror caught up.
      expect(
        _evaluate(
          server: _mirror(pending: null),
          promises: [_promise(status: 'confirmed')],
        ),
        isNull,
      );
    });

    test('the promise document is not there (not loaded, deleted): nothing '
        'is offered', () {
      expect(_evaluate(server: _mirror(), promises: const []), isNull);
    });

    test('a promise the server already refused for stays closed', () {
      final memory = SeasonConfirmedScheduleMemory()..markClosed('p1');
      expect(
        _evaluate(server: _mirror(), promises: [_promise()], memory: memory),
        isNull,
      );
    });

    test('everybody arrived for the active schedule: the goodbye stamp is '
        'offered (no dead end), then nothing once it is complete', () {
      final arrived = {
        'stampedForDateTimeMs': _activeMs,
        'meetupStampedUserIds': ['a', 'b'],
        'meetupCompletedAt': _active.add(const Duration(minutes: 3)),
      };
      final goodbye = _evaluate(
        server: _mirror(),
        promises: [_promise(safetyStamp: arrived)],
        // Long after the arrival window.
        now: _active.add(const Duration(hours: 3)),
      );
      expect(goodbye, isNotNull);
      expect(goodbye!.phase, SafetyStampPhase.goodbye);
      expect(goodbye.canOpen, isTrue);
      expect(goodbye.message, seasonPendingGoodbyeStampMessage);
      expect(goodbye.activeTime, _active);

      expect(
        _evaluate(
          server: _mirror(),
          promises: [_promise(safetyStamp: arrived)],
          now: _active.add(const Duration(hours: 25)),
        ),
        isNull,
        reason: 'the goodbye window (24 h after everybody arrived) is over',
      );

      expect(
        _evaluate(
          server: _mirror(),
          promises: [
            _promise(
              safetyStamp: {
                ...arrived,
                'goodbyeStampedUserIds': ['a', 'b'],
                'completedAt': _active.add(const Duration(hours: 2)),
              },
            ),
          ],
          now: _active.add(const Duration(hours: 3)),
        ),
        isNull,
      );
    });

    test('stamps of ANOTHER schedule do not move the phase', () {
      final stale = {
        'stampedForDateTimeMs': _activeMs - 86400000,
        'meetupStampedUserIds': ['a', 'b'],
        'meetupCompletedAt': _active.subtract(const Duration(days: 1)),
        'completedAt': _active.subtract(const Duration(hours: 20)),
      };
      final pending = _evaluate(
        server: _mirror(),
        promises: [_promise(safetyStamp: stale)],
      );
      expect(pending?.phase, SafetyStampPhase.meetup);
      expect(
        seasonPendingStampProgress(
          promise: _promise(safetyStamp: stale),
          trustedActiveTimeMs: _activeMs,
        ),
        SafetyStampPhase.meetup,
      );
      expect(
        seasonPendingGoodbyeStampedUserIds(
          promise: _promise(
            safetyStamp: {
              ...stale,
              'goodbyeStampedUserIds': ['a'],
            },
          ),
          trustedActiveTimeMs: _activeMs,
        ),
        isEmpty,
      );
    });

    test('the mirror never applies outside a season room', () {
      expect(
        evaluateSeasonPendingArrivalStamp(
          roomId: 'uidA_uidB',
          activePromise: null,
          promises: [_promise()],
          memory: SeasonConfirmedScheduleMemory(),
          serverSchedule: _mirror(),
          now: _active,
        ),
        isNull,
      );
    });
  });

  group('a document without the mirror', () {
    test('no fallback: unknown offers nothing and the heuristic is gone', () {
      final promises = [_promise(isEdited: true)];
      expect(
        evaluateSeasonPendingArrivalStamp(
          roomId: _room,
          activePromise: null,
          promises: promises,
          memory: SeasonConfirmedScheduleMemory(),
          now: _active,
        ),
        isNull,
      );
      expect(
        _evaluate(
          server: SeasonActiveScheduleState.unknown,
          promises: promises,
        ),
        isNull,
      );
      final source = File(
        'lib/features/chat/utils/safety_stamp_season_pending.dart',
      ).readAsStringSync();
      expect(source, isNot(contains('_wasConfirmedBefore')));
      expect(source, isNot(contains("promise['isEdited']")));
      expect(source, isNot(contains('confirmedTimeOf')));
      expect(source, contains('if (!serverSchedule.isActive) return null;'));
    });
  });

  group('the chat room wiring', () {
    final chatRoom = File(
      'lib/features/chat/screens/chat_room_screen.dart',
    ).readAsStringSync();

    test('season rooms read the mirror and pass it to the evaluation', () {
      expect(chatRoom, contains('SafetyStampSeasonScheduleService().watch('));
      expect(chatRoom, contains('serverSchedule: serverSchedule,'));
      expect(
        chatRoom,
        contains('scheduleSnapshot.data ??'),
        reason: 'no snapshot yet (or an error) is unknown: nothing offered',
      );
    });
  });

  group('server refusals about proximity', () {
    FirebaseFunctionsException refusal(String reason) =>
        FirebaseFunctionsException(
          code: 'failed-precondition',
          message: 'refused',
          details: {'reason': reason},
        );

    test('nobody of the other side was verified: the existing "not nearby" '
        'copy, no new string', () {
      for (final reason in [
        'proximity_not_verified',
        'proximity_evidence_required',
      ]) {
        final notice = describeSafetyStampSubmitFailure(refusal(reason));
        expect(notice.reason, reason);
        expect(notice.title, '안전도장을 찍을 수 없어요');
        expect(
          notice.message,
          '상대방이 충분히 가까이 있어야 안전도장을 찍을 수 있어요. 휴대폰을 더 가까이 두고 다시 시도해주세요.',
        );
      }
      // The same sentence the device-side check already shows.
      expect(
        File(
          'lib/features/chat/services/safety_stamp_verification_service.dart',
        ).readAsStringSync(),
        contains('상대방이 충분히 가까이 있어야 안전도장을 찍을 수 있어요. 휴대폰을 더 가까이 두고 다시 시도해주세요.'),
      );
    });

    test('the server could not tell the sides: generic, retryable', () {
      final notice = describeSafetyStampSubmitFailure(
        refusal('proximity_sides_unavailable'),
      );
      expect(notice.title, '도장을 찍지 못했어요');
      expect(notice.message, '잠시 후 다시 시도해주세요.');
    });
  });
}
