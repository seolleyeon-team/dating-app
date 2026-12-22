import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show Colors;
import 'package:flutter/services.dart';

import '../models/account_sanction.dart';
import '../services/safety_appeal_service.dart';

/// The appeal form of a sanction.
///
/// Two modes, one form:
///  - [ticket] == null: the signed-in account appeals its own sanction;
///  - [ticket] != null: a refused sign-in / registration appeals with the
///    single-use ticket of that refusal. The ticket lives in this widget
///    only; it is never stored, logged or put in a route name.
///
/// Pushed as an anonymous route by [AccountSanctionScreen]; leaving it goes
/// back to that screen and nowhere else.
class SafetyAppealFormScreen extends StatefulWidget {
  const SafetyAppealFormScreen({
    super.key,
    required this.gateway,
    this.ticket,
    this.onSubmitted,
    this.onSessionExpired,
  });

  final SafetyAppealGateway gateway;
  final SafetyAppealTicket? ticket;

  /// Called once, when the appeal has been sent.
  final VoidCallback? onSubmitted;

  /// The signed-in appeal was refused because the session is gone (the
  /// server ends the session of a sanctioned account).
  final VoidCallback? onSessionExpired;

  /// Signed in: the stored state of the appeal is shown on the sanction
  /// screen (`refreshMyAccountState().appeal`).
  static const String signedInSentMessage =
      '운영팀이 보내주신 내용을 확인할 예정이에요.\n'
      '접수 상태와 검토 결과는 이용 제한 안내 화면에서 확인할 수 있어요.';

  /// No session: there is no way to look the outcome up and nothing is
  /// sent for it; it is noticed by signing in again.
  static const String ticketSentMessage =
      '운영팀이 보내주신 내용을 확인할 예정이에요.\n'
      '검토 결과는 앱 알림이나 메일로 오지 않아요. 나중에 학교 이메일로 다시 '
      '로그인해 확인해 주세요.';

  static const String ticketExpiredMessage =
      '이의 신청 가능 시간이 지났어요. 학교 이메일 인증을 다시 진행한 뒤 시도해 주세요.';

  @override
  State<SafetyAppealFormScreen> createState() => _SafetyAppealFormScreenState();
}

class _SafetyAppealFormScreenState extends State<SafetyAppealFormScreen> {
  final _controller = TextEditingController();

  bool _sending = false;
  bool _sent = false;
  String? _error;

  static const int _min = AccountSanctionNotice.appealMinLength;
  static const int _max = AccountSanctionNotice.appealMaxLength;

  @override
  void initState() {
    super.initState();
    _controller.addListener(_onTextChanged);
  }

  @override
  void dispose() {
    _controller.removeListener(_onTextChanged);
    _controller.dispose();
    super.dispose();
  }

  void _onTextChanged() {
    if (!mounted) return;
    setState(() => _error = null);
  }

  Future<void> _submit() async {
    if (_sending || _sent) return;

    final text = normalizeSafetyAppealText(_controller.text);
    if (text == null) {
      setState(() => _error = '이의 신청 내용은 $_min자 이상 $_max자 이하로 입력해 주세요.');
      return;
    }

    final ticket = widget.ticket;
    // The ticket's age on the monotonic clock (never the wall clock). The
    // server answers the same for every ticket, so a ticket that is over is
    // not sent as if it could still be received.
    if (ticket != null && ticket.isExpired) {
      setState(() => _error = SafetyAppealFormScreen.ticketExpiredMessage);
      return;
    }

    FocusManager.instance.primaryFocus?.unfocus();
    setState(() {
      _sending = true;
      _error = null;
    });

    try {
      if (ticket != null) {
        await widget.gateway.submitWithTicket(ticket: ticket, text: text);
      } else {
        await widget.gateway.submitForSignedInAccount(text: text);
      }
      if (!mounted) return;
      setState(() => _sent = true);
      widget.onSubmitted?.call();
    } on SafetyAppealException catch (failure) {
      if (!mounted) return;
      setState(() => _error = failure.userMessage);
      if (failure.failure == SafetyAppealFailure.sessionExpired &&
          ticket == null) {
        widget.onSessionExpired?.call();
      }
    } catch (_) {
      if (!mounted) return;
      setState(
        () => _error = const SafetyAppealException(
          SafetyAppealFailure.retryLater,
        ).userMessage,
      );
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return CupertinoPageScaffold(
      backgroundColor: const Color(0xFFFAFAFA),
      navigationBar: const CupertinoNavigationBar(middle: Text('이의 신청')),
      child: SafeArea(
        child: _sent ? _buildConfirmation(context) : _buildForm(context),
      ),
    );
  }

  Widget _buildConfirmation(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(24, 28, 24, 24),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Text(
            '이의 신청을 보냈어요',
            key: ValueKey('safety-appeal-sent'),
            style: TextStyle(
              fontSize: 24,
              height: 1.3,
              fontWeight: FontWeight.w800,
              color: Color(0xFF0F172A),
            ),
          ),
          const SizedBox(height: 14),
          Text(
            widget.ticket == null
                ? SafetyAppealFormScreen.signedInSentMessage
                : SafetyAppealFormScreen.ticketSentMessage,
            key: const ValueKey('safety-appeal-sent-detail'),
            style: const TextStyle(
              fontSize: 15,
              height: 1.55,
              fontWeight: FontWeight.w500,
              color: Color(0xFF64748B),
            ),
          ),
          const Spacer(),
          SizedBox(
            width: double.infinity,
            height: 56,
            child: CupertinoButton(
              key: const ValueKey('safety-appeal-done'),
              padding: EdgeInsets.zero,
              borderRadius: BorderRadius.circular(28),
              color: const Color(0xFFFF6B8A),
              onPressed: () => Navigator.of(context).maybePop(),
              child: const Text(
                '확인',
                style: TextStyle(
                  fontSize: 17,
                  fontWeight: FontWeight.w700,
                  color: Colors.white,
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildForm(BuildContext context) {
    // UTF-16 length: the unit the server bounds are counted in.
    final length = _controller.text.length;
    final error = _error;

    return ListView(
      padding: const EdgeInsets.fromLTRB(24, 28, 24, 24),
      children: [
        const Text(
          '이의 신청 내용을 적어 주세요',
          style: TextStyle(
            fontSize: 22,
            height: 1.3,
            fontWeight: FontWeight.w800,
            color: Color(0xFF0F172A),
          ),
        ),
        const SizedBox(height: 10),
        const Text(
          '조치가 잘못되었다고 생각하는 이유를 $_min자 이상 $_max자 이하로 적어 주세요. '
          '다른 사람의 개인정보는 적지 말아 주세요.',
          style: TextStyle(
            fontSize: 14,
            height: 1.5,
            fontWeight: FontWeight.w500,
            color: Color(0xFF64748B),
          ),
        ),
        const SizedBox(height: 18),
        CupertinoTextField(
          key: const ValueKey('safety-appeal-text'),
          controller: _controller,
          enabled: !_sending,
          minLines: 6,
          maxLines: 12,
          maxLength: _max,
          maxLengthEnforcement: MaxLengthEnforcement.enforced,
          textAlignVertical: TextAlignVertical.top,
          placeholder: '이의 신청 내용',
          padding: const EdgeInsets.all(14),
          style: const TextStyle(
            fontSize: 15,
            height: 1.45,
            color: Color(0xFF0F172A),
          ),
          decoration: BoxDecoration(
            color: CupertinoColors.white,
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: const Color(0xFFE2E8F0)),
          ),
        ),
        const SizedBox(height: 8),
        Align(
          alignment: Alignment.centerRight,
          child: Text(
            '$length / $_max',
            style: const TextStyle(
              fontSize: 12,
              fontWeight: FontWeight.w600,
              color: Color(0xFF94A3B8),
            ),
          ),
        ),
        if (error != null) ...[
          const SizedBox(height: 10),
          Text(
            error,
            key: const ValueKey('safety-appeal-error'),
            style: const TextStyle(
              fontSize: 13,
              height: 1.45,
              fontWeight: FontWeight.w600,
              color: Color(0xFFB42318),
            ),
          ),
        ],
        const SizedBox(height: 22),
        SizedBox(
          width: double.infinity,
          height: 56,
          child: CupertinoButton(
            key: const ValueKey('safety-appeal-submit'),
            padding: EdgeInsets.zero,
            borderRadius: BorderRadius.circular(28),
            color: const Color(0xFFFF6B8A),
            onPressed: _sending ? null : _submit,
            child: _sending
                ? const CupertinoActivityIndicator(color: Colors.white)
                : const Text(
                    '이의 신청 보내기',
                    style: TextStyle(
                      fontSize: 17,
                      fontWeight: FontWeight.w700,
                      color: Colors.white,
                    ),
                  ),
          ),
        ),
      ],
    );
  }
}
