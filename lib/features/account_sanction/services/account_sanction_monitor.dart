import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter/foundation.dart';

import '../models/account_sanction.dart';
import 'account_state_refresh_service.dart';

/// The own `users/{uid}` document as a stream of snapshots (`null` = the
/// document does not exist). Production listens to Firestore; tests inject
/// a controller.
typedef OwnAccountDocumentWatcher =
    Stream<Map<String, dynamic>?> Function(String uid);

Stream<Map<String, dynamic>?> watchOwnAccountDocument(String uid) {
  return FirebaseFirestore.instance
      .collection('users')
      .doc(uid)
      .snapshots()
      .map((snapshot) => snapshot.data());
}

/// Runs a gated callable and, when it is refused for the account state,
/// lets the monitor ask the server once. The error is rethrown unchanged.
Future<T> reportingAccountDenial<T>(Future<T> Function() call) async {
  try {
    return await call();
  } catch (error) {
    AccountSanctionMonitor.reportDeniedCall(error);
    rethrow;
  }
}

/// Follows the signed-in account's own `users/{uid}` document for as long as
/// the app runs, so a sanction applied while the app is in use is reflected
/// at once.
///
/// The document listener is the only push the server gives for a sanction
/// (there is no notification for it). This object only watches and reports;
/// [AccountSanctionGate] turns a newly seen sanction into the sanction
/// screen, and that screen follows the document itself from there on.
///
/// Nothing is stored or logged: the document is sanction data.
class AccountSanctionMonitor extends ChangeNotifier {
  AccountSanctionMonitor({
    OwnAccountDocumentWatcher? watch,
    AccountStateRefreshGateway? refreshGateway,
  }) : _watch = watch ?? watchOwnAccountDocument,
       _refreshGatewayOverride = refreshGateway {
    _current = this;
  }

  final OwnAccountDocumentWatcher _watch;
  final AccountStateRefreshGateway? _refreshGatewayOverride;

  late final AccountStateRefreshGateway _refreshGateway =
      _refreshGatewayOverride ?? FirebaseAccountStateRefreshGateway();

  static AccountSanctionMonitor? _current;

  /// A gated call was refused. Services without a widget context report the
  /// error here; anything that is not the account-state refusal is ignored.
  static void reportDeniedCall(Object? error) {
    final monitor = _current;
    if (monitor == null) return;
    unawaited(monitor.handleDeniedCall(error));
  }

  String _uid = '';
  StreamSubscription<Map<String, dynamic>?>? _subscription;
  Map<String, dynamic>? _document;
  AccountSanctionNotice? _notice;
  bool _denialRefreshUsed = false;
  bool _disposed = false;

  /// The sanction in force on the bound account, as last seen. Null when
  /// nobody is signed in, when nothing is known yet and when the account is
  /// not restricted.
  AccountSanctionNotice? get notice => _notice;

  /// The last own document the listener delivered (null before the first
  /// snapshot and after sign-out).
  Map<String, dynamic>? get document => _document;

  /// Follows the app user: called on every auth change. Sign-out (null /
  /// empty) and an account switch drop everything known about the previous
  /// account at once.
  void bindUser(String? uid) {
    final next = uid?.trim() ?? '';
    if (next == _uid) return;
    _uid = next;
    unawaited(_subscription?.cancel());
    _subscription = null;
    _document = null;
    _denialRefreshUsed = false;
    final hadNotice = _notice != null;
    _notice = null;
    if (next.isNotEmpty) _listen(next);
    if (hadNotice) _notify();
  }

  void _listen(String uid) {
    final Stream<Map<String, dynamic>?> snapshots;
    try {
      snapshots = _watch(uid);
    } catch (_) {
      return;
    }
    _subscription = snapshots.listen(
      (data) {
        if (uid != _uid) return;
        _document = data;
        // The STORED status only: no time is compared on this device.
        _apply(AccountSanctionNotice.fromUserDocument(data));
      },
      // A listener error says nothing about the account (offline, or the
      // session ended and the auth change is on its way): what was last
      // seen stays.
      onError: (Object _) {},
    );
  }

  void _apply(AccountSanctionNotice? next) {
    final previous = _notice;
    _notice = next;
    // A restriction that ended re-arms the one refresh the next one may use.
    if (previous != null && next == null) _denialRefreshUsed = false;
    final changed =
        (previous == null) != (next == null) ||
        previous?.kind != next?.kind ||
        previous?.categoryCode != next?.categoryCode ||
        previous?.endsAt != next?.endsAt;
    if (changed) _notify();
  }

  /// Once per restriction: a gated callable answered `permission-denied`
  /// with an `account_*` detail. The error carries no reason and no end
  /// time, so the server is asked once; the answer (or, when the server
  /// could not answer, the document already held) decides.
  Future<void> handleDeniedCall(Object? error) async {
    if (!isAccountStateDenial(error)) return;
    if (_uid.isEmpty || _notice != null || _denialRefreshUsed) return;
    _denialRefreshUsed = true;
    final uid = _uid;
    final outcome = await _refreshGateway.refresh();
    if (_disposed || uid != _uid) return;
    final refreshed = outcome.state;
    if (refreshed != null) {
      // Known: the server's decision. A sanction in force -> show it; a
      // restriction that is not a sanction (deletion in progress, no
      // account) has no notice and is not shown by this monitor.
      _apply(refreshed.restriction.inForce ? refreshed.sanction : null);
      return;
    }
    // Unknown (unreachable): the stored status of the document decides.
    // Never "active" by assumption, and never by this device's clock.
    _apply(AccountSanctionNotice.fromUserDocument(_document));
  }

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    if (identical(_current, this)) _current = null;
    unawaited(_subscription?.cancel());
    _subscription = null;
    super.dispose();
  }
}
