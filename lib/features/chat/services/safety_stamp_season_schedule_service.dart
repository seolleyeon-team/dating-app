import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';

import '../utils/safety_stamp_season_pending.dart';

/// Reads the server's mirror of a season meeting's active schedule
/// (`eventThreeVsThreeMatches/{matchId}.activeSchedule`).
///
/// The mirror is written only by the server, in the transaction that changes
/// the schedule lock. A participant may read the match document; nobody may
/// write it. Anything that keeps the client from reading it (not a
/// participant any more, offline, a document from before the mirror) yields
/// [SeasonActiveScheduleState.unknown], and the caller falls back to the
/// heuristic of safety_stamp_season_pending.dart.
class SafetyStampSeasonScheduleService {
  SafetyStampSeasonScheduleService({FirebaseFirestore? firestore})
    : _firestore = firestore;

  final FirebaseFirestore? _firestore;

  static const String matchesCollection = 'eventThreeVsThreeMatches';

  /// Null for a room that is not a season meeting room.
  Stream<SeasonActiveScheduleState>? watch(String roomId) {
    final matchId = seasonMatchIdOfRoom(roomId);
    if (matchId == null) return null;
    final firestore = _firestore ?? FirebaseFirestore.instance;
    return seasonActiveScheduleStates(
      firestore
          .collection(matchesCollection)
          .doc(matchId)
          .snapshots()
          .map((snapshot) => snapshot.data()),
    );
  }
}

/// Maps match-document data to the mirror state. A read error is not an
/// answer about the schedule: it becomes `unknown` and the stream goes on.
Stream<SeasonActiveScheduleState> seasonActiveScheduleStates(
  Stream<Map<String, dynamic>?> matchData,
) {
  return matchData.transform(
    StreamTransformer<
      Map<String, dynamic>?,
      SeasonActiveScheduleState
    >.fromHandlers(
      handleData: (data, sink) =>
          sink.add(SeasonActiveScheduleState.fromMatchData(data)),
      handleError: (error, stackTrace, sink) =>
          sink.add(SeasonActiveScheduleState.unknown),
    ),
  );
}
