import 'safety_stamp_availability.dart';

/// The arrival stamp of a 3:3 season meeting while a schedule replacement is
/// pending.
///
/// In a season room (`season_<matchId>`) the confirmed schedule stays in
/// force on a server-side lock while one party has asked for another time
/// and the other has not accepted it: the promise document is back to
/// `requested` (or `rejected` / `cancelled` after the replacement was turned
/// down or withdrawn) and carries the PROPOSED time, the room's
/// `activePromise` mirror is gone, and `submitSafetyStamp` still accepts an
/// arrival stamp for the active time.
///
/// The client cannot read that lock
/// (`eventThreeVsThreeMatches/{id}/serverState/schedule` is server-only).
/// The server mirrors what the client needs of it onto the match document
/// (`eventThreeVsThreeMatches/{id}.activeSchedule`, written in the same
/// transaction as the lock): [SeasonActiveScheduleState]. With the mirror the
/// client knows which promise and which time are in force, and offers the
/// arrival / goodbye stamp for exactly that.
///
/// A match document written before the mirror existed has no such field.
/// Then the client falls back to the heuristic below: it offers the arrival
/// stamp when what it already has says the promise was confirmed before, and
/// lets the server decide. Either way a refusal (`too_early`, `too_late`, no
/// active schedule) is an answer, not an error.
const String seasonRoomIdPrefix = 'season_';

bool isSeasonMeetingRoomId(String roomId) =>
    roomId.startsWith(seasonRoomIdPrefix) &&
    roomId.length > seasonRoomIdPrefix.length;

/// The match document id of a season room, or null for any other room.
String? seasonMatchIdOfRoom(String roomId) => isSeasonMeetingRoomId(roomId)
    ? roomId.substring(seasonRoomIdPrefix.length)
    : null;

/// Field of `eventThreeVsThreeMatches/{matchId}` holding the mirror.
const String seasonActiveScheduleField = 'activeSchedule';

enum _SeasonActiveScheduleKind { unknown, none, active }

/// The server's active schedule of a season meeting, as mirrored for the
/// client.
///
///  * [unknown]: the document was not read, has no mirror field yet, or the
///    field is not in a shape this client understands -> use the heuristic.
///  * [none]: the server holds no active schedule (`activeSchedule: null`).
///  * active: [promiseId] at [meetupStartAtMs] is in force;
///    [pendingPromiseId] is set while a replacement is waiting for an answer.
class SeasonActiveScheduleState {
  const SeasonActiveScheduleState._(
    this._kind, {
    this.promiseId = '',
    this.meetupStartAtMs = 0,
    this.pendingPromiseId,
  });

  const SeasonActiveScheduleState.active({
    required String promiseId,
    required int meetupStartAtMs,
    String? pendingPromiseId,
  }) : this._(
         _SeasonActiveScheduleKind.active,
         promiseId: promiseId,
         meetupStartAtMs: meetupStartAtMs,
         pendingPromiseId: pendingPromiseId,
       );

  static const SeasonActiveScheduleState unknown = SeasonActiveScheduleState._(
    _SeasonActiveScheduleKind.unknown,
  );
  static const SeasonActiveScheduleState none = SeasonActiveScheduleState._(
    _SeasonActiveScheduleKind.none,
  );

  final _SeasonActiveScheduleKind _kind;
  final String promiseId;
  final int meetupStartAtMs;
  final String? pendingPromiseId;

  bool get isUnknown => _kind == _SeasonActiveScheduleKind.unknown;
  bool get isNone => _kind == _SeasonActiveScheduleKind.none;
  bool get isActive => _kind == _SeasonActiveScheduleKind.active;

  DateTime get activeTime =>
      DateTime.fromMillisecondsSinceEpoch(meetupStartAtMs);

  /// Reads the mirror off the data of the match document.
  static SeasonActiveScheduleState fromMatchData(Map<String, dynamic>? data) {
    if (data == null || !data.containsKey(seasonActiveScheduleField)) {
      return unknown;
    }
    final raw = data[seasonActiveScheduleField];
    if (raw == null) return none;
    if (raw is! Map) return unknown;
    final promiseId = raw['promiseId'];
    final startMs = raw['meetupStartAtMs'];
    if (promiseId is! String || promiseId.isEmpty || startMs is! num) {
      return unknown;
    }
    final pending = raw['pendingPromiseId'];
    return SeasonActiveScheduleState.active(
      promiseId: promiseId,
      meetupStartAtMs: startMs.toInt(),
      pendingPromiseId: pending is String && pending.isNotEmpty
          ? pending
          : null,
    );
  }
}

const Set<String> _pendingReplacementStatuses = {
  'requested',
  'rejected',
  'cancelled',
  'canceled',
};

String _status(Map<String, dynamic>? promise) =>
    promise?['status']?.toString().trim().toLowerCase() ?? '';

bool isSeasonPendingReplacementStatus(String? status) =>
    _pendingReplacementStatuses.contains((status ?? '').trim().toLowerCase());

/// What a chat-room screen has seen of confirmed schedules while it is open.
///
/// The room mirror shows the confirmed time until somebody asks for another
/// one; remembering it gives the exact active time for the rest of the
/// session. It is memory only: nothing is persisted.
class SeasonConfirmedScheduleMemory {
  final Map<String, DateTime> _confirmedTimeByPromise = {};
  final Set<String> _closedPromises = {};

  /// Records the mirror of a confirmed (or running) promise.
  void observeMirror(Map<String, dynamic>? activePromise) {
    if (activePromise == null) return;
    if (!isOpenableSafetyStampStatus(activePromise['status']?.toString())) {
      return;
    }
    final promiseId = activePromise['promiseId']?.toString() ?? '';
    final time = parsePromiseDateTime(activePromise['dateTime']);
    if (promiseId.isEmpty || time == null) return;
    _confirmedTimeByPromise[promiseId] = time;
    // Confirmed again: an earlier refusal no longer applies.
    _closedPromises.remove(promiseId);
  }

  DateTime? confirmedTimeOf(String promiseId) =>
      _confirmedTimeByPromise[promiseId];

  /// The server said there is nothing (left) to stamp for this promise.
  void markClosed(String promiseId) {
    if (promiseId.isNotEmpty) _closedPromises.add(promiseId);
  }

  bool isClosed(String promiseId) => _closedPromises.contains(promiseId);
}

class SeasonPendingArrivalStamp {
  const SeasonPendingArrivalStamp({
    required this.promiseId,
    required this.activeTime,
    required this.canOpen,
    required this.message,
    this.phase = SafetyStampPhase.meetup,
  });

  final String promiseId;

  /// Arrival, or goodbye once everybody stamped the arrival for the active
  /// schedule (known only with the server mirror).
  final SafetyStampPhase phase;

  /// The active (previously confirmed) time when this session saw it, else
  /// null: then only the server knows it.
  final DateTime? activeTime;
  final bool canOpen;
  final String message;
}

const String seasonPendingArrivalStampMessage =
    '새 일정이 확정되기 전까지는 이전에 확정된 일정이 유지돼요. 약속 장소에 도착했다면 만남 도장을 찍어주세요.';

/// Shown on the stamp screen while the replacement is pending.
const String safetyStampPendingReplacementNotice =
    '일정 변경이 아직 확정되지 않아, 이전에 확정된 일정으로 만남 도장을 기록해요.';
const String seasonPendingArrivalStampOutsideWindowMessage =
    '새 일정이 확정되기 전까지는 이전에 확정된 일정이 유지돼요. 만남 도장은 이전 약속 10분 전부터 약속 후 1시간까지 찍을 수 있어요.';

/// Same copy as the ordinary goodbye stamp (safety_stamp_availability.dart).
const String seasonPendingGoodbyeStampMessage = '상대와 헤어질 때 안전도장 누르기!';

/// Client-side goodbye window, same as the server's (24 h after everybody
/// arrived); the server decides by its own clock anyway.
const Duration seasonPendingGoodbyeWindow = Duration(hours: 24);

bool _wasConfirmedBefore(
  Map<String, dynamic> promise,
  SeasonConfirmedScheduleMemory memory,
  String promiseId,
) {
  if (memory.confirmedTimeOf(promiseId) != null) return true;
  // A confirmed promise only goes back to `requested` through an edit
  // (chat_service.dart updatePromise), which marks it.
  if (promise['isEdited'] == true) return true;
  // The server recorded a stamp for some schedule of this promise.
  final safetyStamp = promise['safetyStamp'];
  return safetyStamp is Map && safetyStamp['stampedForDateTimeMs'] is num;
}

int _updatedAtMs(Map<String, dynamic> promise) {
  final updatedAt =
      parsePromiseDateTime(promise['updatedAt']) ??
      parsePromiseDateTime(promise['editedAt']) ??
      parsePromiseDateTime(promise['createdAt']);
  return updatedAt?.millisecondsSinceEpoch ?? 0;
}

/// Whether to offer the arrival stamp for a pending season replacement, and
/// for which promise. Null when it does not apply: not a season room, the
/// room mirror already shows an openable promise (the ordinary stamp button
/// covers it), or no promise looks like a replaced confirmed schedule.
///
/// [promises] are the room's promise documents (`promises/{promiseId}`).
///
/// [serverSchedule] is the server's mirror of the active schedule. When it
/// is known it decides alone (which promise, which time, which phase); the
/// heuristic runs only for a match document without the mirror.
SeasonPendingArrivalStamp? evaluateSeasonPendingArrivalStamp({
  required String roomId,
  required Map<String, dynamic>? activePromise,
  required Iterable<Map<String, dynamic>> promises,
  required SeasonConfirmedScheduleMemory memory,
  SeasonActiveScheduleState serverSchedule = SeasonActiveScheduleState.unknown,
  DateTime? now,
}) {
  // Ordinary 1:1 and blind rooms have no server lock: never offered there.
  if (!isSeasonMeetingRoomId(roomId)) return null;
  if (activePromise != null &&
      (isOpenableSafetyStampStatus(activePromise['status']?.toString()) ||
          _status(activePromise) == 'completed')) {
    return null;
  }
  // The server holds no active schedule: nothing to stamp, whatever the
  // promise documents look like.
  if (serverSchedule.isNone) return null;
  if (serverSchedule.isActive) {
    return _evaluateFromServerSchedule(
      serverSchedule: serverSchedule,
      promises: promises,
      memory: memory,
      now: (now ?? DateTime.now()).toLocal(),
    );
  }

  Map<String, dynamic>? candidate;
  String candidateId = '';
  for (final promise in promises) {
    if (!isSeasonPendingReplacementStatus(promise['status']?.toString())) {
      continue;
    }
    // A promise the stamp timeout already cancelled has no schedule left.
    if (promise['cancelledReason']?.toString() == 'safety_stamp_timeout') {
      continue;
    }
    final promiseId = promise['promiseId']?.toString() ?? '';
    if (promiseId.isEmpty || memory.isClosed(promiseId)) continue;
    if (!_wasConfirmedBefore(promise, memory, promiseId)) continue;
    final current = candidate;
    if (current == null || _updatedAtMs(promise) >= _updatedAtMs(current)) {
      candidate = promise;
      candidateId = promiseId;
    }
  }
  if (candidate == null) return null;

  final activeTime = memory.confirmedTimeOf(candidateId);
  if (activeTime == null) {
    // Only the server knows the active time: let the user try.
    return SeasonPendingArrivalStamp(
      promiseId: candidateId,
      activeTime: null,
      canOpen: true,
      message: seasonPendingArrivalStampMessage,
    );
  }

  final resolvedNow = (now ?? DateTime.now()).toLocal();
  // Same client-side window as the ordinary arrival stamp; the server
  // decides by its own clock anyway.
  if (resolvedNow.isAfter(activeTime.add(const Duration(hours: 1)))) {
    return null;
  }
  final canOpen = canOpenSafetyStamp(activeTime, resolvedNow);
  return SeasonPendingArrivalStamp(
    promiseId: candidateId,
    activeTime: activeTime,
    canOpen: canOpen,
    message: canOpen
        ? seasonPendingArrivalStampMessage
        : seasonPendingArrivalStampOutsideWindowMessage,
  );
}

SeasonPendingArrivalStamp? _evaluateFromServerSchedule({
  required SeasonActiveScheduleState serverSchedule,
  required Iterable<Map<String, dynamic>> promises,
  required SeasonConfirmedScheduleMemory memory,
  required DateTime now,
}) {
  final promiseId = serverSchedule.promiseId;
  if (memory.isClosed(promiseId)) return null;
  Map<String, dynamic>? promise;
  for (final candidate in promises) {
    if (candidate['promiseId']?.toString() == promiseId) {
      promise = candidate;
      break;
    }
  }
  // The stamps live on the promise document: without it (not loaded yet,
  // or deleted - the server then releases the schedule) nothing is offered.
  if (promise == null) return null;
  // A confirmed / running / completed promise is the ordinary stamp
  // button's business (the room mirror follows the promise document).
  if (isOpenableSafetyStampStatus(promise['status']?.toString()) ||
      _status(promise) == 'completed') {
    return null;
  }

  final activeMs = serverSchedule.meetupStartAtMs;
  final activeTime = serverSchedule.activeTime;
  final progress = seasonPendingStampProgress(
    promise: promise,
    trustedActiveTimeMs: activeMs,
  );
  if (progress == SafetyStampPhase.completed) return null;
  if (progress == SafetyStampPhase.goodbye) {
    final arrivedAt = seasonPendingMeetupCompletedAt(
      promise: promise,
      trustedActiveTimeMs: activeMs,
    );
    if (arrivedAt != null &&
        now.isAfter(arrivedAt.add(seasonPendingGoodbyeWindow))) {
      return null;
    }
    return SeasonPendingArrivalStamp(
      promiseId: promiseId,
      activeTime: activeTime,
      canOpen: true,
      message: seasonPendingGoodbyeStampMessage,
      phase: SafetyStampPhase.goodbye,
    );
  }

  if (now.isAfter(activeTime.add(const Duration(hours: 1)))) return null;
  final canOpen = canOpenSafetyStamp(activeTime, now);
  return SeasonPendingArrivalStamp(
    promiseId: promiseId,
    activeTime: activeTime,
    canOpen: canOpen,
    message: canOpen
        ? seasonPendingArrivalStampMessage
        : seasonPendingArrivalStampOutsideWindowMessage,
  );
}

Map? _stampForActiveTime(
  Map<String, dynamic>? promise,
  int? trustedActiveTimeMs,
) {
  final safetyStamp = promise?['safetyStamp'];
  if (safetyStamp is! Map || trustedActiveTimeMs == null) return null;
  final stampedFor = safetyStamp['stampedForDateTimeMs'];
  if (stampedFor is! num || stampedFor.toInt() != trustedActiveTimeMs) {
    return null;
  }
  return safetyStamp;
}

/// Which stamp the ACTIVE schedule is waiting for, from the promise
/// document: the server records `meetupCompletedAt` / `completedAt` on the
/// stamp when everybody stamped a phase while the replacement was pending
/// (the promise itself is not advanced). Stamps of another schedule do not
/// count, so without a trusted active time the answer is the arrival stamp.
SafetyStampPhase seasonPendingStampProgress({
  required Map<String, dynamic>? promise,
  required int? trustedActiveTimeMs,
}) {
  final safetyStamp = _stampForActiveTime(promise, trustedActiveTimeMs);
  if (safetyStamp == null) return SafetyStampPhase.meetup;
  if (safetyStamp['completedAt'] != null) return SafetyStampPhase.completed;
  if (safetyStamp['meetupCompletedAt'] != null) {
    return SafetyStampPhase.goodbye;
  }
  return SafetyStampPhase.meetup;
}

/// When everybody had stamped the arrival for the active schedule.
DateTime? seasonPendingMeetupCompletedAt({
  required Map<String, dynamic>? promise,
  required int? trustedActiveTimeMs,
}) {
  final safetyStamp = _stampForActiveTime(promise, trustedActiveTimeMs);
  if (safetyStamp == null) return null;
  return parsePromiseDateTime(safetyStamp['meetupCompletedAt']);
}

/// Who has a goodbye stamp for the ACTIVE schedule (same rule as
/// [seasonPendingArrivalStampedUserIds]).
Set<String> seasonPendingGoodbyeStampedUserIds({
  required Map<String, dynamic>? promise,
  required int? trustedActiveTimeMs,
}) {
  final safetyStamp = _stampForActiveTime(promise, trustedActiveTimeMs);
  final raw = safetyStamp?['goodbyeStampedUserIds'];
  if (raw is! List) return <String>{};
  return raw.map((e) => e.toString()).where((e) => e.isNotEmpty).toSet();
}

/// Who has an arrival stamp for the ACTIVE schedule, as far as the client
/// can tell from the promise document.
///
/// The document's `safetyStamp` may still hold stamps of an older schedule
/// (the server resets them on the next stamp write). They count only when
/// they were recorded for [trustedActiveTimeMs] - a time this session knows
/// to be the active one. Without that, nobody is shown as stamped: the user
/// can always press, and the server's answer is idempotent.
Set<String> seasonPendingArrivalStampedUserIds({
  required Map<String, dynamic>? promise,
  required int? trustedActiveTimeMs,
}) {
  final safetyStamp = promise?['safetyStamp'];
  if (safetyStamp is! Map || trustedActiveTimeMs == null) return <String>{};
  final stampedFor = safetyStamp['stampedForDateTimeMs'];
  if (stampedFor is! num || stampedFor.toInt() != trustedActiveTimeMs) {
    return <String>{};
  }
  return seasonPendingStoredArrivalStampedUserIds(promise);
}

/// The arrival stamps as stored, whatever schedule they were recorded for.
Set<String> seasonPendingStoredArrivalStampedUserIds(
  Map<String, dynamic>? promise,
) {
  final safetyStamp = promise?['safetyStamp'];
  if (safetyStamp is! Map) return <String>{};
  final raw = safetyStamp['meetupStampedUserIds'];
  if (raw is! List) return <String>{};
  return raw.map((e) => e.toString()).where((e) => e.isNotEmpty).toSet();
}

/// The time the stored arrival stamps were recorded for, if any.
int? seasonPendingStampedForDateTimeMs(Map<String, dynamic>? promise) {
  final safetyStamp = promise?['safetyStamp'];
  if (safetyStamp is! Map) return null;
  final stampedFor = safetyStamp['stampedForDateTimeMs'];
  return stampedFor is num ? stampedFor.toInt() : null;
}
