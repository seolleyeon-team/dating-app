import 'package:cloud_functions/cloud_functions.dart';

import '../../../shared/utils/student_verification_refusal.dart';

/// What the user is told when `submitSafetyStamp` does not accept a stamp.
class SafetyStampSubmitFailureNotice {
  const SafetyStampSubmitFailureNotice({
    required this.title,
    required this.message,
    required this.reason,
  });

  final String title;
  final String message;

  /// The server's refusal reason, or null when the failure was not a
  /// decision of the server (network, unexpected error).
  final String? reason;
}

/// Maps a `submitSafetyStamp` failure to a message the user can act on.
///
/// The server refuses with `failed-precondition` and
/// `details.reason` in `too_early | too_late | promise_time_missing |
/// meetup_not_completed`. Those are decisions, not errors: telling the user
/// to "try again later" for a window that has closed is wrong.
///
/// `proximity_not_verified` / `proximity_evidence_required`: the server did
/// not find a participant of the other side in what the device observed
/// (nobody of the other side nearby, a stale sighting). The user is told what
/// the device-side check already says in that case.
///
/// [pendingSeasonReplacement]: the stamp was an arrival stamp attempted while
/// a season meeting's schedule replacement is pending (the client cannot
/// see whether an earlier confirmed schedule is still in force). There the
/// time-window refusals are about the PREVIOUS schedule, and a
/// `failed-precondition` without a reason means the server holds no active
/// schedule for the promise.
SafetyStampSubmitFailureNotice describeSafetyStampSubmitFailure(
  Object error, {
  bool pendingSeasonReplacement = false,
}) {
  if (isStudentVerificationRequired(error)) {
    // RIGHTS-C6: a decision about the account, not about this stamp.
    return const SafetyStampSubmitFailureNotice(
      title: '학교 이메일 인증이 필요해요',
      message: studentVerificationRequiredMessage,
      reason: 'student_verification_required',
    );
  }
  if (error is FirebaseFunctionsException) {
    final details = error.details;
    final reason = details is Map ? details['reason']?.toString() : null;
    if (error.code == 'failed-precondition') {
      switch (reason) {
        case 'too_early':
          return SafetyStampSubmitFailureNotice(
            title: '아직 도장을 찍을 수 없어요',
            message: pendingSeasonReplacement
                ? '이전에 확정된 약속 시간 10분 전부터 만남 도장을 찍을 수 있어요.'
                : '약속 시간이 가까워지면 안전도장을 찍을 수 있어요.',
            reason: 'too_early',
          );
        case 'too_late':
          return SafetyStampSubmitFailureNotice(
            title: '도장을 찍을 수 있는 시간이 지났어요',
            message: pendingSeasonReplacement
                ? '이전에 확정된 약속의 만남 도장을 찍을 수 있는 시간이 지났어요.'
                : '이 약속은 안전도장을 찍을 수 있는 시간이 지나 더 이상 기록할 수 없어요.',
            reason: 'too_late',
          );
        case 'promise_time_missing':
          return const SafetyStampSubmitFailureNotice(
            title: '약속 시간을 확인할 수 없어요',
            message: '약속 정보를 다시 확인한 뒤 시도해주세요.',
            reason: 'promise_time_missing',
          );
        case 'proximity_not_verified':
        case 'proximity_evidence_required':
          return SafetyStampSubmitFailureNotice(
            title: '안전도장을 찍을 수 없어요',
            message:
                '상대방이 충분히 가까이 있어야 안전도장을 찍을 수 있어요. 휴대폰을 더 가까이 두고 다시 시도해주세요.',
            reason: reason,
          );
        case 'proximity_sides_unavailable':
          return const SafetyStampSubmitFailureNotice(
            title: '도장을 찍지 못했어요',
            message: '잠시 후 다시 시도해주세요.',
            reason: 'proximity_sides_unavailable',
          );
        case 'meetup_not_completed':
          return const SafetyStampSubmitFailureNotice(
            title: '만남 확인이 먼저 필요해요',
            message: '두 사람 모두 만남 도장을 찍은 뒤에 헤어짐 도장을 찍을 수 있어요.',
            reason: 'meetup_not_completed',
          );
      }
      if (pendingSeasonReplacement) {
        // No reason: the server has no active schedule for this promise (it
        // was never confirmed, or the meeting was really cancelled).
        return const SafetyStampSubmitFailureNotice(
          title: '지금은 도장을 찍을 수 없어요',
          message: '유지되고 있는 이전 확정 일정이 없어요. 새 일정이 확정되면 다시 시도해주세요.',
          reason: 'no_active_schedule',
        );
      }
    }
    if (error.code == 'unavailable' || error.code == 'deadline-exceeded') {
      return const SafetyStampSubmitFailureNotice(
        title: '도장을 찍지 못했어요',
        message: '네트워크 연결을 확인한 뒤 다시 시도해주세요.',
        reason: null,
      );
    }
  }
  return const SafetyStampSubmitFailureNotice(
    title: '도장을 찍지 못했어요',
    message: '잠시 후 다시 시도해주세요.',
    reason: null,
  );
}
