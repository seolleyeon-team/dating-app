import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';

import 'core/constants/app_colors.dart';
import 'services/screen_security_service.dart';
import 'services/navigation_service.dart';
import 'services/push_notification_service.dart';
import 'router/app_router.dart';
import 'router/route_names.dart';
import 'providers/auth_provider.dart';
import 'providers/theme_provider.dart';
import 'features/account_sanction/services/account_sanction_monitor.dart';
import 'features/account_sanction/widgets/account_sanction_gate.dart';
import 'features/chat/providers/chat_unread_provider.dart';
import 'features/chat/services/chat_service.dart';
import 'features/community/providers/community_provider.dart';
import 'features/event/meeting_icebreaker/services/meeting_icebreaker_deep_link_handler.dart';
import 'features/onboarding/services/avatar_generation_session_controller.dart';
import 'features/onboarding/widgets/avatar_ready_banner_overlay.dart';
import 'services/current_route_observer.dart';
import 'shared/utils/release_build_guards.dart';
import 'shared/widgets/app_compatibility_gate.dart';
import 'shared/widgets/app_privacy_splash_overlay.dart';

/// 설레연 앱 (MaterialApp 루트 + Provider 등록)
class SeolleyeonApp extends StatefulWidget {
  const SeolleyeonApp({super.key});

  static const String fontFamily = 'NanumSquareRound';

  static const Color primaryColor = Color(0xFFFF6B8A);
  static const Color backgroundColor = Color(0xFFFAFAFA);

  @override
  State<SeolleyeonApp> createState() => _SeolleyeonAppState();
}

class _SeolleyeonAppState extends State<SeolleyeonApp> {
  // Internal-only build switch used to make the physical-device App Review
  // recording. A release build ignores the define (ReleaseBuildGuards), so
  // store binaries always keep the protection.
  static const _allowQaScreenCapture = ReleaseBuildGuards.allowQaScreenCapture;

  /// 아바타 완료 배너의 "지금 온보딩 구간인가" 판단에 쓰는 라우트 관측자.
  final CurrentRouteObserver _routeObserver = CurrentRouteObserver();

  @override
  void initState() {
    super.initState();
    PushNotificationService.instance.initialize();
    if (!_allowQaScreenCapture) {
      ScreenSecurityService.instance.enableProtection();
    }

    // 앱이 완전히 종료된 상태에서 미팅 룰렛 알림으로 열린 경우,
    // navigator가 준비될 때까지 보류된 알림을 첫 프레임 이후에 이어서 처리한다.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      MeetingIcebreakerDeepLinkHandler.instance.flushPending();
    });
  }

  @override
  Widget build(BuildContext context) {
    return MultiProvider(
      providers: [
        ChangeNotifierProvider<ThemeProvider>(create: (_) => ThemeProvider()),
        ChangeNotifierProvider<AuthProvider>(create: (_) => AuthProvider()),
        // P1-4: follows the signed-in app user. A logout or an account switch
        // clears the previous account's posts, cursors and "my post" marks at
        // once (bindUser), before any new feed request; the provider also
        // re-checks the account on every request as a second line.
        ChangeNotifierProxyProvider<AuthProvider, CommunityProvider>(
          create: (_) => CommunityProvider(),
          update: (_, auth, provider) =>
              (provider ?? CommunityProvider())..bindUser(auth.appUserId),
        ),
        // P0-2: the ONE chat unread source for every tab badge and chat-list
        // row. Follows the signed-in app user; logout (appUserId == null)
        // cancels its room subscription and clears the state.
        ChangeNotifierProxyProvider<AuthProvider, ChatUnreadProvider>(
          create: (_) =>
              ChatUnreadProvider(roomsSource: ChatService().roomsUnreadSource),
          update: (_, auth, provider) =>
              (provider ??
                    ChatUnreadProvider(
                      roomsSource: ChatService().roomsUnreadSource,
                    ))
                ..bindUser(auth.appUserId),
        ),
        // Follows the signed-in account's own users document for as long as
        // the app runs: a sanction applied while the app is in use reaches
        // the user at once (AccountSanctionGate below). Bound to an attached
        // session only; a cached id never opens the listener.
        ChangeNotifierProxyProvider<AuthProvider, AccountSanctionMonitor>(
          create: (_) => AccountSanctionMonitor(),
          update: (_, auth, monitor) =>
              (monitor ?? AccountSanctionMonitor())
                ..bindUser(auth.isAuthenticated ? auth.appUserId : null),
        ),
        // 온보딩 전체에 걸쳐 아바타 생성을 지켜보는 세션. 리스너는 온보딩 라우트에
        // 들어올 때 오버레이가 시작하고, 벗어나면 멈춘다.
        ChangeNotifierProvider<AvatarGenerationSessionController>(
          create: (_) => AvatarGenerationSessionController(),
        ),
      ],
      child: Consumer<ThemeProvider>(
        builder: (context, themeProvider, _) {
          return MaterialApp(
            navigatorKey: NavigationService.navigatorKey,
            title: '설레연',
            debugShowCheckedModeBanner: false,
            themeMode: themeProvider.themeMode,
            theme: _buildLightTheme(),
            darkTheme: _buildDarkTheme(),
            initialRoute: RouteNames.splash,
            onGenerateRoute: AppRouter.generateRoute,
            navigatorObservers: [_routeObserver],
            builder: (context, child) {
              final theme = Theme.of(context);
              final fallback =
                  theme.textTheme.bodyMedium ??
                  const TextStyle(decoration: TextDecoration.none);

              // builder 는 Navigator 위다. 여기서 덮으면 딥링크로 push 된
              // 라우트든 푸시 알림이 밀어넣은 라우트든 전부 아래에 깔린다.
              return AppCompatibilityGate(
                onSignOut: () => context.read<AuthProvider>().logout(),
                // The sanction gate sits INSIDE the compatibility gate: an
                // unsupported build is told to update first, and the
                // required-update screen covers the sanction screen too.
                child: AccountSanctionGate(
                  monitor: context.read<AccountSanctionMonitor>(),
                  navigatorKey: NavigationService.navigatorKey,
                  currentRouteName: _routeObserver.currentRouteName,
                  onSanctionChanged: (document) => context
                      .read<AuthProvider>()
                      .applyOwnAccountDocument(document),
                  child: AppPrivacySplashOverlay(
                    child: DefaultTextStyle(
                      style: fallback.copyWith(decoration: TextDecoration.none),
                      // 아바타 완료 배너: Navigator 위라 온보딩 화면 전환에
                      // 살아남고, 화면별 Scaffold 에 묶이지 않는다.
                      child: AvatarReadyBannerOverlay(
                        controller: context
                            .read<AvatarGenerationSessionController>(),
                        currentRouteName: _routeObserver.currentRouteName,
                        child: child ?? const SizedBox.shrink(),
                      ),
                    ),
                  ),
                ),
              );
            },
          );
        },
      ),
    );
  }

  ThemeData _buildLightTheme() {
    return ThemeData(
      useMaterial3: true,
      primaryColor: SeolleyeonApp.primaryColor,
      fontFamily: SeolleyeonApp.fontFamily,
      brightness: Brightness.light,
      textTheme: _textThemeWithoutUnderline(
        _applyFontWeight(
          ThemeData.light().textTheme.apply(
            fontFamily: SeolleyeonApp.fontFamily,
          ),
        ),
      ),
      colorScheme: const ColorScheme.light(
        primary: SeolleyeonApp.primaryColor,
        secondary: SeolleyeonApp.primaryColor,
        surface: SeolleyeonApp.backgroundColor,
      ),
      scaffoldBackgroundColor: SeolleyeonApp.backgroundColor,
      appBarTheme: AppBarTheme(
        backgroundColor: SeolleyeonApp.backgroundColor,
        foregroundColor: const Color(0xFF0F172A),
        elevation: 0,
        titleTextStyle: TextStyle(
          fontFamily: SeolleyeonApp.fontFamily,
          fontWeight: FontWeight.w700,
          fontSize: 18,
          color: const Color(0xFF0F172A),
        ),
      ),
      inputDecorationTheme: InputDecorationTheme(
        hintStyle: TextStyle(fontFamily: SeolleyeonApp.fontFamily),
        labelStyle: TextStyle(fontFamily: SeolleyeonApp.fontFamily),
        floatingLabelStyle: TextStyle(fontFamily: SeolleyeonApp.fontFamily),
      ),
      elevatedButtonTheme: ElevatedButtonThemeData(
        style: ElevatedButton.styleFrom(
          textStyle: TextStyle(fontFamily: SeolleyeonApp.fontFamily),
        ),
      ),
      textButtonTheme: TextButtonThemeData(
        style: TextButton.styleFrom(
          textStyle: TextStyle(fontFamily: SeolleyeonApp.fontFamily),
        ),
      ),
      outlinedButtonTheme: OutlinedButtonThemeData(
        style: OutlinedButton.styleFrom(
          textStyle: TextStyle(fontFamily: SeolleyeonApp.fontFamily),
        ),
      ),
      cupertinoOverrideTheme: CupertinoThemeData(
        primaryColor: SeolleyeonApp.primaryColor,
        brightness: Brightness.light,
        scaffoldBackgroundColor: SeolleyeonApp.backgroundColor,
        textTheme: CupertinoThemeData(brightness: Brightness.light).textTheme
            .copyWith(
              textStyle: CupertinoThemeData(brightness: Brightness.light)
                  .textTheme
                  .textStyle
                  .copyWith(fontFamily: SeolleyeonApp.fontFamily),
              navTitleTextStyle:
                  CupertinoThemeData(brightness: Brightness.light)
                      .textTheme
                      .navTitleTextStyle
                      .copyWith(
                        fontFamily: SeolleyeonApp.fontFamily,
                        fontWeight: FontWeight.w600,
                      ),
              navLargeTitleTextStyle:
                  CupertinoThemeData(brightness: Brightness.light)
                      .textTheme
                      .navLargeTitleTextStyle
                      .copyWith(
                        fontFamily: SeolleyeonApp.fontFamily,
                        fontWeight: FontWeight.w700,
                      ),
            ),
      ),
      pageTransitionsTheme: const PageTransitionsTheme(
        builders: {
          TargetPlatform.android: CupertinoPageTransitionsBuilder(),
          TargetPlatform.iOS: CupertinoPageTransitionsBuilder(),
        },
      ),
      extensions: const <ThemeExtension>[SeolThemeColors.light],
    );
  }

  ThemeData _buildDarkTheme() {
    const darkBg = AppColorsDark.background;
    const darkSurface = AppColorsDark.surface;
    const darkText = AppColorsDark.textPrimary;
    const darkPrimary = AppColorsDark.primary;

    return ThemeData(
      useMaterial3: true,
      primaryColor: darkPrimary,
      fontFamily: SeolleyeonApp.fontFamily,
      brightness: Brightness.dark,
      textTheme: _textThemeWithoutUnderline(
        _applyFontWeight(
          ThemeData.dark().textTheme.apply(
            fontFamily: SeolleyeonApp.fontFamily,
            bodyColor: darkText,
            displayColor: darkText,
          ),
        ),
      ),
      colorScheme: const ColorScheme.dark(
        primary: darkPrimary,
        secondary: AppColorsDark.primaryLight,
        surface: darkSurface,
        error: AppColorsDark.error,
        onPrimary: Color(0xFFF0E8ED),
        onSurface: darkText,
      ),
      scaffoldBackgroundColor: darkBg,
      appBarTheme: AppBarTheme(
        backgroundColor: darkSurface,
        foregroundColor: darkText,
        elevation: 0,
        titleTextStyle: TextStyle(
          fontFamily: SeolleyeonApp.fontFamily,
          fontWeight: FontWeight.w700,
          fontSize: 18,
          color: darkText,
        ),
      ),
      inputDecorationTheme: InputDecorationTheme(
        hintStyle: TextStyle(
          fontFamily: SeolleyeonApp.fontFamily,
          color: AppColorsDark.textHint,
        ),
        labelStyle: TextStyle(
          fontFamily: SeolleyeonApp.fontFamily,
          color: AppColorsDark.textSecondary,
        ),
        floatingLabelStyle: TextStyle(fontFamily: SeolleyeonApp.fontFamily),
      ),
      elevatedButtonTheme: ElevatedButtonThemeData(
        style: ElevatedButton.styleFrom(
          backgroundColor: darkPrimary,
          foregroundColor: const Color(0xFFF0E8ED),
          textStyle: TextStyle(fontFamily: SeolleyeonApp.fontFamily),
        ),
      ),
      textButtonTheme: TextButtonThemeData(
        style: TextButton.styleFrom(
          textStyle: TextStyle(fontFamily: SeolleyeonApp.fontFamily),
        ),
      ),
      outlinedButtonTheme: OutlinedButtonThemeData(
        style: OutlinedButton.styleFrom(
          foregroundColor: darkPrimary,
          side: const BorderSide(color: darkPrimary),
          textStyle: TextStyle(fontFamily: SeolleyeonApp.fontFamily),
        ),
      ),
      cupertinoOverrideTheme: CupertinoThemeData(
        primaryColor: darkPrimary,
        brightness: Brightness.dark,
        scaffoldBackgroundColor: darkBg,
        barBackgroundColor: darkSurface.withValues(alpha: 0.9),
        textTheme: CupertinoThemeData(brightness: Brightness.dark).textTheme
            .copyWith(
              textStyle: CupertinoThemeData(brightness: Brightness.dark)
                  .textTheme
                  .textStyle
                  .copyWith(
                    fontFamily: SeolleyeonApp.fontFamily,
                    color: darkText,
                  ),
              navTitleTextStyle: CupertinoThemeData(brightness: Brightness.dark)
                  .textTheme
                  .navTitleTextStyle
                  .copyWith(
                    fontFamily: SeolleyeonApp.fontFamily,
                    fontWeight: FontWeight.w600,
                    color: darkText,
                  ),
              navLargeTitleTextStyle:
                  CupertinoThemeData(brightness: Brightness.dark)
                      .textTheme
                      .navLargeTitleTextStyle
                      .copyWith(
                        fontFamily: SeolleyeonApp.fontFamily,
                        fontWeight: FontWeight.w700,
                        color: darkText,
                      ),
            ),
      ),
      dialogTheme: const DialogThemeData(
        backgroundColor: darkSurface,
        titleTextStyle: TextStyle(
          fontFamily: 'NanumSquareRound',
          fontSize: 18,
          fontWeight: FontWeight.w600,
          color: darkText,
        ),
        contentTextStyle: TextStyle(
          fontFamily: 'NanumSquareRound',
          fontSize: 14,
          color: AppColorsDark.textSecondary,
        ),
      ),
      bottomSheetTheme: const BottomSheetThemeData(
        backgroundColor: darkSurface,
      ),
      pageTransitionsTheme: const PageTransitionsTheme(
        builders: {
          TargetPlatform.android: CupertinoPageTransitionsBuilder(),
          TargetPlatform.iOS: CupertinoPageTransitionsBuilder(),
        },
      ),
      extensions: const <ThemeExtension>[SeolThemeColors.dark],
    );
  }
}

/// 제목·헤드라인은 더 굵게, 본문·라벨은 한 단계만 (가독성)
TextTheme _applyFontWeight(TextTheme base) {
  TextStyle bump(TextStyle? s, int steps) {
    if (s == null) return const TextStyle();
    final w = s.fontWeight ?? FontWeight.w400;
    final nextValue = (w.value + (steps * 100)).clamp(100, 900);
    return s.copyWith(fontWeight: FontWeight(nextValue));
  }

  return TextTheme(
    displayLarge: bump(base.displayLarge, 2),
    displayMedium: bump(base.displayMedium, 2),
    displaySmall: bump(base.displaySmall, 2),
    headlineLarge: bump(base.headlineLarge, 2),
    headlineMedium: bump(base.headlineMedium, 2),
    headlineSmall: bump(base.headlineSmall, 2),
    titleLarge: bump(base.titleLarge, 2),
    titleMedium: bump(base.titleMedium, 2),
    titleSmall: bump(base.titleSmall, 1),
    bodyLarge: bump(base.bodyLarge, 1),
    bodyMedium: bump(base.bodyMedium, 1),
    bodySmall: bump(base.bodySmall, 1),
    labelLarge: bump(base.labelLarge, 1),
    labelMedium: bump(base.labelMedium, 1),
    labelSmall: bump(base.labelSmall, 0),
  );
}

/// 텍스트 테마 전체에 밑줄 제거 적용
TextTheme _textThemeWithoutUnderline(TextTheme base) {
  TextStyle noUnderline(TextStyle? s) => s == null
      ? const TextStyle(decoration: TextDecoration.none)
      : s.copyWith(decoration: TextDecoration.none);

  return TextTheme(
    displayLarge: noUnderline(base.displayLarge),
    displayMedium: noUnderline(base.displayMedium),
    displaySmall: noUnderline(base.displaySmall),
    headlineLarge: noUnderline(base.headlineLarge),
    headlineMedium: noUnderline(base.headlineMedium),
    headlineSmall: noUnderline(base.headlineSmall),
    titleLarge: noUnderline(base.titleLarge),
    titleMedium: noUnderline(base.titleMedium),
    titleSmall: noUnderline(base.titleSmall),
    bodyLarge: noUnderline(base.bodyLarge),
    bodyMedium: noUnderline(base.bodyMedium),
    bodySmall: noUnderline(base.bodySmall),
    labelLarge: noUnderline(base.labelLarge),
    labelMedium: noUnderline(base.labelMedium),
    labelSmall: noUnderline(base.labelSmall),
  );
}
