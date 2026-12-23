import 'package:cloud_functions/cloud_functions.dart'
    show FirebaseFunctionsException;

import '../../../shared/utils/student_verification_refusal.dart';

/// The stable refusals of the meeting callables (MEET-A / MEET-B). Each is a
/// decision of the server with its own message; none of them is shown as a
/// generic error and none is retried.
enum MeetingStableRefusal {
  /// MEET-A-C1 `CANNOT_CANCEL_ALREADY_MATCHED` / MEET-B-C1
  /// `meeting_room_open_exit_forbidden`: no cancel, leave or "cannot attend"
  /// once the meeting's room is open.
  roomOpenExitForbidden,

  /// MEET-A-C2 `NO_SHOW_REPORT_NOT_OPEN`.
  noShowReportNotOpen,

  /// MEET-A-C3 `BLIND_REAPPLICATION_BLOCKED_ACTIVE_MEETING`: refused before
  /// any heart is deducted.
  reapplicationBlockedActiveMeeting,

  /// RIGHTS-C6: a verified school mailbox is required.
  studentVerificationRequired,
}

/// The stable refusal [error] carries, or null. Matches `details.code` /
/// `details.reason` / `details.detail` only — never the Korean message.
MeetingStableRefusal? meetingStableRefusalOf(Object error) {
  if (error is! FirebaseFunctionsException) return null;
  if (isStudentVerificationRequired(error)) {
    return MeetingStableRefusal.studentVerificationRequired;
  }
  final details = error.details;
  if (details is! Map) return null;
  switch (details['code']?.toString()) {
    case 'CANNOT_CANCEL_ALREADY_MATCHED':
      return MeetingStableRefusal.roomOpenExitForbidden;
    case 'NO_SHOW_REPORT_NOT_OPEN':
      return MeetingStableRefusal.noShowReportNotOpen;
    case 'BLIND_REAPPLICATION_BLOCKED_ACTIVE_MEETING':
      return MeetingStableRefusal.reapplicationBlockedActiveMeeting;
  }
  if (details['reason']?.toString() == 'meeting_room_open_exit_forbidden') {
    return MeetingStableRefusal.roomOpenExitForbidden;
  }
  return null;
}

String meetingStableRefusalMessage(MeetingStableRefusal refusal) {
  return switch (refusal) {
    MeetingStableRefusal.roomOpenExitForbidden =>
      '미팅 채팅방이 열린 뒤에는 참가를 취소하거나 나갈 수 없어요. '
          '도움이 필요하면 신고·차단이나 문의를 이용해 주세요.',
    MeetingStableRefusal.noShowReportNotOpen =>
      '불참 신고는 참석 확인 시간이 지난 뒤에 접수할 수 있어요.',
    MeetingStableRefusal.reapplicationBlockedActiveMeeting =>
      '아직 끝나지 않은 미팅에 참여 중이라 새로 신청할 수 없어요. 하트는 차감되지 않았어요.',
    MeetingStableRefusal.studentVerificationRequired =>
      studentVerificationRequiredMessage,
  };
}

/// The text a meeting screen shows for a failed action: the stable refusal's
/// own message when [error] carries one, [fallback] otherwise.
String meetingActionErrorMessage(Object error, {required String fallback}) {
  final refusal = meetingStableRefusalOf(error);
  return refusal == null ? fallback : meetingStableRefusalMessage(refusal);
}
