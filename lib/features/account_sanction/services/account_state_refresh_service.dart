import 'package:cloud_functions/cloud_functions.dart';

import '../../../services/firebase_runtime.dart';
import '../models/account_sanction.dart';

/// What one `refreshMyAccountState` call told the client.
enum AccountStateRefreshKind {
  /// The server answered; [AccountStateRefreshOutcome.state] is set.
  known,

  /// Nothing is known: the callable is missing (`not-found`, not deployed
  /// yet), the server could not be reached, or the answer was not the
  /// expected shape. The caller falls back to the `users/{uid}` document
  /// fields. NEVER read as "active".
  unknown,

  /// `unauthenticated`: the session is gone (tokens revoked or the Auth user
  /// disabled). The caller keeps the last notice and shows the sessionless
  /// screen.
  sessionEnded,
}

class AccountStateRefreshOutcome {
  const AccountStateRefreshOutcome.known(AccountStateRefresh this.state)
    : kind = AccountStateRefreshKind.known;

  const AccountStateRefreshOutcome.unknown()
    : kind = AccountStateRefreshKind.unknown,
      state = null;

  const AccountStateRefreshOutcome.sessionEnded()
    : kind = AccountStateRefreshKind.sessionEnded,
      state = null;

  final AccountStateRefreshKind kind;

  /// Non-null exactly when [kind] is [AccountStateRefreshKind.known].
  final AccountStateRefresh? state;

  bool get isKnown => kind == AccountStateRefreshKind.known;
}

/// Asks the server for the caller's own account state (normalised first: an
/// ended timed suspension is lifted on the server clock).
///
/// One call per trigger, never a poll (the callable runs with few
/// instances): when the sanction screen opens, on app resume, when the shown
/// end time is reached, after a submitted appeal, and once after a gated
/// call was refused for the account state.
abstract class AccountStateRefreshGateway {
  /// Never throws.
  Future<AccountStateRefreshOutcome> refresh();
}

class FirebaseAccountStateRefreshGateway implements AccountStateRefreshGateway {
  FirebaseAccountStateRefreshGateway({
    FirebaseFunctions? functions,
    Future<Object?> Function()? call,
  }) : _call =
           call ??
           (() async {
             final resolved =
                 functions ??
                 FirebaseFunctions.instanceFor(region: firebaseFunctionsRegion);
             // The request is empty: the server acts on the caller's own
             // session only.
             final result = await resolved
                 .httpsCallable(callableName)
                 .call<Object?>(const <String, dynamic>{});
             return result.data;
           });

  static const String callableName = 'refreshMyAccountState';

  final Future<Object?> Function() _call;

  @override
  Future<AccountStateRefreshOutcome> refresh() async {
    final Object? data;
    try {
      data = await _call();
    } on FirebaseFunctionsException catch (error) {
      return accountStateRefreshOutcomeForCode(error.code);
    } catch (_) {
      // Nothing about the failure is kept or logged.
      return const AccountStateRefreshOutcome.unknown();
    }
    final state = AccountStateRefresh.fromCallable(data);
    return state == null
        ? const AccountStateRefreshOutcome.unknown()
        : AccountStateRefreshOutcome.known(state);
  }
}

/// Callable error code → outcome. `not-found` is the callable not being
/// deployed yet; like every other failure it is "unknown", never "active".
AccountStateRefreshOutcome accountStateRefreshOutcomeForCode(String code) {
  if (code == 'unauthenticated') {
    return const AccountStateRefreshOutcome.sessionEnded();
  }
  return const AccountStateRefreshOutcome.unknown();
}
