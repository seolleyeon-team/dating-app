import 'dart:async';

import 'package:firebase_auth/firebase_auth.dart' show FirebaseAuth;
import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show Colors, SelectableText;
import 'package:provider/provider.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../../providers/auth_provider.dart';
import '../../../router/route_names.dart';
import '../../../services/auth_service.dart';
import '../../../services/support_draft_store.dart';
import '../../compatibility/required_update_screen.dart';
import '../models/account_sanction.dart';
import '../services/account_sanction_monitor.dart';
import '../services/account_state_refresh_service.dart';
import '../services/safety_appeal_service.dart';
import '../services/sign_in_refusal_memory.dart';
import '../../account_rights/models/consent_state.dart';
import '../../account_rights/screens/consent_settings_screen.dart';
import '../../account_rights/screens/privacy_rights_inquiry_screen.dart';
import '../../account_rights/screens/ticket_account_withdrawal_screen.dart';
import '../../account_rights/services/rights_gateway.dart';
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
enum _RefreshTrigger {
  opened,
  resumed,
  endReached,
  appealSubmitted,
  lostRead,

  /// The stored document changed (a sanction applied, changed or lifted).
  documentChanged,

  /// The user asked to check again.
  manual,
}

/// The only screen a sanctioned account sees.
///
/// OWNER-Q-08 / T02 — the SERVER decides, never this device's clock:
///  - until the first `refreshMyAccountState` answer the screen shows
///    "checking", neither the app nor a lock decided from a stored end time;
///  - the screen is left for the app ONLY on an answer whose
///    `restriction.inForce` is false. A stored document that stops reading
///    as a sanction, or an end time that looks passed, is a reason to ASK,
///    never to unlock;
///  - the remaining time is the server's `remainingMs`, drawn down on a
///    monotonic clock; when it runs out the server is asked again;
///  - a failed call keeps what the server last decided (or, before any
///    answer, the stored document's notice without a countdown) and offers a
///    retry. It never unlocks.
///
/// Two situations:
///  - signed in (no [refusal]): the sanction is shown and followed live. The
///    user can appeal and see the appeal's state, withdraw, read and change
///    the optional consents, send a privacy inquiry, change the notification
///    / privacy settings, read the terms, reach support and sign out;
///    nothing else of the service is linked from here.
///  - no session: a refused sign-in / registration ([refusal], or
///    [refusedWithoutDetails]), or the session of a signed-in sanctioned
///    account ended while this screen was open. The last notice stays on
///    screen. With the purpose-bound tickets of the refusal (RIGHTS-C5) the
///    user can appeal, read the appeal's result, read and change the optional
///    consents, send a privacy inquiry and withdraw — each once per mailbox
///    confirmation. A ticket that is over leads back to that confirmation.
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
    this.rightsCall,
    this.sessionRightsGateway,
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

  /// The transport of `rightsTicketAction` (tests).
  @visibleForTesting
  final RightsCallable? rightsCall;

  /// The signed-in rights gateway (tests).
  @visibleForTesting
  final RightsGateway? sessionRightsGateway;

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
  late final RightsGateway _sessionRights =
      widget.sessionRightsGateway ?? SessionRightsGateway();

  /// Non-null only for a refusal that carried rights tickets.
  TicketRightsGateway? _ticketRights;

  AccountSanctionNotice? _notice;
  bool _leaving = false;
  bool _appealSent = false;

  /// The session ended while a signed-in sanction was on screen. The notice
  /// is kept (in this state object only) and the screen turns sessionless.
  bool _sessionEnded = false;

  /// The caller's newest appeal as the server last reported it.
  SafetyAppealStatus? _appeal;

  /// The appeal result a ticket read (sessionless). [_ticketAppealRead] is
  /// true once the server answered, also when no appeal is stored.
  bool _ticketAppealRead = false;
  bool _ticketAppealLoading = false;
  RightsFailure? _ticketAppealFailure;

  /// The account was deleted with the withdrawal ticket.
  bool _withdrawn = false;

  // --- the server's decision -------------------------------------------

  /// The last decision `refreshMyAccountState` gave in this screen. Null
  /// until the first answer.
  AccountRestriction? _restriction;

  /// Monotonic reading when [_restriction] arrived.
  Duration _answeredAt = Duration.zero;

  /// The last ask was not answered (offline, timeout, malformed answer).
  bool _refreshFailed = false;

  /// The server was asked because the remaining time of [_restriction] ran
  /// out. Spent once per answer.
  bool _endAskSpent = false;

  StreamSubscription<Map<String, dynamic>?>? _accountSub;
  StreamSubscription<bool>? _sessionSub;
  Timer? _countdownTimer;
  bool _refreshInFlight = false;

  /// How long after the server's remaining time ran out the server is asked.
  static const Duration _endAskDelay = Duration(seconds: 2);

  /// Something changed while an ask was on its way: ask once more after it.
  bool _refreshQueued = false;
  bool _lostReadRefreshUsed = false;

  /// `status|actionType|end` of the last stored document seen: a different
  /// one is a reason to ask the server again.
  String? _documentSignature;

  bool get _startedFromRefusal =>
      widget.refusal != null || widget.refusedWithoutDetails;

  /// No session: only what works without one is offered.
  bool get _sessionless => _startedFromRefusal || _sessionEnded;

  /// Signed in and the server has not answered yet in this screen.
  bool get _checking =>
      !_sessionless && _restriction == null && !_refreshFailed;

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
      // With [refusedWithoutDetails] the refusal is an EARLIER one that is
      // still held in memory: its rights tickets stay usable exactly like
      // its appeal ticket (a second tap of the same mail link is refused
      // without details because the link is spent). Nothing is offered for
      // a held set that has no ticket left.
      final rightsTickets = refusal?.rightsTickets;
      if (rightsTickets != null &&
          (!widget.refusedWithoutDetails || rightsTickets.hasAny)) {
        _ticketRights = TicketRightsGateway(
          tickets: rightsTickets,
          call: widget.rightsCall,
        );
      }
    } else {
      unawaited(_load());
      _watchAccount();
      // Trigger 1: the screen opened. Until it is answered: "checking".
      unawaited(_refreshAccountState(_RefreshTrigger.opened));
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _countdownTimer?.cancel();
    unawaited(_accountSub?.cancel());
    unawaited(_sessionSub?.cancel());
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed || !mounted || _leaving) return;
    // Timers do not run while the app is in the background: whatever is on
    // screen is redrawn from the monotonic clock, and the server is asked.
    setState(() {});
    _armCountdown();
    // Trigger 1 (resume). Without a session there is nothing to ask.
    if (!_sessionless) unawaited(_refreshAccountState(_RefreshTrigger.resumed));
  }

  // ---------------------------------------------------------------------
  // The own account document: what to SHOW, and a reason to ask.
  // ---------------------------------------------------------------------

  Future<void> _load() async {
    final Map<String, dynamic>? data;
    try {
      data = await _environment.readOwnAccount();
    } catch (_) {
      // Nothing about the failure is logged: the account data is sanction
      // data. The server ask decides what the screen shows.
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
      // No listener could be attached: the refresh triggers still drive the
      // screen.
    }
  }

  static String _signatureOf(Map<String, dynamic>? data) {
    if (data == null) return 'none';
    final end = data['suspensionEndsAt'];
    return '${data['status']}|${data['moderationActionType']}|'
        '${data['moderationCategoryCode']}|$end';
  }

  /// A document snapshot (first read or listener). It supplies what is shown
  /// (kind, category, start, end) and never unlocks: a document that
  /// changed — including one that no longer reads as a sanction — makes the
  /// screen ask the server.
  void _applyDocument(Map<String, dynamic>? data) {
    final signature = _signatureOf(data);
    final previous = _documentSignature;
    _documentSignature = signature;

    final notice = AccountSanctionNotice.fromUserDocument(data);
    if (notice != null) {
      setState(() => _notice = notice);
    }
    // The first snapshot is covered by the ask the screen opened with.
    if (previous != null && previous != signature) {
      unawaited(_refreshAccountState(_RefreshTrigger.documentChanged));
    }
  }

  void _leaveToApp() {
    if (_leaving || !mounted) return;
    _leaving = true;
    _countdownTimer?.cancel();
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
    _countdownTimer?.cancel();
    setState(() => _sessionEnded = true);
  }

  // ---------------------------------------------------------------------
  // refreshMyAccountState: one call per trigger. Its answer is the decision.
  // ---------------------------------------------------------------------

  Future<void> _refreshAccountState(_RefreshTrigger trigger) async {
    if (_sessionless || _leaving) return;
    if (_refreshInFlight) {
      // The answer on its way may predate what just happened.
      if (trigger == _RefreshTrigger.documentChanged ||
          trigger == _RefreshTrigger.appealSubmitted ||
          trigger == _RefreshTrigger.manual) {
        _refreshQueued = true;
      }
      return;
    }
    _refreshInFlight = true;
    if (trigger == _RefreshTrigger.manual && mounted) setState(() {});
    AccountStateRefreshOutcome outcome;
    try {
      outcome = await _environment.refreshAccountState();
    } catch (_) {
      outcome = const AccountStateRefreshOutcome.unknown();
    }
    _refreshInFlight = false;
    if (!mounted || _leaving || _sessionless) return;

    switch (outcome.kind) {
      case AccountStateRefreshKind.sessionEnded:
        _becomeSessionless();
        return;
      case AccountStateRefreshKind.unknown:
        // Not answered. Unknown is never "active": what the server last
        // decided stays, the countdown is not trusted past its end, and the
        // user gets a retry. Nothing unlocks.
        setState(() => _refreshFailed = true);
      case AccountStateRefreshKind.known:
        final state = outcome.state!;
        final restriction = state.restriction;
        if (!restriction.inForce) {
          // The ONLY way out of this screen into the app.
          _leaveToApp();
          return;
        }
        final sanction = state.sanction;
        setState(() {
          _restriction = restriction;
          _answeredAt = sanctionMonotonicNow();
          _refreshFailed = false;
          _endAskSpent = false;
          _appeal = state.appeal;
          if (sanction != null) {
            _notice = AccountSanctionNotice(
              kind: sanction.kind,
              categoryCode: sanction.categoryCode,
              // The response carries no start; the document does.
              startedAt: _notice?.startedAt,
              endsAt: sanction.endsAt,
            );
          }
        });
        _armCountdown();
    }

    if (_refreshQueued) {
      _refreshQueued = false;
      unawaited(_refreshAccountState(_RefreshTrigger.documentChanged));
    }
  }

  // ---------------------------------------------------------------------
  // Remaining time: the server's number, drawn down on the monotonic clock.
  // ---------------------------------------------------------------------

  /// What is left of the server's `remainingMs`, or null when the server
  /// gave none (no timed restriction, or no answer yet). Never negative.
  Duration? _remainingNow() {
    final remaining = _restriction?.remaining;
    if (remaining == null || _sessionless) return null;
    final left = remaining - (sanctionMonotonicNow() - _answeredAt);
    return left > Duration.zero ? left : Duration.zero;
  }

  /// Redraws the remaining time once a minute and, when the server's
  /// remaining time has run out, asks the server again (once per answer).
  /// A single one-shot timer, re-armed; cancelled on dispose.
  void _armCountdown() {
    _countdownTimer?.cancel();
    _countdownTimer = null;
    if (_leaving || !mounted || _sessionless) return;
    final remaining = _remainingNow();
    if (remaining == null) return;

    if (remaining <= Duration.zero) {
      // A short, fixed wait before asking: the server must have passed the
      // end on ITS clock, and an answer that still reports a few
      // milliseconds can never turn into a tight loop.
      if (!_endAskSpent) _countdownTimer = Timer(_endAskDelay, _onEndReached);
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

  /// Trigger 2: the remaining time the server reported has run out. This is
  /// NOT the end of the restriction — it is the moment to ask.
  void _onEndReached() {
    if (_endAskSpent || !mounted || _leaving) return;
    _endAskSpent = true;
    unawaited(_refreshAccountState(_RefreshTrigger.endReached));
  }

  // ---------------------------------------------------------------------
  // Leaving, appeal, rights, links.
  // ---------------------------------------------------------------------

  Future<void> _leaveToStart() async {
    if (_leaving) return;
    setState(() => _leaving = true);
    _countdownTimer?.cancel();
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

  bool get _ticketExpired => _ticket?.isExpired ?? false;

  /// Signed in: the server decides (one stored appeal per day). No session:
  /// only with a ticket that is still valid.
  bool get _canAppeal {
    if (_appealSent || _withdrawn) return false;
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

  /// The consent screen (anonymous route: a ticket gateway never appears in
  /// a route name). Signed in it uses the session; without a session the
  /// tickets.
  Future<void> _openConsents() async {
    final RightsGateway gateway = _ticketRights ?? _sessionRights;
    final exit = await Navigator.of(context).push<ConsentSettingsExit>(
      CupertinoPageRoute<ConsentSettingsExit>(
        builder: (_) => ConsentSettingsScreen(
          gateway: gateway,
          openExternal: widget.openExternal,
        ),
      ),
    );
    if (!mounted) return;
    setState(() {});
    switch (exit) {
      case ConsentSettingsExit.accountWithdrawal:
        await _openWithdrawal();
      case ConsentSettingsExit.reconfirmMailbox:
        await _leaveToStart();
      case null:
        break;
    }
  }

  Future<void> _openPrivacyInquiry() async {
    final RightsGateway gateway = _ticketRights ?? _sessionRights;
    final reconfirm = await Navigator.of(context).push<bool>(
      CupertinoPageRoute<bool>(
        builder: (_) => PrivacyRightsInquiryScreen(
          gateway: gateway,
          initialCategory: PrivacyInquiryCategory.sanction,
        ),
      ),
    );
    if (!mounted) return;
    setState(() {});
    if (reconfirm == true) await _leaveToStart();
  }

  /// Signed in: the ordinary account management screen. Without a session:
  /// the ticket withdrawal.
  Future<void> _openWithdrawal() async {
    final ticketRights = _ticketRights;
    if (ticketRights == null) {
      if (_sessionless) return;
      await Navigator.of(context).pushNamed(RouteNames.accountManagement);
      return;
    }
    final exit = await Navigator.of(context).push<TicketWithdrawalExit>(
      CupertinoPageRoute<TicketWithdrawalExit>(
        builder: (_) => TicketAccountWithdrawalScreen(gateway: ticketRights),
      ),
    );
    if (!mounted) return;
    switch (exit) {
      case TicketWithdrawalExit.deleted:
        // Nothing of the account is left: no ticket, no notice to act on,
        // and no inquiry draft that was composed on this device.
        SignInRefusalMemory.clear();
        setState(() => _withdrawn = true);
        await SupportDraftStore.clearAllDrafts();
        if (!mounted) return;
        await _leaveToStart();
      case TicketWithdrawalExit.reconfirmMailbox:
        await _leaveToStart();
      case null:
        setState(() {});
    }
  }

  /// Reads the state of the own appeal with its ticket (single use).
  Future<void> _readTicketAppealResult() async {
    final ticketRights = _ticketRights;
    if (ticketRights == null || _ticketAppealLoading) return;
    setState(() {
      _ticketAppealLoading = true;
      _ticketAppealFailure = null;
    });
    try {
      final result = await ticketRights.readAppealResult();
      if (!mounted) return;
      setState(() {
        _appeal = result.appeal;
        _ticketAppealRead = true;
      });
    } on RightsException catch (failure) {
      if (!mounted) return;
      setState(() => _ticketAppealFailure = failure.failure);
    } catch (_) {
      if (!mounted) return;
      setState(() => _ticketAppealFailure = RightsFailure.retryLater);
    } finally {
      if (mounted) setState(() => _ticketAppealLoading = false);
    }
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
    if (_checking) {
      // Neither the app nor a lock decided on this device: the server is
      // being asked.
      return const Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            CupertinoActivityIndicator(),
            SizedBox(height: 16),
            Text(
              '계정 상태를 확인하고 있어요.',
              key: ValueKey('account-sanction-checking'),
              style: TextStyle(
                fontSize: 15,
                fontWeight: FontWeight.w600,
                color: Color(0xFF64748B),
              ),
            ),
          ],
        ),
      );
    }
    return _buildNotice(context, _notice);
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
                  '로그인이 만료되었어요. 학교 이메일로 다시 로그인하면 이용 제한 안내를 '
                  '확인하고 이의 신청·동의 철회·개인정보 문의·탈퇴를 이어서 할 수 있어요.',
            ),
            const SizedBox(height: 20),
          ],
          if (!_sessionless) ..._buildServerStatus(),
          if (notice != null)
            ..._buildNoticeDetails(notice)
          else if (!_sessionless)
            ..._buildRestrictedWithoutNotice(),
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
            ..._buildTicketRights(),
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
              key: const ValueKey('account-sanction-consents'),
              label: '동의 내역 확인·철회',
              onPressed: _openConsents,
            ),
            const SizedBox(height: 8),
            _LinkRow(
              key: const ValueKey('account-sanction-privacy-inquiry'),
              label: '개인정보 관련 문의',
              onPressed: _openPrivacyInquiry,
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
              onPressed: _openWithdrawal,
            ),
            const SizedBox(height: 20),
            ..._buildSupport(
              intro: '문의와 개인정보 열람·삭제 요청은 고객지원 페이지나 아래 이메일로도 보낼 수 있어요.',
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

  /// Signed in: what the server could (not) tell, and the way to ask again.
  List<Widget> _buildServerStatus() {
    final pendingRestore =
        _restriction?.kind == AccountRestrictionKind.pendingRestore;
    final String? message;
    if (_refreshFailed) {
      message = _restriction == null
          ? '서버에서 계정 상태를 확인하지 못했어요. 네트워크를 확인한 뒤 다시 확인해 '
                '주세요. 확인되기 전까지는 이용 제한이 유지돼요.'
          : '서버에서 최신 상태를 확인하지 못했어요. 마지막으로 확인된 이용 제한이 '
                '유지돼요. 네트워크를 확인한 뒤 다시 확인해 주세요.';
    } else if (pendingRestore) {
      message = '이용 제한 종료를 서버에서 처리하고 있어요. 잠시 후 다시 확인해 주세요.';
    } else {
      message = null;
    }
    if (message == null) return const [];
    return [
      _Notice(
        key: ValueKey(
          _refreshFailed
              ? 'account-sanction-unconfirmed'
              : 'account-sanction-pending-restore',
        ),
        message: message,
      ),
      const SizedBox(height: 12),
      _PrimaryButton(
        key: const ValueKey('account-sanction-recheck'),
        label: _refreshInFlight ? '확인하는 중…' : '다시 확인',
        onPressed: _refreshInFlight
            ? null
            : () => unawaited(_refreshAccountState(_RefreshTrigger.manual)),
      ),
      const SizedBox(height: 20),
    ];
  }

  /// The server says the account cannot be used, and no sanction notice is
  /// known (a deletion in progress, no account document, or the stored
  /// document could not be read). Still locked; never a way in.
  List<Widget> _buildRestrictedWithoutNotice() {
    return const [
      Text(
        '지금은 이 계정을 이용할 수 없어요',
        key: ValueKey('account-sanction-headline'),
        style: TextStyle(
          fontSize: 24,
          height: 1.3,
          fontWeight: FontWeight.w800,
          color: Color(0xFF0F172A),
        ),
      ),
      SizedBox(height: 12),
      Text(
        '계정 상태가 확인되면 다시 이용할 수 있어요. 문제가 계속되면 고객지원으로 '
        '문의해 주세요.',
        style: TextStyle(
          fontSize: 15,
          height: 1.55,
          fontWeight: FontWeight.w500,
          color: Color(0xFF64748B),
        ),
      ),
      SizedBox(height: 20),
    ];
  }

  List<Widget> _buildNoticeDetails(AccountSanctionNotice notice) {
    final startedAt = notice.startedAt;
    final endsAt = notice.endsAt;
    // Only the server's remaining time is shown, and only while its answer
    // is the current one. Without it the end is shown as a date, never as a
    // countdown computed on this device.
    final remaining = _refreshFailed ? null : _remainingNow();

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
            ],
            if (remaining != null) ...[
              const SizedBox(height: 12),
              _InfoRow(
                label: '남은 기간',
                value: remaining > Duration.zero
                    ? formatSanctionRemaining(remaining)
                    : '종료 여부를 서버에서 확인하고 있어요',
                valueKey: const ValueKey('account-sanction-remaining'),
              ),
            ],
          ],
        ),
      ),
      if (endsAt != null && _sessionless) ...[
        const SizedBox(height: 12),
        const _Notice(
          key: ValueKey('account-sanction-after-end-sign-in'),
          message: '종료 일시가 지난 뒤 학교 이메일로 다시 로그인하면 서버에서 이용 가능 여부를 확인해요.',
        ),
      ],
      const SizedBox(height: 20),
    ];
  }

  List<Widget> _buildAppealSection() {
    if (_withdrawn) return const [];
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
    final widgets = <Widget>[];

    // The result of the own appeal, read with its ticket.
    final ticketRights = _ticketRights;
    final appeal = _appeal;
    if (_ticketAppealRead) {
      widgets
        ..add(
          _Notice(
            key: ValueKey(
              appeal == null
                  ? 'account-sanction-appeal-none'
                  : 'account-sanction-appeal-${appeal.outcome.name}',
            ),
            message: appeal == null
                ? '접수된 이의 신청이 없어요.'
                : _appealStatusText(appeal),
          ),
        )
        ..add(const SizedBox(height: 12));
    } else if (_ticketAppealFailure != null) {
      widgets
        ..add(
          _Notice(
            key: const ValueKey('account-sanction-appeal-result-failed'),
            message: RightsException(_ticketAppealFailure!).userMessage,
          ),
        )
        ..add(const SizedBox(height: 12));
    }
    if (ticketRights != null &&
        !_ticketAppealRead &&
        ticketRights.canReadAppealResult) {
      widgets
        ..add(
          _LinkRow(
            key: const ValueKey('account-sanction-appeal-result'),
            label: _ticketAppealLoading ? '확인하는 중…' : '이의 신청 결과 확인',
            onPressed: _ticketAppealLoading ? () {} : _readTicketAppealResult,
          ),
        )
        ..add(const SizedBox(height: 12));
    }

    if (_appealSent) {
      widgets.add(
        const _Notice(
          key: ValueKey('account-sanction-appeal-sent'),
          message:
              '이의 신청을 보냈어요. 검토 결과는 앱 알림이나 메일로 오지 않아요. '
              '나중에 학교 이메일로 다시 로그인해 확인해 주세요.',
        ),
      );
      return widgets;
    }
    if (_ticket == null) {
      // No ticket in hand: no form is offered.
      return widgets;
    }
    if (_ticketExpired) {
      widgets.add(
        const _Notice(
          key: ValueKey('account-sanction-ticket-expired'),
          message: SafetyAppealFormScreen.ticketExpiredMessage,
        ),
      );
      return widgets;
    }
    widgets
      ..add(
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
      )
      ..add(const SizedBox(height: 12))
      ..add(
        _PrimaryButton(
          key: const ValueKey('account-sanction-appeal'),
          label: '이의 신청하기',
          onPressed: _openAppealForm,
        ),
      );
    return widgets;
  }

  /// RIGHTS-C5: what the tickets of this refusal still allow. A row is
  /// shown only while its ticket is in hand; once every ticket is used or
  /// over, the way back to the mailbox confirmation is offered instead.
  List<Widget> _buildTicketRights() {
    final ticketRights = _ticketRights;
    if (ticketRights == null || _withdrawn) return const [];

    final rows = <Widget>[];
    void addRow(Key key, String label, VoidCallback onPressed) {
      rows
        ..add(_LinkRow(key: key, label: label, onPressed: onPressed))
        ..add(const SizedBox(height: 8));
    }

    if (ticketRights.canReadConsents) {
      addRow(
        const ValueKey('account-sanction-consents'),
        '동의 내역 확인·철회',
        _openConsents,
      );
    }
    if (ticketRights.canSendPrivacyInquiry) {
      addRow(
        const ValueKey('account-sanction-privacy-inquiry'),
        '개인정보 관련 문의',
        _openPrivacyInquiry,
      );
    }
    if (ticketRights.canWithdrawAccount) {
      addRow(
        const ValueKey('account-sanction-ticket-withdrawal'),
        '계정 탈퇴',
        _openWithdrawal,
      );
    }

    if (rows.isEmpty) {
      return [
        const _Notice(
          key: ValueKey('account-sanction-tickets-over'),
          message:
              '이번 이메일 확인으로 할 수 있는 요청을 모두 사용했거나 확인 가능한 시간이 '
              '지났어요. 학교 이메일 인증을 다시 진행하면 이어서 요청할 수 있어요.',
        ),
        const SizedBox(height: 12),
        _PrimaryButton(
          key: const ValueKey('account-sanction-reconfirm'),
          label: '학교 이메일 인증 다시 하기',
          onPressed: _leaving ? null : _leaveToStart,
        ),
        const SizedBox(height: 20),
      ];
    }
    return [
      Text(
        widget.refusedWithoutDetails
            ? '앞서 학교 이메일 확인을 마쳤을 때 받은 요청은 아직 할 수 있어요. 그 확인 후 '
                  '30분 동안, 각각 한 번씩 할 수 있어요. 다시 하려면 학교 이메일 인증을 한 번 '
                  '더 진행해 주세요.'
            : '학교 이메일 확인을 마쳤어요. 아래 요청은 확인 후 30분 동안, 각각 한 번씩 할 수 '
                  '있어요. 다시 하려면 학교 이메일 인증을 한 번 더 진행해 주세요.',
        key: const ValueKey('account-sanction-ticket-rights-intro'),
        style: const TextStyle(
          fontSize: 14,
          height: 1.5,
          fontWeight: FontWeight.w500,
          color: Color(0xFF64748B),
        ),
      ),
      const SizedBox(height: 12),
      ...rows,
      const SizedBox(height: 12),
    ];
  }

  /// Without a session and without a ticket the app can perform neither a
  /// withdrawal nor a consent change. The screen says so and says where to
  /// turn; with tickets the hosted pages stay as the second way.
  List<Widget> _buildSessionlessGuidance() {
    final hasTicketRights = _ticketRights != null && !_withdrawn;
    return _buildSupport(
      key: const ValueKey('account-sanction-sessionless-guidance'),
      intro: hasTicketRights
          ? '계정 삭제, 개인정보 열람·삭제 요청, 동의 철회, 문의는 아래 안내 페이지나 '
                '이메일로도 요청할 수 있어요.'
          : '로그인하지 않은 상태에서는 앱에서 계정 탈퇴나 개인정보·동의 설정 변경을 '
                '할 수 없어요. 학교 이메일 인증을 다시 진행하면 앱에서 요청할 수 있고, '
                '계정 삭제, 개인정보 열람·삭제 요청, 동의 철회, 문의는 아래 안내 페이지나 '
                '이메일로도 요청할 수 있어요.',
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
