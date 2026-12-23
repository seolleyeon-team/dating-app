import '../../../constants/legal_texts.dart';

/// RIGHTS-C3: the consent state of one account as the SERVER reports it
/// (`getMyConsentState`, or `rightsTicketAction` `consent_state`).
///
/// The device copy of the pre-sign-in terms choices is not the consent
/// state: nothing here is read from, or written to, local storage.
enum ConsentItemKind { required, optional }

enum ConsentItemStatus { agreed, notAgreed, withdrawn, notRecorded }

class ConsentItem {
  const ConsentItem({
    required this.id,
    required this.kind,
    required this.status,
    required this.changeable,
    required this.canGrant,
    this.version,
    this.changedAt,
  });

  final String id;
  final ConsentItemKind kind;
  final ConsentItemStatus status;

  /// Optional items only: the server accepts a change of this item.
  final bool changeable;

  /// Optional items only: a NEW agreement can be recorded. When false the
  /// item can only be withdrawn.
  final bool canGrant;

  /// The terms version the stored record belongs to.
  final String? version;

  /// Server time of the last change. Display only.
  final DateTime? changedAt;

  bool get isAgreed => status == ConsentItemStatus.agreed;

  /// The switch of this item can be moved to [next] now.
  bool canChangeTo(bool next) {
    if (kind != ConsentItemKind.optional || !changeable) return false;
    if (next == isAgreed) return false;
    return next ? canGrant : true;
  }

  /// The title the terms screen shows for this id: the legal documents'
  /// own titles for the required items, the terms screen's label for the
  /// optional ones. An id this build does not know is shown as-is rather
  /// than hidden.
  String get title =>
      LegalTexts.findById(id)?.title ?? _optionalConsentTitles[id] ?? id;

  String? get description => _optionalConsentDescriptions[id];

  String get statusText => switch (status) {
    ConsentItemStatus.agreed => '동의함',
    ConsentItemStatus.notAgreed => '동의하지 않음',
    ConsentItemStatus.withdrawn => '철회함',
    ConsentItemStatus.notRecorded => '기록 없음',
  };

  static ConsentItem? fromCallable(Object? raw) {
    if (raw is! Map) return null;
    final id = raw['id'];
    if (id is! String || id.trim().isEmpty) return null;
    final ConsentItemKind kind;
    switch (raw['kind']) {
      case 'required':
        kind = ConsentItemKind.required;
      case 'optional':
        kind = ConsentItemKind.optional;
      default:
        return null;
    }
    final ConsentItemStatus status;
    switch (raw['state']) {
      case 'agreed':
        status = ConsentItemStatus.agreed;
      case 'not_agreed':
        status = ConsentItemStatus.notAgreed;
      case 'withdrawn':
        status = ConsentItemStatus.withdrawn;
      case 'not_recorded':
        status = ConsentItemStatus.notRecorded;
      default:
        return null;
    }
    final version = raw['version'];
    final changedAtMs = raw['changedAtMs'];
    return ConsentItem(
      id: id.trim(),
      kind: kind,
      status: status,
      changeable: kind == ConsentItemKind.optional && raw['changeable'] == true,
      canGrant: kind == ConsentItemKind.optional && raw['canGrant'] == true,
      version: version is String && version.trim().isNotEmpty
          ? version.trim()
          : null,
      changedAt: changedAtMs is num && changedAtMs.isFinite && changedAtMs > 0
          ? DateTime.fromMillisecondsSinceEpoch(changedAtMs.toInt())
          : null,
    );
  }
}

const Map<String, String> _optionalConsentTitles = <String, String>{
  'marketing': '마케팅 정보 수신 동의',
  'push': '마케팅 푸시 알림 수신',
  'email': '마케팅 이메일 수신',
};

const Map<String, String> _optionalConsentDescriptions = <String, String>{
  'marketing': '설레연의 새로운 소식과 혜택을 받아볼 수 있어요.',
  'push': '새로 동의할 수 없는 항목이에요. 동의 상태라면 철회만 할 수 있어요.',
  'email': '새로 동의할 수 없는 항목이에요. 동의 상태라면 철회만 할 수 있어요.',
};

class ConsentState {
  const ConsentState({
    required this.items,
    required this.reconsentRequired,
    this.termsVersion,
    this.currentTermsVersion,
  });

  final List<ConsentItem> items;

  /// The stored acceptance is not of a supported version: the terms flow
  /// applies before a new optional agreement can be recorded.
  final bool reconsentRequired;
  final String? termsVersion;
  final String? currentTermsVersion;

  Iterable<ConsentItem> get requiredItems =>
      items.where((item) => item.kind == ConsentItemKind.required);

  Iterable<ConsentItem> get optionalItems =>
      items.where((item) => item.kind == ConsentItemKind.optional);

  ConsentItem? item(String id) {
    for (final item in items) {
      if (item.id == id) return item;
    }
    return null;
  }

  /// Null when [raw] is not the contract shape (no `items` list): the
  /// caller shows a failure and a retry, never a guessed state.
  static ConsentState? fromCallable(Object? raw) {
    if (raw is! Map) return null;
    final rawItems = raw['items'];
    if (rawItems is! List) return null;
    final items = <ConsentItem>[];
    for (final entry in rawItems) {
      final item = ConsentItem.fromCallable(entry);
      if (item != null) items.add(item);
    }
    final termsVersion = raw['termsVersion'];
    final currentTermsVersion = raw['currentTermsVersion'];
    return ConsentState(
      items: List<ConsentItem>.unmodifiable(items),
      reconsentRequired: raw['reconsentRequired'] == true,
      termsVersion: termsVersion is String ? termsVersion : null,
      currentTermsVersion: currentTermsVersion is String
          ? currentTermsVersion
          : null,
    );
  }
}

/// The answer of `updateMyOptionalConsents` / `consent_change`.
class ConsentChangeResult {
  const ConsentChangeResult({required this.updated, required this.state});

  /// False: the server already held this value (a safe repeat).
  final bool updated;
  final ConsentState state;

  static ConsentChangeResult? fromCallable(Object? raw) {
    if (raw is! Map) return null;
    final status = raw['status'];
    if (status != 'updated' && status != 'unchanged') return null;
    final state = ConsentState.fromCallable(raw['state']);
    if (state == null) return null;
    return ConsentChangeResult(updated: status == 'updated', state: state);
  }
}

/// The fixed categories of a privacy / rights inquiry (RIGHTS-C4).
enum PrivacyInquiryCategory {
  access('privacy_access', '개인정보 열람'),
  correction('privacy_correction', '개인정보 정정'),
  deletion('privacy_deletion', '개인정보 삭제'),
  processingStop('privacy_processing_stop', '처리 정지'),
  consent('consent', '동의 내역·철회'),
  accountWithdrawal('account_withdrawal', '계정 탈퇴'),
  sanction('sanction', '이용 제한 관련'),
  other('other_rights', '기타 권리 행사');

  const PrivacyInquiryCategory(this.wireValue, this.label);

  final String wireValue;
  final String label;
}

/// Bounds of the inquiry text (functions/src/rightsAccess.ts).
const int privacyInquiryMinLength = 5;
const int privacyInquiryMaxLength = 4000;

class PrivacyInquiryReceipt {
  const PrivacyInquiryReceipt({
    required this.receiptNumber,
    required this.duplicate,
  });

  final String receiptNumber;

  /// The same request was already received: the same receipt, nothing new.
  final bool duplicate;

  static PrivacyInquiryReceipt? fromCallable(Object? raw) {
    if (raw is! Map) return null;
    final number = raw['receiptNumber'];
    if (number is! String || number.trim().isEmpty) return null;
    return PrivacyInquiryReceipt(
      receiptNumber: number.trim(),
      duplicate: raw['duplicate'] == true,
    );
  }
}
