import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/foundation.dart';

import 'firebase_runtime.dart';
import 'support_draft_store.dart';
import 'support_submission_result.dart';

/// `submitIssueReport` (RIGHTS-C2). Every request carries the `clientRequestId` of
/// the composed draft: the same id always answers the same receipt.
class IssueReportService {
  IssueReportService({
    Future<Object?> Function(Map<String, dynamic> payload)? call,
    bool Function()? hasSession,
  }) : _call = call ?? _firebaseCall,
       _hasSession = hasSession ?? _firebaseHasSession;

  final Future<Object?> Function(Map<String, dynamic> payload) _call;
  final bool Function() _hasSession;

  static Future<Object?> _firebaseCall(Map<String, dynamic> payload) async {
    final result = await FirebaseFunctions.instanceFor(
      region: firebaseFunctionsRegion,
    ).httpsCallable('submitIssueReport').call<dynamic>(payload);
    return result.data;
  }

  static bool _firebaseHasSession() =>
      FirebaseAuth.instance.currentUser?.uid.trim().isEmpty == false;

  /// Throws [SupportSubmissionException]; never returns an unconfirmed
  /// result.
  Future<SupportSubmissionResult> submitIssueReport({
    required String clientRequestId,
    required String category,
    required String content,
    required bool allowOperationsFollowUp,
    String sourceScreen = 'settings_issue_report',
  }) async {
    if (!_hasSession()) {
      throw StateError('Firebase session is not ready');
    }

    if (category.trim().isEmpty) {
      throw Exception('category is empty');
    }

    if (content.trim().isEmpty) {
      throw Exception('content is empty');
    }

    if (!SupportDraftStore.requestIdPattern.hasMatch(clientRequestId)) {
      throw const SupportSubmissionException(
        SupportSubmissionFailure.requestIdInvalid,
      );
    }

    final Object? data;
    try {
      data = await _call(<String, dynamic>{
        'clientRequestId': clientRequestId,
        'category': category.trim(),
        'content': content.trim(),
        'allowOperationsFollowUp': allowOperationsFollowUp,
        'sourceScreen': sourceScreen,
        'platform': defaultTargetPlatform.name,
      });
    } catch (error) {
      throw SupportSubmissionException.fromError(error);
    }
    final result = SupportSubmissionResult.fromCallable(data);
    if (result == null) {
      // Not the contract's answer: not confirmed. The same id may be sent
      // again.
      throw const SupportSubmissionException(
        SupportSubmissionFailure.retryLater,
      );
    }
    return result;
  }
}
