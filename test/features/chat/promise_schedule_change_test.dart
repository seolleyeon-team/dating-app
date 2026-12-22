// MEET-B-C3 / AUD-07: a CONFIRMED promise is changed by a proposal the other
// party accepts. Until then the confirmed schedule stands everywhere; the
// client never rewrites a confirmed promise, its author pair or its card.

import 'dart:io';

import 'package:cloud_firestore/cloud_firestore.dart' show Timestamp;
import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter/cupertino.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/account_sanction/models/account_sanction.dart'
    show isAccountStateDenial;
import 'package:seolleyeon/features/chat/models/promise_schedule_change.dart';
import 'package:seolleyeon/features/chat/services/chat_service.dart'
    show PromiseEditRefusal, promiseInPlaceEditRefusal;
import 'package:seolleyeon/features/chat/services/promise_schedule_change_gateway.dart';
import 'package:seolleyeon/features/chat/widgets/schedule_change_proposal_card.dart';

FirebaseFunctionsException _refusal(
  String code,
  String reason, {
  bool withDetails = true,
}) => FirebaseFunctionsException(
  code: code,
  message: reason,
  details: withDetails ? <String, Object?>{'reason': reason} : null,
);

Map<String, dynamic> _card({
  String status = 'pending',
  String proposer = 'alice',
  int? expiresAtMs,
}) => <String, dynamic>{
  'type': 'schedule_change_request',
  'senderId': proposer,
  'text': '일정 변경을 제안했어요',
  'promiseId': 'p1',
  'proposalId': 'prop1',
  'dateTime': Timestamp.fromDate(DateTime(2027, 1, 9, 19, 30)),
  'place': '학생회관',
  'placeCategory': '카페',
  'status': status,
  'expiresAtMs': ?expiresAtMs,
};

final DateTime _displayNow = DateTime(2027, 1, 5, 12);

class _Calls {
  final List<(String, Map<String, dynamic>)> sent = [];
  Object? Function(String name)? answer;

  Future<Object?> call(String name, Map<String, dynamic> payload) async {
    sent.add((name, payload));
    final result = answer?.call(name);
    if (result is Exception) throw result;
    return result;
  }
}

Future<void> _pumpCard(
  WidgetTester tester, {
  required Map<String, dynamic> data,
  required String viewer,
  bool busy = false,
  DateTime? displayNow,
  void Function(ScheduleChangeAction)? onAction,
}) {
  return tester.pumpWidget(
    CupertinoApp(
      home: CupertinoPageScaffold(
        child: Center(
          child: ScheduleChangeProposalCard(
            proposal: PromiseScheduleChange.fromMessage(data)!,
            viewerId: viewer,
            displayNow: displayNow ?? _displayNow,
            busy: busy,
            onAction: onAction ?? (_) {},
          ),
        ),
      ),
    ),
  );
}

void main() {
  group('the proposal card message', () {
    test('is parsed from the server-written card', () {
      final proposal = PromiseScheduleChange.fromMessage(
        _card(expiresAtMs: 1234),
      )!;
      expect(proposal.proposalId, 'prop1');
      expect(proposal.promiseId, 'p1');
      expect(proposal.proposedBy, 'alice');
      expect(proposal.status, ScheduleChangeStatus.pending);
      expect(proposal.dateTime, DateTime(2027, 1, 9, 19, 30));
      expect(proposal.place, '학생회관');
      expect(proposal.expiresAtMs, 1234);
    });

    test('another message type, or a card without ids, is not a proposal', () {
      expect(
        PromiseScheduleChange.fromMessage({..._card(), 'type': 'text'}),
        isNull,
      );
      expect(
        PromiseScheduleChange.fromMessage({..._card(), 'proposalId': ' '}),
        isNull,
      );
      expect(
        PromiseScheduleChange.fromMessage(_card()..remove('promiseId')),
        isNull,
      );
    });

    test('every server status is known; an unknown one is never pending', () {
      for (final (raw, status) in const [
        ('pending', ScheduleChangeStatus.pending),
        ('accepted', ScheduleChangeStatus.accepted),
        ('declined', ScheduleChangeStatus.declined),
        ('withdrawn', ScheduleChangeStatus.withdrawn),
        ('expired', ScheduleChangeStatus.expired),
      ]) {
        expect(ScheduleChangeStatus.parse(raw), status);
      }
      final unknown = PromiseScheduleChange.fromMessage(
        _card(status: 'something_new'),
      )!;
      expect(unknown.status, ScheduleChangeStatus.unknown);
      expect(unknown.actionsFor('bob', _displayNow), isEmpty);
    });

    test('the proposer may withdraw, the other party accept or decline', () {
      final proposal = PromiseScheduleChange.fromMessage(_card())!;
      expect(proposal.actionsFor('alice', _displayNow), const [
        ScheduleChangeAction.withdraw,
      ]);
      expect(proposal.actionsFor('bob', _displayNow), const [
        ScheduleChangeAction.accept,
        ScheduleChangeAction.decline,
      ]);
      expect(proposal.actionsFor('', _displayNow), isEmpty);
      for (final closed in ['accepted', 'declined', 'withdrawn', 'expired']) {
        final card = PromiseScheduleChange.fromMessage(_card(status: closed))!;
        expect(card.actionsFor('alice', _displayNow), isEmpty, reason: closed);
        expect(card.actionsFor('bob', _displayNow), isEmpty, reason: closed);
      }
    });

    test('a pending proposal past its server expiry is SHOWN as expired', () {
      final expiry = _displayNow.millisecondsSinceEpoch;
      final proposal = PromiseScheduleChange.fromMessage(
        _card(expiresAtMs: expiry),
      )!;
      final before = _displayNow.subtract(const Duration(seconds: 1));
      expect(proposal.shownStatus(before), ScheduleChangeStatus.pending);
      expect(proposal.shownStatus(_displayNow), ScheduleChangeStatus.expired);
      expect(proposal.actionsFor('bob', _displayNow), isEmpty);
      // The stored status is not rewritten by the display.
      expect(proposal.status, ScheduleChangeStatus.pending);
      // Without an expiry from the server nothing expires on the device.
      final open = PromiseScheduleChange.fromMessage(_card())!;
      expect(open.shownStatus(DateTime(2100)), ScheduleChangeStatus.pending);
    });

    test('every state says that the confirmed schedule stands', () {
      for (final status in ['pending', 'declined', 'withdrawn', 'expired']) {
        final text = PromiseScheduleChange.fromMessage(
          _card(status: status),
        )!.statusText(_displayNow);
        expect(text, contains('확정된 일정은 그대로'), reason: status);
      }
      expect(
        PromiseScheduleChange.fromMessage(
          _card(status: 'accepted'),
        )!.statusText(_displayNow),
        contains('일정이 변경되었어요'),
      );
    });
  });

  group('the "change schedule" entry', () {
    final confirmed = DateTime(2027, 1, 9, 19);

    test('is offered for a confirmed promise with no pending proposal', () {
      expect(
        showScheduleChangeEntry(
          confirmedDateTime: confirmed,
          hasPendingProposal: false,
          displayNow: confirmed.subtract(const Duration(hours: 2)),
        ),
        isTrue,
      );
    });

    test('is hidden while a proposal is pending', () {
      expect(
        showScheduleChangeEntry(
          confirmedDateTime: confirmed,
          hasPendingProposal: true,
          displayNow: confirmed.subtract(const Duration(hours: 2)),
        ),
        isFalse,
      );
    });

    test('is hidden from 15 minutes before the confirmed time', () {
      bool at(Duration before) => showScheduleChangeEntry(
        confirmedDateTime: confirmed,
        hasPendingProposal: false,
        displayNow: confirmed.subtract(before),
      );
      expect(at(const Duration(minutes: 15, seconds: 1)), isTrue);
      expect(at(const Duration(minutes: 15)), isFalse);
      expect(at(Duration.zero), isFalse);
      expect(at(const Duration(minutes: -30)), isFalse);
    });

    test('is hidden when the card is not a confirmed promise', () {
      expect(
        showScheduleChangeEntry(
          confirmedDateTime: null,
          hasPendingProposal: false,
          displayNow: _displayNow,
        ),
        isFalse,
      );
    });
  });

  group('the callables', () {
    test('propose sends the contract payload with one request id', () async {
      final calls = _Calls()
        ..answer = (_) => <String, Object?>{
          'proposalId': 'prop1',
          'status': 'pending',
          'proposedBy': 'alice',
          'dateTimeMs': 1,
          'expiresAtMs': 2,
        };
      final gateway = PromiseScheduleChangeGateway(call: calls.call);
      final id = PromiseScheduleChangeGateway.newClientRequestId();
      expect(RegExp(r'^[A-Za-z0-9_-]{8,64}$').hasMatch(id), isTrue);

      final when = DateTime(2027, 1, 9, 19, 30);
      final answer = await gateway.propose(
        roomId: 'room1',
        promiseId: 'p1',
        clientRequestId: id,
        dateTime: when,
        place: '학생회관',
        placeCategory: '카페',
        placeId: '',
        placeLat: 37.5,
        placeLng: 127.0,
      );
      expect(answer.status, ScheduleChangeStatus.pending);
      expect(calls.sent.single.$1, 'proposePromiseScheduleChange');
      expect(calls.sent.single.$2, <String, dynamic>{
        'roomId': 'room1',
        'promiseId': 'p1',
        'clientRequestId': id,
        'dateTimeMs': when.millisecondsSinceEpoch,
        'place': '학생회관',
        'placeCategory': '카페',
        'placeLat': 37.5,
        'placeLng': 127.0,
      });
    });

    test('respond sends accept / decline / withdraw', () async {
      final calls = _Calls()
        ..answer = (_) => <String, Object?>{
          'proposalId': 'prop1',
          'status': 'accepted',
        };
      final gateway = PromiseScheduleChangeGateway(call: calls.call);
      for (final action in ScheduleChangeAction.values) {
        await gateway.respond(
          roomId: 'room1',
          promiseId: 'p1',
          proposalId: 'prop1',
          action: action,
        );
      }
      expect(calls.sent.map((call) => call.$1).toSet(), {
        'respondPromiseScheduleChange',
      });
      expect(calls.sent.map((call) => call.$2['action']), [
        'accept',
        'decline',
        'withdraw',
      ]);
      expect(calls.sent.first.$2, <String, dynamic>{
        'roomId': 'room1',
        'promiseId': 'p1',
        'proposalId': 'prop1',
        'action': 'accept',
      });
    });

    test('"expired" is an answer, not an error', () async {
      final calls = _Calls()
        ..answer = (_) => <String, Object?>{
          'proposalId': 'prop1',
          'status': 'expired',
        };
      final answer = await PromiseScheduleChangeGateway(call: calls.call)
          .respond(
            roomId: 'room1',
            promiseId: 'p1',
            proposalId: 'prop1',
            action: ScheduleChangeAction.accept,
          );
      expect(answer.status, ScheduleChangeStatus.expired);
    });

    test('an answer that confirms nothing is not a success', () async {
      for (final Object? bad in [
        null,
        'ok',
        <String, Object?>{'status': 'pending'},
        <String, Object?>{'proposalId': 'prop1', 'status': 'done'},
      ]) {
        final calls = _Calls()..answer = (_) => bad;
        await expectLater(
          PromiseScheduleChangeGateway(call: calls.call).respond(
            roomId: 'room1',
            promiseId: 'p1',
            proposalId: 'prop1',
            action: ScheduleChangeAction.decline,
          ),
          throwsA(
            isA<ScheduleChangeException>().having(
              (e) => e.failure,
              'failure',
              ScheduleChangeFailure.retryLater,
            ),
          ),
        );
      }
    });

    test('every stable reason has its own failure and message', () {
      const table = <(String, String, ScheduleChangeFailure)>[
        (
          'invalid-argument',
          'schedule_change_args_invalid',
          ScheduleChangeFailure.argsInvalid,
        ),
        ('not-found', 'promise_missing', ScheduleChangeFailure.promiseMissing),
        (
          'permission-denied',
          'not_room_participant',
          ScheduleChangeFailure.notRoomParticipant,
        ),
        (
          'permission-denied',
          'not_promise_party',
          ScheduleChangeFailure.notPromiseParty,
        ),
        (
          'permission-denied',
          'schedule_change_own_proposal',
          ScheduleChangeFailure.ownProposal,
        ),
        (
          'permission-denied',
          'schedule_change_not_proposer',
          ScheduleChangeFailure.notProposer,
        ),
        (
          'failed-precondition',
          'promise_not_confirmed',
          ScheduleChangeFailure.promiseNotConfirmed,
        ),
        (
          'failed-precondition',
          'schedule_locked',
          ScheduleChangeFailure.scheduleLocked,
        ),
        (
          'failed-precondition',
          'schedule_change_pending',
          ScheduleChangeFailure.alreadyPending,
        ),
        (
          'failed-precondition',
          'schedule_change_no_change',
          ScheduleChangeFailure.noChange,
        ),
        (
          'failed-precondition',
          'schedule_change_time_invalid',
          ScheduleChangeFailure.timeInvalid,
        ),
        (
          'failed-precondition',
          'schedule_change_missing',
          ScheduleChangeFailure.proposalMissing,
        ),
        (
          'failed-precondition',
          'schedule_change_already_resolved',
          ScheduleChangeFailure.alreadyResolved,
        ),
        (
          'failed-precondition',
          'room_not_active',
          ScheduleChangeFailure.roomNotActive,
        ),
        ('failed-precondition', 'blocked', ScheduleChangeFailure.blocked),
      ];
      const generic = ScheduleChangeException(ScheduleChangeFailure.retryLater);
      final messages = <String>{};
      for (final (code, reason, failure) in table) {
        final mapped = ScheduleChangeException.fromError(
          _refusal(code, reason),
        );
        expect(mapped.failure, failure, reason: reason);
        expect(mapped.canRetry, isFalse, reason: reason);
        expect(mapped.userMessage, isNot(generic.userMessage), reason: reason);
        expect(mapped.userMessage, isNot(contains(reason)), reason: reason);
        messages.add(mapped.userMessage);
        // The message carries the same reason when details are missing.
        expect(
          ScheduleChangeException.fromError(
            _refusal(code, reason, withDetails: false),
          ).failure,
          failure,
          reason: '$reason (message)',
        );
      }
      expect(messages, hasLength(table.length));
      // CHANGED (review F5). Before: `values.length - 2` — every failure but
      // `studentVerificationRequired` and `retryLater` is a `details.reason`
      // of the table. Two more failures that are not reasons were added
      // (`accountRestricted`, `conditionNotMet`); the table still has to
      // cover every other value.
      expect(table, hasLength(ScheduleChangeFailure.values.length - 4));
      expect(
        {for (final (_, _, failure) in table) failure},
        ScheduleChangeFailure.values.toSet().difference({
          ScheduleChangeFailure.studentVerificationRequired,
          ScheduleChangeFailure.accountRestricted,
          ScheduleChangeFailure.conditionNotMet,
          ScheduleChangeFailure.retryLater,
        }),
      );
    });

    // Review F5: refusals of the account itself are answers, not "not
    // answered" — no retry is offered and the sanction monitor is told.
    test('an account-state refusal is not retryable and has its own '
        'message', () {
      const generic = ScheduleChangeException(ScheduleChangeFailure.retryLater);
      for (final detail in [
        'account_suspended',
        'account_banned',
        'account_withdrawn',
        'account_inactive',
      ]) {
        final mapped = ScheduleChangeException.fromError(
          FirebaseFunctionsException(
            code: 'permission-denied',
            message: 'server text that is never shown',
            details: <String, Object?>{'detail': detail},
          ),
        );
        expect(
          mapped.failure,
          ScheduleChangeFailure.accountRestricted,
          reason: detail,
        );
        expect(mapped.canRetry, isFalse, reason: detail);
        expect(mapped.userMessage, isNot(generic.userMessage));
        expect(mapped.userMessage, isNot(contains(detail)));
        expect(mapped.userMessage, isNot(contains('server text')));
      }
      // The same code with a reason of the table keeps its own meaning.
      expect(
        ScheduleChangeException.fromError(
          _refusal('permission-denied', 'not_promise_party'),
        ).failure,
        ScheduleChangeFailure.notPromiseParty,
      );
    });

    test('the adult-verification refusal (failed-precondition, a sentence, '
        'no details) is not retryable', () {
      final mapped = ScheduleChangeException.fromError(
        FirebaseFunctionsException(
          code: 'failed-precondition',
          message: '본인인증(성인 인증)을 완료한 뒤 이용할 수 있어요.',
        ),
      );
      expect(mapped.failure, ScheduleChangeFailure.conditionNotMet);
      expect(mapped.canRetry, isFalse);
      expect(
        mapped.userMessage,
        isNot(
          const ScheduleChangeException(
            ScheduleChangeFailure.retryLater,
          ).userMessage,
        ),
      );
      // Decided by the shape (no code at all), never by the sentence.
      expect(
        ScheduleChangeException.fromError(
          FirebaseFunctionsException(
            code: 'failed-precondition',
            message: 'Any other sentence of the server.',
          ),
        ).failure,
        ScheduleChangeFailure.conditionNotMet,
      );
      final source = File(
        'lib/features/chat/models/promise_schedule_change.dart',
      ).readAsStringSync();
      expect(source, isNot(contains('본인인증(성인 인증)을 완료한')));
    });

    test('the gateway shows every failed call to the sanction monitor and '
        'still throws the mapped failure', () async {
      final denial = FirebaseFunctionsException(
        code: 'permission-denied',
        message: 'x',
        details: const <String, Object?>{'detail': 'account_suspended'},
      );
      final reported = <Object?>[];
      final calls = _Calls()..answer = (_) => denial;
      final gateway = PromiseScheduleChangeGateway(
        call: calls.call,
        reportDeniedCall: reported.add,
      );

      await expectLater(
        gateway.respond(
          roomId: 'room1',
          promiseId: 'p1',
          proposalId: 'prop1',
          action: ScheduleChangeAction.accept,
        ),
        throwsA(
          isA<ScheduleChangeException>()
              .having(
                (e) => e.failure,
                'failure',
                ScheduleChangeFailure.accountRestricted,
              )
              .having((e) => e.canRetry, 'canRetry', isFalse),
        ),
      );
      expect(reported, [same(denial)]);
      expect(isAccountStateDenial(reported.single), isTrue);

      // Without a seam the monitor itself is the receiver.
      final source = File(
        'lib/features/chat/services/promise_schedule_change_gateway.dart',
      ).readAsStringSync();
      expect(
        source,
        contains('reportDeniedCall ?? AccountSanctionMonitor.reportDeniedCall'),
      );
    });

    test('a missing verified school mailbox has its own message', () {
      final mapped = ScheduleChangeException.fromError(
        FirebaseFunctionsException(
          code: 'failed-precondition',
          message: 'x',
          details: const <String, Object?>{
            'detail': 'student_verification_required',
          },
        ),
      );
      expect(mapped.failure, ScheduleChangeFailure.studentVerificationRequired);
      expect(mapped.canRetry, isFalse);
    });

    test('anything else may be retried with the same request', () {
      for (final Object error in [
        StateError('offline'),
        _refusal('unavailable', 'UNAVAILABLE', withDetails: false),
        _refusal('failed-precondition', 'a_reason_of_tomorrow'),
      ]) {
        final mapped = ScheduleChangeException.fromError(error);
        expect(mapped.failure, ScheduleChangeFailure.retryLater);
        expect(mapped.canRetry, isTrue);
      }
    });
  });

  group('in-place edit of a promise', () {
    test('the author edits a promise that is still requested', () {
      expect(
        promiseInPlaceEditRefusal(const {
          'status': 'requested',
          'requestedBy': 'alice',
          'requestedTo': 'bob',
        }, editedBy: 'alice'),
        isNull,
      );
    });

    test('the recipient never edits it (no swap of the author pair)', () {
      final refusal = promiseInPlaceEditRefusal(const {
        'status': 'requested',
        'requestedBy': 'alice',
        'requestedTo': 'bob',
      }, editedBy: 'bob');
      expect(refusal!.refusal, PromiseEditRefusal.notAuthor);
    });

    test('a confirmed promise is never edited in place, by anybody', () {
      for (final status in ['confirmed', 'in_progress', 'completed', '']) {
        for (final editor in ['alice', 'bob']) {
          final refusal = promiseInPlaceEditRefusal({
            'status': status,
            'requestedBy': 'alice',
            'requestedTo': 'bob',
          }, editedBy: editor);
          expect(
            refusal!.refusal,
            PromiseEditRefusal.notRequested,
            reason: '$status / $editor',
          );
          expect(refusal.userMessage, contains('일정 변경을 제안'));
        }
      }
    });
  });

  group('the proposal card', () {
    testWidgets('the other party gets accept and decline', (tester) async {
      final taps = <ScheduleChangeAction>[];
      await _pumpCard(tester, data: _card(), viewer: 'bob', onAction: taps.add);

      expect(find.text('상대방이 일정 변경을 제안했어요'), findsOneWidget);
      expect(
        find.byKey(const ValueKey('schedule-change-withdraw-prop1')),
        findsNothing,
      );
      // The PROPOSED time, labelled as a proposal.
      expect(find.textContaining('제안한 일정: 1월 9일 오후 7:30'), findsOneWidget);
      expect(find.textContaining('확정된 일정은 그대로'), findsOneWidget);

      await tester.tap(
        find.byKey(const ValueKey('schedule-change-accept-prop1')),
      );
      await tester.tap(
        find.byKey(const ValueKey('schedule-change-decline-prop1')),
      );
      expect(taps, const [
        ScheduleChangeAction.accept,
        ScheduleChangeAction.decline,
      ]);
    });

    testWidgets('the proposer gets withdraw only', (tester) async {
      final taps = <ScheduleChangeAction>[];
      await _pumpCard(
        tester,
        data: _card(),
        viewer: 'alice',
        onAction: taps.add,
      );

      expect(find.text('일정 변경을 제안했어요'), findsOneWidget);
      expect(
        find.byKey(const ValueKey('schedule-change-accept-prop1')),
        findsNothing,
      );
      expect(
        find.byKey(const ValueKey('schedule-change-decline-prop1')),
        findsNothing,
      );
      await tester.tap(
        find.byKey(const ValueKey('schedule-change-withdraw-prop1')),
      );
      expect(taps, const [ScheduleChangeAction.withdraw]);
    });

    testWidgets('a request on its way offers no second one', (tester) async {
      await _pumpCard(tester, data: _card(), viewer: 'bob', busy: true);
      expect(
        find.byKey(const ValueKey('schedule-change-busy')),
        findsOneWidget,
      );
      expect(find.byType(CupertinoButton), findsNothing);
    });

    testWidgets('a closed or expired proposal has no buttons', (tester) async {
      for (final status in ['accepted', 'declined', 'withdrawn', 'expired']) {
        await _pumpCard(
          tester,
          data: _card(status: status),
          viewer: 'bob',
        );
        expect(find.byType(CupertinoButton), findsNothing, reason: status);
      }
      await _pumpCard(
        tester,
        data: _card(expiresAtMs: _displayNow.millisecondsSinceEpoch - 1),
        viewer: 'bob',
      );
      expect(find.byType(CupertinoButton), findsNothing);
      expect(find.textContaining('유효 시간이 지났어요'), findsOneWidget);
    });
  });

  group('source contract', () {
    final service = File(
      'lib/features/chat/services/chat_service.dart',
    ).readAsStringSync();
    final screen = File(
      'lib/features/chat/screens/chat_room_screen.dart',
    ).readAsStringSync();

    String body(String source, String from, String to) {
      final start = source.indexOf(from);
      expect(start, isNonNegative, reason: from);
      final end = source.indexOf(to, start + from.length);
      expect(end, greaterThan(start), reason: to);
      return source.substring(start, end);
    }

    test('updatePromise writes neither the author pair nor the status', () {
      final update = body(
        service,
        'Future<void> updatePromise({',
        'Future<void> acceptPromise({',
      );
      expect(update, contains('promiseInPlaceEditRefusal('));
      for (final forbidden in [
        "'requestedBy':",
        "'requestedTo':",
        "'status':",
        "'senderId':",
        "'type':",
        "'acceptedAt':",
        "'activePromise'",
      ]) {
        expect(update, isNot(contains(forbidden)), reason: forbidden);
      }
    });

    test('the confirmed card proposes; it has no edit path', () {
      expect(screen, isNot(contains("'약속 수정'")));
      final banner = body(
        screen,
        'class _PromiseConfirmedBanner',
        'class _PromiseCompletedBanner',
      );
      expect(banner, contains('onProposeChange'));
      expect(banner, isNot(contains('onEdit')));

      final propose = body(
        screen,
        'Future<void> _proposeScheduleChange(',
        'Future<void> _respondScheduleChange(',
      );
      expect(propose, contains('_scheduleChanges.propose('));
      expect(propose, isNot(contains('updatePromise')));
      expect(propose, isNot(contains('createPromise')));
      // One request id per user action, created outside the retry loop.
      expect(
        propose.indexOf('newClientRequestId()'),
        lessThan(propose.indexOf('while (mounted)')),
      );
      expect(
        RegExp('newClientRequestId\\(\\)').allMatches(propose),
        hasLength(1),
      );
    });

    test('a proposal card never becomes the promise card', () {
      final map = body(
        screen,
        '_ChatMessage _mapMessage(',
        "'promise_request'",
      );
      expect(map, contains('PromiseScheduleChange.fromMessage(data)'));
      expect(map, contains('MessageType.scheduleChange'));
      // The proposal's time is not handed to the promise fields.
      final proposalBranch = body(
        map,
        'if (scheduleChange != null)',
        'scheduleChange: scheduleChange,',
      );
      expect(proposalBranch, isNot(contains('promiseDateTime')));
      expect(proposalBranch, isNot(contains('promiseId:')));
    });

    test('no promise dialog shows the raw error', () {
      expect(screen, isNot(contains(r'\n\n$e')));
      expect(screen, isNot(contains('Firestore 규칙과')));
    });
  });
}
