import '../models/account_sanction.dart';

/// What the process remembers of refused sign-ins. MEMORY ONLY: nothing here
/// is ever written to disk, logged, sent anywhere or put in a route name.
/// It is gone when the process ends.
///
/// Two jobs:
///  - the single-use appeal ticket of a refusal stays usable while it has
///    not expired, also when a later sign-in is refused without details (the
///    server issues at most three unexpired tickets; the fourth refusal
///    inside 30 minutes carries none). The same holds for the rights tickets
///    of that refusal (RIGHTS-C5): a second tap of the same mail link is
///    refused without details because the link is spent, and the tickets
///    of the first tap are still the only way to an inquiry, a consent
///    withdrawal or an account withdrawal;
///  - one refusal is shown once, although the same completion error reaches
///    both the verification screen and the app-wide link handler.
class SignInRefusalMemory {
  SignInRefusalMemory._();

  static SanctionSignInRefusal? _held;
  static bool _heldTicketUsed = false;
  static Object? _presentedError;

  /// Keeps [refusal] when it carries an appeal ticket or rights tickets; a
  /// refusal with neither never replaces what is still held. A refusal that
  /// carries rights tickets but no appeal ticket keeps an appeal ticket
  /// that is still held and usable.
  static void remember(SanctionSignInRefusal refusal) {
    final hasRights = refusal.rightsTickets?.hasAny ?? false;
    if (refusal.appealTicket == null && !hasRights) return;
    final heldAppeal = _usableHeldAppealTicket();
    if (refusal.appealTicket == null && heldAppeal != null) {
      _held = SanctionSignInRefusal(
        notice: refusal.notice,
        appealTicket: heldAppeal,
        rightsTickets: refusal.rightsTickets,
      );
      return;
    }
    _held = refusal;
    _heldTicketUsed = false;
  }

  static SafetyAppealTicket? _usableHeldAppealTicket() {
    final ticket = _held?.appealTicket;
    if (ticket == null || _heldTicketUsed || ticket.isExpired) return null;
    return ticket;
  }

  /// The last refusal that still has something usable — an appeal ticket
  /// that is neither used nor over (its age on the monotonic clock), or a
  /// rights ticket that is in hand — or null. A used / expired appeal
  /// ticket is not part of what is returned.
  static SanctionSignInRefusal? held() {
    final held = _held;
    if (held == null) return null;
    final appealUsable = _usableHeldAppealTicket() != null;
    final rights = held.rightsTickets;
    final rightsUsable = rights != null && rights.hasAny;
    if (!appealUsable && !rightsUsable) {
      _held = null;
      _heldTicketUsed = false;
      return null;
    }
    if (appealUsable) return held;
    return SanctionSignInRefusal(notice: held.notice, rightsTickets: rights);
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
