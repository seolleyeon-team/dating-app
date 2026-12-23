import 'dart:convert';

import 'package:firebase_auth/firebase_auth.dart';
import 'package:uuid/uuid.dart';

import 'protected_local_store.dart';

/// Which form a draft belongs to.
enum SupportDraftKind {
  inquiry('inquiry'),
  issueReport('issue_report');

  const SupportDraftKind(this.storageName);

  final String storageName;
}

/// An inquiry / issue report as composed, with the ONE request id of that
/// composition (`^[A-Za-z0-9_-]{16,64}$`).
class SupportDraft {
  const SupportDraft({
    required this.clientRequestId,
    required this.category,
    required this.content,
    required this.allowOperationsFollowUp,
  });

  final String clientRequestId;
  final String category;
  final String content;
  final bool allowOperationsFollowUp;

  bool isSameComposition({
    required String category,
    required String content,
    required bool allowOperationsFollowUp,
  }) {
    return this.category == category &&
        this.content == content &&
        this.allowOperationsFollowUp == allowOperationsFollowUp;
  }
}

/// Keeps the draft that is being sent — and its request id — until the
/// server confirmed it (RIGHTS-C2 / AUD-13).
///
/// One composed inquiry has one id: a retry after a lost answer, a second
/// tap, and a retry after the app was restarted all send the SAME id, so the
/// server answers the same receipt and creates nothing twice. A changed
/// category / text / follow-up choice is another inquiry and gets a new id.
///
/// The draft is the user's own text on the user's own device, bound to the
/// account that wrote it (another account never sees it) and removed as
/// soon as the server confirmed it. Nothing here logs.
///
/// It is personal text, so it is kept in [ProtectedLocalStore] (RES-14: on
/// iOS a backup-excluded directory, never the user defaults that travel in
/// a device backup). When that directory cannot be used the draft is not
/// persisted at all: the id then lives in memory for this screen only.
class SupportDraftStore {
  SupportDraftStore({
    required this.kind,
    String? Function()? currentUid,
    String Function()? newRequestId,
  }) : _currentUid = currentUid ?? _firebaseUid,
       _newRequestId = newRequestId ?? _uuid;

  final SupportDraftKind kind;
  final String? Function() _currentUid;
  final String Function() _newRequestId;

  /// Kept in memory as well, so that a storage failure never changes the id
  /// of a retry made on the same screen.
  SupportDraft? _memory;
  String? _memoryUid;

  static final RegExp requestIdPattern = RegExp(r'^[A-Za-z0-9_-]{16,64}$');

  static String? _firebaseUid() {
    try {
      final uid = FirebaseAuth.instance.currentUser?.uid.trim();
      return uid == null || uid.isEmpty ? null : uid;
    } catch (_) {
      return null;
    }
  }

  // A UUID (36 characters of [0-9a-f-]) fits the server's pattern.
  static String _uuid() => const Uuid().v4();

  static String _keyOf(SupportDraftKind kind) =>
      'support_draft_v1_${kind.storageName}';

  String get _key => _keyOf(kind);

  ProtectedLocalStore get _protected => ProtectedLocalStore.instance;

  /// Removes the stored draft of every form, whoever wrote it. Called when
  /// the session of this device ends (sign-out, account withdrawal): the
  /// text and the uid it is bound to must not stay behind.
  static Future<void> clearAllDrafts() async {
    for (final kind in SupportDraftKind.values) {
      try {
        await ProtectedLocalStore.instance.delete(_keyOf(kind));
      } catch (_) {
        // The other draft is still removed.
      }
    }
  }

  /// The draft whose submission was not confirmed yet, or null.
  Future<SupportDraft?> load() async {
    final uid = _currentUid();
    if (uid == null) return null;
    final memory = _memory;
    if (memory != null && _memoryUid == uid) return memory;
    try {
      final raw = await _protected.read(_key);
      if (raw == null) return null;
      final draft = _decode(raw, uid);
      if (draft == null) {
        // Another account's, or not a draft: it is not kept.
        await _protected.delete(_key);
        return null;
      }
      _memory = draft;
      _memoryUid = uid;
      return draft;
    } catch (_) {
      return null;
    }
  }

  /// The draft to send for this composition: the stored one (same id) when
  /// nothing changed, otherwise a new one with a new id. Stored BEFORE the
  /// request leaves, so that the id survives a crash or a restart.
  Future<SupportDraft> prepare({
    required String category,
    required String content,
    required bool allowOperationsFollowUp,
  }) async {
    final uid = _currentUid();
    final existing = await load();
    if (existing != null &&
        existing.isSameComposition(
          category: category,
          content: content,
          allowOperationsFollowUp: allowOperationsFollowUp,
        )) {
      return existing;
    }
    final draft = SupportDraft(
      clientRequestId: _newRequestId(),
      category: category,
      content: content,
      allowOperationsFollowUp: allowOperationsFollowUp,
    );
    _memory = draft;
    _memoryUid = uid;
    if (uid != null) {
      try {
        await _protected.write(
          _key,
          _encode(draft, uid),
          fallbackToPreferences: false,
        );
      } catch (_) {
        // The id stays in memory for this screen.
      }
    }
    return draft;
  }

  /// The server confirmed the draft (or refused its id): it is over.
  Future<void> clear() async {
    _memory = null;
    _memoryUid = null;
    try {
      await _protected.delete(_key);
    } catch (_) {
      // Nothing else to do.
    }
  }

  static String _encode(SupportDraft draft, String uid) {
    return jsonEncode(<String, Object?>{
      'owner': uid,
      'clientRequestId': draft.clientRequestId,
      'category': draft.category,
      'content': draft.content,
      'allowOperationsFollowUp': draft.allowOperationsFollowUp,
    });
  }

  static SupportDraft? _decode(String raw, String uid) {
    try {
      final data = jsonDecode(raw);
      if (data is! Map || data['owner'] != uid) return null;
      final id = data['clientRequestId'];
      final category = data['category'];
      final content = data['content'];
      if (id is! String || !requestIdPattern.hasMatch(id)) return null;
      if (category is! String || content is! String) return null;
      if (category.trim().isEmpty || content.trim().isEmpty) return null;
      return SupportDraft(
        clientRequestId: id,
        category: category,
        content: content,
        allowOperationsFollowUp: data['allowOperationsFollowUp'] == true,
      );
    } catch (_) {
      return null;
    }
  }
}
