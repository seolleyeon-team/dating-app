import 'package:cloud_firestore/cloud_firestore.dart' show Timestamp;
import 'package:cloud_functions/cloud_functions.dart'
    show FirebaseFunctionsException;
import 'package:flutter/foundation.dart' show visibleForTesting;

final Stopwatch _processStopwatch = Stopwatch()..start();

Duration _processElapsed() => _processStopwatch.elapsed;

/// OWNER-Q-08 / T02: the ONLY time source of this feature. Monotonic time
/// since the process started — it is not the wall clock and does not move
/// when the user changes the device date, time or time zone.
///
/// It measures how long ago a server answer arrived (to draw the remaining
/// time the SERVER reported and to know when to ask again) and how old a
/// ticket is. It never decides that a restriction is over: only an answer of
/// `refreshMyAccountState` with `restriction.inForce == false` does.
///
/// Tests replace it to move time without a real wait; production code only
/// reads it.
Duration Function() sanctionMonotonicNow = _processElapsed;

/// Restores the production time source (tests).
@visibleForTesting
void resetSanctionMonotonicNow() {
  sanctionMonotonicNow = _processElapsed;
}

/// FND-HIDE-4: what the client may know about a moderation sanction.
///
/// Two sources, one model:
///  - the owner-readable `users/{uid}` document of a signed-in account
///    ([AccountSanctionNotice.fromUserDocument]), and
///  - the `details` of a refused sign-in ([SanctionSignInRefusal]).
///
/// Only the kind, the fixed category code and the start / end are read. No
/// other moderation field (reason text, sanction id, operator) is parsed,
/// kept or shown.
enum AccountSanctionKind {
  permanentBan,

  /// A suspension with a known end time.
  timedSuspension,

  /// A suspension without an end time.
  indefiniteSuspension,

  /// Restricted while a report is being reviewed.
  investigationRestriction,

  /// A new registration is refused (sign-in refusal only).
  registrationRefused,
}

/// `moderationCategoryCode` → fixed copy. The copy is neutral on purpose: it
/// names a policy area, never an accusation and never who reported.
const Map<String, String> accountSanctionCategoryCopy = <String, String>{
  'policy_violation': '서비스 이용 정책 위반',
  'harassment': '다른 이용자를 괴롭히거나 불쾌감을 주는 행위',
  'inappropriate_content': '부적절한 콘텐츠 게시',
  'spam_or_fraud': '스팸 또는 사기성 활동',
  'impersonation': '사칭 또는 허위 정보',
  'safety_risk': '다른 이용자의 안전을 위협하는 행위',
  'false_reporting': '허위 신고',
  'under_investigation': '신고 내용 확인 중',
};

const String _fallbackCategoryCode = 'policy_violation';

/// The fixed copy of a category code. An unknown or missing code reads as
/// the general policy copy.
String accountSanctionCategoryText(Object? code) {
  final normalized = code is String ? code.trim().toLowerCase() : '';
  return accountSanctionCategoryCopy[normalized] ??
      accountSanctionCategoryCopy[_fallbackCategoryCode]!;
}

String _normalized(Object? value) {
  return value is String ? value.trim().toLowerCase() : '';
}

DateTime? _dateTimeOf(Object? value) {
  if (value is Timestamp) return value.toDate();
  if (value is DateTime) return value;
  return null;
}

// The widest range DateTime accepts.
const int _maxEpochMs = 8640000000000000;

DateTime? _dateTimeFromEpochMs(Object? value) {
  if (value is! num || !value.isFinite) return null;
  final ms = value.toInt();
  if (ms <= 0 || ms > _maxEpochMs) return null;
  return DateTime.fromMillisecondsSinceEpoch(ms);
}

class AccountSanctionNotice {
  const AccountSanctionNotice({
    required this.kind,
    required this.categoryCode,
    this.startedAt,
    this.endsAt,
  });

  final AccountSanctionKind kind;

  /// The raw category code; display it through [categoryText] only.
  final String categoryCode;
  final DateTime? startedAt;

  /// Present only for a time-bound suspension / restriction.
  final DateTime? endsAt;

  /// Appeal text bounds of `submitSafetyAppeal` /
  /// `submitSafetyAppealWithTicket` (functions/src/safety/appeals.ts).
  static const int appealMinLength = 10;
  static const int appealMaxLength = 1000;

  String get categoryText => accountSanctionCategoryText(categoryCode);

  String get headline => switch (kind) {
    AccountSanctionKind.permanentBan => '계정 이용이 영구적으로 제한되었어요',
    AccountSanctionKind.timedSuspension => '계정 이용이 일시 정지되었어요',
    AccountSanctionKind.indefiniteSuspension => '계정 이용이 정지되었어요',
    AccountSanctionKind.investigationRestriction => '확인이 끝날 때까지 이용이 제한돼요',
    AccountSanctionKind.registrationRefused => '지금은 가입할 수 없어요',
  };

  String get description => switch (kind) {
    AccountSanctionKind.permanentBan =>
      '운영 정책에 따라 이 계정으로는 설레연을 더 이상 이용할 수 없어요.',
    AccountSanctionKind.timedSuspension =>
      '아래 종료 일시까지 설레연을 이용할 수 없어요. 기간이 지나면 다시 이용할 수 있어요.',
    AccountSanctionKind.indefiniteSuspension =>
      '운영 정책에 따라 설레연 이용이 정지되었어요. 종료 일시는 정해져 있지 않아요.',
    AccountSanctionKind.investigationRestriction =>
      '접수된 내용을 확인하는 동안 설레연 이용이 제한돼요.',
    AccountSanctionKind.registrationRefused =>
      '운영 정책에 따라 이 학교 이메일로는 지금 설레연에 가입할 수 없어요.',
  };

  /// The sanction `refreshMyAccountState` reports for the caller, or null
  /// when the response says the account is not restricted.
  ///
  /// The same classification as [fromUserDocument], on the server's answer:
  /// `state` decides, `actionType` only names the kind.
  static AccountSanctionNotice? fromRefreshedState({
    required AccountServerState state,
    required String actionType,
    required String categoryCode,
    required DateTime? endsAt,
    DateTime? startedAt,
  }) {
    if (state != AccountServerState.suspended &&
        state != AccountServerState.banned) {
      return null;
    }
    final AccountSanctionKind kind;
    if (state == AccountServerState.banned) {
      kind = AccountSanctionKind.permanentBan;
    } else if (actionType == 'investigation_restriction') {
      kind = AccountSanctionKind.investigationRestriction;
    } else if (actionType == 'temporary_suspension' && endsAt != null) {
      kind = AccountSanctionKind.timedSuspension;
    } else {
      kind = AccountSanctionKind.indefiniteSuspension;
    }
    final hasEnd =
        kind == AccountSanctionKind.timedSuspension ||
        kind == AccountSanctionKind.investigationRestriction;
    return AccountSanctionNotice(
      kind: kind,
      categoryCode: categoryCode,
      startedAt: startedAt,
      endsAt: hasEnd ? endsAt : null,
    );
  }

  /// The sanction the caller's own `users/{uid}` document carries, or null
  /// when the STORED status is neither suspended nor banned.
  ///
  /// OWNER-Q-08 / T02: no time is compared here. A timed suspension whose
  /// `suspensionEndsAt` looks passed on this device is still a sanction: the
  /// server restores the stored status when the suspension really ended
  /// (`refreshMyAccountState`, or its schedule), and only then does this
  /// read as "no sanction". The end time is carried for display only.
  static AccountSanctionNotice? fromUserDocument(Map<String, dynamic>? data) {
    if (data == null) return null;
    final status = _normalized(data['status']);
    if (status != 'suspended' && status != 'banned') return null;

    final actionType = _normalized(data['moderationActionType']);
    final endsAt = _dateTimeOf(data['suspensionEndsAt']);

    final AccountSanctionKind kind;
    if (status == 'banned') {
      kind = AccountSanctionKind.permanentBan;
    } else if (actionType == 'investigation_restriction') {
      kind = AccountSanctionKind.investigationRestriction;
    } else if (actionType == 'temporary_suspension' && endsAt != null) {
      kind = AccountSanctionKind.timedSuspension;
    } else {
      kind = AccountSanctionKind.indefiniteSuspension;
    }

    final hasEnd =
        kind == AccountSanctionKind.timedSuspension ||
        kind == AccountSanctionKind.investigationRestriction;
    return AccountSanctionNotice(
      kind: kind,
      categoryCode: _normalized(data['moderationCategoryCode']),
      startedAt: _dateTimeOf(data['moderationActionedAt']),
      endsAt: hasEnd ? endsAt : null,
    );
  }
}

/// How long a ticket of a refused sign-in lives on the server
/// (functions/src/safety/appeals.ts `SAFETY_APPEAL_TICKET_TTL_MS`).
const Duration sanctionTicketLifetime = Duration(minutes: 30);

/// The single-use, short-lived appeal ticket of a refused sign-in.
///
/// MEMORY ONLY: never persisted, logged, sent to analytics / crash reports or
/// placed in a route name or URL. [toString] is redacted for that reason.
///
/// Its age is measured on the monotonic clock from the moment it was
/// received; the wall clock is never read. The age only stops the client
/// from offering a ticket the server will refuse anyway — the server alone
/// decides whether a ticket is valid.
class SafetyAppealTicket {
  SafetyAppealTicket({required this.value})
    : _receivedAt = sanctionMonotonicNow();

  final String value;
  final Duration _receivedAt;

  bool get isExpired =>
      sanctionMonotonicNow() - _receivedAt >= sanctionTicketLifetime;

  @override
  String toString() => 'SafetyAppealTicket(redacted)';
}

/// What one rights ticket may be used for (`rightsTicketAction.action`).
enum RightsTicketPurpose {
  appealResult('appeal_result'),
  privacyInquiry('privacy_inquiry'),
  consentRead('consent_read'),
  consentChange('consent_change'),
  accountWithdrawal('account_withdrawal');

  const RightsTicketPurpose(this.wireKey);

  /// The key of the ticket in `rights.tickets`.
  final String wireKey;
}

/// The purpose-bound, single-use tickets a sanctioned account without a
/// session gets after re-confirming its mailbox (RIGHTS-C5).
///
/// MEMORY ONLY, like [SafetyAppealTicket]: never persisted, logged, sent to
/// analytics / crash reports or placed in a route name or URL. A ticket is
/// dropped from this set the moment it was spent or refused.
class RightsTickets {
  RightsTickets._(this._values) : _receivedAt = sanctionMonotonicNow();

  final Map<RightsTicketPurpose, String> _values;
  final Duration _receivedAt;

  static RightsTickets? fromDetails(Object? rights) {
    if (rights is! Map) return null;
    final tickets = rights['tickets'];
    // Issued with an expiry (a server time, never compared with the device).
    if (tickets is! Map ||
        _dateTimeFromEpochMs(rights['expiresAtMs']) == null) {
      return null;
    }
    final values = <RightsTicketPurpose, String>{};
    for (final purpose in RightsTicketPurpose.values) {
      final raw = tickets[purpose.wireKey];
      final value = raw is String ? raw.trim() : '';
      if (SanctionSignInRefusal._ticketPattern.hasMatch(value)) {
        values[purpose] = value;
      }
    }
    return values.isEmpty ? null : RightsTickets._(values);
  }

  bool get isExpired =>
      sanctionMonotonicNow() - _receivedAt >= sanctionTicketLifetime;

  /// At least one ticket is in hand and not known to be over.
  bool get hasAny => !isExpired && _values.isNotEmpty;

  /// Requests that were sent with a ticket of this set and whose answer is
  /// not known (memory only, like the tickets): the SAME request is sent
  /// with the same id again, whichever screen asks. Only the rights gateway
  /// reads and writes them.
  String? unansweredInquiryId;
  String? unansweredInquiryContent;
  String? unansweredWithdrawalId;

  /// A ticket for [purpose] is in hand and not known to be over.
  bool has(RightsTicketPurpose purpose) =>
      !isExpired && _values.containsKey(purpose);

  /// The ticket to send for [purpose], or null. Only the rights gateway
  /// reads it.
  String? valueFor(RightsTicketPurpose purpose) =>
      isExpired ? null : _values[purpose];

  /// The ticket was spent, or the server refused it: it is not sent again.
  void discard(RightsTicketPurpose purpose) => _values.remove(purpose);

  /// After an account withdrawal nothing is left to use.
  void discardAll() {
    _values.clear();
    unansweredInquiryId = null;
    unansweredInquiryContent = null;
    unansweredWithdrawalId = null;
  }

  @override
  String toString() => 'RightsTickets(redacted)';
}

/// A sign-in / registration the server refused because of a sanction.
///
/// Parsed from the `details` of the `failed-precondition` error of the
/// sign-in completion callables:
/// `{ detail: "rejoin_restricted", sanction: { kind, categoryCode, endsAtMs },
///    appeal: { ticket, expiresAtMs }, rights: { expiresAtMs, tickets } }`,
/// or from the answer of `claimRightsTickets` (the same three maps without
/// `detail`) when the Auth user itself is disabled.
class SanctionSignInRefusal {
  const SanctionSignInRefusal({
    required this.notice,
    this.appealTicket,
    this.rightsTickets,
  });

  final AccountSanctionNotice notice;

  /// Null when the server sent no (usable) ticket: no appeal form is shown.
  final SafetyAppealTicket? appealTicket;

  /// Null when the server sent none: only the appeal (if any) and the hosted
  /// support pages are offered.
  final RightsTickets? rightsTickets;

  static const String refusalDetail = 'rejoin_restricted';

  static final RegExp _ticketPattern = RegExp(r'^[A-Za-z0-9_\-]{16,256}$');

  /// Null unless [error] is the sanction refusal of a sign-in completion
  /// (or the claimed notice of a disabled account).
  static SanctionSignInRefusal? fromError(Object? error) {
    if (error is DisabledAccountSignInRefusal) return error.refusal;
    if (error is! FirebaseFunctionsException) return null;
    if (error.code != 'failed-precondition') return null;
    return fromDetails(error.details);
  }

  /// True for a refused sign-in that carries NO sanction details: plain
  /// `{ detail: "rejoin_restricted" }` (an account whose deletion is in
  /// progress, the cap of three unexpired appeal tickets, a transient
  /// failure). The user gets the generic refusal and "try again later"; a
  /// ticket already held in memory stays usable until it expires.
  static bool isRefusalWithoutDetails(Object? error) {
    // A disabled account whose notice could not be claimed: the generic
    // refusal; a new link is needed.
    if (error is DisabledAccountSignInRefusal) return error.refusal == null;
    if (error is! FirebaseFunctionsException) return false;
    if (error.code != 'failed-precondition') return false;
    final details = error.details;
    if (details is! Map || details['detail'] != refusalDetail) return false;
    return fromDetails(details) == null;
  }

  /// Null when [details] is not a sanction refusal: another `detail`, no
  /// `sanction` map (an older server, or a refusal that is not a sanction
  /// such as an account whose deletion is in progress) or an unknown kind.
  /// The caller then keeps its generic handling.
  static SanctionSignInRefusal? fromDetails(Object? details) {
    if (details is! Map) return null;
    if (details['detail'] != refusalDetail) return null;
    return _fromMaps(details);
  }

  /// The answer of `claimRightsTickets`: `{ sanction, appeal, rights }`.
  /// Null when it names no sanction this client knows.
  static SanctionSignInRefusal? fromClaim(Object? answer) {
    if (answer is! Map) return null;
    return _fromMaps(answer);
  }

  static SanctionSignInRefusal? _fromMaps(Map<Object?, Object?> details) {
    final sanction = details['sanction'];
    if (sanction is! Map) return null;
    final endsAt = _dateTimeFromEpochMs(sanction['endsAtMs']);

    final AccountSanctionKind kind;
    switch (_normalized(sanction['kind'])) {
      case 'permanent_ban':
        kind = AccountSanctionKind.permanentBan;
      case 'suspension':
        kind = endsAt != null
            ? AccountSanctionKind.timedSuspension
            : AccountSanctionKind.indefiniteSuspension;
      case 'investigation_restriction':
        kind = AccountSanctionKind.investigationRestriction;
      case 'registration_refused':
        kind = AccountSanctionKind.registrationRefused;
      default:
        return null;
    }

    // A permanent ban and an open-ended suspension never carry an end.
    final hasEnd =
        kind == AccountSanctionKind.timedSuspension ||
        kind == AccountSanctionKind.investigationRestriction ||
        kind == AccountSanctionKind.registrationRefused;
    return SanctionSignInRefusal(
      notice: AccountSanctionNotice(
        kind: kind,
        categoryCode: _normalized(sanction['categoryCode']),
        endsAt: hasEnd ? endsAt : null,
      ),
      appealTicket: _ticketOf(details['appeal']),
      rightsTickets: RightsTickets.fromDetails(details['rights']),
    );
  }

  static SafetyAppealTicket? _ticketOf(Object? appeal) {
    if (appeal is! Map) return null;
    final rawTicket = appeal['ticket'];
    final ticket = rawTicket is String ? rawTicket.trim() : '';
    // An opaque server value: bounded, no whitespace, issued with an expiry.
    // Anything else is not a ticket this client sends back. `expiresAtMs` is
    // a server time: its presence is checked, but it is never compared with
    // this device's clock (the ticket's age is measured from its receipt).
    if (!_ticketPattern.hasMatch(ticket) ||
        _dateTimeFromEpochMs(appeal['expiresAtMs']) == null) {
      return null;
    }
    return SafetyAppealTicket(value: ticket);
  }

  @override
  String toString() => 'SanctionSignInRefusal(${notice.kind.name})';
}

/// RIGHTS-C5, case 2: `signInWithEmailLink` itself failed with
/// `user-disabled` (the Auth user of a banned / indefinitely suspended
/// account is disabled), so the sign-in completion was never reached. The
/// notice and the tickets were claimed with the server token of the same
/// mail link instead ([refusal]); null when the claim was not available.
///
/// Thrown in place of the Firebase error so that both observers of a mail
/// link show it exactly like a refused completion. Memory only; redacted.
class DisabledAccountSignInRefusal implements Exception {
  const DisabledAccountSignInRefusal(this.refusal);

  final SanctionSignInRefusal? refusal;

  @override
  String toString() => 'DisabledAccountSignInRefusal(redacted)';
}

/// The account state `refreshMyAccountState` reports (`state`).
enum AccountServerState { active, suspended, banned, withdrawn, inactive }

AccountServerState? _serverStateOf(Object? value) {
  switch (_normalized(value)) {
    case 'active':
      return AccountServerState.active;
    case 'suspended':
      return AccountServerState.suspended;
    case 'banned':
      return AccountServerState.banned;
    case 'withdrawn':
      return AccountServerState.withdrawn;
    case 'inactive':
      return AccountServerState.inactive;
    default:
      return null;
  }
}

/// `appeal.status` of `refreshMyAccountState`.
enum SafetyAppealOutcome { open, accepted, rejected }

/// The caller's own newest stored appeal: its state and times only. The
/// appeal text, the sanction it named and who decided it are never part of
/// the response.
class SafetyAppealStatus {
  const SafetyAppealStatus({
    required this.outcome,
    required this.submittedToday,
    this.submittedAt,
    this.decidedAt,
  });

  final SafetyAppealOutcome outcome;

  /// Today's (KST) appeal is already stored: another one sent today is
  /// answered the same but not stored.
  final bool submittedToday;
  final DateTime? submittedAt;
  final DateTime? decidedAt;

  static SafetyAppealStatus? fromCallable(Object? raw) {
    if (raw is! Map) return null;
    final SafetyAppealOutcome outcome;
    switch (_normalized(raw['status'])) {
      case 'open':
        outcome = SafetyAppealOutcome.open;
      case 'accepted':
        outcome = SafetyAppealOutcome.accepted;
      case 'rejected':
        outcome = SafetyAppealOutcome.rejected;
      default:
        return null;
    }
    return SafetyAppealStatus(
      outcome: outcome,
      submittedToday: raw['submittedToday'] == true,
      submittedAt: _dateTimeFromEpochMs(raw['submittedAtMs']),
      decidedAt: _dateTimeFromEpochMs(raw['decidedAtMs']),
    );
  }
}

/// `restriction.kind` of `refreshMyAccountState`.
enum AccountRestrictionKind {
  none,
  timedSuspension,
  indefiniteSuspension,
  permanentBan,
  deletionPending,
  inactive,

  /// An ended suspension the server has not restored yet: ask again.
  pendingRestore,
  noAccount,

  /// A kind this build does not know. Still decided by `inForce`.
  other,
}

AccountRestrictionKind _restrictionKindOf(Object? value) {
  switch (_normalized(value)) {
    case 'none':
      return AccountRestrictionKind.none;
    case 'timed_suspension':
      return AccountRestrictionKind.timedSuspension;
    case 'indefinite_suspension':
      return AccountRestrictionKind.indefiniteSuspension;
    case 'permanent_ban':
      return AccountRestrictionKind.permanentBan;
    case 'deletion_pending':
      return AccountRestrictionKind.deletionPending;
    case 'inactive':
      return AccountRestrictionKind.inactive;
    case 'pending_restore':
      return AccountRestrictionKind.pendingRestore;
    case 'no_account':
      return AccountRestrictionKind.noAccount;
    default:
      return AccountRestrictionKind.other;
  }
}

/// RIGHTS-C1: the server's access decision at `serverNow`
/// (`refreshMyAccountState().restriction`). [inForce] IS the decision; this
/// client never compares [endsAt] with its own clock.
class AccountRestriction {
  const AccountRestriction({
    required this.inForce,
    required this.kind,
    this.endsAt,
    this.remaining,
  });

  final bool inForce;
  final AccountRestrictionKind kind;

  /// The server timestamp at which a timed restriction ends. Display only.
  final DateTime? endsAt;

  /// `endsAtMs - serverNow`, computed by the server. The client waits this
  /// long on a monotonic timer and then ASKS AGAIN; it never unlocks itself.
  final Duration? remaining;

  /// Null unless [raw] carries a boolean `inForce`: an answer without the
  /// decision is not an answer (never read as "not restricted").
  static AccountRestriction? fromCallable(Object? raw) {
    if (raw is! Map) return null;
    final inForce = raw['inForce'];
    if (inForce is! bool) return null;
    final remainingMs = raw['remainingMs'];
    return AccountRestriction(
      inForce: inForce,
      kind: _restrictionKindOf(raw['kind']),
      endsAt: _dateTimeFromEpochMs(raw['endsAtMs']),
      remaining: remainingMs is num && remainingMs.isFinite && remainingMs >= 0
          ? Duration(milliseconds: remainingMs.toInt())
          : null,
    );
  }
}

/// The parsed response of `refreshMyAccountState`:
/// `{ serverNow, state, normalised, storedStatusActive, sanction, appeal,
///    restriction }`.
class AccountStateRefresh {
  const AccountStateRefresh({
    required this.serverNow,
    required this.state,
    required this.normalised,
    required this.storedStatusActive,
    required this.restriction,
    this.sanction,
    this.appeal,
  });

  /// The server clock at the time of the answer. Informational only: it is
  /// never compared with the device clock.
  final DateTime serverNow;
  final AccountServerState state;

  /// This very call lifted an ended timed suspension on the stored document.
  final bool normalised;

  /// What the security rules read for direct writes.
  final bool storedStatusActive;

  /// The server's access decision. The authority on "may this account use
  /// the app now".
  final AccountRestriction restriction;

  /// Null unless [state] is suspended / banned.
  final AccountSanctionNotice? sanction;
  final SafetyAppealStatus? appeal;

  /// The server's decision, not a reading of [state] or of a time.
  bool get isRestricted => restriction.inForce;

  /// Null when [raw] is not that response (a missing `serverNow`, an unknown
  /// `state` or no `restriction` decision): the caller then knows nothing
  /// and must not read it as "active".
  static AccountStateRefresh? fromCallable(Object? raw) {
    if (raw is! Map) return null;
    final serverNow = _dateTimeFromEpochMs(raw['serverNow']);
    final state = _serverStateOf(raw['state']);
    final restriction = AccountRestriction.fromCallable(raw['restriction']);
    if (serverNow == null || state == null || restriction == null) return null;

    final rawSanction = raw['sanction'];
    final sanction = rawSanction is Map
        ? AccountSanctionNotice.fromRefreshedState(
            state: state,
            actionType: _normalized(rawSanction['actionType']),
            categoryCode: _normalized(rawSanction['categoryCode']),
            endsAt: _dateTimeFromEpochMs(rawSanction['endsAtMs']),
          )
        : AccountSanctionNotice.fromRefreshedState(
            state: state,
            actionType: '',
            categoryCode: '',
            endsAt: null,
          );
    return AccountStateRefresh(
      serverNow: serverNow,
      state: state,
      normalised: raw['normalised'] == true,
      storedStatusActive: raw['storedStatusActive'] == true,
      restriction: restriction,
      sanction: sanction,
      appeal: SafetyAppealStatus.fromCallable(raw['appeal']),
    );
  }
}

/// True for the error every gated callable returns to a restricted account:
/// `permission-denied` with `details.detail` starting `account_`
/// (`account_suspended`, `account_banned`, `account_withdrawn`,
/// `account_inactive`). It carries no reason and no end time.
bool isAccountStateDenial(Object? error) {
  if (error is! FirebaseFunctionsException) return false;
  if (error.code != 'permission-denied') return false;
  final details = error.details;
  if (details is! Map) return false;
  final detail = details['detail'];
  return detail is String && detail.startsWith('account_');
}

/// The time left of a sanction, for display: `3일 4시간`, `5시간 12분`, `12분`,
/// `1분 미만`. Rounded down; never negative.
String formatSanctionRemaining(Duration remaining) {
  if (remaining <= Duration.zero) return '곧 종료돼요';
  final days = remaining.inDays;
  final hours = remaining.inHours % 24;
  final minutes = remaining.inMinutes % 60;
  if (days > 0) return hours > 0 ? '$days일 $hours시간' : '$days일';
  if (hours > 0) return minutes > 0 ? '$hours시간 $minutes분' : '$hours시간';
  if (minutes > 0) return '$minutes분';
  return '1분 미만';
}

/// Route arguments of `RouteNames.accountSanction` for a refused sign-in /
/// registration. They carry the refusal (and its appeal ticket) in memory
/// only. Without arguments the screen shows the signed-in account's sanction.
class AccountSanctionRouteArgs {
  /// The server said why: the sanction notice and, when one could be
  /// issued, the appeal ticket.
  const AccountSanctionRouteArgs.refusedSignIn(
    SanctionSignInRefusal this.refusal,
  ) : withoutDetails = false;

  /// The server refused without details (see
  /// [SanctionSignInRefusal.isRefusalWithoutDetails]). [refusal] is an
  /// earlier refusal whose ticket is still held in memory, if any.
  const AccountSanctionRouteArgs.refusedWithoutDetails({this.refusal})
    : withoutDetails = true;

  final SanctionSignInRefusal? refusal;
  final bool withoutDetails;

  // Never the ticket.
  @override
  String toString() => 'AccountSanctionRouteArgs(redacted)';
}

final RegExp _appealControlCharacters = RegExp(
  r'[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]',
);

/// The appeal text as the server will read it
/// (functions/src/safety/appeals.ts `normalizeAppealText`): control
/// characters removed, runs of spaces / tabs collapsed, trimmed. Null when
/// the result is outside the 10..1000 bounds.
String? normalizeSafetyAppealText(String raw) {
  final text = raw
      .replaceAll(_appealControlCharacters, '')
      .replaceAll(RegExp(r'[ \t]+'), ' ')
      .trim();
  if (text.length < AccountSanctionNotice.appealMinLength ||
      text.length > AccountSanctionNotice.appealMaxLength) {
    return null;
  }
  return text;
}

String _twoDigits(int value) => value.toString().padLeft(2, '0');

/// `2026년 12월 4일` in the device's local time.
String formatSanctionDate(DateTime value) {
  final local = value.toLocal();
  return '${local.year}년 ${local.month}월 ${local.day}일';
}

/// `2026년 12월 4일 18:30` in the device's local time.
String formatSanctionDateTime(DateTime value) {
  final local = value.toLocal();
  return '${formatSanctionDate(local)} '
      '${_twoDigits(local.hour)}:${_twoDigits(local.minute)}';
}
