// =============================================================================
// 설정 화면
// =============================================================================

import 'package:flutter/cupertino.dart';
import 'package:flutter/foundation.dart' show kDebugMode;
import 'package:flutter/material.dart' show Theme, Brightness;
import 'package:flutter/services.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:provider/provider.dart';

import '../../../core/constants/app_colors.dart';
import '../../../providers/theme_provider.dart';
import '../../../router/route_names.dart';
import '../../../services/storage_service.dart';
import '../../../services/user_service.dart';
import '../../account_rights/screens/consent_settings_screen.dart';

const bool _showKakaoReviewTools =
    kDebugMode || bool.fromEnvironment('KAKAO_REVIEW_TOOLS');

// =============================================================================
// 메인 화면
// =============================================================================
class SettingsScreen extends StatefulWidget {
  final VoidCallback? onBack;

  const SettingsScreen({super.key, this.onBack});

  @override
  State<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends State<SettingsScreen> {
  final StorageService _storageService = StorageService();
  final UserService _userService = UserService();

  bool _profileVisible = true;
  bool _isSavingProfileVisibility = false;
  bool _avoidSameDepartment = false;
  bool _isSavingAvoidSameDepartment = false;
  bool _isPlayReviewSession = false;

  @override
  void initState() {
    super.initState();
    _loadPrivacySettings();
  }

  Future<void> _loadPrivacySettings() async {
    final claims = await FirebaseAuth.instance.currentUser?.getIdTokenResult();
    final isPlayReviewSession = claims?.claims?['playReviewer'] == true;
    if (mounted) {
      setState(() => _isPlayReviewSession = isPlayReviewSession);
    }
    final kakaoUserId = await _storageService.getKakaoUserId();
    if (kakaoUserId == null || kakaoUserId.isEmpty) return;

    final user = await _userService.getUserProfile(kakaoUserId);
    if (!mounted || user == null) return;

    final privacySettings = user['privacySettings'];
    setState(() {
      _profileVisible = user['profileVisible'] != false;
      if (privacySettings is Map) {
        _avoidSameDepartment = privacySettings['avoidSameDepartment'] == true;
      }
    });
  }

  Future<void> _updateProfileVisibility(bool value) async {
    if (_isSavingProfileVisibility) return;

    final previousValue = _profileVisible;
    HapticFeedback.selectionClick();
    setState(() {
      _profileVisible = value;
      _isSavingProfileVisibility = true;
    });

    try {
      await _userService.updateProfileVisibility(visible: value);
    } catch (_) {
      if (!mounted) return;
      setState(() => _profileVisible = previousValue);
      await showCupertinoDialog<void>(
        context: context,
        builder: (dialogContext) => CupertinoAlertDialog(
          title: const Text('저장 실패'),
          content: const Text('프로필 공개 설정을 저장하지 못했어요. 잠시 후 다시 시도해주세요.'),
          actions: [
            CupertinoDialogAction(
              onPressed: () => Navigator.of(dialogContext).pop(),
              child: const Text('확인'),
            ),
          ],
        ),
      );
    } finally {
      if (mounted) {
        setState(() => _isSavingProfileVisibility = false);
      }
    }
  }

  Future<void> _updateAvoidSameDepartment(bool value) async {
    if (_isSavingAvoidSameDepartment) return;

    final previousValue = _avoidSameDepartment;
    HapticFeedback.selectionClick();
    setState(() {
      _avoidSameDepartment = value;
      _isSavingAvoidSameDepartment = true;
    });

    try {
      final kakaoUserId = await _storageService.getKakaoUserId();
      if (kakaoUserId == null || kakaoUserId.isEmpty) {
        throw Exception('사용자 정보를 찾을 수 없습니다.');
      }

      await _userService.savePrivacySettings(
        kakaoUserId: kakaoUserId,
        privacySettings: {'avoidSameDepartment': value},
      );
    } catch (e) {
      if (!mounted) return;
      setState(() => _avoidSameDepartment = previousValue);
      await showCupertinoDialog<void>(
        context: context,
        builder: (dialogContext) => CupertinoAlertDialog(
          title: const Text('저장 실패'),
          content: const Text('과 피하기 설정을 저장하지 못했어요. 잠시 후 다시 시도해주세요.'),
          actions: [
            CupertinoDialogAction(
              onPressed: () => Navigator.of(dialogContext).pop(),
              child: const Text('확인'),
            ),
          ],
        ),
      );
    } finally {
      if (mounted) {
        setState(() => _isSavingAvoidSameDepartment = false);
      }
    }
  }

  Future<void> _openCustomerCenter() async {
    HapticFeedback.selectionClick();
    if (!mounted) return;
    await showCupertinoDialog<void>(
      context: context,
      builder: (dialogContext) => CupertinoAlertDialog(
        title: const Text('고객 센터'),
        content: const Text('문의는 아래 이메일로 보내주세요.\n\nsupport@seolleyeon.com'),
        actions: [
          CupertinoDialogAction(
            onPressed: () {
              Clipboard.setData(
                const ClipboardData(text: 'support@seolleyeon.com'),
              );
              Navigator.of(dialogContext).pop();
            },
            child: const Text('이메일 복사'),
          ),
          CupertinoDialogAction(
            onPressed: () => Navigator.of(dialogContext).pop(),
            child: const Text('닫기'),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final themeProvider = context.watch<ThemeProvider>();
    final isDark = themeProvider.isDarkMode;
    final seol = Theme.of(context).extension<SeolThemeColors>()!;
    final primary = Theme.of(context).colorScheme.primary;
    final textMain = isDark
        ? AppColorsDark.textPrimary
        : const Color(0xFF181113);
    final bgColor = isDark ? AppColorsDark.background : const Color(0xFFF8F6F6);
    final surfaceColor = seol.cardSurface;

    return CupertinoPageScaffold(
      backgroundColor: bgColor,
      navigationBar: CupertinoNavigationBar(
        backgroundColor: surfaceColor.withValues(alpha: 0.8),
        border: null,
        leading: CupertinoButton(
          padding: EdgeInsets.zero,
          onPressed: () {
            HapticFeedback.lightImpact();
            if (widget.onBack != null) {
              widget.onBack!();
            } else {
              Navigator.of(context).pop();
            }
          },
          child: Container(
            width: 40,
            height: 40,
            decoration: BoxDecoration(
              shape: BoxShape.circle,
              color: isDark
                  ? CupertinoColors.white.withValues(alpha: 0.08)
                  : CupertinoColors.black.withValues(alpha: 0.05),
            ),
            child: Icon(CupertinoIcons.back, size: 20, color: textMain),
          ),
        ),
        middle: Text(
          '설정',
          style: TextStyle(
            fontFamily: 'NanumSquareRound',
            fontSize: 18,
            fontWeight: FontWeight.w700,
            color: textMain,
          ),
        ),
      ),
      child: Stack(
        children: [
          Positioned(
            top: -100,
            left: 0,
            right: 0,
            child: Center(
              child: Container(
                width: MediaQuery.of(context).size.width * 1.4,
                height: MediaQuery.of(context).size.height * 0.5,
                decoration: BoxDecoration(
                  gradient: RadialGradient(
                    colors: [
                      primary.withValues(alpha: isDark ? 0.04 : 0.06),
                      primary.withValues(alpha: 0),
                    ],
                  ),
                ),
              ),
            ),
          ),
          SafeArea(
            child: SingleChildScrollView(
              physics: const BouncingScrollPhysics(),
              padding: const EdgeInsets.fromLTRB(20, 16, 20, 48),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  _SectionTitle(title: '개인정보'),
                  _SettingsCard(
                    children: [
                      _SettingsItem(
                        icon: CupertinoIcons.checkmark_shield,
                        title: '안전도장 로그',
                        subtitle: '만남과 헤어짐 도장 기록 보기',
                        hasChevron: true,
                        onTap: () {
                          HapticFeedback.selectionClick();
                          Navigator.of(
                            context,
                          ).pushNamed(RouteNames.safetyStampLogs);
                        },
                      ),
                      const _Divider(),
                      _SettingsItem(
                        icon: CupertinoIcons.person_badge_minus,
                        title: '연락처 차단',
                        subtitle: '내 연락처의 지인 차단',
                        hasChevron: true,
                        onTap: () {
                          HapticFeedback.selectionClick();
                          Navigator.of(
                            context,
                          ).pushNamed(RouteNames.contactBlock);
                        },
                      ),
                      const _Divider(),
                      _SettingsToggle(
                        icon: CupertinoIcons.eye,
                        title: '프로필 공개',
                        subtitle: '다음날 추천부터 다른 사람에게 내 프로필을 보여줘요',
                        value: _profileVisible,
                        onChanged: _isSavingProfileVisibility
                            ? null
                            : _updateProfileVisibility,
                      ),
                      const _Divider(),
                      _SettingsToggle(
                        icon: CupertinoIcons.person_2_square_stack,
                        title: '과 피하기',
                        subtitle: '같은 과 사람을 추천에서 제외해요',
                        value: _avoidSameDepartment,
                        onChanged: _isSavingAvoidSameDepartment
                            ? null
                            : _updateAvoidSameDepartment,
                      ),
                    ],
                  ),
                  if (_showKakaoReviewTools) ...[
                    const SizedBox(height: 32),
                    _SectionTitle(title: '심사 도구'),
                    _SettingsCard(
                      children: [
                        _SettingsItem(
                          icon: CupertinoIcons.checkmark_seal,
                          title: 'Kakao Friend / Message Test',
                          subtitle: '카카오 친구 조회와 메시지 발송 확인',
                          hasChevron: true,
                          onTap: () {
                            HapticFeedback.selectionClick();
                            Navigator.of(
                              context,
                            ).pushNamed(RouteNames.kakaoFriendMessageTest);
                          },
                        ),
                      ],
                    ),
                  ],
                  const SizedBox(height: 32),
                  _SectionTitle(title: '계정'),
                  _SettingsCard(
                    children: [
                      _SettingsItem(
                        icon: CupertinoIcons.person_crop_circle,
                        title: '계정 관리',
                        hasChevron: true,
                        trailing: Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 12,
                            vertical: 6,
                          ),
                          decoration: BoxDecoration(
                            color: seol.kakao,
                            borderRadius: BorderRadius.circular(16),
                          ),
                          child: Text(
                            _isPlayReviewSession ? '심사 계정 세션' : '카카오 연동됨',
                            style: TextStyle(
                              fontFamily: 'NanumSquareRound',
                              fontSize: 11,
                              fontWeight: FontWeight.w700,
                              color: seol.kakaoBrown,
                            ),
                          ),
                        ),
                        onTap: () {
                          HapticFeedback.selectionClick();
                          Navigator.of(
                            context,
                          ).pushNamed(RouteNames.accountManagement);
                        },
                      ),
                    ],
                  ),
                  const SizedBox(height: 32),
                  _SectionTitle(title: '앱 설정'),
                  _SettingsCard(
                    children: [
                      _SettingsToggle(
                        icon: CupertinoIcons.moon,
                        title: '다크 모드',
                        value: themeProvider.isDarkMode,
                        onChanged: (v) => themeProvider.toggleDarkMode(v),
                      ),
                      const _Divider(),
                      _SettingsItem(
                        icon: CupertinoIcons.bell,
                        title: '알림 설정',
                        hasChevron: true,
                        trailing: Text(
                          '설정',
                          style: TextStyle(
                            fontFamily: 'NanumSquareRound',
                            fontSize: 14,
                            fontWeight: FontWeight.w500,
                            color: primary,
                          ),
                        ),
                        onTap: () {
                          HapticFeedback.selectionClick();
                          Navigator.of(
                            context,
                          ).pushNamed(RouteNames.notificationSettings);
                        },
                      ),
                    ],
                  ),
                  const SizedBox(height: 32),
                  _SectionTitle(title: '도움말'),
                  _SettingsCard(
                    children: [
                      _SettingsItem(
                        icon: CupertinoIcons.question_circle,
                        title: '자주 묻는 질문',
                        hasChevron: true,
                        onTap: () {
                          HapticFeedback.selectionClick();
                          Navigator.of(context).pushNamed(RouteNames.faq);
                        },
                      ),
                      const _Divider(),
                      _SettingsItem(
                        icon: CupertinoIcons.headphones,
                        title: '고객 센터',
                        hasChevron: true,
                        onTap: _openCustomerCenter,
                      ),
                    ],
                  ),
                  const SizedBox(height: 32),
                  _SectionTitle(title: '의견 보내기'),
                  _SettingsCard(
                    children: [
                      _SettingsItem(
                        icon: CupertinoIcons.chat_bubble,
                        title: '의견 보내기',
                        hasChevron: true,
                        onTap: () {
                          HapticFeedback.selectionClick();
                          Navigator.of(context).pushNamed(RouteNames.inquiry);
                        },
                      ),
                      const _Divider(),
                      _SettingsItem(
                        icon: CupertinoIcons.exclamationmark_triangle,
                        title: '문제 신고',
                        hasChevron: true,
                        onTap: () {
                          HapticFeedback.selectionClick();
                          Navigator.of(
                            context,
                          ).pushNamed(RouteNames.issueReport);
                        },
                      ),
                    ],
                  ),
                  const SizedBox(height: 32),
                  _SectionTitle(title: '약관'),
                  _SettingsCard(
                    children: [
                      _SettingsItem(
                        icon: CupertinoIcons.doc_text,
                        title: '약관 보기',
                        subtitle: '이용약관, 개인정보 처리방침, 이름·전화번호 동의',
                        hasChevron: true,
                        onTap: () {
                          HapticFeedback.selectionClick();
                          Navigator.of(
                            context,
                          ).pushNamed(RouteNames.termsWebview);
                        },
                      ),
                      _SettingsItem(
                        icon: CupertinoIcons.checkmark_shield,
                        title: '동의 내역',
                        subtitle: '필수·선택 동의 현황 확인, 선택 동의 변경·철회',
                        hasChevron: true,
                        onTap: () async {
                          HapticFeedback.selectionClick();
                          final navigator = Navigator.of(context);
                          final exit = await navigator.pushNamed(
                            RouteNames.consentSettings,
                          );
                          // A required consent is withdrawn by leaving.
                          if (exit == ConsentSettingsExit.accountWithdrawal) {
                            navigator.pushNamed(RouteNames.accountManagement);
                          }
                        },
                      ),
                      _SettingsItem(
                        icon: CupertinoIcons.lock_shield,
                        title: '개인정보 관련 문의',
                        subtitle: '열람·정정·삭제·처리정지 요청',
                        hasChevron: true,
                        onTap: () {
                          HapticFeedback.selectionClick();
                          Navigator.of(
                            context,
                          ).pushNamed(RouteNames.privacyRightsInquiry);
                        },
                      ),
                    ],
                  ),
                  const SizedBox(height: 32),
                  Center(
                    child: Text(
                      '버전 1.0.0',
                      style: TextStyle(
                        fontFamily: 'NanumSquareRound',
                        fontSize: 13,
                        fontWeight: FontWeight.w500,
                        color: seol.gray400,
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}

// =============================================================================
// 섹션 타이틀
// =============================================================================
class _SectionTitle extends StatelessWidget {
  final String title;

  const _SectionTitle({required this.title});

  @override
  Widget build(BuildContext context) {
    final seol = Theme.of(context).extension<SeolThemeColors>()!;
    return Padding(
      padding: const EdgeInsets.only(left: 16, bottom: 12),
      child: Text(
        title.toUpperCase(),
        style: TextStyle(
          fontFamily: 'NanumSquareRound',
          fontSize: 12,
          fontWeight: FontWeight.w700,
          letterSpacing: 1,
          color: seol.gray400,
        ),
      ),
    );
  }
}

// =============================================================================
// 설정 카드
// =============================================================================
class _SettingsCard extends StatelessWidget {
  final List<Widget> children;

  const _SettingsCard({required this.children});

  @override
  Widget build(BuildContext context) {
    final seol = Theme.of(context).extension<SeolThemeColors>()!;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    return Container(
      decoration: BoxDecoration(
        color: seol.cardSurface,
        borderRadius: BorderRadius.circular(32),
        border: Border.all(
          color: isDark
              ? seol.gray200.withValues(alpha: 0.3)
              : seol.cardSurface.withValues(alpha: 0.5),
        ),
        boxShadow: [
          BoxShadow(
            color: isDark
                ? CupertinoColors.black.withValues(alpha: 0.12)
                : CupertinoColors.black.withValues(alpha: 0.03),
            blurRadius: 20,
            offset: const Offset(0, 4),
          ),
        ],
      ),
      child: Column(children: children),
    );
  }
}

// =============================================================================
// 설정 아이템
// =============================================================================
class _SettingsItem extends StatelessWidget {
  final IconData icon;
  final String title;
  final String? subtitle;
  final Widget? trailing;
  final bool hasChevron;
  final VoidCallback? onTap;

  const _SettingsItem({
    required this.icon,
    required this.title,
    this.subtitle,
    this.trailing,
    this.hasChevron = false,
    this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final primary = Theme.of(context).colorScheme.primary;
    final seol = Theme.of(context).extension<SeolThemeColors>()!;
    final textMain = isDark
        ? AppColorsDark.textPrimary
        : const Color(0xFF181113);
    final textSub = isDark
        ? AppColorsDark.textSecondary
        : const Color(0xFF89616B);

    return CupertinoButton(
      padding: EdgeInsets.zero,
      onPressed: onTap,
      child: Padding(
        padding: const EdgeInsets.all(20),
        child: Row(
          children: [
            Container(
              width: 40,
              height: 40,
              decoration: BoxDecoration(
                color: primary.withValues(alpha: isDark ? 0.12 : 0.05),
                shape: BoxShape.circle,
              ),
              child: Icon(icon, size: 22, color: primary),
            ),
            const SizedBox(width: 16),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    title,
                    style: TextStyle(
                      fontFamily: 'NanumSquareRound',
                      fontSize: 16,
                      fontWeight: FontWeight.w500,
                      color: textMain,
                    ),
                  ),
                  if (subtitle != null) ...[
                    const SizedBox(height: 2),
                    Text(
                      subtitle!,
                      style: TextStyle(
                        fontFamily: 'NanumSquareRound',
                        fontSize: 13,
                        color: textSub,
                      ),
                    ),
                  ],
                ],
              ),
            ),
            if (trailing != null) ...[trailing!, const SizedBox(width: 8)],
            if (hasChevron)
              Icon(CupertinoIcons.chevron_right, size: 18, color: seol.gray300),
          ],
        ),
      ),
    );
  }
}

// =============================================================================
// 설정 토글
// =============================================================================
class _SettingsToggle extends StatelessWidget {
  final IconData icon;
  final String title;
  final String? subtitle;
  final bool value;
  final ValueChanged<bool>? onChanged;

  const _SettingsToggle({
    required this.icon,
    required this.title,
    this.subtitle,
    required this.value,
    required this.onChanged,
  });

  @override
  Widget build(BuildContext context) {
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final primary = Theme.of(context).colorScheme.primary;
    final textMain = isDark
        ? AppColorsDark.textPrimary
        : const Color(0xFF181113);

    return Padding(
      padding: const EdgeInsets.all(20),
      child: Row(
        children: [
          Container(
            width: 40,
            height: 40,
            decoration: BoxDecoration(
              color: primary.withValues(alpha: isDark ? 0.12 : 0.05),
              shape: BoxShape.circle,
            ),
            child: Icon(icon, size: 22, color: primary),
          ),
          const SizedBox(width: 16),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  title,
                  style: TextStyle(
                    fontFamily: 'NanumSquareRound',
                    fontSize: 16,
                    fontWeight: FontWeight.w500,
                    color: textMain,
                  ),
                ),
                if (subtitle != null) ...[
                  const SizedBox(height: 2),
                  Text(
                    subtitle!,
                    style: TextStyle(
                      fontFamily: 'NanumSquareRound',
                      fontSize: 13,
                      color: isDark
                          ? AppColorsDark.textSecondary
                          : const Color(0xFF89616B),
                    ),
                  ),
                ],
              ],
            ),
          ),
          CupertinoSwitch(
            value: value,
            activeTrackColor: primary,
            onChanged: onChanged,
          ),
        ],
      ),
    );
  }
}

// =============================================================================
// 구분선
// =============================================================================
class _Divider extends StatelessWidget {
  const _Divider();

  @override
  Widget build(BuildContext context) {
    final seol = Theme.of(context).extension<SeolThemeColors>()!;
    return Container(
      margin: const EdgeInsets.symmetric(horizontal: 20),
      height: 1,
      color: seol.gray100,
    );
  }
}
