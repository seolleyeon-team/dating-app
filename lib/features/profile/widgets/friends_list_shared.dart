import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';

import '../../../core/constants/app_colors.dart';

import '../../../router/route_names.dart';
import '../../../services/friend_service.dart';
import '../../../shared/utils/image_decode_size.dart';
import '../../../shared/utils/keyed_stream.dart';
import '../../matching/models/profile_card_args.dart';

/// 친구 목록 / 친구 피커 공통 색상
class FriendsListSharedColors {
  static const Color primary = Color(0xFFF0428B);
  static const Color background = Color(0xFFF8F8FA);
  static const Color surface = Color(0xFFFFFFFF);
  static const Color textMain = Color(0xFF181113);
  static const Color textSub = Color(0xFF8B8B94);
  static const Color line = Color(0xFFE9E9EE);
  static const Color empty = Color(0xFFB7B7C2);
}

enum FriendsListStreamMode { browse, picker }

class FriendsListStreamBody extends StatefulWidget {
  final String currentUserId;
  final FriendService friendService;
  final FriendsListStreamMode mode;
  final Set<String> excludedFriendUserIds;
  final Set<String> disabledFriendUserIds;
  final Set<String> selectedFriendUserIds;
  final void Function(FriendListItem item)? onBrowseTap;
  final void Function(FriendListItem item, bool willSelect)? onPickerToggle;
  final String Function(DateTime? dateTime) formatAddedAt;

  /// 친구 수 힌트가 0이고 permission-denied일 때, 빈 목록 UI로 완화 (기존 friends_list 동작)
  final bool emptyOnPermissionDeniedWhenNoFriendsHint;
  final int friendCountHint;

  /// picker 전용: 추가 선택 가능한 최대 명수 (팀 남은 자리). browse에서는 -1
  final int pickerMaxAdditionalSelections;
  final int pickerSelectedCount;

  const FriendsListStreamBody({
    super.key,
    required this.currentUserId,
    required this.friendService,
    this.mode = FriendsListStreamMode.browse,
    this.excludedFriendUserIds = const {},
    this.disabledFriendUserIds = const {},
    this.selectedFriendUserIds = const {},
    this.onBrowseTap,
    this.onPickerToggle,
    required this.formatAddedAt,
    this.emptyOnPermissionDeniedWhenNoFriendsHint = false,
    this.friendCountHint = 0,
    this.pickerMaxAdditionalSelections = -1,
    this.pickerSelectedCount = 0,
  });

  bool _isPermissionError(Object? error) {
    if (error is FirebaseException) {
      return error.code == 'permission-denied';
    }
    return false;
  }

  @override
  State<FriendsListStreamBody> createState() => _FriendsListStreamBodyState();

  Widget _buildSnapshot(
    BuildContext context,
    AsyncSnapshot<List<FriendListItem>> snapshot,
  ) {
    if (snapshot.hasError) {
      if (emptyOnPermissionDeniedWhenNoFriendsHint &&
          _isPermissionError(snapshot.error) &&
          friendCountHint <= 0) {
        return const FriendsListEmptyMessage(
          icon: CupertinoIcons.person_2,
          title: '아직 추가된 친구가 없어요',
          subtitle: '친구 초대 링크를 보내 설레연 친구를 만들어보세요',
        );
      }
      return FriendsListEmptyMessage(
        icon: CupertinoIcons.exclamationmark_triangle,
        title: '친구 목록을 불러오지 못했어요',
        subtitle: _isPermissionError(snapshot.error)
            ? '학교 이메일 인증이 완료된 계정으로 다시 로그인해주세요'
            : '잠시 후 다시 시도해주세요',
      );
    }
    if (!snapshot.hasData) {
      return const Center(child: CupertinoActivityIndicator());
    }
    final all = snapshot.data!;
    if (all.isEmpty) {
      return const FriendsListEmptyMessage(
        icon: CupertinoIcons.person_2,
        title: '아직 추가된 친구가 없어요',
        subtitle: '친구 초대 링크를 보내 설레연 친구를 만들어보세요',
      );
    }

    final isPicker = mode == FriendsListStreamMode.picker;
    final friends = all
        .where((f) => !excludedFriendUserIds.contains(f.friendUserId))
        .toList();
    if (friends.isEmpty) {
      return isPicker
          ? const FriendsListEmptyMessage(
              icon: CupertinoIcons.person_crop_circle_badge_xmark,
              title: '선택할 수 있는 친구가 없어요',
              subtitle: '팀에 포함되지 않은 친구만 여기에서 고를 수 있어요',
            )
          : const FriendsListEmptyMessage(
              icon: CupertinoIcons.person_2,
              title: '아직 추가된 친구가 없어요',
              subtitle: '친구 초대 링크를 보내 설레연 친구를 만들어보세요',
            );
    }

    return ListView.separated(
      padding: const EdgeInsets.fromLTRB(20, 16, 20, 24),
      itemCount: friends.length,
      separatorBuilder: (_, __) => const SizedBox(height: 12),
      itemBuilder: (context, index) {
        final item = friends[index];
        final addedAtText = formatAddedAt(item.createdAt);
        final selected = selectedFriendUserIds.contains(item.friendUserId);
        final atPickLimit =
            isPicker &&
            pickerMaxAdditionalSelections >= 0 &&
            !selected &&
            pickerSelectedCount >= pickerMaxAdditionalSelections;
        final disabled =
            disabledFriendUserIds.contains(item.friendUserId) || atPickLimit;

        return FriendListTileWidget(
          key: ValueKey('friend_tile_${item.friendUserId}'),
          item: item,
          addedAtText: addedAtText,
          mode: mode,
          selected: selected,
          disabled: disabled,
          onTap: () {
            if (isPicker) {
              if (disabled) return;
              onPickerToggle?.call(item, !selected);
            } else {
              onBrowseTap?.call(item);
            }
          },
        );
      },
    );
  }
}

class _FriendsListStreamBodyState extends State<FriendsListStreamBody> {
  // The pickers rebuild this widget on every selection. Each new listener
  // would re-read the friend edges and hydrate every friend again, so the
  // listener follows the user (and the service) only.
  final _itemsStream =
      KeyedStream<(FriendService, String), List<FriendListItem>>();

  @override
  Widget build(BuildContext context) {
    final service = widget.friendService;
    final userId = widget.currentUserId;
    // One live stream over the canonical friend edges (users/{uid}/friends),
    // hydrated by FriendService. An accepted invite shows up here without a
    // restart, on both sides of the friendship.
    return StreamBuilder<List<FriendListItem>>(
      stream: _itemsStream.of((
        service,
        userId,
      ), () => service.watchFriendItems(userId)),
      builder: widget._buildSnapshot,
    );
  }
}

/// Opens the counterpart's profile from a friend tile. Friends are looked up
/// through the same canonical public-profile screen as chat partners; the
/// friend edge itself never carries private data.
void openFriendProfile(BuildContext context, FriendListItem item) {
  Navigator.of(context, rootNavigator: true).pushNamed(
    RouteNames.profileSpecificDetail,
    arguments: ProfileCardArgs.fromChat(userId: item.friendUserId),
  );
}

class FriendListTileWidget extends StatelessWidget {
  final FriendListItem item;
  final String addedAtText;
  final FriendsListStreamMode mode;
  final bool selected;
  final bool disabled;
  final VoidCallback onTap;

  const FriendListTileWidget({
    super.key,
    required this.item,
    required this.addedAtText,
    required this.mode,
    required this.selected,
    required this.disabled,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final dark = Theme.of(context).brightness == Brightness.dark;
    final surface = dark
        ? AppColorsDark.surface
        : FriendsListSharedColors.surface;
    final text = dark
        ? AppColorsDark.textPrimary
        : FriendsListSharedColors.textMain;
    final subtext = dark
        ? AppColorsDark.textSecondary
        : FriendsListSharedColors.textSub;
    final line = dark ? AppColorsDark.border : FriendsListSharedColors.line;
    final muted = dark ? AppColorsDark.textHint : FriendsListSharedColors.empty;
    final subtitleParts = <String>[
      if (item.universityName.isNotEmpty) item.universityName,
      if (item.major.isNotEmpty) item.major,
    ];
    final isPicker = mode == FriendsListStreamMode.picker;
    final opacity = disabled ? 0.45 : 1.0;

    return Opacity(
      opacity: opacity,
      child: CupertinoButton(
        padding: EdgeInsets.zero,
        onPressed: disabled ? null : onTap,
        child: Container(
          padding: const EdgeInsets.all(16),
          decoration: BoxDecoration(
            color: surface,
            borderRadius: BorderRadius.circular(18),
            border: Border.all(
              color: selected && isPicker
                  ? FriendsListSharedColors.primary
                  : line,
              width: selected && isPicker ? 1.5 : 1,
            ),
          ),
          child: Row(
            children: [
              FriendAvatarWidget(
                imageUrl: item.imageUrl,
                fallbackText: item.name,
              ),
              const SizedBox(width: 14),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      item.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontFamily: 'NanumSquareRound',
                        fontSize: 16,
                        fontWeight: FontWeight.w700,
                        color: text,
                      ),
                    ),
                    if (subtitleParts.isNotEmpty) ...[
                      const SizedBox(height: 4),
                      Text(
                        subtitleParts.join(' · '),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                          fontFamily: 'NanumSquareRound',
                          fontSize: 13,
                          color: FriendsListSharedColors.textSub,
                        ),
                      ),
                    ],
                    const SizedBox(height: 6),
                    Text(
                      addedAtText,
                      style: TextStyle(
                        fontFamily: 'NanumSquareRound',
                        fontSize: 12,
                        color: subtext,
                      ),
                    ),
                  ],
                ),
              ),
              if (isPicker) ...[
                const SizedBox(width: 8),
                Icon(
                  selected
                      ? CupertinoIcons.checkmark_circle_fill
                      : CupertinoIcons.circle,
                  size: 24,
                  color: selected ? FriendsListSharedColors.primary : muted,
                ),
              ] else ...[
                const SizedBox(width: 8),
                Icon(CupertinoIcons.chevron_right, size: 18, color: muted),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

class FriendAvatarWidget extends StatelessWidget {
  final String imageUrl;
  final String fallbackText;

  const FriendAvatarWidget({
    super.key,
    required this.imageUrl,
    required this.fallbackText,
  });

  @override
  Widget build(BuildContext context) {
    final normalized = fallbackText.trim();
    final initial = normalized.isNotEmpty ? normalized.substring(0, 1) : '?';

    if (imageUrl.isEmpty) {
      return Container(
        width: 56,
        height: 56,
        decoration: const BoxDecoration(
          color: Color(0xFFFCE5EE),
          shape: BoxShape.circle,
        ),
        alignment: Alignment.center,
        child: Text(
          initial,
          style: TextStyle(
            fontFamily: 'NanumSquareRound',
            fontSize: 20,
            fontWeight: FontWeight.w700,
            color: FriendsListSharedColors.primary,
          ),
        ),
      );
    }

    return ClipRRect(
      borderRadius: BorderRadius.circular(28),
      child: Image.network(
        imageUrl,
        width: 56,
        height: 56,
        fit: BoxFit.cover,
        // A list of 56 px avatars: decode at that size, not the source's.
        cacheWidth: ImageDecodeSize.widthFor(
          box: const Size(56, 56),
          devicePixelRatio: MediaQuery.devicePixelRatioOf(context),
        ),
        errorBuilder: (_, __, ___) => Container(
          width: 56,
          height: 56,
          decoration: const BoxDecoration(
            color: Color(0xFFFCE5EE),
            shape: BoxShape.circle,
          ),
          alignment: Alignment.center,
          child: Text(
            initial,
            style: const TextStyle(
              fontFamily: 'NanumSquareRound',
              fontSize: 20,
              fontWeight: FontWeight.w700,
              color: FriendsListSharedColors.primary,
            ),
          ),
        ),
      ),
    );
  }
}

class FriendsListEmptyMessage extends StatelessWidget {
  final IconData icon;
  final String title;
  final String subtitle;

  const FriendsListEmptyMessage({
    super.key,
    required this.icon,
    required this.title,
    required this.subtitle,
  });

  @override
  Widget build(BuildContext context) {
    final subtext = Theme.of(context).brightness == Brightness.dark
        ? AppColorsDark.textSecondary
        : FriendsListSharedColors.textSub;
    return Center(
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 28),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 42, color: FriendsListSharedColors.empty),
            const SizedBox(height: 16),
            Text(
              title,
              textAlign: TextAlign.center,
              style: TextStyle(
                fontFamily: 'NanumSquareRound',
                fontSize: 17,
                fontWeight: FontWeight.w700,
                color: FriendsListSharedColors.textMain,
              ),
            ),
            const SizedBox(height: 8),
            Text(
              subtitle,
              textAlign: TextAlign.center,
              style: TextStyle(
                fontFamily: 'NanumSquareRound',
                fontSize: 13,
                height: 1.5,
                color: subtext,
              ),
            ),
          ],
        ),
      ),
    );
  }
}
