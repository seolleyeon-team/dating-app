import 'package:cloud_firestore/cloud_firestore.dart' show Timestamp;
import 'package:cloud_functions/cloud_functions.dart'
    show FirebaseFunctionsException;

import '../../account_sanction/models/account_sanction.dart'
    show isAccountStateDenial;

/// The chat message type of a schedule-change proposal card
/// (`messages/sc_<proposalId>`).
const String scheduleChangeMessageType = 'schedule_change_request';

/// The state of a proposal to change a CONFIRMED promise (MEET-B-C3). Until
/// it is [accepted] nothing of the confirmed schedule changes.
enum ScheduleChangeStatus {
  pending,
  accepted,
  declined,
  withdrawn,
  expired,

  /// A value this build does not know: shown as closed, never as pending.
  unknown;

  static ScheduleChangeStatus parse(Object? raw) {
    switch (raw?.toString().trim().toLowerCase()) {
      case 'pending':
        return ScheduleChangeStatus.pending;
      case 'accepted':
        return ScheduleChangeStatus.accepted;
      case 'declined':
        return ScheduleChangeStatus.declined;
      case 'withdrawn':
        return ScheduleChangeStatus.withdrawn;
      case 'expired':
        return ScheduleChangeStatus.expired;
      default:
        return ScheduleChangeStatus.unknown;
    }
  }
}

/// What the other party / the proposer may do with a pending proposal.
enum ScheduleChangeAction {
  accept('accept'),
  decline('decline'),
  withdraw('withdraw');

  const ScheduleChangeAction(this.wireValue);

  final String wireValue;
}

/// A proposal as the server wrote it on the proposal card message (or on
/// `promises/{id}.scheduleChange`). Read-only for the client.
class PromiseScheduleChange {
  const PromiseScheduleChange({
    required this.proposalId,
    required this.promiseId,
    required this.proposedBy,
    required this.status,
    this.dateTime,
    this.place,
    this.placeCategory,
    this.expiresAtMs,
  });

  final String proposalId;
  final String promiseId;
  final String proposedBy;
  final ScheduleChangeStatus status;

  /// The PROPOSED time. Never the meeting's time until [status] is accepted.
  final DateTime? dateTime;
  final String? place;
  final String? placeCategory;

  /// The server's expiry instant of a pending proposal (epoch ms).
  final int? expiresAtMs;

  bool get isPending => status == ScheduleChangeStatus.pending;

  /// The status the card SHOWS. A pending proposal whose `expiresAtMs` has
  /// passed on the screen's display clock is shown as expired (MEET-B-C3,
  /// display only): the server marks it on the next call that touches it and
  /// stays the only judge — a proposal shown as expired here unlocks
  /// nothing, and one still shown as pending is answered `expired` by the
  /// server when it really is.
  ScheduleChangeStatus shownStatus(DateTime displayNow) {
    final expiry = expiresAtMs;
    if (status == ScheduleChangeStatus.pending &&
        expiry != null &&
        displayNow.millisecondsSinceEpoch >= expiry) {
      return ScheduleChangeStatus.expired;
    }
    return status;
  }

  /// Null when [data] is not a proposal card (no proposal / promise id).
  static PromiseScheduleChange? fromMessage(Map<String, dynamic> data) {
    if (data['type']?.toString() != scheduleChangeMessageType) return null;
    final proposalId = data['proposalId']?.toString().trim() ?? '';
    final promiseId = data['promiseId']?.toString().trim() ?? '';
    if (proposalId.isEmpty || promiseId.isEmpty) return null;
    final dateTime = data['dateTime'];
    final expiresAtMs = data['expiresAtMs'];
    return PromiseScheduleChange(
      proposalId: proposalId,
      promiseId: promiseId,
      proposedBy: data['senderId']?.toString() ?? '',
      status: ScheduleChangeStatus.parse(data['status']),
      dateTime: dateTime is Timestamp ? dateTime.toDate() : null,
      place: _text(data['place']),
      placeCategory: _text(data['placeCategory']),
      expiresAtMs: expiresAtMs is num ? expiresAtMs.toInt() : null,
    );
  }

  static String? _text(Object? value) {
    final text = value?.toString().trim() ?? '';
    return text.isEmpty ? null : text;
  }

  /// What [viewerId] may do: the proposer withdraws, anybody else who sees
  /// the card may answer. The server decides who really is the other party
  /// (`not_promise_party` is its own message).
  List<ScheduleChangeAction> actionsFor(String viewerId, DateTime displayNow) {
    if (shownStatus(displayNow) != ScheduleChangeStatus.pending ||
        viewerId.isEmpty) {
      return const [];
    }
    if (viewerId == proposedBy) return const [ScheduleChangeAction.withdraw];
    return const [ScheduleChangeAction.accept, ScheduleChangeAction.decline];
  }

  String statusText(DateTime displayNow) => switch (shownStatus(displayNow)) {
    ScheduleChangeStatus.pending => '상대방의 응답을 기다리는 중이에요. 수락 전까지 확정된 일정은 그대로예요.',
    ScheduleChangeStatus.accepted => '제안을 수락해 일정이 변경되었어요.',
    ScheduleChangeStatus.declined => '제안이 거절되었어요. 확정된 일정은 그대로예요.',
    ScheduleChangeStatus.withdrawn => '제안이 취소되었어요. 확정된 일정은 그대로예요.',
    ScheduleChangeStatus.expired => '제안의 유효 시간이 지났어요. 확정된 일정은 그대로예요.',
    ScheduleChangeStatus.unknown => '이 제안은 더 이상 진행 중이 아니에요.',
  };
}

/// The answer of `proposePromiseScheduleChange` /
/// `respondPromiseScheduleChange`:
/// `{ proposalId, status, proposedBy, dateTimeMs, expiresAtMs, duplicate? }`.
class ScheduleChangeAnswer {
  const ScheduleChangeAnswer({required this.proposalId, required this.status});

  final String proposalId;
  final ScheduleChangeStatus status;

  static ScheduleChangeAnswer? fromCallable(Object? raw) {
    if (raw is! Map) return null;
    final proposalId = raw['proposalId']?.toString().trim() ?? '';
    final status = ScheduleChangeStatus.parse(raw['status']);
    if (proposalId.isEmpty || status == ScheduleChangeStatus.unknown) {
      return null;
    }
    return ScheduleChangeAnswer(proposalId: proposalId, status: status);
  }
}

/// The stable refusals of the two callables (`details.reason`, MEET-B-C3).
enum ScheduleChangeFailure {
  argsInvalid,
  promiseMissing,
  notRoomParticipant,
  notPromiseParty,
  ownProposal,
  notProposer,
  promiseNotConfirmed,
  scheduleLocked,
  alreadyPending,
  noChange,
  timeInvalid,
  proposalMissing,
  alreadyResolved,
  roomNotActive,
  blocked,

  /// RIGHTS-C6: a verified school mailbox is required.
  studentVerificationRequired,

  /// The account itself is restricted (`permission-denied` with an
  /// `account_*` detail, the refusal of every gated callable). The same
  /// request can never succeed; the sanction monitor is told.
  accountRestricted,

  /// A standard precondition of the chat callables is not met and the
  /// server named no reason code — today the adult verification
  /// (`failed-precondition` with a sentence, no `details`). Sending the
  /// same request again cannot succeed.
  conditionNotMet,

  /// Not answered, or failed. The same request id may be sent again.
  retryLater,
}

class ScheduleChangeException implements Exception {
  const ScheduleChangeException(this.failure);

  final ScheduleChangeFailure failure;

  /// `details.reason` decides (the message carries the same reason string);
  /// Korean text is never matched.
  static ScheduleChangeException fromError(Object error) {
    if (error is ScheduleChangeException) return error;
    if (error is! FirebaseFunctionsException) {
      return const ScheduleChangeException(ScheduleChangeFailure.retryLater);
    }
    final details = error.details;
    final detail = details is Map ? details['detail']?.toString() : null;
    if (detail == 'student_verification_required') {
      return const ScheduleChangeException(
        ScheduleChangeFailure.studentVerificationRequired,
      );
    }
    if (isAccountStateDenial(error)) {
      return const ScheduleChangeException(
        ScheduleChangeFailure.accountRestricted,
      );
    }
    final reason = details is Map
        ? details['reason']?.toString()
        : error.message?.trim();
    // A precondition refusal that carries no code at all (no `details`, and
    // a message that is a sentence rather than a reason token): the server
    // answered, and it refused. It is not "not answered".
    if (error.code == 'failed-precondition' &&
        details is! Map &&
        !_reasonToken.hasMatch(reason ?? '')) {
      return const ScheduleChangeException(
        ScheduleChangeFailure.conditionNotMet,
      );
    }
    return ScheduleChangeException(switch (reason) {
      'schedule_change_args_invalid' => ScheduleChangeFailure.argsInvalid,
      'promise_missing' => ScheduleChangeFailure.promiseMissing,
      'not_room_participant' => ScheduleChangeFailure.notRoomParticipant,
      'not_promise_party' => ScheduleChangeFailure.notPromiseParty,
      'schedule_change_own_proposal' => ScheduleChangeFailure.ownProposal,
      'schedule_change_not_proposer' => ScheduleChangeFailure.notProposer,
      'promise_not_confirmed' => ScheduleChangeFailure.promiseNotConfirmed,
      'schedule_locked' => ScheduleChangeFailure.scheduleLocked,
      'schedule_change_pending' => ScheduleChangeFailure.alreadyPending,
      'schedule_change_no_change' => ScheduleChangeFailure.noChange,
      'schedule_change_time_invalid' => ScheduleChangeFailure.timeInvalid,
      'schedule_change_missing' => ScheduleChangeFailure.proposalMissing,
      'schedule_change_already_resolved' =>
        ScheduleChangeFailure.alreadyResolved,
      'room_not_active' => ScheduleChangeFailure.roomNotActive,
      'blocked' => ScheduleChangeFailure.blocked,
      _ => ScheduleChangeFailure.retryLater,
    });
  }

  /// The shape of a stable reason (`schedule_locked`, …). Text is never
  /// matched: this only tells a code from a sentence.
  static final RegExp _reasonToken = RegExp(r'^[A-Za-z][A-Za-z0-9_]*$');

  /// A later attempt with the SAME request may work.
  bool get canRetry => failure == ScheduleChangeFailure.retryLater;

  String get userMessage => switch (failure) {
    ScheduleChangeFailure.argsInvalid => '입력한 시간과 장소를 확인한 뒤 다시 제안해 주세요.',
    ScheduleChangeFailure.promiseMissing => '약속을 찾을 수 없어요. 채팅방을 다시 열어 확인해 주세요.',
    ScheduleChangeFailure.notRoomParticipant => '이 채팅방의 참여자만 일정을 바꿀 수 있어요.',
    ScheduleChangeFailure.notPromiseParty =>
      '이 약속을 제안했거나 받은 사람만 일정 변경을 제안하고 응답할 수 있어요.',
    ScheduleChangeFailure.ownProposal =>
      '내가 보낸 제안은 상대방이 응답해요. 취소하려면 제안 취소를 눌러 주세요.',
    ScheduleChangeFailure.notProposer => '제안을 보낸 사람만 취소할 수 있어요.',
    ScheduleChangeFailure.promiseNotConfirmed => '확정된 약속만 일정 변경을 제안할 수 있어요.',
    ScheduleChangeFailure.scheduleLocked =>
      '약속 시간이 가까워졌거나 이미 진행된 약속이라 일정을 바꿀 수 없어요. 확정된 일정은 그대로예요.',
    ScheduleChangeFailure.alreadyPending =>
      '이미 응답을 기다리는 일정 변경 제안이 있어요. 그 제안이 정리된 뒤 다시 제안해 주세요.',
    ScheduleChangeFailure.noChange => '확정된 일정과 같은 시간·장소예요. 바꿀 내용을 선택해 주세요.',
    ScheduleChangeFailure.timeInvalid =>
      '제안한 시간이 이미 지났거나 너무 먼 날짜예요. 다른 시간을 선택해 주세요.',
    ScheduleChangeFailure.proposalMissing =>
      '이 제안은 더 이상 유효하지 않아요. 확정된 일정은 그대로예요.',
    ScheduleChangeFailure.alreadyResolved => '이미 처리된 제안이에요.',
    ScheduleChangeFailure.roomNotActive => '종료된 채팅방에서는 일정을 바꿀 수 없어요.',
    ScheduleChangeFailure.blocked => '차단한 상대와는 일정 변경을 제안하거나 수락할 수 없어요.',
    ScheduleChangeFailure.studentVerificationRequired =>
      '학교 이메일 인증을 완료한 뒤 이용할 수 있어요.',
    ScheduleChangeFailure.accountRestricted =>
      '계정 이용이 제한되어 일정 변경을 제안하거나 응답할 수 없어요.',
    ScheduleChangeFailure.conditionNotMet =>
      '지금은 일정 변경을 제안하거나 응답할 수 없어요. 본인인증(성인 인증) 등 이용 조건을 '
          '확인해 주세요.',
    ScheduleChangeFailure.retryLater => '요청을 처리하지 못했어요. 잠시 후 다시 시도해 주세요.',
  };

  @override
  String toString() => 'ScheduleChangeException(${failure.name})';
}

/// How long before the confirmed time the "change schedule" entry is no
/// longer offered (the instant the server starts accepting arrival stamps).
const Duration scheduleChangeEntryLead = Duration(minutes: 15);

/// Whether the "change schedule" ENTRY is offered for a confirmed promise.
///
/// A display rule only — the server's `schedule_locked` / `schedule_change_
/// pending` refusals are the decision and have their own messages. The entry
/// is hidden while a proposal is pending (the pending card is shown instead)
/// and from 15 minutes before the confirmed time; [displayNow] is the
/// screen's display clock, the same one that draws the stamp entry.
bool showScheduleChangeEntry({
  required DateTime? confirmedDateTime,
  required bool hasPendingProposal,
  required DateTime displayNow,
}) {
  if (hasPendingProposal) return false;
  if (confirmedDateTime == null) return false;
  return displayNow.isBefore(
    confirmedDateTime.subtract(scheduleChangeEntryLead),
  );
}
