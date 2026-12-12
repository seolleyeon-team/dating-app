import 'dart:async';

import 'package:firebase_auth/firebase_auth.dart' show FirebaseAuth;
import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show Colors, SelectableText;
import 'package:provider/provider.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../../providers/auth_provider.dart';
import '../../../router/route_names.dart';
import '../../../services/auth_service.dart';
import '../../compatibility/required_update_screen.dart';
import '../models/account_sanction.dart';
import '../services/account_sanction_monitor.dart';
import '../services/account_state_refresh_service.dart';
import '../services/safety_appeal_service.dart';
import '../services/sign_in_refusal_memory.dart';
import 'safety_appeal_form_screen.dart';
import 'sanction_privacy_settings_screen.dart';

/// What the sanction screen asks of the outside world. Production reads
/// Firebase; widget tests inject a fake.
abstract class AccountSanctionEnvironment {
  /// The signed-in account's own `users/{uid}` data, or null when there is
  /// no session or no document. Throws when the read fails.
  Future<Map<String, dynamic>?> readOwnAccount();

  /// The same document as a stream of snapshots (null = no document). This
  /// is the only push the server gives for a sanction being applied,
  /// changed or lifted.
  Stream<Map<String, dynamic>?> watchOwnAccount();

  /// Whether a Firebase session is attached; `false` when it ended (the
  /// server revokes the tokens of a sanctioned account or disables it).
  Stream<bool> watchSession();

  /// One `refreshMyAccountState` call. Never throws.
  Future<AccountStateRefreshOutcome> refreshAccountState();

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
  late final AccountStateRefreshGateway _refreshGateway =
      FirebaseAccountStateRefreshGateway();

  @override
  Future<Map<String, dynamic>?> readOwnAccount() async {
    final uid = FirebaseAuth.instance.currentUser?.uid;
    if (uid == null || uid.isEmpty) return null;
    return _authService.getUserProfile(uid);
  }

  @override
  Stream<Map<String, dynamic>?> watchOwnAccount() {
    final uid = FirebaseAuth.instance.currentUser?.uid;
    if (uid == null || uid.isEmpty) {
      return const Stream<Map<String, dynamic>?>.empty();
    }
    return watchOwnAccountDocument(uid);
  }

  @override
  Stream<bool> watchSession() {
    return FirebaseAuth.instance.authStateChanges().map((user) => user != null);
  }

  @override
  Future<AccountStateRefreshOutcome> refreshAccountState() {
    return _refreshGateway.refresh();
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

/// Why `refreshMyAccountState` is called. One call per trigger; never a poll.
enum _RefreshTrigger { opened, resumed, endReached, appealSubmitted, lostRead }

/// The only screen a sanctioned account sees.
///
/// Two situations:
///  - signed in (no [refusal]): the sanction is read from the caller's own
///    `users/{uid}` document and followed live, so a lifted or ended
///    sanction returns the user to the app. The user can appeal and see the
///    appeal's state, withdraw, change the notification / privacy settings,
///    read the terms, reach support and sign out; nothing else of the
///    service is linked from here.
///  - no session: a refused sign-in / registration ([refusal], or
///    [refusedWithoutDetails]), or the session of a signed-in sanctioned
///    account ended while this screen was open. The last notice stays on
///    screen. Only what works without a session is offered: the appeal with
///    the single-use ticket of the refusal, the way back to sign-in, and
///    where to turn for withdrawal and privacy requests. No in-app
///    withdrawal or settings are shown, because none can be performed.
///
/// Only the fixed category copy and the start / end are shown. No reason
/// text, operator or reporter is ever read or displayed.
class AccountSanctionScreen extends StatefulWidget {
  const AccountSanctionScreen({
    super.key,
    this.refusal,
    this.refusedWithoutDetails = false,
    this.environment,
    this.appealGateway,
    this.now,
    this.openExternal,
  });

  /// The refusal to show. With [refusedWithoutDetails] it is an EARLIER
  /// refusal whose ticket is still held in memory (or null).
  final SanctionSignInRefusal? refusal;

  /// The sign-in was refused without details: the generic refusal and
  /// "try again later".
  final bool refusedWithoutDetails;

  @visibleForTesting
  final AccountSanctionEnvironment? environment;

  @visibleForTesting
  final SafetyAppealGateway? appealGateway;

  @visibleForTesting
  final DateTime Function()? now;

  /// Tests capture the link instead of opening a browser.
  @visibleForTesting
  final Future<void> Function(Uri uri)? openExternal;

  @override
  State<AccountSanctionScreen> createState() => _AccountSanctionScreenState();
}

class _AccountSanctionScreenState extends State<AccountSanctionScreen>
    with WidgetsBindingObserver {
  late final AccountSanctionEnvironment _environment;
  late final SafetyAppealGateway _appealGateway =
      widget.appealGateway ?? FirebaseSafetyAppealGateway();

  AccountSanctionNotice? _notice;
  bool _loading = false;
  bool _loadFailed = false;
  bool _leaving = false;
  bool _appealSent = false;

  /// The session ended while a signed-in sanction was on screen. The notice
  /// is kept (in this state object only) and the screen turns sessionless.
  bool _sessionEnded = false;

  /// The caller's newest appeal as the server last reported it.
  SafetyAppealStatus? _appeal;

  /// Server clock minus device clock, from the last answered refresh. The
  /// device clock is only used to draw the countdown between answers.
  Duration _clockOffset = Duration.zero;

  StreamSubscription<Map<String, dynamic>?>? _accountSub;
  StreamSubscription<bool>? _sessionSub;
  Timer? _countdownTimer;
  Timer? _deviceClockTimer;
  bool _refreshInFlight = false;
  bool _lostReadRefreshUsed = false;

  /// The end time the "end reached" refresh was already spent on.
  DateTime? _endRefreshSpentFor;

  /// The latest own document the listener delivered.
  Map<String, dynamic>? _document;

  bool get _startedFromRefusal =>
      widget.refusal != null || widget.refusedWithoutDetails;

  /// No session: only what works without one is offered.
  bool get _sessionless => _startedFromRefusal || _sessionEnded;

  DateTime _now() => (widget.now ?? DateTime.now)();

  /// The device clock corrected by the last server answer.
  DateTime _serverNow() => _now().add(_clockOffset);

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
    WidgetsBinding.instance.addObserver(this);

    final refusal = widget.refusal;
    if (_startedFromRefusal) {
      // A refusal without details says nothing about THIS attempt: the
      // notice of an earlier refusal is not shown for it (it may concern
      // another mailbox). Only that refusal's ticket stays usable.
      _notice = widget.refusedWithoutDetails ? null : refusal?.notice;
      if (refusal != null && !widget.refusedWithoutDetails) {
        // Memory only: a later refusal without details can still use it.
        SignInRefusalMemory.remember(refusal);
      }
      _armCountdown();
    } else {
      _loading = true;
      _load();
      _watchAccount();
      // Trigger 1: the screen opened.
      unawaited(_refreshAccountState(_RefreshTrigger.opened));
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _countdownTimer?.cancel();
    _deviceClockTimer?.cancel();
    unawaited(_accountSub?.cancel());
    unawaited(_sessionSub?.cancel());
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed || !mounted || _leaving) return;
    // The countdown stood still while the app was in the background.
    setState(() {});
    _armCountdown();
    // Trigger 1 (resume). Without a session there is nothing to ask.
    if (!_sessionless) unawaited(_refreshAccountState(_RefreshTrigger.resumed));
  }

  // ---------------------------------------------------------------------
  // The own account document: first read, then live.
  // ---------------------------------------------------------------------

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
      if (!mounted || _leaving || _sessionEnded) return;
      setState(() {
        _loading = false;
        _loadFailed = _notice == null;
      });
      return;
    }
    if (!mounted || _leaving || _sessionEnded) return;
    _applyDocument(data);
  }

  void _watchAccount() {
    try {
      _accountSub = _environment.watchOwnAccount().listen(
        (data) {
          if (!mounted || _leaving || _sessionEnded) return;
          _applyDocument(data);
        },
        onError: (Object _) {
          // The read was lost. Offline says nothing; an ended session is
          // found out by asking the server once.
          if (!mounted || _leaving || _sessionEnded) return;
          if (_lostReadRefreshUsed) return;
          _lostReadRefreshUsed = true;
          unawaited(_refreshAccountState(_RefreshTrigger.lostRead));
        },
      );
      _sessionSub = _environment.watchSession().listen((attached) {
        if (!attached) _becomeSessionless();
      }, onError: (Object _) {});
    } catch (_) {
      // No listener could be attached: the first read and the refresh
      // triggers still drive the screen.
    }
  }

  /// A document snapshot (first read or listener). No sanction in force →
  /// back to the app; otherwise the notice on screen follows the document.
  void _applyDocument(Map<String, dynamic>? data) {
    _document = data;
    final notice = AccountSanctionNotice.fromUserDocument(
      data,
      now: _serverNow(),
    );
    if (notice == null) {
      // Lifted, or a timed suspension that has ended: hand the session back
      // to the launch routing.
      _leaveToApp();
      return;
    }
    setState(() {
      _notice = notice;
      _loading = false;
      _loadFailed = false;
    });
    _armCountdown();
  }

  void _leaveToApp() {
    if (_leaving || !mounted) return;
    _leaving = true;
    _countdownTimer?.cancel();
    _deviceClockTimer?.cancel();
    Navigator.of(
      context,
    ).pushNamedAndRemoveUntil(RouteNames.splash, (route) => false);
  }

  /// The session ended under a restricted account (tokens revoked, or the
  /// Auth user disabled). The last notice stays; the screen offers what
  /// works without a session.
  void _becomeSessionless() {
    if (_sessionless || _leaving || !mounted) return;
    unawaited(_accountSub?.cancel());
    _accountSub = null;
    unawaited(_sessionSub?.cancel());
    _sessionSub = null;
    setState(() {
      _sessionEnded = true;
      _loading = false;
      _loadFailed = false;
    });
  }

  // ---------------------------------------------------------------------
  // refreshMyAccountState: one call per trigger.
  // ---------------------------------------------------------------------

  Future<void> _refreshAccountState(_RefreshTrigger trigger) async {
    if (_refreshInFlight || _sessionless || _leaving) return;
    _refreshInFlight = true;
    final AccountStateRefreshOutcome outcome;
    try {
      outcome = await _environment.refreshAccountState();
    } catch (_) {
      _refreshInFlight = false;
      return;
    }
    _refreshInFlight = false;
    if (!mounted || _leaving || _sessionless) return;

    switch (outcome.kind) {
      case AccountStateRefreshKind.sessionEnded:
        _becomeSessionless();
      case AccountStateRefreshKind.unknown:
        // The callable is missing or unreachable. Unknown is never "active":
        // the document fields decide, as they did before the call.
        if (trigger == _RefreshTrigger.endReached) {
          final notice = AccountSanctionNotice.fromUserDocument(
            _document,
            now: _serverNow(),
          );
          if (_document != null && notice == null) {
            _leaveToApp();
          } else {
            setState(() {});
          }
        }
      case AccountStateRefreshKind.known:
        final state = outcome.state!;
        _clockOffset = state.serverNow.difference(_now());
        final sanction = state.sanction;
        if (!state.isRestricted || sanction == null) {
          // Active (possibly normalised by this very call), or a state that
          // is not a sanction: the launch routing takes over. It reads the
          // stored document with the device clock, so when the stored
          // document was NOT normalised and still reads as a sanction on
          // this device (a clock behind the server), leaving now would only
          // bounce back here. Stay until the device clock agrees.
          final heldByStoredDocument =
              !state.storedStatusActive &&
              AccountSanctionNotice.fromUserDocument(_document, now: _now()) !=
                  null;
          if (!heldByStoredDocument) {
            _leaveToApp();
            return;
          }
          setState(() {});
          _armDeviceClockLeave();
          return;
        }
        setState(() {
          _appeal = state.appeal;
          _notice = AccountSanctionNotice(
            kind: sanction.kind,
            categoryCode: sanction.categoryCode,
            // The response carries no start; the document does.
            startedAt: _notice?.startedAt,
            endsAt: sanction.endsAt,
          );
          _loading = false;
          _loadFailed = false;
        });
        _armCountdown();
    }
  }

  // ---------------------------------------------------------------------
  // Remaining time.
  // ---------------------------------------------------------------------

  /// Redraws the remaining time once a minute and fires once when the end
  /// time is reached. A single one-shot timer, re-armed; cancelled on
  /// dispose.
  void _armCountdown() {
    _countdownTimer?.cancel();
    _countdownTimer = null;
    final endsAt = _notice?.endsAt;
    if (endsAt == null || _leaving || !mounted) return;

    final remaining = endsAt.difference(_serverNow());
    if (remaining <= Duration.zero) {
      _onEndReached(endsAt);
      return;
    }
    // The shown value is rounded down to the minute, so it changes just
    // after each whole minute of remaining time: tick one second past it.
    final untilNextChange =
        Duration(
          microseconds:
              remaining.inMicroseconds % Duration.microsecondsPerMinute,
        ) +
        const Duration(seconds: 1);
    _countdownTimer = Timer(
      untilNextChange < remaining ? untilNextChange : remaining,
      () {
        if (!mounted || _leaving) return;
        setState(() {});
        _armCountdown();
      },
    );
  }

  /// The server already reads the suspension as ended, the stored document
  /// does not yet: leave when the device clock reaches the end as well.
  void _armDeviceClockLeave() {
    _deviceClockTimer?.cancel();
    _deviceClockTimer = null;
    final endsAt = _notice?.endsAt;
    if (endsAt == null || _leaving || !mounted) return;
    final wait = endsAt.difference(_now());
    _deviceClockTimer = Timer(wait > Duration.zero ? wait : Duration.zero, () {
      if (!mounted || _leaving || _sessionless) return;
      final stillHeld =
          AccountSanctionNotice.fromUserDocument(_document, now: _now()) !=
          null;
      if (stillHeld) {
        setState(() {});
      } else {
        _leaveToApp();
      }
    });
  }

  /// Trigger 2: the shown end time is reached. Spent once per end time.
  void _onEndReached(DateTime endsAt) {
    if (_endRefreshSpentFor == endsAt) return;
    _endRefreshSpentFor = endsAt;
    if (_sessionless) return;
    unawaited(_refreshAccountState(_RefreshTrigger.endReached));
  }

  // ---------------------------------------------------------------------
  // Leaving, appeal, links.
  // ---------------------------------------------------------------------

  Future<void> _leaveToStart() async {
    if (_leaving) return;
    setState(() => _leaving = true);
    _countdownTimer?.cancel();
    _deviceClockTimer?.cancel();
    try {
      if (_startedFromRefusal) {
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

  /// Signed in: the server decides (one stored appeal per day). No session:
  /// only with a ticket that is still valid.
  bool get _canAppeal {
    if (_appealSent) return false;
    if (!_sessionless) return _appeal?.submittedToday != true;
    return _ticket != null && !_ticketExpired;
  }

  Future<void> _openAppealForm() async {
    if (!_canAppeal) {
      setState(() {});
      return;
    }
    final ticket = _sessionless ? _ticket : null;
    // An anonymous route: the ticket is handed over as an object and never
    // appears in a route name.
    await Navigator.of(context).push<void>(
      CupertinoPageRoute<void>(
        builder: (_) => SafetyAppealFormScreen(
          gateway: _appealGateway,
          ticket: ticket,
          now: widget.now,
          onSubmitted: () {
            if (ticket != null) SignInRefusalMemory.markTicketUsed(ticket);
            if (!mounted) return;
            setState(() => _appealSent = true);
            // Trigger 3: the stored state of the appeal just sent.
            unawaited(_refreshAccountState(_RefreshTrigger.appealSubmitted));
          },
          onSessionExpired: _becomeSessionless,
        ),
      ),
    );
    if (mounted) setState(() {});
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

  Future<void> _openPrivacySettings() async {
    await Navigator.of(context).push<void>(
      CupertinoPageRoute<void>(
        builder: (_) => const SanctionPrivacySettingsScreen(),
      ),
    );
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
    if (notice != null || _sessionless) return _buildNotice(context, notice);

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

  Widget _buildNotice(BuildContext context, AccountSanctionNotice? notice) {
    // Not a lazy list: every row a restricted user may need is built, so
    // none of them depends on how far the list happens to be scrolled.
    return SingleChildScrollView(
      padding: const EdgeInsets.fromLTRB(24, 28, 24, 24),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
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
          if (widget.refusedWithoutDetails) ...[
            const _Notice(
              key: ValueKey('account-sanction-refused-retry-later'),
              message: '지금은 이 계정으로 로그인할 수 없어요. 잠시 후 다시 시도해 주세요.',
            ),
            const SizedBox(height: 20),
          ],
          if (_sessionEnded) ...[
            const _Notice(
              key: ValueKey('account-sanction-session-ended'),
              message:
                  '로그인이 만료되었어요. 학교 이메일로 다시 로그인하면 이용 제한 안내와 '
                  '이의 신청을 이어서 확인할 수 있어요.',
            ),
            const SizedBox(height: 20),
          ],
          if (notice != null) ..._buildNoticeDetails(notice),
          ..._buildAppealSection(),
          if (_sessionless) ...[
            if (_sessionEnded) ...[
              const SizedBox(height: 12),
              _PrimaryButton(
                key: const ValueKey('account-sanction-sign-in'),
                label: '학교 이메일로 다시 로그인',
                onPressed: _leaving ? null : _leaveToStart,
              ),
            ],
            const SizedBox(height: 20),
            ..._buildSessionlessGuidance(),
          ] else ...[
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
              key: const ValueKey('account-sanction-privacy-settings'),
              label: '개인정보 설정',
              onPressed: _openPrivacySettings,
            ),
            const SizedBox(height: 8),
            _LinkRow(
              key: const ValueKey('account-sanction-terms'),
              label: '약관 및 동의 내용 보기',
              onPressed: () =>
                  Navigator.of(context).pushNamed(RouteNames.termsWebview),
            ),
            const SizedBox(height: 8),
            _LinkRow(
              key: const ValueKey('account-sanction-account-management'),
              label: '계정 탈퇴',
              onPressed: () =>
                  Navigator.of(context).pushNamed(RouteNames.accountManagement),
            ),
            const SizedBox(height: 20),
            ..._buildSupport(
              intro: '문의와 개인정보 열람·삭제 요청은 고객지원 페이지나 아래 이메일로 보낼 수 있어요.',
            ),
          ],
          const SizedBox(height: 12),
          if (!_sessionEnded)
            _TextButton(
              key: const ValueKey('account-sanction-leave'),
              label: _startedFromRefusal ? '처음으로 돌아가기' : '로그아웃',
              onPressed: _leaving ? null : _leaveToStart,
            ),
        ],
      ),
    );
  }

  List<Widget> _buildNoticeDetails(AccountSanctionNotice notice) {
    final startedAt = notice.startedAt;
    final endsAt = notice.endsAt;
    final remaining = endsAt?.difference(_serverNow());
    final ended = remaining != null && remaining <= Duration.zero;

    return [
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
              const SizedBox(height: 12),
              _InfoRow(
                label: '남은 기간',
                value: formatSanctionRemaining(remaining!),
                valueKey: const ValueKey('account-sanction-remaining'),
              ),
            ],
          ],
        ),
      ),
      if (ended && _sessionless) ...[
        const SizedBox(height: 12),
        const _Notice(
          key: ValueKey('account-sanction-ended-sign-in'),
          message: '제한 기간이 지났어요. 학교 이메일로 다시 로그인해 주세요.',
        ),
      ],
      const SizedBox(height: 20),
    ];
  }

  List<Widget> _buildAppealSection() {
    if (_sessionless) return _buildTicketAppealSection();

    final appeal = _appeal;
    final widgets = <Widget>[];
    if (appeal != null) {
      widgets
        ..add(
          _Notice(
            key: ValueKey('account-sanction-appeal-${appeal.outcome.name}'),
            message: _appealStatusText(appeal),
          ),
        )
        ..add(const SizedBox(height: 12));
    } else if (_appealSent) {
      // Sent, but the server could not tell its state (or has not stored
      // it): say only what is known.
      widgets
        ..add(
          const _Notice(
            key: ValueKey('account-sanction-appeal-sent'),
            message: '이의 신청을 보냈어요. 접수 상태는 이 화면에서 다시 확인할 수 있어요.',
          ),
        )
        ..add(const SizedBox(height: 12));
    }

    if (_canAppeal) {
      widgets
        ..add(
          Text(
            appeal == null
                ? '조치가 잘못되었다고 생각하면 이의 신청을 보낼 수 있어요.'
                : '새 이의 신청을 보낼 수 있어요.',
            style: const TextStyle(
              fontSize: 14,
              height: 1.5,
              fontWeight: FontWeight.w500,
              color: Color(0xFF64748B),
            ),
          ),
        )
        ..add(const SizedBox(height: 12))
        ..add(
          _PrimaryButton(
            key: const ValueKey('account-sanction-appeal'),
            label: '이의 신청하기',
            onPressed: _openAppealForm,
          ),
        );
    } else if (appeal?.submittedToday == true &&
        appeal?.outcome != SafetyAppealOutcome.open) {
      widgets.add(
        const Text(
          '새 이의 신청은 내일부터 보낼 수 있어요.',
          key: ValueKey('account-sanction-appeal-tomorrow'),
          style: TextStyle(
            fontSize: 14,
            height: 1.5,
            fontWeight: FontWeight.w500,
            color: Color(0xFF64748B),
          ),
        ),
      );
    }
    return widgets;
  }

  String _appealStatusText(SafetyAppealStatus appeal) {
    final submittedAt = appeal.submittedAt;
    final when = submittedAt == null
        ? ''
        : ' (${formatSanctionDate(submittedAt)} 접수)';
    switch (appeal.outcome) {
      case SafetyAppealOutcome.open:
        return '이의 신청이 접수되었어요. 운영팀이 검토 중이에요.$when';
      case SafetyAppealOutcome.accepted:
        // Another, separately valid restriction can remain: this screen is
        // still shown only because the account is still restricted.
        return '이의 신청이 받아들여졌어요.$when\n'
            '다른 제한이 남아 있어 이용 제한이 이어지고 있어요.';
      case SafetyAppealOutcome.rejected:
        return '이의 신청이 받아들여지지 않았어요.$when';
    }
  }

  List<Widget> _buildTicketAppealSection() {
    if (_appealSent) {
      return const [
        _Notice(
          key: ValueKey('account-sanction-appeal-sent'),
          message:
              '이의 신청을 보냈어요. 검토 결과는 앱 알림이나 메일로 오지 않아요. '
              '나중에 학교 이메일로 다시 로그인해 확인해 주세요.',
        ),
      ];
    }
    if (_ticket == null) {
      // No ticket in hand: no form is offered.
      return const [];
    }
    if (_ticketExpired) {
      return const [
        _Notice(
          key: ValueKey('account-sanction-ticket-expired'),
          message: SafetyAppealFormScreen.ticketExpiredMessage,
        ),
      ];
    }
    return [
      Text(
        widget.refusedWithoutDetails
            ? '앞서 안내받은 이용 제한에 대한 이의 신청은 아직 보낼 수 있어요.'
            : '조치가 잘못되었다고 생각하면 이의 신청을 보낼 수 있어요.',
        key: const ValueKey('account-sanction-ticket-appeal-intro'),
        style: const TextStyle(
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

  /// Without a session the app can perform neither a withdrawal nor a
  /// settings change. The screen says so and says where to turn.
  List<Widget> _buildSessionlessGuidance() {
    return _buildSupport(
      key: const ValueKey('account-sanction-sessionless-guidance'),
      intro:
          '로그인하지 않은 상태에서는 앱에서 계정 탈퇴나 개인정보·동의 설정 변경을 '
          '할 수 없어요. 계정 삭제, 개인정보 열람·삭제 요청, 동의 철회, 문의는 '
          '아래 안내 페이지나 이메일로 요청해 주세요.',
      withAccountDeletion: true,
    );
  }

  List<Widget> _buildSupport({
    required String intro,
    Key? key,
    bool withAccountDeletion = false,
  }) {
    return [
      Text(
        intro,
        key: key,
        style: const TextStyle(
          fontSize: 14,
          height: 1.5,
          fontWeight: FontWeight.w500,
          color: Color(0xFF64748B),
        ),
      ),
      const SizedBox(height: 12),
      if (withAccountDeletion) ...[
        _LinkRow(
          key: const ValueKey('account-sanction-account-deletion-guide'),
          label: '계정 삭제 안내',
          onPressed: () => _open(RequiredUpdateScreen.accountDeletionGuideUrl),
        ),
        const SizedBox(height: 8),
      ],
      _LinkRow(
        key: const ValueKey('account-sanction-support'),
        label: '고객지원',
        onPressed: () => _open(RequiredUpdateScreen.supportGuideUrl),
      ),
      const SizedBox(height: 12),
      const Center(
        child: SelectableText(
          RequiredUpdateScreen.supportEmail,
          key: ValueKey('account-sanction-support-email'),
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
