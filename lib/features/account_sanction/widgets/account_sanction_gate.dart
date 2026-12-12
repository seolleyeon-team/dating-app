import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';

import '../../../router/route_names.dart';
import '../services/account_sanction_monitor.dart';

/// Turns a sanction that appears on the signed-in account while the app is
/// in use into the sanction screen, at once and from wherever the user is.
///
/// Placed in `MaterialApp.builder`, BELOW the compatibility gate: an
/// unsupported build is told to update before anything about the account is
/// shown, and the required-update screen stays on top of the sanction
/// screen.
///
/// Edge triggered: it acts when a sanction appears, not while one is in
/// force, so the screens the sanction screen itself opens (withdrawal,
/// notification settings, terms) are left alone. A lifted sanction is not
/// handled here: the sanction screen follows the document and leaves by
/// itself.
class AccountSanctionGate extends StatefulWidget {
  const AccountSanctionGate({
    super.key,
    required this.monitor,
    required this.navigatorKey,
    required this.currentRouteName,
    required this.child,
    this.onSanctionChanged,
  });

  final AccountSanctionMonitor monitor;
  final GlobalKey<NavigatorState> navigatorKey;

  /// The top-most named route (`CurrentRouteObserver.currentRouteName`).
  final ValueListenable<String?> currentRouteName;

  /// A sanction appeared on, or disappeared from, the own account document.
  /// Receives that document so the app state can follow without another
  /// read (and without a token refresh).
  final void Function(Map<String, dynamic> document)? onSanctionChanged;

  final Widget child;

  @override
  State<AccountSanctionGate> createState() => _AccountSanctionGateState();
}

class _AccountSanctionGateState extends State<AccountSanctionGate> {
  bool _hadNotice = false;

  /// A sanction appeared and the sanction screen has not been shown for it.
  bool _pendingPresentation = false;

  @override
  void initState() {
    super.initState();
    _hadNotice = widget.monitor.notice != null;
    widget.monitor.addListener(_onMonitorChanged);
    widget.currentRouteName.addListener(_onRouteChanged);
  }

  @override
  void didUpdateWidget(covariant AccountSanctionGate oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!identical(oldWidget.monitor, widget.monitor)) {
      oldWidget.monitor.removeListener(_onMonitorChanged);
      widget.monitor.addListener(_onMonitorChanged);
      _hadNotice = widget.monitor.notice != null;
      _pendingPresentation = false;
    }
    if (!identical(oldWidget.currentRouteName, widget.currentRouteName)) {
      oldWidget.currentRouteName.removeListener(_onRouteChanged);
      widget.currentRouteName.addListener(_onRouteChanged);
    }
  }

  @override
  void dispose() {
    widget.monitor.removeListener(_onMonitorChanged);
    widget.currentRouteName.removeListener(_onRouteChanged);
    super.dispose();
  }

  void _onMonitorChanged() {
    final hasNotice = widget.monitor.notice != null;
    if (hasNotice == _hadNotice) return;
    _hadNotice = hasNotice;

    // Sign-out and account switches clear the document first: nothing to
    // report then.
    final document = widget.monitor.document;
    if (document != null) widget.onSanctionChanged?.call(document);

    _pendingPresentation = hasNotice;
    if (hasNotice) _present();
  }

  /// The route changed while a sanction waits to be shown. The observer
  /// reports from inside the navigation, so the push waits for it to end.
  void _onRouteChanged() {
    if (!_pendingPresentation) return;
    scheduleMicrotask(() {
      if (mounted) _present();
    });
  }

  void _present() {
    if (!_pendingPresentation) return;
    final route = widget.currentRouteName.value;
    if (route == RouteNames.accountSanction) {
      // Already there (the launch routing shows it for an account that was
      // sanctioned before the app started).
      _pendingPresentation = false;
      return;
    }
    // The launch screen is still deciding where to go, from its own fresh
    // read. Wait for its decision; this runs again on the route change.
    if (route == null || route == RouteNames.splash) return;

    final navigator = widget.navigatorKey.currentState;
    if (navigator == null) return;
    _pendingPresentation = false;
    navigator.pushNamedAndRemoveUntil(
      RouteNames.accountSanction,
      (route) => false,
    );
  }

  @override
  Widget build(BuildContext context) => widget.child;
}
