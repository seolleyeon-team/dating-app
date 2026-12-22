import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show Colors;

import '../../profile/screens/account_management_screen.dart';
import '../services/rights_gateway.dart';

/// How the ticket withdrawal screen was left.
enum TicketWithdrawalExit {
  /// The account was deleted. Nothing of it is left to use.
  deleted,

  /// The ticket is over: the mailbox has to be confirmed again.
  reconfirmMailbox,
}

/// RIGHTS-C5: account withdrawal of a sanctioned account WITHOUT a session,
/// with the single-use `account_withdrawal` ticket.
///
/// It runs the same deletion as the in-app withdrawal and cannot be undone,
/// so it asks the same two confirmations first; the server is called only
/// after both. One withdrawal has ONE client request id: a retry after a
/// lost response sends the same id and is answered `repeated`.
class TicketAccountWithdrawalScreen extends StatefulWidget {
  const TicketAccountWithdrawalScreen({
    super.key,
    required this.gateway,
    this.newRequestId,
  });

  final TicketRightsGateway gateway;

  @visibleForTesting
  final String Function()? newRequestId;

  @override
  State<TicketAccountWithdrawalScreen> createState() =>
      _TicketAccountWithdrawalScreenState();
}

class _TicketAccountWithdrawalScreenState
    extends State<TicketAccountWithdrawalScreen> {
  bool _working = false;
  bool _deleted = false;
  RightsFailure? _failure;

  /// Created when the user confirmed; kept for every retry.
  String? _requestId;

  Future<bool> _confirm({
    required String title,
    required String content,
    required String action,
    required Key actionKey,
  }) async {
    final confirmed = await showCupertinoDialog<bool>(
      context: context,
      builder: (context) => CupertinoAlertDialog(
        title: Text(title),
        content: Text(content),
        actions: [
          CupertinoDialogAction(
            onPressed: () => Navigator.of(context).pop(false),
            child: const Text('취소'),
          ),
          CupertinoDialogAction(
            key: actionKey,
            isDestructiveAction: true,
            onPressed: () => Navigator.of(context).pop(true),
            child: Text(action),
          ),
        ],
      ),
    );
    return confirmed == true;
  }

  Future<void> _withdraw() async {
    if (_working || _deleted) return;

    // A retry of a request the user already confirmed does not ask again.
    if (_requestId == null) {
      final first = await _confirm(
        title: AccountManagementScreen.withdrawalFirstConfirmTitle,
        content: AccountManagementScreen.withdrawalFirstConfirmBody,
        action: '탈퇴 진행',
        actionKey: const ValueKey('ticket-withdrawal-confirm-1'),
      );
      if (!first || !mounted) return;
      final second = await _confirm(
        title: AccountManagementScreen.withdrawalFinalConfirmTitle,
        content: AccountManagementScreen.withdrawalFinalConfirmBody,
        action: '계정 탈퇴',
        actionKey: const ValueKey('ticket-withdrawal-confirm-2'),
      );
      if (!second || !mounted) return;
      _requestId = (widget.newRequestId ?? newRightsClientRequestId)();
    }

    setState(() {
      _working = true;
      _failure = null;
    });
    try {
      await widget.gateway.withdrawAccount(clientRequestId: _requestId!);
      if (!mounted) return;
      setState(() => _deleted = true);
    } on RightsException catch (failure) {
      if (!mounted) return;
      setState(() => _failure = failure.failure);
    } catch (_) {
      if (!mounted) return;
      setState(() => _failure = RightsFailure.retryLater);
    } finally {
      if (mounted) setState(() => _working = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final failure = _failure;
    return PopScope(
      // A finished withdrawal leaves through its own button only.
      canPop: !_deleted && !_working,
      child: CupertinoPageScaffold(
        backgroundColor: const Color(0xFFFAFAFA),
        navigationBar: CupertinoNavigationBar(
          automaticallyImplyLeading: !_deleted && !_working,
          middle: const Text('계정 탈퇴'),
        ),
        child: SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(20, 24, 20, 24),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                if (_deleted) ...[
                  const Text(
                    '계정 탈퇴가 완료되었어요.',
                    key: ValueKey('ticket-withdrawal-done'),
                    style: TextStyle(
                      fontSize: 22,
                      fontWeight: FontWeight.w800,
                      color: Color(0xFF0F172A),
                    ),
                  ),
                  const SizedBox(height: 12),
                  const Text('계정·프로필·인증 정보가 삭제되었어요.', style: _bodyStyle),
                  const Spacer(),
                  _Primary(
                    key: const ValueKey('ticket-withdrawal-close'),
                    label: '처음으로 돌아가기',
                    onPressed: () =>
                        Navigator.of(context).pop(TicketWithdrawalExit.deleted),
                  ),
                ] else ...[
                  const Text(
                    '이 계정을 탈퇴할 수 있어요',
                    style: TextStyle(
                      fontSize: 22,
                      fontWeight: FontWeight.w800,
                      color: Color(0xFF0F172A),
                    ),
                  ),
                  const SizedBox(height: 12),
                  const Text(
                    '탈퇴는 되돌릴 수 없어요. 탈퇴하면 계정·프로필·인증 정보가 삭제돼요. '
                    '이용 제한 중인 계정도 탈퇴할 수 있어요.',
                    style: _bodyStyle,
                  ),
                  if (failure != null) ...[
                    const SizedBox(height: 16),
                    Text(
                      failure == RightsFailure.retryLater
                          ? '탈퇴를 완료하지 못했어요. 아래 버튼으로 같은 요청을 다시 '
                                '보낼 수 있어요.'
                          : RightsException(failure).userMessage,
                      key: const ValueKey('ticket-withdrawal-failed'),
                      style: const TextStyle(
                        fontSize: 13,
                        height: 1.45,
                        fontWeight: FontWeight.w600,
                        color: Color(0xFFDC2626),
                      ),
                    ),
                  ],
                  const Spacer(),
                  if (failure == RightsFailure.ticketInvalid)
                    _Primary(
                      key: const ValueKey('ticket-withdrawal-reconfirm'),
                      label: '학교 이메일 인증 다시 하기',
                      onPressed: () => Navigator.of(
                        context,
                      ).pop(TicketWithdrawalExit.reconfirmMailbox),
                    )
                  else
                    _Primary(
                      key: const ValueKey('ticket-withdrawal-submit'),
                      label: _working
                          ? '처리 중…'
                          : failure == null
                          ? '계정 탈퇴'
                          : '다시 시도',
                      onPressed: _working ? null : _withdraw,
                    ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}

const TextStyle _bodyStyle = TextStyle(
  fontSize: 14,
  height: 1.5,
  fontWeight: FontWeight.w500,
  color: Color(0xFF64748B),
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
