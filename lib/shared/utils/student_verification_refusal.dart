import 'package:cloud_functions/cloud_functions.dart'
    show FirebaseFunctionsException;

/// RIGHTS-C6: a callable refused because the account has no verified school
/// mailbox (`failed-precondition`, `details.detail`). A decision of the
/// server with its own message — never shown as "try again later".
bool isStudentVerificationRequired(Object error) {
  if (error is! FirebaseFunctionsException) return false;
  final details = error.details;
  return details is Map &&
      details['detail']?.toString() == 'student_verification_required';
}

const String studentVerificationRequiredMessage =
    '학교 이메일 인증을 완료한 계정만 이용할 수 있어요. 인증을 마친 뒤 다시 시도해 주세요.';
