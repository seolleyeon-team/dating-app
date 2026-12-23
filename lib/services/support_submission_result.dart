import 'package:cloud_functions/cloud_functions.dart'
    show FirebaseFunctionsException;

/// The answer of `submitInquiry` / `submitIssueReport`:
/// `{ caseId, receiptNumber, supportRoomId | null, duplicate, assignment }`.
class SupportSubmissionResult {
  final String caseId;

  /// The number the user can quote to support. The same request id always
  /// answers the same number.
  final String receiptNumber;

  /// Null when the case is stored without a chat room (no operator, several
  /// operators, or no follow-up wanted): the receipt is shown and nothing
  /// is opened.
  final String? supportRoomId;

  /// The same request was already received: nothing new was created.
  final bool duplicate;

  const SupportSubmissionResult({
    required this.caseId,
    this.receiptNumber = '',
    this.supportRoomId,
    this.duplicate = false,
  });

  bool get hasSupportChat =>
      supportRoomId != null && supportRoomId!.trim().isNotEmpty;

  bool get hasReceiptNumber => receiptNumber.trim().isNotEmpty;

  /// Null when [raw] is not that answer (no receipt number): the caller
  /// then treats the submission as not confirmed and may retry with the
  /// SAME request id.
  static SupportSubmissionResult? fromCallable(Object? raw) {
    if (raw is! Map) return null;
    final receiptNumber = raw['receiptNumber'];
    if (receiptNumber is! String || receiptNumber.trim().isEmpty) return null;
    final room = raw['supportRoomId'];
    return SupportSubmissionResult(
      caseId: raw['caseId']?.toString() ?? '',
      receiptNumber: receiptNumber.trim(),
      supportRoomId: room is String && room.trim().isNotEmpty
          ? room.trim()
          : null,
      duplicate: raw['duplicate'] == true,
    );
  }
}

/// Why an inquiry / issue report was not received. Each value is its own
/// state on the screen; none is "try again" by default.
enum SupportSubmissionFailure {
  /// `client_request_id_invalid`: the request id was refused. The draft's id
  /// is dropped so that the next attempt carries a new one.
  requestIdInvalid,

  /// `support_rate_limited`: 10 cases per account per day. Not retried
  /// automatically; tomorrow the same draft can be sent.
  rateLimited,

  /// Not answered, or failed: the SAME request id may be sent again.
  retryLater,
}

class SupportSubmissionException implements Exception {
  const SupportSubmissionException(this.failure);

  final SupportSubmissionFailure failure;

  /// `details.detail` (stable) decides; the server's message is never
  /// matched, shown or logged.
  static SupportSubmissionException fromError(Object error) {
    if (error is SupportSubmissionException) return error;
    if (error is FirebaseFunctionsException) {
      final details = error.details;
      final detail = details is Map ? details['detail'] : null;
      switch (detail) {
        case 'client_request_id_invalid':
          return const SupportSubmissionException(
            SupportSubmissionFailure.requestIdInvalid,
          );
        case 'support_rate_limited':
          return const SupportSubmissionException(
            SupportSubmissionFailure.rateLimited,
          );
      }
    }
    return const SupportSubmissionException(
      SupportSubmissionFailure.retryLater,
    );
  }

  String userMessage({required String noun}) => switch (failure) {
    SupportSubmissionFailure.requestIdInvalid =>
      '요청을 확인하지 못해 접수하지 못했어요.\n다시 한 번 보내 주세요.',
    SupportSubmissionFailure.rateLimited =>
      '오늘 접수할 수 있는 횟수를 모두 사용했어요.\n작성한 내용은 그대로 두었으니 내일 다시 보내 주세요.',
    SupportSubmissionFailure.retryLater => '$noun 접수하지 못했어요.\n잠시 후 다시 시도해주세요.',
  };

  @override
  String toString() => 'SupportSubmissionException(${failure.name})';
}
