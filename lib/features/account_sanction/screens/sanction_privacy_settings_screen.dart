import 'package:firebase_auth/firebase_auth.dart' show FirebaseAuth;
import 'package:flutter/cupertino.dart';

import '../../../services/user_service.dart';

/// Reads and writes the one privacy setting a restricted account keeps
/// (`privacySettings.avoidSameDepartment` on the own `users/{uid}`).
/// Production talks to Firestore; widget tests inject a fake.
abstract class SanctionPrivacySettingsStore {
  /// Null when there is no session or no document. Throws when the read
  /// fails.
  Future<bool?> loadAvoidSameDepartment();

  /// Throws when the write is refused or fails.
  Future<void> saveAvoidSameDepartment(bool value);
}

class _FirestoreSanctionPrivacySettingsStore
    implements SanctionPrivacySettingsStore {
  final _userService = UserService();

  String? get _uid {
    final uid = FirebaseAuth.instance.currentUser?.uid.trim() ?? '';
    return uid.isEmpty ? null : uid;
  }

  @override
  Future<bool?> loadAvoidSameDepartment() async {
    final uid = _uid;
    if (uid == null) return null;
    final profile = await _userService.getUserProfile(uid);
    if (profile == null) return null;
    final settings = profile['privacySettings'];
    return settings is Map && settings['avoidSameDepartment'] == true;
  }

  @override
  Future<void> saveAvoidSameDepartment(bool value) async {
    final uid = _uid;
    if (uid == null) throw StateError('no_session');
    // Touches `privacySettings`, `privacySettingsUpdatedAt` and `updatedAt`
    // only: exactly what the rules leave open to a restricted account.
    await _userService.savePrivacySettings(
      kakaoUserId: uid,
      privacySettings: {'avoidSameDepartment': value},
    );
  }
}

/// The privacy settings a sanctioned account can still change.
///
/// Pushed from the sanction screen only. It is deliberately NOT the app's
/// settings screen: that one links into the whole service. Everything a
/// restricted account may still write directly is here; the other personal
/// data rights (access, deletion, consent withdrawal) are requested through
/// the support channel named on the sanction screen, or exercised by
/// withdrawing.
class SanctionPrivacySettingsScreen extends StatefulWidget {
  const SanctionPrivacySettingsScreen({super.key, this.store});

  @visibleForTesting
  final SanctionPrivacySettingsStore? store;

  @override
  State<SanctionPrivacySettingsScreen> createState() =>
      _SanctionPrivacySettingsScreenState();
}

class _SanctionPrivacySettingsScreenState
    extends State<SanctionPrivacySettingsScreen> {
  late final SanctionPrivacySettingsStore _store =
      widget.store ?? _FirestoreSanctionPrivacySettingsStore();

  bool _loading = true;
  bool _unavailable = false;
  bool _saving = false;
  bool _avoidSameDepartment = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    bool? value;
    var failed = false;
    try {
      value = await _store.loadAvoidSameDepartment();
    } catch (_) {
      failed = true;
    }
    if (!mounted) return;
    setState(() {
      _loading = false;
      _unavailable = failed || value == null;
      _avoidSameDepartment = value ?? false;
    });
  }

  Future<void> _retry() async {
    if (_loading) return;
    setState(() {
      _loading = true;
      _unavailable = false;
    });
    await _load();
  }

  Future<void> _toggle(bool value) async {
    if (_saving) return;
    final previous = _avoidSameDepartment;
    setState(() {
      _avoidSameDepartment = value;
      _saving = true;
      _error = null;
    });
    try {
      await _store.saveAvoidSameDepartment(value);
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _avoidSameDepartment = previous;
        _error = '설정을 저장하지 못했어요. 잠시 후 다시 시도해 주세요.';
      });
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return CupertinoPageScaffold(
      backgroundColor: const Color(0xFFFAFAFA),
      navigationBar: const CupertinoNavigationBar(middle: Text('개인정보 설정')),
      child: SafeArea(child: _buildBody()),
    );
  }

  Widget _buildBody() {
    if (_loading) return const Center(child: CupertinoActivityIndicator());

    if (_unavailable) {
      return Padding(
        padding: const EdgeInsets.fromLTRB(24, 28, 24, 24),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Text(
              '설정을 불러오지 못했어요.\n네트워크를 확인한 뒤 다시 시도해 주세요.',
              style: TextStyle(
                fontSize: 15,
                height: 1.55,
                fontWeight: FontWeight.w600,
                color: Color(0xFF64748B),
              ),
            ),
            const SizedBox(height: 16),
            CupertinoButton(
              key: const ValueKey('sanction-privacy-retry'),
              padding: EdgeInsets.zero,
              onPressed: _retry,
              child: const Text('다시 시도'),
            ),
          ],
        ),
      );
    }

    final error = _error;
    return ListView(
      padding: const EdgeInsets.fromLTRB(24, 28, 24, 24),
      children: [
        Container(
          padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 14),
          decoration: BoxDecoration(
            color: CupertinoColors.white,
            borderRadius: BorderRadius.circular(16),
            border: Border.all(color: const Color(0xFFE2E8F0)),
          ),
          child: Row(
            children: [
              const Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '과 피하기',
                      style: TextStyle(
                        fontSize: 15,
                        fontWeight: FontWeight.w700,
                        color: Color(0xFF0F172A),
                      ),
                    ),
                    SizedBox(height: 4),
                    Text(
                      '같은 과 사람을 추천에서 제외해요',
                      style: TextStyle(
                        fontSize: 13,
                        fontWeight: FontWeight.w500,
                        color: Color(0xFF64748B),
                      ),
                    ),
                  ],
                ),
              ),
              CupertinoSwitch(
                key: const ValueKey('sanction-privacy-avoid-same-department'),
                value: _avoidSameDepartment,
                onChanged: _saving ? null : _toggle,
              ),
            ],
          ),
        ),
        if (error != null) ...[
          const SizedBox(height: 10),
          Text(
            error,
            key: const ValueKey('sanction-privacy-error'),
            style: const TextStyle(
              fontSize: 13,
              height: 1.45,
              fontWeight: FontWeight.w600,
              color: Color(0xFFB42318),
            ),
          ),
        ],
        const SizedBox(height: 16),
        const Text(
          '이용이 제한된 동안에도 이 설정은 바꿀 수 있어요. 알림 수신 설정은 '
          '이용 제한 안내 화면의 알림 설정에서, 개인정보 열람·삭제 요청과 동의 '
          '철회는 고객지원으로 요청할 수 있어요.',
          style: TextStyle(
            fontSize: 13,
            height: 1.5,
            fontWeight: FontWeight.w500,
            color: Color(0xFF64748B),
          ),
        ),
      ],
    );
  }
}
