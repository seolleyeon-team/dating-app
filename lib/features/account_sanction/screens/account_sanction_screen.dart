import 'package:firebase_auth/firebase_auth.dart' show FirebaseAuth;
import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show Colors;
import 'package:provider/provider.dart';

import '../../../providers/auth_provider.dart';
import '../../../router/route_names.dart';
import '../../../services/auth_service.dart';
import '../models/account_sanction.dart';
import '../services/safety_appeal_service.dart';
import 'safety_appeal_form_screen.dart';

/// Route arguments of [RouteNames.accountSanction] for a refused sign-in /
/// registration. They carry the refusal (and its appeal ticket) in memory
/// only. Without arguments the screen shows the signed-in account's sanction.
class AccountSanctionRouteArgs {
  const AccountSanctionRouteArgs.refusedSignIn(this.refusal);

  final SanctionSignInRefusal refusal;
}

/// What the sanction screen asks of the outside world. Production reads
/// Firebase; widget tests inject a fake.
abstract class AccountSanctionEnvironment {
  /// The signed-in account's own `users/{uid}` data, or null when there is
  /// no session or no document. Throws when the read fails.
  Future<Map<String, dynamic>?> readOwnAccount();

  /// Signs the sanctioned account out (the user chose to).
  Future<void> signOut();

  /// Drops the temporary email-link session a refused sign-in left attached.
  Future<void> dropRefusedSession();
}

class _FirebaseAccountSanctionEnvironment
    implements AccountSanctionEnvironment {
  _FirebaseAccountSanctionEnvironment(this._auth);

  final AuthProvider? _auth;
  final _authService = AuthService();

  @override
  Future<Map<String, dynamic>?> readOwnAccount() async {
    final uid = FirebaseAuth.instance.currentUser?.uid;
    if (uid == null || uid.isEmpty) return null;
    return _authService.getUserProfile(uid);
  }

  @override
  Future<void> signOut() async {
    final auth = _auth;
    if (auth != null) {
      await auth.logout();
    } else {
      await _authService.signOutAll();
    }
  }

  @override
  Future<void> dropRefusedSession() async {
    await _authService.clearTemporaryEmailLinkSession();
  }
}

/// The only screen a sanctioned account sees.
///
/// Two modes:
///  - signed in (no [refusal]): the sanction is read from the caller's own
///    `users/{uid}` document. The user can appeal, sign out, change the
///    notification settings and withdraw; nothing else of the service is
///    linked from here.
///  - refused sign-in / registration ([refusal]): the sanction and the
///    single-use appeal ticket come from the refusal. There is no account
///    session, so only the appeal and "back to start" are offered.
///
/// Only the fixed category copy and the start / end are shown. No reason
/// text, operator or reporter is ever read or displayed.
class AccountSanctionScreen extends StatefulWidget {
  const AccountSanctionScreen({
    super.key,
    this.refusal,
    this.environment,
    this.appealGateway,
    this.now,
  });

  final SanctionSignInRefusal? refusal;

  @visibleForTesting
  final AccountSanctionEnvironment? environment;

  @visibleForTesting
  final SafetyAppealGateway? appealGateway;

  @visibleForTesting
  final DateTime Function()? now;

  @override
  State<AccountSanctionScreen> createState() => _AccountSanctionScreenState();
}

class _AccountSanctionScreenState extends State<AccountSanctionScreen> {
  late final AccountSanctionEnvironment _environment;
  late final SafetyAppealGateway _appealGateway =
      widget.appealGateway ?? FirebaseSafetyAppealGateway();

  AccountSanctionNotice? _notice;
  bool _loading = false;
  bool _loadFailed = false;
  bool _leaving = false;
  bool _appealSent = false;

  bool get _isRefusal => widget.refusal != null;

  DateTime _now() => (widget.now ?? DateTime.now)();

  @override
  void initState() {
    super.initState();
    AuthProvider? auth;
    try {
      auth = Provider.of<AuthProvider>(context, listen: false);
    } catch (_) {
      auth = null;
    }
    _environment =
        widget.environment ?? _FirebaseAccountSanctionEnvironment(auth);

    final refusal = widget.refusal;
    if (refusal != null) {
      _notice = refusal.notice;
    } else {
      _loading = true;
      _load();
    }
  }

  Future<void> _retryLoad() async {
    if (_loading) return;
    setState(() {
      _loading = true;
      _loadFailed = false;
    });
    await _load();
  }

  Future<void> _load() async {
    final Map<String, dynamic>? data;
    try {
      data = await _environment.readOwnAccount();
    } catch (_) {
      // Nothing about the failure is logged: the account data is sanction
      // data. The user gets a retry.
      if (!mounted) return;
      setState(() {
        _loading = false;
        _loadFailed = true;
      });
      return;
    }
    if (!mounted) return;

    final notice = AccountSanctionNotice.fromUserDocument(data, now: _now());
    if (notice == null) {
      // No sanction in force (lifted, or a timed suspension that has ended):
      // hand the session back to the launch routing.
      _leaving = true;
      Navigator.of(
        context,
      ).pushNamedAndRemoveUntil(RouteNames.splash, (route) => false);
      return;
    }
    setState(() {
      _notice = notice;
      _loading = false;
    });
  }

  Future<void> _leaveToStart() async {
    if (_leaving) return;
    setState(() => _leaving = true);
    try {
      if (_isRefusal) {
        await _environment.dropRefusedSession();
      } else {
        await _environment.signOut();
      }
    } catch (_) {
      // The terms screen is the logged-out entry either way.
    }
    if (!mounted) return;
    Navigator.of(
      context,
    ).pushNamedAndRemoveUntil(RouteNames.terms, (route) => false);
  }

  SafetyAppealTicket? get _ticket => widget.refusal?.appealTicket;

  bool get _ticketExpired {
    final ticket = _ticket;
    return ticket != null && ticket.isExpired(_now());
  }

  /// Signed in: always (the server decides). Refused: only with a ticket
  /// that is still valid.
  bool get _canAppeal {
    if (_appealSent) return false;
    if (!_isRefusal) return true;
    return _ticket != null && !_ticketExpired;
  }

  Future<void> _openAppealForm() async {
    if (!_canAppeal) {
      setState(() {});
      return;
    }
    // An anonymous route: the ticket is handed over as an object and never
    // appears in a route name.
    await Navigator.of(context).push<void>(
      CupertinoPageRoute<void>(
        builder: (_) => SafetyAppealFormScreen(
          gateway: _appealGateway,
          ticket: _ticket,
          now: widget.now,
          onSubmitted: () {
            if (mounted) setState(() => _appealSent = true);
          },
        ),
      ),
    );
    if (mounted) setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    // Back never leaves the sanction screen into the service.
    return PopScope(
      canPop: false,
      child: CupertinoPageScaffold(
        backgroundColor: const Color(0xFFFAFAFA),
        navigationBar: const CupertinoNavigationBar(
          automaticallyImplyLeading: false,
          middle: Text('이용 제한 안내'),
        ),
        child: SafeArea(child: _buildBody(context)),
      ),
    );
  }

  Widget _buildBody(BuildContext context) {
    final notice = _notice;
    if (notice != null) return _buildNotice(context, notice);

    if (_loadFailed) {
      return Padding(
        padding: const EdgeInsets.fromLTRB(24, 28, 24, 24),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Text(
              '계정 상태를 불러오지 못했어요.\n네트워크를 확인한 뒤 다시 시도해 주세요.',
              style: TextStyle(
                fontSize: 15,
                height: 1.55,
                fontWeight: FontWeight.w600,
                color: Color(0xFF64748B),
              ),
            ),
            const Spacer(),
            _PrimaryButton(
              key: const ValueKey('account-sanction-retry'),
              label: '다시 시도',
              onPressed: _retryLoad,
            ),
            const SizedBox(height: 4),
            _TextButton(
              key: const ValueKey('account-sanction-leave'),
              label: '로그아웃',
              onPressed: _leaving ? null : _leaveToStart,
            ),
          ],
        ),
      );
    }

    return const Center(child: CupertinoActivityIndicator());
  }

  Widget _buildNotice(BuildContext context, AccountSanctionNotice notice) {
    final startedAt = notice.startedAt;
    final endsAt = notice.endsAt;

    return ListView(
      padding: const EdgeInsets.fromLTRB(24, 28, 24, 24),
      children: [
        Container(
          width: 54,
          height: 54,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: const Color(0xFFFF6B8A).withValues(alpha: 0.12),
            borderRadius: BorderRadius.circular(18),
          ),
          child: const Icon(
            CupertinoIcons.exclamationmark_shield_fill,
            color: Color(0xFFFF6B8A),
            size: 30,
          ),
        ),
        const SizedBox(height: 24),
        Text(
          notice.headline,
          key: const ValueKey('account-sanction-headline'),
          style: const TextStyle(
            fontSize: 24,
            height: 1.3,
            fontWeight: FontWeight.w800,
            color: Color(0xFF0F172A),
          ),
        ),
        const SizedBox(height: 12),
        Text(
          notice.description,
          style: const TextStyle(
            fontSize: 15,
            height: 1.55,
            fontWeight: FontWeight.w500,
            color: Color(0xFF64748B),
          ),
        ),
        const SizedBox(height: 20),
        Container(
          width: double.infinity,
          padding: const EdgeInsets.all(16),
          decoration: BoxDecoration(
            color: CupertinoColors.white,
            borderRadius: BorderRadius.circular(16),
            border: Border.all(color: const Color(0xFFE2E8F0)),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              _InfoRow(
                label: '제한 사유',
                value: notice.categoryText,
                valueKey: const ValueKey('account-sanction-category'),
              ),
              if (startedAt != null) ...[
                const SizedBox(height: 12),
                _InfoRow(label: '적용일', value: formatSanctionDate(startedAt)),
              ],
              if (endsAt != null) ...[
                const SizedBox(height: 12),
                _InfoRow(
                  label: '종료 일시',
                  value: formatSanctionDateTime(endsAt),
                  valueKey: const ValueKey('account-sanction-ends-at'),
                ),
              ],
            ],
          ),
        ),
        const SizedBox(height: 20),
        ..._buildAppealSection(),
        if (!_isRefusal) ...[
          const SizedBox(height: 20),
          _LinkRow(
            key: const ValueKey('account-sanction-notification-settings'),
            label: '알림 설정',
            onPressed: () => Navigator.of(
              context,
            ).pushNamed(RouteNames.notificationSettings),
          ),
          const SizedBox(height: 8),
          _LinkRow(
            key: const ValueKey('account-sanction-account-management'),
            label: '계정 탈퇴',
            onPressed: () =>
                Navigator.of(context).pushNamed(RouteNames.accountManagement),
          ),
        ],
        const SizedBox(height: 12),
        _TextButton(
          key: const ValueKey('account-sanction-leave'),
          label: _isRefusal ? '처음으로 돌아가기' : '로그아웃',
          onPressed: _leaving ? null : _leaveToStart,
        ),
      ],
    );
  }

  List<Widget> _buildAppealSection() {
    if (_appealSent) {
      return const [
        _Notice(
          key: ValueKey('account-sanction-appeal-sent'),
          message: '이의 신청을 보냈어요. 이번 버전에서는 검토 결과가 앱에 표시되지 않아요.',
        ),
      ];
    }
    if (_isRefusal && _ticket == null) {
      // The server sent no appeal ticket: no form is offered.
      return const [];
    }
    if (_isRefusal && _ticketExpired) {
      return const [
        _Notice(
          key: ValueKey('account-sanction-ticket-expired'),
          message: SafetyAppealFormScreen.ticketExpiredMessage,
        ),
      ];
    }
    return [
      const Text(
        '조치가 잘못되었다고 생각하면 이의 신청을 보낼 수 있어요.',
        style: TextStyle(
          fontSize: 14,
          height: 1.5,
          fontWeight: FontWeight.w500,
          color: Color(0xFF64748B),
        ),
      ),
      const SizedBox(height: 12),
      _PrimaryButton(
        key: const ValueKey('account-sanction-appeal'),
        label: '이의 신청하기',
        onPressed: _openAppealForm,
      ),
    ];
  }
}

class _InfoRow extends StatelessWidget {
  const _InfoRow({required this.label, required this.value, this.valueKey});

  final String label;
  final String value;
  final Key? valueKey;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          label,
          style: const TextStyle(
            fontSize: 12,
            fontWeight: FontWeight.w700,
            color: Color(0xFF94A3B8),
          ),
        ),
        const SizedBox(height: 4),
        Text(
          value,
          key: valueKey,
          style: const TextStyle(
            fontSize: 15,
            height: 1.4,
            fontWeight: FontWeight.w700,
            color: Color(0xFF0F172A),
          ),
        ),
      ],
    );
  }
}

class _Notice extends StatelessWidget {
  const _Notice({super.key, required this.message});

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

class _PrimaryButton extends StatelessWidget {
  const _PrimaryButton({super.key, required this.label, this.onPressed});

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

class _LinkRow extends StatelessWidget {
  const _LinkRow({super.key, required this.label, required this.onPressed});

  final String label;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) {
    return CupertinoButton(
      padding: EdgeInsets.zero,
      onPressed: onPressed,
      child: Container(
        width: double.infinity,
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 16),
        decoration: BoxDecoration(
          color: CupertinoColors.white,
          borderRadius: BorderRadius.circular(16),
          border: Border.all(color: const Color(0xFFE2E8F0)),
        ),
        child: Row(
          children: [
            Expanded(
              child: Text(
                label,
                style: const TextStyle(
                  fontSize: 15,
                  fontWeight: FontWeight.w700,
                  color: Color(0xFF0F172A),
                ),
              ),
            ),
            const Icon(
              CupertinoIcons.chevron_right,
              size: 16,
              color: Color(0xFF94A3B8),
            ),
          ],
        ),
      ),
    );
  }
}

class _TextButton extends StatelessWidget {
  const _TextButton({super.key, required this.label, this.onPressed});

  final String label;
  final VoidCallback? onPressed;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: CupertinoButton(
        onPressed: onPressed,
        child: Text(
          label,
          style: const TextStyle(
            fontSize: 14,
            fontWeight: FontWeight.w600,
            color: Color(0xFF64748B),
          ),
        ),
      ),
    );
  }
}
