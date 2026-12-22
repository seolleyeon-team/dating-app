import 'package:flutter/cupertino.dart';

import '../models/promise_schedule_change.dart';

/// The card of one schedule-change proposal (MEET-B-C3).
///
/// It shows the PROPOSED time and place and says, in every state, that the
/// confirmed schedule is what counts until the proposal is accepted. The
/// other party gets Accept / Decline, the proposer Withdraw; a closed
/// proposal has no buttons. The card decides nothing: every button calls
/// the server and the card redraws from what the server wrote.
class ScheduleChangeProposalCard extends StatelessWidget {
  const ScheduleChangeProposalCard({
    super.key,
    required this.proposal,
    required this.viewerId,
    required this.displayNow,
    required this.busy,
    required this.onAction,
  });

  final PromiseScheduleChange proposal;
  final String viewerId;

  /// The screen's display clock (see [PromiseScheduleChange.shownStatus]).
  final DateTime displayNow;

  /// A request about this proposal is on its way: no second one is sent.
  final bool busy;
  final void Function(ScheduleChangeAction action) onAction;

  static String formatDateTime(DateTime? dateTime) {
    if (dateTime == null) return '';
    final hour12 = dateTime.hour == 0
        ? 12
        : (dateTime.hour > 12 ? dateTime.hour - 12 : dateTime.hour);
    final minute = dateTime.minute.toString().padLeft(2, '0');
    final period = dateTime.hour >= 12 ? '오후' : '오전';
    return '${dateTime.month}월 ${dateTime.day}일 $period $hour12:$minute';
  }

  String get _detail {
    final parts = <String>[
      formatDateTime(proposal.dateTime),
      if (proposal.placeCategory != null) proposal.placeCategory!,
      if (proposal.place != null) proposal.place!,
    ].where((part) => part.isNotEmpty);
    return parts.join(' · ');
  }

  static String _label(ScheduleChangeAction action) => switch (action) {
    ScheduleChangeAction.accept => '수락',
    ScheduleChangeAction.decline => '거절',
    ScheduleChangeAction.withdraw => '제안 취소',
  };

  @override
  Widget build(BuildContext context) {
    final mine = viewerId.isNotEmpty && viewerId == proposal.proposedBy;
    final actions = proposal.actionsFor(viewerId, displayNow);
    final id = proposal.proposalId;

    return Padding(
      padding: const EdgeInsets.only(bottom: 16),
      child: Container(
        key: ValueKey('schedule-change-card-$id'),
        width: double.infinity,
        padding: const EdgeInsets.all(16),
        decoration: BoxDecoration(
          color: const Color(0xFFFFF6EC),
          borderRadius: BorderRadius.circular(20),
          border: Border.all(color: const Color(0xFFF3D9B8)),
        ),
        child: Column(
          children: [
            Text(
              mine ? '일정 변경을 제안했어요' : '상대방이 일정 변경을 제안했어요',
              style: const TextStyle(
                fontFamily: 'Pretendard',
                fontSize: 15,
                fontWeight: FontWeight.w800,
                color: Color(0xFFB26A00),
              ),
            ),
            const SizedBox(height: 8),
            Text(
              _detail.isEmpty ? '제안한 일정' : '제안한 일정: $_detail',
              key: ValueKey('schedule-change-detail-$id'),
              textAlign: TextAlign.center,
              style: const TextStyle(
                fontFamily: 'Pretendard',
                fontSize: 14,
                color: Color(0xFF4A3B2A),
              ),
            ),
            const SizedBox(height: 8),
            Text(
              proposal.statusText(displayNow),
              key: ValueKey('schedule-change-status-$id'),
              textAlign: TextAlign.center,
              style: const TextStyle(
                fontFamily: 'Pretendard',
                fontSize: 12,
                fontWeight: FontWeight.w600,
                color: Color(0xFF8A6D4B),
              ),
            ),
            if (actions.isNotEmpty) ...[
              const SizedBox(height: 10),
              if (busy)
                const CupertinoActivityIndicator(
                  key: ValueKey('schedule-change-busy'),
                )
              else
                Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    for (final action in actions)
                      CupertinoButton(
                        key: ValueKey(
                          'schedule-change-${action.wireValue}-$id',
                        ),
                        padding: const EdgeInsets.symmetric(horizontal: 14),
                        onPressed: () => onAction(action),
                        child: Text(
                          _label(action),
                          style: TextStyle(
                            fontFamily: 'Pretendard',
                            fontSize: 14,
                            fontWeight: FontWeight.w700,
                            color: action == ScheduleChangeAction.accept
                                ? const Color(0xFFB26A00)
                                : CupertinoColors.systemGrey,
                          ),
                        ),
                      ),
                  ],
                ),
            ],
          ],
        ),
      ),
    );
  }
}
