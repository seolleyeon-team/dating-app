import '../models/account_sanction.dart';

/// What the process remembers of refused sign-ins. MEMORY ONLY: nothing here
/// is ever written to disk, logged, sent anywhere or put in a route name.
/// It is gone when the process ends.
///
/// Two jobs:
///  - the single-use appeal ticket of a refusal stays usable while it has
///    not expired, also when a later sign-in is refused without details (the
///    server issues at most three unexpired tickets; the fourth refusal
///    inside 30 minutes carries none);
///  - one refusal is shown once, although the same completion error reaches
///    both the verification screen and the app-wide link handler.
class SignInRefusalMemory {
  SignInRefusalMemory._();

  static SanctionSignInRefusal? _held;
  static bool _heldTicketUsed = false;
  static Object? _presentedError;

  /// Keeps [refusal] when it carries a ticket; a refusal without one never
  /// replaces a ticket that is still held.
  static void remember(SanctionSignInRefusal refusal) {
    if (refusal.appealTicket == null) return;
    _held = refusal;
    _heldTicketUsed = false;
  }

  /// The last refusal whose ticket is neither used nor over (its age on the
  /// monotonic clock), or null.
  static SanctionSignInRefusal? held() {
    final held = _held;
    final ticket = held?.appealTicket;
    if (held == null || ticket == null) return null;
    if (_heldTicketUsed || ticket.isExpired) {
      _held = null;
      _heldTicketUsed = false;
      return null;
    }
    return held;
  }

  /// The ticket was sent with an appeal: it is single use.
  static void markTicketUsed(SafetyAppealTicket ticket) {
    if (identical(_held?.appealTicket, ticket) ||
        _held?.appealTicket?.value == ticket.value) {
      _heldTicketUsed = true;
    }
  }

  /// True the first time for this very error object, false afterwards.
  /// The caller that gets `true` shows the refusal.
  static bool claimPresentation(Object error) {
    if (identical(_presentedError, error)) return false;
    _presentedError = error;
    return true;
  }

  /// A sign-in succeeded, or the tests start over.
  static void clear() {
    _held = null;
    _heldTicketUsed = false;
    _presentedError = null;
  }
}
