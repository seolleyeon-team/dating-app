import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show Colors;

import '../models/consent_state.dart';
import '../services/rights_gateway.dart';

/// RIGHTS-C4: a privacy / rights inquiry of the own account (access,
/// correction, deletion, processing stop, consent, withdrawal, sanction).
///
/// No chat room is opened; the answer is a receipt number, shown here.
///
/// One composed inquiry has ONE client request id: it is created when the
/// user first sends the text and is re-sent unchanged on every retry (double
/// tap, lost response), so the server answers the same receipt. It is
/// replaced only when the user changes the category or the text.
///
/// Returns `true` when the ticket turned out to be over (the caller leads
/// the user back to the mailbox confirmation).
class PrivacyRightsInquiryScreen extends StatefulWidget {
  const PrivacyRightsInquiryScreen({
    super.key,
    required this.gateway,
    this.initialCategory = PrivacyInquiryCategory.access,
    this.newRequestId,
  });

  final RightsGateway gateway;
  final PrivacyInquiryCategory initialCategory;

  @visibleForTesting
  final String Function()? newRequestId;

  @override
  State<PrivacyRightsInquiryScreen> createState() =>
      _PrivacyRightsInquiryScreenState();
}

class _PrivacyRightsInquiryScreenState
    extends State<PrivacyRightsInquiryScreen> {
  final _controller = TextEditingController();
  late PrivacyInquiryCategory _category = widget.initialCategory;

  bool _sending = false;
  PrivacyInquiryReceipt? _receipt;
  RightsFailure? _failure;
  String? _inputError;

  /// The id of the inquiry as composed right now. Null until the first
  /// send; dropped when the category or the text changes.
  String? _requestId;
  String? _requestFingerprint;

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  String _idFor(String content) {
    final fingerprint = '${_category.wireValue}\u0000$content';
    if (_requestId == null || _requestFingerprint != fingerprint) {
      _requestId = (widget.newRequestId ?? newRightsClientRequestId)();
      _requestFingerprint = fingerprint;
    }
    return _requestId!;
  }

  Future<void> _submit() async {
    // A second tap while the first is on its way sends nothing.
    if (_sending || _receipt != null) return;
    final content = _controller.text.trim();
    if (content.length < privacyInquiryMinLength ||
        content.length > privacyInquiryMaxLength) {
      setState(
        () => _inputError =
            '문의 내용은 $privacyInquiryMinLength자 이상 '
            '$privacyInquiryMaxLength자 이하로 입력해 주세요.',
      );
      return;
    }
    final requestId = _idFor(content);
    FocusManager.instance.primaryFocus?.unfocus();
    setState(() {
      _sending = true;
      _failure = null;
      _inputError = null;
    });
    try {
      final receipt = await widget.gateway.submitPrivacyInquiry(
        clientRequestId: requestId,
        category: _category,
        content: content,
      );
      if (!mounted) return;
      setState(() => _receipt = receipt);
    } on RightsException catch (failure) {
      if (!mounted) return;
      setState(() => _failure = failure.failure);
    } catch (_) {
      if (!mounted) return;
      setState(() => _failure = RightsFailure.retryLater);
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  Future<void> _pickCategory() async {
    if (_sending || _receipt != null) return;
    final picked = await showCupertinoModalPopup<PrivacyInquiryCategory>(
      context: context,
      builder: (context) => CupertinoActionSheet(
        title: const Text('문의 종류'),
        actions: [
          for (final category in PrivacyInquiryCategory.values)
            CupertinoActionSheetAction(
              key: ValueKey('privacy-inquiry-category-${category.name}'),
              onPressed: () => Navigator.of(context).pop(category),
              child: Text(category.label),
            ),
        ],
        cancelButton: CupertinoActionSheetAction(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('취소'),
        ),
      ),
    );
    if (picked == null || !mounted) return;
    setState(() => _category = picked);
  }

  @override
  Widget build(BuildContext context) {
    return CupertinoPageScaffold(
      backgroundColor: const Color(0xFFFAFAFA),
      navigationBar: const CupertinoNavigationBar(middle: Text('개인정보 관련 문의')),
      child: SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(20, 24, 20, 24),
          child: _receipt != null ? _buildReceipt(_receipt!) : _buildForm(),
        ),
      ),
    );
  }

  Widget _buildReceipt(PrivacyInquiryReceipt receipt) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const Text(
          '문의가 접수되었어요',
          style: TextStyle(
            fontSize: 22,
            fontWeight: FontWeight.w800,
            color: Color(0xFF0F172A),
          ),
        ),
        const SizedBox(height: 16),
        const Text('접수번호', style: _labelStyle),
        const SizedBox(height: 4),
        Text(
          receipt.receiptNumber,
          key: const ValueKey('privacy-inquiry-receipt'),
          style: const TextStyle(
            fontSize: 18,
            fontWeight: FontWeight.w800,
            color: Color(0xFF0F172A),
          ),
        ),
        const SizedBox(height: 16),
        const Text(
          '답변은 채팅방으로 오지 않아요. 접수번호를 보관해 두고, 진행 상황은 '
          '고객지원으로 문의해 주세요.',
          style: _bodyStyle,
        ),
        const SizedBox(height: 24),
        _Primary(
          key: const ValueKey('privacy-inquiry-done'),
          label: '확인',
          onPressed: () => Navigator.of(context).pop(false),
        ),
      ],
    );
  }

  Widget _buildForm() {
    final failure = _failure;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const Text(
          '개인정보 열람·정정·삭제·처리정지, 동의 철회, 탈퇴, 이용 제한에 관한 요청을 '
          '보낼 수 있어요.',
          style: _bodyStyle,
        ),
        const SizedBox(height: 20),
        const Text('문의 종류', style: _labelStyle),
        const SizedBox(height: 6),
        CupertinoButton(
          key: const ValueKey('privacy-inquiry-category'),
          padding: EdgeInsets.zero,
          onPressed: _pickCategory,
          child: Container(
            width: double.infinity,
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 14),
            decoration: BoxDecoration(
              color: CupertinoColors.white,
              borderRadius: BorderRadius.circular(14),
              border: Border.all(color: const Color(0xFFE2E8F0)),
            ),
            child: Text(
              _category.label,
              style: const TextStyle(
                fontSize: 15,
                fontWeight: FontWeight.w700,
                color: Color(0xFF0F172A),
              ),
            ),
          ),
        ),
        const SizedBox(height: 16),
        const Text('문의 내용', style: _labelStyle),
        const SizedBox(height: 6),
        CupertinoTextField(
          key: const ValueKey('privacy-inquiry-content'),
          controller: _controller,
          enabled: !_sending,
          minLines: 6,
          maxLines: 12,
          maxLength: privacyInquiryMaxLength,
          placeholder: '요청하려는 내용을 적어 주세요.',
          padding: const EdgeInsets.all(14),
          decoration: BoxDecoration(
            color: CupertinoColors.white,
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: const Color(0xFFE2E8F0)),
          ),
        ),
        if (_inputError != null) ...[
          const SizedBox(height: 10),
          Text(
            _inputError!,
            key: const ValueKey('privacy-inquiry-input-error'),
            style: _errorStyle,
          ),
        ],
        if (failure != null) ...[
          const SizedBox(height: 10),
          Text(
            RightsException(failure).userMessage,
            key: const ValueKey('privacy-inquiry-failed'),
            style: _errorStyle,
          ),
          if (failure == RightsFailure.ticketInvalid) ...[
            const SizedBox(height: 4),
            CupertinoButton(
              key: const ValueKey('privacy-inquiry-reconfirm'),
              padding: EdgeInsets.zero,
              onPressed: () => Navigator.of(context).pop(true),
              child: const Text(
                '학교 이메일 인증 다시 하기',
                style: TextStyle(
                  fontSize: 14,
                  fontWeight: FontWeight.w700,
                  color: Color(0xFFFF6B8A),
                ),
              ),
            ),
          ],
        ],
        const SizedBox(height: 20),
        _Primary(
          key: const ValueKey('privacy-inquiry-submit'),
          // After a failure the same request (same id) is sent again.
          label: _sending
              ? '보내는 중…'
              : failure == RightsFailure.retryLater
              ? '다시 보내기'
              : '문의 보내기',
          onPressed:
              _sending ||
                  failure == RightsFailure.ticketInvalid ||
                  failure == RightsFailure.inquiryRateLimited
              ? null
              : _submit,
        ),
      ],
    );
  }
}

const TextStyle _labelStyle = TextStyle(
  fontSize: 12,
  fontWeight: FontWeight.w700,
  color: Color(0xFF94A3B8),
);

const TextStyle _bodyStyle = TextStyle(
  fontSize: 14,
  height: 1.5,
  fontWeight: FontWeight.w500,
  color: Color(0xFF64748B),
);

const TextStyle _errorStyle = TextStyle(
  fontSize: 13,
  height: 1.45,
  fontWeight: FontWeight.w600,
  color: Color(0xFFDC2626),
);

class _Primary extends StatelessWidget {
  const _Primary({super.key, required this.label, this.onPressed});

  final String label;
  final VoidCallback? onPressed;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: double.infinity,
      height: 56,
      child: CupertinoButton(
        padding: EdgeInsets.zero,
        borderRadius: BorderRadius.circular(28),
        color: const Color(0xFFFF6B8A),
        onPressed: onPressed,
        child: Text(
          label,
          style: const TextStyle(
            fontSize: 17,
            fontWeight: FontWeight.w700,
            color: Colors.white,
          ),
        ),
      ),
    );
  }
}
