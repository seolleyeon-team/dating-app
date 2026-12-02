import 'package:flutter/cupertino.dart';

import '../services/onboarding_step_save_guard.dart';

/// 온보딩 단계 저장이 실패했을 때의 공통 안내.
///
/// 저장 실패를 그대로 흘려보내면 진행 플래그가 켜진 채 남아 버튼이 다시
/// 눌리지 않거나, 사용자에게는 아무 일도 일어나지 않은 것처럼 보인다.
Future<void> showOnboardingSaveFailure(BuildContext context) {
  return showCupertinoDialog<void>(
    context: context,
    builder: (dialogContext) => CupertinoAlertDialog(
      title: const Text('저장하지 못했어요'),
      content: const Text('네트워크 상태를 확인한 뒤 다시 시도해주세요.'),
      actions: [
        CupertinoDialogAction(
          onPressed: () => Navigator.of(dialogContext).pop(),
          child: const Text('확인'),
        ),
      ],
    ),
  );
}

/// What the user chose after the save made on the way out of a step failed.
enum OnboardingExitSaveChoice { retry, leaveWithoutSaving, stay }

/// Asks what to do when the save made on the way out of a step failed.
///
/// Dismissing the dialog with the system back button keeps the user on the
/// step: leaving without saving has to be an explicit choice.
Future<OnboardingExitSaveChoice> showOnboardingExitSaveFailure(
  BuildContext context,
) async {
  final choice = await showCupertinoDialog<OnboardingExitSaveChoice>(
    context: context,
    builder: (dialogContext) => CupertinoAlertDialog(
      title: const Text('저장하지 못했어요'),
      content: const Text('지금 나가면 이 화면에서 바꾼 내용이 저장되지 않아요.'),
      actions: [
        CupertinoDialogAction(
          isDefaultAction: true,
          onPressed: () =>
              Navigator.of(dialogContext).pop(OnboardingExitSaveChoice.retry),
          child: const Text('다시 시도'),
        ),
        CupertinoDialogAction(
          onPressed: () =>
              Navigator.of(dialogContext).pop(OnboardingExitSaveChoice.stay),
          child: const Text('계속 입력하기'),
        ),
        CupertinoDialogAction(
          isDestructiveAction: true,
          onPressed: () => Navigator.of(
            dialogContext,
          ).pop(OnboardingExitSaveChoice.leaveWithoutSaving),
          child: const Text('저장하지 않고 나가기'),
        ),
      ],
    ),
  );
  return choice ?? OnboardingExitSaveChoice.stay;
}

/// How a step may be left after [saveOnboardingStepBeforeLeaving].
enum OnboardingStepExit {
  /// Stay on the step: another save owns the navigation, the screen is gone,
  /// or the user chose to keep editing after a failed save.
  stay,

  /// The step was saved; leave.
  leaveSaved,

  /// The save failed and the user explicitly chose to leave anyway.
  leaveUnsaved,
}

/// Runs the save a step makes on the way out and says whether to leave.
///
/// Leaving used to be unconditional, so a failed save dropped what the user
/// had entered without a word. Now a failed save keeps the step (and its
/// values) on screen and offers a retry; the step is left unsaved only when
/// the user says so.
Future<OnboardingStepExit> saveOnboardingStepBeforeLeaving(
  State state,
  Future<OnboardingStepSaveOutcome> Function() save,
) async {
  while (true) {
    final outcome = await save();
    // A save already running belongs to the tap that started it.
    if (outcome == OnboardingStepSaveOutcome.alreadyRunning) {
      return OnboardingStepExit.stay;
    }
    if (!state.mounted) return OnboardingStepExit.stay;
    if (outcome == OnboardingStepSaveOutcome.saved) {
      return OnboardingStepExit.leaveSaved;
    }
    final choice = await showOnboardingExitSaveFailure(state.context);
    if (!state.mounted) return OnboardingStepExit.stay;
    switch (choice) {
      case OnboardingExitSaveChoice.retry:
        continue;
      case OnboardingExitSaveChoice.leaveWithoutSaving:
        return OnboardingStepExit.leaveUnsaved;
      case OnboardingExitSaveChoice.stay:
        return OnboardingStepExit.stay;
    }
  }
}
