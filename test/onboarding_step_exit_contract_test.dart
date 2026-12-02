// The save-and-navigate contract of the onboarding steps that used the
// `_isSavingOnExit` flag (RES-22), plus the contract of leaving a step:
//
//  * "next" navigates exactly once and only after a successful save;
//  * a tap while a save is running does nothing;
//  * a failed save shows the failure dialog and the button works again;
//  * leaving a step with unsaved edits saves first, and a failed save keeps
//    the step (and what was entered) on screen until the user retries, keeps
//    editing, or explicitly leaves without saving;
//  * leaving without edits writes nothing, so values that were never loaded
//    cannot replace the stored ones.
import 'dart:async';
import 'dart:collection';

import 'package:firebase_core/firebase_core.dart';
// ignore: depend_on_referenced_packages
import 'package:firebase_core_platform_interface/test.dart';
import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/constants/profile_options.dart';
import 'package:seolleyeon/constants/yonsei_departments.dart';
import 'package:seolleyeon/features/onboarding/onboarding_route_args.dart';
import 'package:seolleyeon/features/onboarding/screens/basic_info_screen.dart';
import 'package:seolleyeon/features/onboarding/screens/department_screen.dart';
import 'package:seolleyeon/features/onboarding/screens/height_selection_screen.dart';
import 'package:seolleyeon/features/onboarding/screens/ideal_type/ideal_lifestyle_screen.dart';
import 'package:seolleyeon/features/onboarding/screens/ideal_type/ideal_personality_screen.dart';
import 'package:seolleyeon/features/onboarding/screens/interests_selection_screen.dart';
import 'package:seolleyeon/features/onboarding/screens/keyword_screen.dart';
import 'package:seolleyeon/features/onboarding/screens/lifestyle_screen.dart';
import 'package:seolleyeon/features/onboarding/screens/major_selection_screen.dart';
import 'package:seolleyeon/features/onboarding/screens/profile_qa_screen.dart';
import 'package:seolleyeon/features/onboarding/screens/self_introduction_screen.dart';
import 'package:seolleyeon/router/route_names.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _saveFailedTitle = '저장하지 못했어요';
const _retry = '다시 시도';
const _keepEditing = '계속 입력하기';
const _leaveUnsaved = '저장하지 않고 나가기';
const _ok = '확인';

/// Hosts a step above a root page, records every named route the step pushes
/// and the result the step pops with.
class _Host {
  final navigatorKey = GlobalKey<NavigatorState>();
  final pushed = <String>[];
  bool popped = false;
  Object? popResult;

  Future<void> open(WidgetTester tester, Widget step) async {
    await tester.pumpWidget(
      MaterialApp(
        navigatorKey: navigatorKey,
        home: const Scaffold(body: Text('root page')),
        onGenerateRoute: (settings) {
          pushed.add(settings.name ?? '');
          return MaterialPageRoute<void>(
            settings: settings,
            builder: (_) => Scaffold(body: Text('route ${settings.name}')),
          );
        },
      ),
    );
    unawaited(
      navigatorKey.currentState!
          .push(MaterialPageRoute<Object?>(builder: (_) => step))
          .then((result) {
            popped = true;
            popResult = result;
          }),
    );
    await _settle(tester);
  }
}

/// The injected load and save of a step. Saves are recorded and follow a
/// script: succeed by default, or fail / stay pending when told to.
class _Seams {
  Future<Map<String, dynamic>?> Function() load = () async => null;
  final saves = <Object?>[];
  final _script = Queue<Future<void> Function()>();

  void failNext() {
    _script.add(() async => throw StateError('permission-denied'));
  }

  Completer<void> holdNext() {
    final gate = Completer<void>();
    _script.add(() => gate.future);
    return gate;
  }

  Future<void> save(Object? args) {
    saves.add(args);
    if (_script.isEmpty) return Future<void>.value();
    return _script.removeFirst()();
  }
}

class _Step {
  _Step({
    required this.name,
    required this.build,
    required this.edit,
    required this.next,
    required this.nextRoute,
    required this.editedNextSave,
    required this.stored,
    this.storedSave,
    this.storedShown,
    Future<void> Function(WidgetTester tester, _Seams seams)? beforeNext,
    Finder Function()? nextWhenEmpty,
    Object? editedBackSave,
    this.nextNeedsValues = false,
  }) : beforeNext = beforeNext ?? edit,
       nextWhenEmpty = nextWhenEmpty ?? next,
       editedBackSave = editedBackSave ?? editedNextSave;

  final String name;
  final Widget Function(_Seams seams) build;

  /// Leaves the step with an unsaved change.
  final Future<void> Function(WidgetTester tester, _Seams seams) edit;

  /// Makes "next" possible (most steps: the same edit).
  final Future<void> Function(WidgetTester tester, _Seams seams) beforeNext;
  final Finder Function() next;

  /// The same button while the step shows no value (its label may differ).
  final Finder Function() nextWhenEmpty;

  /// The route "next" pushes; null when the step pops itself with a result.
  final String? nextRoute;
  final Object editedNextSave;
  final Object editedBackSave;

  /// A stored user document and what "next" saves when nothing was edited.
  final Map<String, dynamic> stored;
  final Object? storedSave;
  final Finder Function()? storedShown;

  /// "Next" cannot be pressed while the step shows no value (it validates
  /// its fields, has nothing to pick from, or is disabled when empty).
  final bool nextNeedsValues;
}

/// Bounded pumps: two of the steps run a repeating animation.
Future<void> _settle(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 600));
}

Future<void> _tap(WidgetTester tester, Finder finder) async {
  await tester.ensureVisible(finder);
  await tester.pump();
  await tester.tap(finder);
  await tester.pump();
}

/// The platform only moves between neighbouring lifecycle states.
void _pauseApp(WidgetTester tester) {
  for (final state in [
    AppLifecycleState.inactive,
    AppLifecycleState.hidden,
    AppLifecycleState.paused,
  ]) {
    tester.binding.handleAppLifecycleStateChanged(state);
  }
}

void _resumeApp(WidgetTester tester) {
  for (final state in [
    AppLifecycleState.hidden,
    AppLifecycleState.inactive,
    AppLifecycleState.resumed,
  ]) {
    tester.binding.handleAppLifecycleStateChanged(state);
  }
}

Future<void> _systemBack(WidgetTester tester) async {
  await tester.binding.handlePopRoute();
  await _settle(tester);
}

Future<void> _tapDialog(WidgetTester tester, String label) async {
  await tester.tap(find.text(label));
  await _settle(tester);
}

final String _department0 = YonseiDepartments.departmentsFor(
  'liberalArts',
).first;
final String _department1 = YonseiDepartments.departmentsFor('liberalArts')[1];
final String _keyword0 = profileKeywordOptions[0];
final String _keyword1 = profileKeywordOptions[1];

final List<_Step> _steps = [
  _Step(
    name: 'basic info',
    build: (s) => BasicInfoScreen(
      loadProfile: s.load,
      saveBasicInfo:
          ({
            required nickname,
            required gender,
            required region,
            required education,
            required height,
            required age,
            required grade,
            required isRa,
            required mbti,
            required loveLanguages,
            required relationship,
          }) => s.save('$nickname/$height/$gender/$age/$mbti'),
    ),
    edit: (tester, s) async {
      await tester.enterText(find.byType(TextField).at(0), 'neo');
      await tester.enterText(find.byType(TextField).at(1), '180');
      await tester.pump();
    },
    next: () => find.text('다음'),
    nextRoute: RouteNames.onboardingInterestsSelection,
    editedNextSave: 'neo/180/female/23/ENFJ',
    stored: {
      'onboarding': {
        'nickname': 'stored',
        'height': 168,
        'gender': 'male',
        'age': 25,
        'mbti': 'ISTP',
      },
    },
    storedSave: 'stored/168/male/25/ISTP',
    storedShown: () => find.text('stored'),
    nextNeedsValues: true,
  ),
  _Step(
    name: 'department',
    build: (s) => DepartmentScreen(
      initialMajor: 'liberalArts',
      loadProfile: s.load,
      saveDepartment: s.save,
    ),
    edit: (tester, s) => _tap(tester, find.text(_department0)),
    next: () => find.text('다음'),
    nextRoute: RouteNames.onboardingPhoto,
    editedNextSave: _department0,
    stored: {
      'onboarding': {'major': 'liberalArts', 'department': _department1},
    },
    storedSave: _department1,
    nextNeedsValues: true,
  ),
  _Step(
    name: 'height',
    build: (s) => HeightSelectionScreen(
      initialHeight: 175,
      loadProfile: s.load,
      saveHeight: s.save,
    ),
    edit: (tester, s) async {
      await tester.drag(find.byType(CupertinoPicker), const Offset(0, -96));
      await _settle(tester);
      await tester.pump(const Duration(seconds: 1));
    },
    next: () => find.text('완료'),
    nextRoute: null,
    editedNextSave: isNot(175),
    stored: {
      'onboarding': {'height': 168},
    },
    storedSave: 168,
    storedShown: () => find.text('168cm'),
  ),
  _Step(
    name: 'interests',
    build: (s) => InterestsSelectionScreen(
      loadInterests: () async {
        final profile = await s.load();
        final onboarding = profile?['onboarding'];
        if (onboarding is! Map) return const <String>[];
        return (onboarding['interests'] as List).cast<String>();
      },
      saveInterests: (interests) => s.save(interests.join(',')),
    ),
    // The same interest is listed in more than one place; the last one is
    // the chip in its category.
    edit: (tester, s) => _tap(tester, find.text('넷플릭스').last),
    next: () => find.text('다음'),
    nextRoute: RouteNames.onboardingLifestyle,
    editedNextSave: '넷플릭스',
    stored: {
      'onboarding': {
        'interests': ['넷플릭스'],
      },
    },
    storedSave: '넷플릭스',
  ),
  _Step(
    name: 'major',
    build: (s) => MajorSelectionScreen(loadProfile: s.load, saveMajor: s.save),
    // Picking a major saves and navigates at once, so the only unsaved state
    // is a pick whose save failed.
    edit: (tester, s) async {
      s.failNext();
      await _tap(tester, find.text('문과 계열'));
      await _settle(tester);
      await _tapDialog(tester, _ok);
      s.saves.clear();
    },
    beforeNext: (tester, s) async {},
    next: () => find.text('문과 계열'),
    nextRoute: RouteNames.onboardingDepartment,
    editedNextSave: 'liberalArts',
    stored: {
      'onboarding': {'major': 'science'},
    },
  ),
  _Step(
    name: 'self introduction',
    build: (s) => SelfIntroductionScreen(
      loadProfile: s.load,
      saveSelfIntroduction: s.save,
    ),
    edit: (tester, s) async {
      await tester.enterText(find.byType(TextField), 'hello there');
      await tester.pump();
    },
    next: () => find.text('다음'),
    nextWhenEmpty: () => find.text('그냥 넘어갈게요'),
    nextRoute: RouteNames.onboardingProfileQa,
    editedNextSave: 'hello there',
    stored: {
      'onboarding': {'selfIntroduction': 'stored intro'},
    },
    storedSave: 'stored intro',
    storedShown: () => find.text('stored intro'),
  ),
  _Step(
    name: 'ideal lifestyle',
    build: (s) => IdealLifestyleScreen(
      loadProfile: s.load,
      saveIdealLifestyle:
          ({
            required drinking,
            required smoking,
            required exercise,
            required religion,
          }) => s.save('$drinking/$smoking/$exercise/$religion'),
      skipIdealType: () => s.save('skip'),
    ),
    edit: (tester, s) =>
        _tap(tester, find.text(profileDrinkingOptions[0].label)),
    next: () => find.text('다음'),
    nextWhenEmpty: () => find.text('그냥 넘어갈게요'),
    nextRoute: RouteNames.onboardingIdealPersonality,
    editedNextSave: 'none/null/null/null',
    stored: {
      'idealType': {
        'preferredLifestyles': {'drinking': 'often'},
      },
    },
    storedSave: 'often/null/null/null',
  ),
  _Step(
    name: 'ideal personality',
    build: (s) => IdealPersonalityScreen(
      loadProfile: s.load,
      saveIdealPersonality: (keywords) => s.save('back:${keywords.join(',')}'),
      saveIdealPersonalityFinal: (keywords) =>
          s.save('final:${keywords.join(',')}'),
      skipIdealType: () => s.save('skip'),
    ),
    edit: (tester, s) => _tap(tester, find.text(_keyword0)),
    next: () => find.text('저장 (1/8)'),
    nextWhenEmpty: () => find.text('그냥 넘어갈게요'),
    nextRoute: RouteNames.onboardingAvatarSelect,
    editedNextSave: 'final:$_keyword0',
    editedBackSave: 'back:$_keyword0',
    stored: {
      'idealType': {
        'preferredPersonalities': [_keyword1],
      },
    },
    storedSave: 'final:$_keyword1',
  ),
  // The three steps below saved on every back, changed or not (FND of the
  // previous round): keyword could replace stored keywords with [] when back
  // was pressed before the read finished.
  _Step(
    name: 'keyword',
    build: (s) => KeywordScreen(
      loadProfile: s.load,
      saveKeywords: (keywords) => s.save(keywords.join(',')),
    ),
    edit: (tester, s) => _tap(tester, find.text(_keyword0)),
    next: () => find.text('저장 (1/8)'),
    nextRoute: RouteNames.onboardingIdealType,
    editedNextSave: _keyword0,
    stored: {
      'onboarding': {
        'keywords': [_keyword1],
      },
    },
    storedSave: _keyword1,
    // The save button is disabled while nothing is selected.
    nextNeedsValues: true,
  ),
  _Step(
    name: 'profile Q&A',
    build: (s) => ProfileQaScreen(
      loadProfile: s.load,
      saveProfileQa: (answers) => s.save(
        answers.map((a) => '${a['question']}=${a['answer']}').join(';'),
      ),
    ),
    edit: (tester, s) async {
      await tester.enterText(find.byType(TextField), 'my answer');
      await tester.pump();
    },
    next: () => find.text('다음'),
    nextWhenEmpty: () => find.text('그냥 넘어갈게요'),
    nextRoute: RouteNames.onboardingKeywords,
    editedNextSave: '${profileQuestionPrompts[0]}=my answer',
    stored: {
      'onboarding': {
        'profileQa': [
          {'question': profileQuestionPrompts[0], 'answer': 'stored answer'},
        ],
      },
    },
    storedSave: '${profileQuestionPrompts[0]}=stored answer',
    storedShown: () => find.text('stored answer'),
  ),
  _Step(
    name: 'lifestyle',
    build: (s) => LifestyleScreen(
      loadProfile: s.load,
      saveLifestyle:
          ({
            required drinking,
            required smoking,
            required exercise,
            required religion,
          }) => s.save('$drinking/$smoking/$exercise/$religion'),
    ),
    edit: (tester, s) =>
        _tap(tester, find.text(profileDrinkingOptions[0].label)),
    next: () => find.text('다음'),
    nextRoute: RouteNames.onboardingMajor,
    editedNextSave: 'none/null/null/null',
    stored: {
      'onboarding': {
        'lifestyle': {'drinking': 'often'},
      },
    },
    storedSave: 'often/null/null/null',
  ),
];

void _expectLeftForward(_Host host, _Step step, _Seams seams) {
  if (step.nextRoute != null) {
    expect(host.pushed, [step.nextRoute]);
  } else {
    expect(host.popped, isTrue);
    expect(host.popResult, seams.saves.last);
    expect(find.text('root page'), findsOneWidget);
  }
}

void _expectStillOnStep(_Host host) {
  expect(host.pushed, isEmpty);
  expect(host.popped, isFalse);
  expect(find.text('root page'), findsNothing);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUpAll(() async {
    setupFirebaseCoreMocks();
    if (Firebase.apps.isEmpty) {
      await Firebase.initializeApp();
    }
  });

  setUp(() {
    SharedPreferences.setMockInitialValues({});
  });

  for (final step in _steps) {
    group('${step.name} step', () {
      testWidgets('next saves once and navigates once', (tester) async {
        final host = _Host();
        final seams = _Seams();
        await host.open(tester, step.build(seams));

        await step.beforeNext(tester, seams);
        await _tap(tester, step.next());
        await _settle(tester);

        expect(seams.saves, [step.editedNextSave]);
        _expectLeftForward(host, step, seams);
        expect(tester.takeException(), isNull);
      });

      testWidgets('a second tap during a slow save neither saves nor '
          'navigates again', (tester) async {
        final host = _Host();
        final seams = _Seams();
        await host.open(tester, step.build(seams));

        await step.beforeNext(tester, seams);
        final gate = seams.holdNext();
        await _tap(tester, step.next());
        await tester.tap(step.next(), warnIfMissed: false);
        await tester.pump(const Duration(seconds: 3));

        expect(seams.saves, hasLength(1));
        _expectStillOnStep(host);

        gate.complete();
        await _settle(tester);

        expect(seams.saves, hasLength(1));
        _expectLeftForward(host, step, seams);
      });

      testWidgets('a failed save is reported and the button works again', (
        tester,
      ) async {
        final host = _Host();
        final seams = _Seams();
        await host.open(tester, step.build(seams));

        await step.beforeNext(tester, seams);
        seams.failNext();
        await _tap(tester, step.next());
        await _settle(tester);

        expect(find.text(_saveFailedTitle), findsOneWidget);
        expect(host.pushed, isEmpty);
        expect(host.popped, isFalse);
        expect(tester.takeException(), isNull);

        await _tapDialog(tester, _ok);
        await _tap(tester, step.next());
        await _settle(tester);

        expect(seams.saves, hasLength(2));
        expect(seams.saves.last, step.editedNextSave);
        _expectLeftForward(host, step, seams);
      });

      testWidgets('back after an edit saves, then leaves', (tester) async {
        final host = _Host();
        final seams = _Seams();
        await host.open(tester, step.build(seams));

        await step.edit(tester, seams);
        final gate = seams.holdNext();
        await _systemBack(tester);

        expect(seams.saves, [step.editedBackSave]);
        _expectStillOnStep(host);

        // A second back while the save is running starts nothing.
        await _systemBack(tester);
        expect(seams.saves, hasLength(1));

        gate.complete();
        await _settle(tester);

        expect(host.popped, isTrue);
        expect(find.text('root page'), findsOneWidget);
        expect(host.pushed, isEmpty);
      });

      testWidgets('back with a failed save keeps the step and what was '
          'entered', (tester) async {
        final host = _Host();
        final seams = _Seams();
        await host.open(tester, step.build(seams));

        await step.edit(tester, seams);
        seams.failNext();
        await _systemBack(tester);

        expect(find.text(_saveFailedTitle), findsOneWidget);
        expect(find.text(_leaveUnsaved), findsOneWidget);
        expect(host.popped, isFalse);
        expect(tester.takeException(), isNull);

        await _tapDialog(tester, _keepEditing);
        _expectStillOnStep(host);

        // The entered value is still there: "next" saves exactly it.
        await _tap(tester, step.next());
        await _settle(tester);

        expect(seams.saves.last, step.editedNextSave);
        _expectLeftForward(host, step, seams);
      });

      testWidgets('back with a failed save can be retried', (tester) async {
        final host = _Host();
        final seams = _Seams();
        await host.open(tester, step.build(seams));

        await step.edit(tester, seams);
        seams.failNext();
        await _systemBack(tester);
        expect(find.text(_saveFailedTitle), findsOneWidget);

        await _tapDialog(tester, _retry);

        expect(seams.saves, [step.editedBackSave, step.editedBackSave]);
        expect(host.popped, isTrue);
        expect(find.text('root page'), findsOneWidget);
      });

      testWidgets('back with a save that never finishes is not a dead '
          'button: the user may leave without saving', (tester) async {
        final host = _Host();
        final seams = _Seams();
        await host.open(tester, step.build(seams));

        await step.edit(tester, seams);
        seams.holdNext();
        await _systemBack(tester);
        _expectStillOnStep(host);

        await tester.pump(const Duration(seconds: 16));
        await _settle(tester);
        expect(find.text(_saveFailedTitle), findsOneWidget);

        // Dismissing the dialog with the system back button is not a choice
        // to leave.
        await _systemBack(tester);
        expect(find.text(_saveFailedTitle), findsNothing);
        _expectStillOnStep(host);

        seams.failNext();
        await _systemBack(tester);
        await _tapDialog(tester, _leaveUnsaved);

        expect(host.popped, isTrue);
        expect(find.text('root page'), findsOneWidget);
        if (step.nextRoute == null) {
          expect(host.popResult, isNull, reason: 'the height was not saved');
        }
        expect(tester.takeException(), isNull);
      });

      testWidgets('a save finishing after the screen is gone does nothing', (
        tester,
      ) async {
        final host = _Host();
        final seams = _Seams();
        await host.open(tester, step.build(seams));

        await step.beforeNext(tester, seams);
        final gate = seams.holdNext();
        await _tap(tester, step.next());

        await tester.pumpWidget(const SizedBox.shrink());
        gate.complete();
        await _settle(tester);

        expect(tester.takeException(), isNull);
        expect(host.pushed, isEmpty);
      });

      testWidgets('a save finishing while the app is paused navigates once '
          'after resume', (tester) async {
        final host = _Host();
        final seams = _Seams();
        await host.open(tester, step.build(seams));
        await step.beforeNext(tester, seams);
        final gate = seams.holdNext();
        await _tap(tester, step.next());

        _pauseApp(tester);
        gate.complete();
        await tester.pump();
        _resumeApp(tester);
        await _settle(tester);

        expect(seams.saves, hasLength(1));
        _expectLeftForward(host, step, seams);
        expect(tester.takeException(), isNull);
      });

      testWidgets('re-entering shows the stored values and leaving without '
          'an edit writes nothing', (tester) async {
        final host = _Host();
        final seams = _Seams()..load = () async => step.stored;
        await host.open(tester, step.build(seams));

        final storedShown = step.storedShown;
        if (storedShown != null) expect(storedShown(), findsWidgets);

        await _systemBack(tester);

        expect(seams.saves, isEmpty);
        expect(host.popped, isTrue);
        expect(find.text('root page'), findsOneWidget);
      });

      if (step.storedSave != null) {
        testWidgets('re-entering and pressing next before the stored values '
            'arrived saves the stored values, not the defaults', (
          tester,
        ) async {
          final host = _Host();
          final loaded = Completer<Map<String, dynamic>?>();
          final seams = _Seams()..load = () => loaded.future;
          await host.open(tester, step.build(seams));

          // Basic info validates its fields, the department step shows
          // nothing to pick from before the read and the keyword step keeps
          // its button disabled while empty: there "next" is pressed right
          // after the read.
          final nextNeedsValues = step.nextNeedsValues;
          if (nextNeedsValues) {
            loaded.complete(step.stored);
            await _settle(tester);
          }
          await _tap(
            tester,
            nextNeedsValues ? step.next() : step.nextWhenEmpty(),
          );
          if (!nextNeedsValues) {
            expect(seams.saves, isEmpty, reason: 'waits for the read');
            loaded.complete(step.stored);
          }
          await _settle(tester);

          expect(seams.saves, [step.storedSave]);
          _expectLeftForward(host, step, seams);
        });
      }

      testWidgets('back before the stored values arrived writes nothing', (
        tester,
      ) async {
        final host = _Host();
        final loaded = Completer<Map<String, dynamic>?>();
        final seams = _Seams()..load = () => loaded.future;
        await host.open(tester, step.build(seams));

        await _systemBack(tester);

        expect(seams.saves, isEmpty);
        expect(host.popped, isTrue);

        loaded.complete(step.stored);
        await _settle(tester);
        expect(seams.saves, isEmpty);
        expect(tester.takeException(), isNull);
      });

      testWidgets('a failed read of the stored values is not an unhandled '
          'error and does not block the step', (tester) async {
        final host = _Host();
        final seams = _Seams()
          ..load = () async => throw StateError('unavailable');
        await host.open(tester, step.build(seams));

        expect(tester.takeException(), isNull);

        await step.beforeNext(tester, seams);
        await _tap(tester, step.next());
        await _settle(tester);

        expect(seams.saves, [step.editedNextSave]);
        _expectLeftForward(host, step, seams);
      });
    });
  }

  group('edits made while the stored values are still loading', () {
    testWidgets('basic info keeps the edited field and takes the stored '
        'value for untouched fields', (tester) async {
      final host = _Host();
      final loaded = Completer<Map<String, dynamic>?>();
      final seams = _Seams()..load = () => loaded.future;
      final step = _steps.firstWhere((s) => s.name == 'basic info');
      await host.open(tester, step.build(seams));

      await tester.enterText(find.byType(TextField).at(0), 'typed first');
      await tester.pump();
      loaded.complete(step.stored);
      await _settle(tester);

      expect(find.text('typed first'), findsWidgets);
      expect(find.text('stored'), findsNothing);

      await _tap(tester, step.next());
      await _settle(tester);

      // Nickname: the newer edit. Height, gender, age, MBTI: stored values,
      // not the screen defaults.
      expect(seams.saves, ['typed first/168/male/25/ISTP']);
    });

    testWidgets('department keeps the picked department', (tester) async {
      final host = _Host();
      final loaded = Completer<Map<String, dynamic>?>();
      final seams = _Seams()..load = () => loaded.future;
      final step = _steps.firstWhere((s) => s.name == 'department');
      await host.open(tester, step.build(seams));

      await step.edit(tester, seams);
      loaded.complete(step.stored);
      await _settle(tester);
      await _tap(tester, step.next());
      await _settle(tester);

      expect(seams.saves, [_department0]);
    });

    testWidgets('self introduction keeps the typed text', (tester) async {
      final host = _Host();
      final loaded = Completer<Map<String, dynamic>?>();
      final seams = _Seams()..load = () => loaded.future;
      final step = _steps.firstWhere((s) => s.name == 'self introduction');
      await host.open(tester, step.build(seams));

      await step.edit(tester, seams);
      loaded.complete(step.stored);
      await _settle(tester);

      expect(find.text('hello there'), findsWidgets);
      await _tap(tester, step.next());
      await _settle(tester);
      expect(seams.saves, ['hello there']);
    });

    testWidgets('interests keeps the picked interests', (tester) async {
      final host = _Host();
      final loaded = Completer<Map<String, dynamic>?>();
      final seams = _Seams()..load = () => loaded.future;
      final step = _steps.firstWhere((s) => s.name == 'interests');
      await host.open(tester, step.build(seams));

      await step.edit(tester, seams);
      loaded.complete({
        'onboarding': {
          'interests': ['와인'],
        },
      });
      await _settle(tester);
      await _tap(tester, step.next());
      await _settle(tester);

      expect(seams.saves, ['넷플릭스']);
    });
  });

  group('ideal type steps: save, back and skip share one guard', () {
    for (final name in ['ideal lifestyle', 'ideal personality']) {
      testWidgets('$name: skip during a running save does nothing', (
        tester,
      ) async {
        final host = _Host();
        final seams = _Seams();
        final step = _steps.firstWhere((s) => s.name == name);
        await host.open(tester, step.build(seams));

        await step.edit(tester, seams);
        final gate = seams.holdNext();
        await _tap(tester, step.next());
        await tester.tap(find.text('건너뛰고 다음에 할래요'), warnIfMissed: false);
        await tester.pump();
        await _systemBack(tester);

        expect(seams.saves, hasLength(1));
        _expectStillOnStep(host);

        gate.complete();
        await _settle(tester);
        expect(host.pushed, [step.nextRoute]);
      });

      testWidgets('$name: a failed skip is reported and can be repeated', (
        tester,
      ) async {
        final host = _Host();
        final seams = _Seams();
        final step = _steps.firstWhere((s) => s.name == name);
        await host.open(tester, step.build(seams));

        seams.failNext();
        await _tap(tester, find.text('건너뛰고 다음에 할래요'));
        await _settle(tester);
        expect(find.text(_saveFailedTitle), findsOneWidget);
        expect(host.pushed, isEmpty);

        await _tapDialog(tester, _ok);
        await _tap(tester, find.text('건너뛰고 다음에 할래요'));
        await _settle(tester);

        expect(seams.saves, ['skip', 'skip']);
        expect(host.pushed, [RouteNames.onboardingAvatarSelect]);
      });

      testWidgets('$name: a skip that never finishes releases the buttons', (
        tester,
      ) async {
        final host = _Host();
        final seams = _Seams();
        final step = _steps.firstWhere((s) => s.name == name);
        await host.open(tester, step.build(seams));

        seams.holdNext();
        await _tap(tester, find.text('건너뛰고 다음에 할래요'));
        await tester.pump(const Duration(seconds: 16));
        await _settle(tester);
        expect(find.text(_saveFailedTitle), findsOneWidget);

        await _tapDialog(tester, _ok);
        await _systemBack(tester);
        expect(host.popped, isTrue);
      });
    }
  });

  group('interests prerequisite repair', () {
    testWidgets('a save that never finishes is reported and the back button '
        'works again', (tester) async {
      final host = _Host();
      var saves = 0;
      await host.open(
        tester,
        InterestsSelectionScreen(
          mode: InterestsSelectionMode.prerequisiteRepair,
          loadInterests: () async => const ['넷플릭스'],
          saveInterests: (_) {
            saves += 1;
            return Completer<void>().future;
          },
        ),
      );

      await _tap(tester, find.text('관심사 등록 완료'));
      await _systemBack(tester);
      expect(host.popped, isFalse, reason: 'the save owns the navigation');

      await tester.pump(const Duration(seconds: 16));
      await _settle(tester);

      expect(saves, 1);
      expect(find.text('관심사를 저장하지 못했어요. 다시 시도해주세요.'), findsOneWidget);

      await _systemBack(tester);
      expect(host.popped, isTrue);
      expect(host.popResult, isNull);
    });
  });

  // The three steps fixed in the previous round left the step on back even
  // when the save had failed. That silently dropped what the user entered;
  // the contract is now the same as for the other steps. Since the round
  // after that they also track a baseline: back saves only what was changed.
  group('steps fixed earlier: back no longer leaves on a failed save', () {
    final builders = <String, Widget Function(Future<void> Function() save)>{
      'keyword': (save) => KeywordScreen(saveKeywords: (_) => save()),
      'profile Q&A': (save) => ProfileQaScreen(saveProfileQa: (_) => save()),
      'lifestyle': (save) => LifestyleScreen(
        saveLifestyle:
            ({
              required drinking,
              required smoking,
              required exercise,
              required religion,
            }) => save(),
      ),
    };
    final edits = <String, Future<void> Function(WidgetTester tester)>{
      'keyword': (tester) => _tap(tester, find.text(_keyword0)),
      'profile Q&A': (tester) async {
        await tester.enterText(find.byType(TextField), 'my answer');
        await tester.pump();
      },
      'lifestyle': (tester) =>
          _tap(tester, find.text(profileDrinkingOptions[0].label)),
    };

    for (final entry in builders.entries) {
      testWidgets('${entry.key}: stays, then leaves only on an explicit '
          'choice', (tester) async {
        final host = _Host();
        var saves = 0;
        await host.open(
          tester,
          entry.value(() async {
            saves += 1;
            throw StateError('permission-denied');
          }),
        );

        await edits[entry.key]!(tester);
        await _systemBack(tester);

        expect(find.text(_saveFailedTitle), findsOneWidget);
        expect(host.popped, isFalse);
        expect(tester.takeException(), isNull);

        await _tapDialog(tester, _retry);
        expect(saves, 2);
        expect(find.text(_saveFailedTitle), findsOneWidget);
        expect(host.popped, isFalse);

        await _tapDialog(tester, _keepEditing);
        _expectStillOnStep(host);

        await _systemBack(tester);
        await _tapDialog(tester, _leaveUnsaved);
        expect(host.popped, isTrue);
        expect(find.text('root page'), findsOneWidget);
      });

      testWidgets('${entry.key}: a successful save on back leaves', (
        tester,
      ) async {
        final host = _Host();
        var saves = 0;
        await host.open(
          tester,
          entry.value(() async {
            saves += 1;
          }),
        );

        await edits[entry.key]!(tester);
        await _systemBack(tester);

        expect(saves, 1);
        expect(host.popped, isTrue);
        expect(find.text(_saveFailedTitle), findsNothing);
      });

      testWidgets('${entry.key}: back without a change writes nothing and '
          'shows no failure, even when a write would fail', (tester) async {
        final host = _Host();
        var saves = 0;
        await host.open(
          tester,
          entry.value(() async {
            saves += 1;
            throw StateError('permission-denied');
          }),
        );

        await _systemBack(tester);

        expect(saves, 0);
        expect(find.text(_saveFailedTitle), findsNothing);
        expect(host.popped, isTrue);
        expect(find.text('root page'), findsOneWidget);
        expect(tester.takeException(), isNull);
      });

      // A lifestyle option cannot be deselected, so there is nothing to undo.
      if (entry.key != 'lifestyle') {
        testWidgets('${entry.key}: an edit that is undone again is not a '
            'change', (tester) async {
          final host = _Host();
          var saves = 0;
          await host.open(
            tester,
            entry.value(() async {
              saves += 1;
            }),
          );

          await edits[entry.key]!(tester);
          if (entry.key == 'profile Q&A') {
            await tester.enterText(find.byType(TextField), '');
            await tester.pump();
          } else {
            // Tapping a selected keyword again deselects it.
            await edits[entry.key]!(tester);
          }
          await _systemBack(tester);

          expect(saves, 0);
          expect(host.popped, isTrue);
        });
      }
    }

    testWidgets('keyword: back before the stored keywords arrived does not '
        'replace them with an empty list', (tester) async {
      final host = _Host();
      final loaded = Completer<Map<String, dynamic>?>();
      final saved = <List<String>>[];
      await host.open(
        tester,
        KeywordScreen(
          loadProfile: () => loaded.future,
          saveKeywords: (keywords) async => saved.add(keywords),
        ),
      );

      await _systemBack(tester);
      expect(host.popped, isTrue);

      loaded.complete({
        'onboarding': {
          'keywords': [_keyword1],
        },
      });
      await _settle(tester);

      expect(saved, isEmpty, reason: 'the old code wrote [] here');
      expect(tester.takeException(), isNull);
    });
  });
}
