import 'package:cloud_functions/cloud_functions.dart';
import 'package:uuid/uuid.dart';

import '../../../services/firebase_runtime.dart';
import '../../account_sanction/services/account_sanction_monitor.dart';
import '../models/promise_schedule_change.dart';

typedef ScheduleChangeCallable =
    Future<Object?> Function(String name, Map<String, dynamic> payload);

/// `proposePromiseScheduleChange` / `respondPromiseScheduleChange`
/// (MEET-B-C3). The client writes nothing of a confirmed schedule itself:
/// the promise, its card, `activePromise` and the reminder are the server's.
class PromiseScheduleChangeGateway {
  PromiseScheduleChangeGateway({
    FirebaseFunctions? functions,
    ScheduleChangeCallable? call,
    void Function(Object? error)? reportDeniedCall,
  }) : _call = call ?? _firebaseCall(functions),
       _reportDeniedCall =
           reportDeniedCall ?? AccountSanctionMonitor.reportDeniedCall;

  final ScheduleChangeCallable _call;

  /// Every failed call is shown to the sanction monitor, like the other
  /// gated callables: it ignores anything that is not the account-state
  /// refusal and asks the server once for that one.
  final void Function(Object? error) _reportDeniedCall;

  // The same region as `sendChatText`.
  static ScheduleChangeCallable _firebaseCall(FirebaseFunctions? functions) {
    return (name, payload) async {
      final resolved =
          functions ??
          FirebaseFunctions.instanceFor(region: firebaseFunctionsRegion);
      final result = await resolved.httpsCallable(name).call<dynamic>(payload);
      return result.data;
    };
  }

  /// One id per user action (8–64 of `[A-Za-z0-9_-]`); a retry of that
  /// action sends the same id and gets the stored proposal back.
  static String newClientRequestId() => const Uuid().v4();

  Future<ScheduleChangeAnswer> propose({
    required String roomId,
    required String promiseId,
    required String clientRequestId,
    required DateTime dateTime,
    required String place,
    String? placeCategory,
    String? placeId,
    String? placeAddress,
    double? placeLat,
    double? placeLng,
  }) {
    return _send('proposePromiseScheduleChange', <String, dynamic>{
      'roomId': roomId,
      'promiseId': promiseId,
      'clientRequestId': clientRequestId,
      // The instant the user picked. Whether it is acceptable (future, not
      // locked) is decided by the server clock.
      'dateTimeMs': dateTime.millisecondsSinceEpoch,
      'place': place,
      if (_has(placeCategory)) 'placeCategory': placeCategory,
      if (_has(placeId)) 'placeId': placeId,
      if (_has(placeAddress)) 'placeAddress': placeAddress,
      if (placeLat != null) 'placeLat': placeLat,
      if (placeLng != null) 'placeLng': placeLng,
    });
  }

  /// `expired` is a normal answer: the proposal could no longer be applied
  /// and nothing changed.
  Future<ScheduleChangeAnswer> respond({
    required String roomId,
    required String promiseId,
    required String proposalId,
    required ScheduleChangeAction action,
  }) {
    return _send('respondPromiseScheduleChange', <String, dynamic>{
      'roomId': roomId,
      'promiseId': promiseId,
      'proposalId': proposalId,
      'action': action.wireValue,
    });
  }

  static bool _has(String? value) => value != null && value.trim().isNotEmpty;

  Future<ScheduleChangeAnswer> _send(
    String name,
    Map<String, dynamic> payload,
  ) async {
    final Object? data;
    try {
      data = await _call(name, payload);
    } catch (error) {
      _reportDeniedCall(error);
      throw ScheduleChangeException.fromError(error);
    }
    final answer = ScheduleChangeAnswer.fromCallable(data);
    if (answer == null) {
      throw const ScheduleChangeException(ScheduleChangeFailure.retryLater);
    }
    return answer;
  }
}
