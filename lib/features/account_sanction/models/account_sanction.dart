import 'package:cloud_firestore/cloud_firestore.dart' show Timestamp;
import 'package:cloud_functions/cloud_functions.dart'
    show FirebaseFunctionsException;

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

/// `moderationActionType` values of a suspension that carries an end time
/// (functions/src/accountStatePolicy.ts TIMED_SUSPENSION_ACTION_TYPES).
const Set<String> _timedSuspensionActionTypes = <String>{
  'temporary_suspension',
  'investigation_restriction',
};

/// A time-bound suspension whose end has been reached. The same rule as the
/// server's `isEndedTimedSuspension`: status "suspended", a timed action type
/// and a valid `suspensionEndsAt` that is not in the future. Anything else is
/// NOT ended (fail closed).
bool isEndedTimedSuspension(Map<String, dynamic>? data, {DateTime? now}) {
  if (data == null) return false;
  if (_normalized(data['status']) != 'suspended') return false;
  if (!_timedSuspensionActionTypes.contains(
    _normalized(data['moderationActionType']),
  )) {
    return false;
  }
  final endsAt = _dateTimeOf(data['suspensionEndsAt']);
  if (endsAt == null) return false;
  return !(now ?? DateTime.now()).isBefore(endsAt);
}

/// The account data as it reads once an ended timed suspension is
/// disregarded: the three fields that suspension wrote are read as restored
/// (the server normalises the stored document later). The same map when
/// there is no ended suspension.
Map<String, dynamic> withEndedSuspensionCleared(
  Map<String, dynamic> data, {
  DateTime? now,
}) {
  if (!isEndedTimedSuspension(data, now: now)) return data;
  return <String, dynamic>{
    ...data,
    'status': 'active',
    'loginDisabled': false,
    'isActive': true,
  };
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

  /// The sanction on the caller's own `users/{uid}` document, or null when
  /// the document carries none.
  ///
  /// A time-bound suspension whose `suspensionEndsAt` has passed is NOT a
  /// sanction any more (the server reads it the same way and normalises the
  /// document later), so the user is never held on the sanction screen by a
  /// stale document.
  static AccountSanctionNotice? fromUserDocument(
    Map<String, dynamic>? data, {
    DateTime? now,
  }) {
    if (data == null) return null;
    final status = _normalized(data['status']);
    if (status != 'suspended' && status != 'banned') return null;
    if (isEndedTimedSuspension(data, now: now)) return null;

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

/// The single-use, short-lived appeal ticket of a refused sign-in.
///
/// MEMORY ONLY: never persisted, logged, sent to analytics / crash reports or
/// placed in a route name or URL. [toString] is redacted for that reason.
class SafetyAppealTicket {
  const SafetyAppealTicket({required this.value, required this.expiresAt});

  final String value;
  final DateTime expiresAt;

  bool isExpired(DateTime now) => !now.isBefore(expiresAt);

  @override
  String toString() => 'SafetyAppealTicket(redacted)';
}

/// A sign-in / registration the server refused because of a sanction.
///
/// Parsed from the `details` of the `failed-precondition` error of the
/// sign-in completion callables:
/// `{ detail: "rejoin_restricted", sanction: { kind, categoryCode, endsAtMs },
///    appeal: { ticket, expiresAtMs } }`.
class SanctionSignInRefusal {
  const SanctionSignInRefusal({required this.notice, this.appealTicket});

  final AccountSanctionNotice notice;

  /// Null when the server sent no (usable) ticket: no appeal form is shown.
  final SafetyAppealTicket? appealTicket;

  static const String refusalDetail = 'rejoin_restricted';

  static final RegExp _ticketPattern = RegExp(r'^[A-Za-z0-9_\-]{16,256}$');

  /// Null unless [error] is the sanction refusal of a sign-in completion.
  static SanctionSignInRefusal? fromError(Object? error) {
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
    );
  }

  static SafetyAppealTicket? _ticketOf(Object? appeal) {
    if (appeal is! Map) return null;
    final rawTicket = appeal['ticket'];
    final ticket = rawTicket is String ? rawTicket.trim() : '';
    final expiresAt = _dateTimeFromEpochMs(appeal['expiresAtMs']);
    // An opaque server value: bounded, no whitespace. Anything else is not a
    // ticket this client sends back.
    if (!_ticketPattern.hasMatch(ticket) || expiresAt == null) return null;
    return SafetyAppealTicket(value: ticket, expiresAt: expiresAt);
  }

  @override
  String toString() => 'SanctionSignInRefusal(${notice.kind.name})';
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

/// The parsed response of `refreshMyAccountState`:
/// `{ serverNow, state, normalised, storedStatusActive, sanction, appeal }`.
class AccountStateRefresh {
  const AccountStateRefresh({
    required this.serverNow,
    required this.state,
    required this.normalised,
    required this.storedStatusActive,
    this.sanction,
    this.appeal,
  });

  /// The server clock at the time of the answer.
  final DateTime serverNow;
  final AccountServerState state;

  /// This very call lifted an ended timed suspension on the stored document.
  final bool normalised;

  /// What the security rules read for direct writes.
  final bool storedStatusActive;

  /// Null unless [state] is suspended / banned.
  final AccountSanctionNotice? sanction;
  final SafetyAppealStatus? appeal;

  bool get isRestricted =>
      state == AccountServerState.suspended ||
      state == AccountServerState.banned;

  /// Null when [raw] is not that response (a missing `serverNow` or an
  /// unknown `state`): the caller then knows nothing and must not read it
  /// as "active".
  static AccountStateRefresh? fromCallable(Object? raw) {
    if (raw is! Map) return null;
    final serverNow = _dateTimeFromEpochMs(raw['serverNow']);
    final state = _serverStateOf(raw['state']);
    if (serverNow == null || state == null) return null;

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
