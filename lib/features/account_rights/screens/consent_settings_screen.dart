import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show Colors, SelectableText;
import 'package:url_launcher/url_launcher.dart';

import '../../compatibility/required_update_screen.dart';
import '../models/consent_state.dart';
import '../services/rights_gateway.dart';

/// What the consent screen returned to the screen that opened it.
enum ConsentSettingsExit {
  /// The user asked to withdraw the account (a required consent can only be
  /// withdrawn that way).
  accountWithdrawal,

  /// The ticket is over: the mailbox has to be confirmed again.
  reconfirmMailbox,
}

/// OWNER-Q-04 / RIGHTS-C3: the required and optional consents of the own
/// account, with their state and date, as the SERVER holds them.
///
/// There is no local toggle: a switch shows the server's value, a change is
/// one server call, and the screen shows the state that call answered. A
/// failed call leaves the shown value where it was and offers a retry.
///
/// One screen, two callers:
///  - a signed-in account ([SessionRightsGateway]), from the settings and
///    from the sanction screen (the callables work in every account state);
///  - a sanctioned account without a session ([TicketRightsGateway]): one
///    read and one change per mailbox confirmation.
class ConsentSettingsScreen extends StatefulWidget {
  const ConsentSettingsScreen({
    super.key,
    required this.gateway,
    this.openExternal,
  });

  final RightsGateway gateway;

  /// Tests capture the link instead of opening a browser.
  @visibleForTesting
  final Future<void> Function(Uri uri)? openExternal;

  @override
  State<ConsentSettingsScreen> createState() => _ConsentSettingsScreenState();
}

class _ConsentSettingsScreenState extends State<ConsentSettingsScreen> {
  ConsentState? _state;
  bool _loading = true;
  RightsFailure? _loadFailure;

  /// The id of the item whose change is on its way.
  String? _changingId;

  /// The last change that failed, kept so "retry" repeats exactly it.
  ({String id, bool agreed})? _failedChange;
  RightsFailure? _changeFailure;

  /// What the last answered change did, in fixed copy.
  String? _result;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _loadFailure = null;
    });
    try {
      final state = await widget.gateway.readConsentState();
      if (!mounted) return;
      setState(() {
        _state = state;
        _loading = false;
      });
    } on RightsException catch (failure) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _loadFailure = failure.failure;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _loadFailure = RightsFailure.retryLater;
      });
    }
  }

  Future<void> _change(ConsentItem item, bool agreed) async {
    if (_changingId != null) return;
    if (!item.canChangeTo(agreed)) return;
    setState(() {
      _changingId = item.id;
      _changeFailure = null;
      _failedChange = null;
      _result = null;
    });
    try {
      final result = await widget.gateway.changeOptionalConsents(<String, bool>{
        item.id: agreed,
      });
      if (!mounted) return;
      setState(() {
        // The state the server answered, never the value that was tapped.
        _state = result.state;
        _changingId = null;
        _result = agreed
            ? '${item.title}: 동의로 변경했어요.'
            : '${item.title}: 동의를 철회했어요.';
      });
    } on RightsException catch (failure) {
      if (!mounted) return;
      setState(() {
        _changingId = null;
        _changeFailure = failure.failure;
        _failedChange = (id: item.id, agreed: agreed);
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _changingId = null;
        _changeFailure = RightsFailure.retryLater;
        _failedChange = (id: item.id, agreed: agreed);
      });
    }
  }

  Future<void> _retryChange() async {
    final failed = _failedChange;
    final item = failed == null ? null : _state?.item(failed.id);
    if (failed == null || item == null) return;
    await _change(item, failed.agreed);
  }

  Future<void> _open(String url) async {
    final uri = Uri.tryParse(url);
    if (uri == null) return;
    try {
      final open = widget.openExternal;
      if (open != null) {
        await open(uri);
      } else {
        await launchUrl(uri, mode: LaunchMode.externalApplication);
      }
    } catch (_) {
      // The address is on screen as text as well.
    }
  }

  String _dateOf(DateTime value) {
    final local = value.toLocal();
    return '${local.year}년 ${local.month}월 ${local.day}일';
  }

  @override
  Widget build(BuildContext context) {
    return CupertinoPageScaffold(
      backgroundColor: const Color(0xFFFAFAFA),
      navigationBar: const CupertinoNavigationBar(middle: Text('동의 내역')),
      child: SafeArea(child: _buildBody(context)),
    );
  }

  Widget _buildBody(BuildContext context) {
    if (_loading) {
      return const Center(
        child: CupertinoActivityIndicator(key: ValueKey('consent-loading')),
      );
    }
    final state = _state;
    if (state == null) return _buildLoadFailure(context);

    final ticketMode = widget.gateway.usesTickets;
    return SingleChildScrollView(
      padding: const EdgeInsets.fromLTRB(20, 24, 20, 24),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          const _SectionTitle('필수 동의'),
          for (final item in state.requiredItems)
            _ConsentTile(
              key: ValueKey('consent-item-${item.id}'),
              item: item,
              dateText: _dateText(item),
            ),
          const SizedBox(height: 8),
          const Text(
            '필수 동의는 서비스 이용에 꼭 필요해요. 철회하려면 계정을 탈퇴해야 해요.',
            key: ValueKey('consent-required-explanation'),
            style: _captionStyle,
          ),
          const SizedBox(height: 8),
          _TextLink(
            key: const ValueKey('consent-account-withdrawal'),
            label: '계정 탈퇴로 이동',
            onPressed: () => Navigator.of(
              context,
            ).pop(ConsentSettingsExit.accountWithdrawal),
          ),
          const SizedBox(height: 24),
          const _SectionTitle('선택 동의'),
          for (final item in state.optionalItems)
            _ConsentTile(
              key: ValueKey('consent-item-${item.id}'),
              item: item,
              dateText: _dateText(item),
              busy: _changingId == item.id,
              onChanged: _switchHandler(item),
            ),
          if (ticketMode) ...[
            const SizedBox(height: 8),
            Text(
              widget.gateway.canChangeConsents
                  ? '학교 이메일을 한 번 확인할 때마다 선택 동의를 한 번 변경할 수 있어요.'
                  : '이번 확인으로 할 수 있는 변경을 마쳤어요. 더 변경하려면 학교 이메일 '
                        '인증을 다시 진행해 주세요.',
              key: const ValueKey('consent-ticket-note'),
              style: _captionStyle,
            ),
          ],
          if (_result != null) ...[
            const SizedBox(height: 16),
            _Banner(key: const ValueKey('consent-result'), message: _result!),
          ],
          if (_changeFailure != null) ...[
            const SizedBox(height: 16),
            _Banner(
              key: const ValueKey('consent-change-failed'),
              message: RightsException(_changeFailure!).userMessage,
            ),
            const SizedBox(height: 8),
            ..._failureActions(context, _changeFailure!, _retryChange),
          ],
          const SizedBox(height: 24),
          ..._support(),
        ],
      ),
    );
  }

  String _dateText(ConsentItem item) {
    final changedAt = item.changedAt;
    final when = changedAt == null ? '' : ' · ${_dateOf(changedAt)}';
    return '${item.statusText}$when';
  }

  /// Null (a disabled switch) when the server does not accept a change of
  /// this item in the direction the switch would move.
  ValueChanged<bool>? _switchHandler(ConsentItem item) {
    if (_changingId != null) return null;
    if (!widget.gateway.canChangeConsents) return null;
    if (!item.canChangeTo(!item.isAgreed)) return null;
    return (next) => _change(item, next);
  }

  /// What the user can do about [failure]: retry what can be retried, leave
  /// toward the place that can fix what cannot.
  List<Widget> _failureActions(
    BuildContext context,
    RightsFailure failure,
    Future<void> Function() retry,
  ) {
    switch (failure) {
      case RightsFailure.ticketInvalid:
        return [
          _TextLink(
            key: const ValueKey('consent-reconfirm'),
            label: '학교 이메일 인증 다시 하기',
            onPressed: () =>
                Navigator.of(context).pop(ConsentSettingsExit.reconfirmMailbox),
          ),
        ];
      case RightsFailure.requiredConsentNeedsWithdrawal:
        return [
          _TextLink(
            key: const ValueKey('consent-failure-withdrawal'),
            label: '계정 탈퇴로 이동',
            onPressed: () => Navigator.of(
              context,
            ).pop(ConsentSettingsExit.accountWithdrawal),
          ),
        ];
      case RightsFailure.retryLater:
        return [
          _TextLink(
            key: const ValueKey('consent-retry'),
            label: '다시 시도',
            onPressed: retry,
          ),
        ];
      default:
        // Not fixed by repeating the same request now.
        return const [];
    }
  }

  Widget _buildLoadFailure(BuildContext context) {
    final failure = _loadFailure ?? RightsFailure.retryLater;
    return Padding(
      padding: const EdgeInsets.fromLTRB(20, 24, 20, 24),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          _Banner(
            key: const ValueKey('consent-load-failed'),
            message: failure == RightsFailure.retryLater
                ? '동의 내역을 불러오지 못했어요. 네트워크를 확인한 뒤 다시 시도해 주세요.'
                : RightsException(failure).userMessage,
          ),
          const SizedBox(height: 8),
          ..._failureActions(context, failure, _load),
          const SizedBox(height: 24),
          ..._support(),
        ],
      ),
    );
  }

  List<Widget> _support() {
    return [
      const Text('동의와 관련해 도움이 필요하면 고객지원으로 문의해 주세요.', style: _captionStyle),
      const SizedBox(height: 4),
      _TextLink(
        key: const ValueKey('consent-support'),
        label: '고객지원',
        onPressed: () => _open(RequiredUpdateScreen.supportGuideUrl),
      ),
      const Center(
        child: SelectableText(
          RequiredUpdateScreen.supportEmail,
          key: ValueKey('consent-support-email'),
          style: TextStyle(
            fontSize: 14,
            fontWeight: FontWeight.w600,
            color: Color(0xFF475569),
          ),
        ),
      ),
    ];
  }
}

const TextStyle _captionStyle = TextStyle(
  fontSize: 13,
  height: 1.5,
  fontWeight: FontWeight.w500,
  color: Color(0xFF64748B),
);

class _SectionTitle extends StatelessWidget {
  const _SectionTitle(this.title);

  final String title;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: Text(
        title,
        style: const TextStyle(
          fontSize: 16,
          fontWeight: FontWeight.w800,
          color: Color(0xFF0F172A),
        ),
      ),
    );
  }
}

class _ConsentTile extends StatelessWidget {
  const _ConsentTile({
    super.key,
    required this.item,
    required this.dateText,
    this.busy = false,
    this.onChanged,
  });

  final ConsentItem item;
  final String dateText;
  final bool busy;
  final ValueChanged<bool>? onChanged;

  @override
  Widget build(BuildContext context) {
    final description = item.description;
    final optional = item.kind == ConsentItemKind.optional;
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 14),
      decoration: BoxDecoration(
        color: CupertinoColors.white,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: const Color(0xFFE2E8F0)),
      ),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  item.title,
                  style: const TextStyle(
                    fontSize: 15,
                    fontWeight: FontWeight.w700,
                    color: Color(0xFF0F172A),
                  ),
                ),
                const SizedBox(height: 4),
                Text(
                  dateText,
                  key: ValueKey('consent-status-${item.id}'),
                  style: const TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                    color: Color(0xFF475569),
                  ),
                ),
                if (optional && description != null) ...[
                  const SizedBox(height: 4),
                  Text(description, style: _captionStyle),
                ],
              ],
            ),
          ),
          if (optional) ...[
            const SizedBox(width: 12),
            if (busy)
              const CupertinoActivityIndicator()
            else
              CupertinoSwitch(
                key: ValueKey('consent-switch-${item.id}'),
                // The server's value. It moves only when the server answers.
                value: item.isAgreed,
                onChanged: onChanged,
              ),
          ],
        ],
      ),
    );
  }
}

class _Banner extends StatelessWidget {
  const _Banner({super.key, required this.message});

  final String message;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: const Color(0xFFF1F5F9),
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: const Color(0xFFE2E8F0)),
      ),
      child: Text(
        message,
        style: const TextStyle(
          fontSize: 14,
          height: 1.45,
          fontWeight: FontWeight.w600,
          color: Color(0xFF475569),
        ),
      ),
    );
  }
}

class _TextLink extends StatelessWidget {
  const _TextLink({super.key, required this.label, required this.onPressed});

  final String label;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) {
    return Align(
      alignment: Alignment.centerLeft,
      child: CupertinoButton(
        padding: const EdgeInsets.symmetric(vertical: 6),
        minimumSize: Size.zero,
        onPressed: onPressed,
        child: Text(
          label,
          style: const TextStyle(
            fontSize: 14,
            fontWeight: FontWeight.w700,
            color: Color(0xFFFF6B8A),
            decorationColor: Colors.transparent,
          ),
        ),
      ),
    );
  }
}
