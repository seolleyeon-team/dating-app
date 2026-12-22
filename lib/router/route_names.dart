/// 라우트 이름 상수 (흐름도 단일 소스)
class RouteNames {
  RouteNames._();

  // Auth
  static const String splash = '/';
  static const String login = '/login';

  /// Legacy alias. Old deep links/pushes may still target it; it now resolves
  /// to the primary email login screen (Kakao never authenticates).
  static const String kakaoAuth = '/kakao-auth';
  static const String terms = '/terms';
  static const String adultVerification = '/adult-verification';
  static const String studentVerification = '/student-verification';
  static const String playReviewAccess = '/play-review-access';

  /// A sanctioned account, or a sign-in / registration refused for a
  /// sanction. The appeal ticket of a refusal travels in the route ARGUMENTS
  /// only (memory), never in this name.
  static const String accountSanction = '/account-sanction';

  /// Post-auth Kakao friend connection (아는 사람 추천 차단). Not a login.
  static const String kakaoFriendConnect = '/kakao-friend-connect';

  // Onboarding
  static const String onboardingBasicInfo = '/onboarding/basic-info';
  static const String onboardingInterestsSelection =
      '/onboarding/interests-selection';
  static const String onboardingLifestyle = '/onboarding/lifestyle';
  static const String onboardingMajor = '/onboarding/major';
  static const String onboardingDepartment = '/onboarding/department';

  /// 기존 사용자의 생활권 보충 (전체 온보딩 재진행 아님).
  static const String campusLifeZoneRepair = '/onboarding/campus-life-zone';
  static const String onboardingPhoto = '/onboarding/photo';
  static const String onboardingSelfIntro = '/onboarding/self-intro';
  static const String onboardingProfileQa = '/onboarding/profile-qa';
  static const String onboardingKeywords = '/onboarding/keywords';
  static const String onboardingIdealType = '/onboarding/ideal-type';
  static const String onboardingHeightSelection =
      '/onboarding/height-selection';
  static const String onboardingIdealHeightRange =
      '/onboarding/ideal-height-range';
  static const String onboardingIdealAge = '/onboarding/ideal/age';
  static const String onboardingIdealHeight = '/onboarding/ideal/height';
  static const String onboardingIdealMbti = '/onboarding/ideal/mbti';
  static const String onboardingIdealDepartment =
      '/onboarding/ideal/department';
  static const String onboardingIdealPersonality =
      '/onboarding/ideal/personality';
  static const String onboardingIdealLifestyle = '/onboarding/ideal/lifestyle';
  static const String onboardingInterests = '/onboarding/interests';

  /// 온보딩 마지막 단계. 생성이 끝났으면 아바타 후보를 고르고, 아직이면 여기서
  /// 기다린다. 승인 후에만 `completeOnboarding` 이 호출된다.
  static const String onboardingAvatarSelect = '/onboarding/avatar-select';

  /// 신규 가입 온보딩을 구성하는 canonical 라우트 집합.
  ///
  /// 아바타 완료 배너의 노출 조건과 세션 컨트롤러의 시작/정지가 이 집합을 본다.
  /// 문자열 prefix 로 판정하면 `/onboarding/` 아래에 있지만 온보딩이 아닌 보수
  /// 라우트([campusLifeZoneRepair])가 새므로 명시적으로 나열한다.
  static const Set<String> onboardingStepRoutes = <String>{
    onboardingBasicInfo,
    onboardingInterestsSelection,
    onboardingLifestyle,
    onboardingMajor,
    onboardingDepartment,
    onboardingPhoto,
    onboardingSelfIntro,
    onboardingProfileQa,
    onboardingKeywords,
    onboardingIdealType,
    onboardingHeightSelection,
    onboardingIdealHeightRange,
    onboardingIdealAge,
    onboardingIdealHeight,
    onboardingIdealMbti,
    onboardingIdealDepartment,
    onboardingIdealPersonality,
    onboardingIdealLifestyle,
    onboardingInterests,
    onboardingAvatarSelect,
  };

  /// 라우트가 신규 가입 온보딩 구간에 속하는지.
  static bool isOnboardingRoute(String? name) {
    if (name == null) return false;
    return onboardingStepRoutes.contains(name);
  }

  // Tutorial
  static const String tutorial = '/tutorial';
  static const String welcomeTutorial = '/tutorial/welcome';
  static const String todaysMatchTutorial = '/tutorial/todays-match';
  static const String aiTasteButtonTutorial = '/tutorial/ai-taste-button';
  static const String aiTasteTraining = '/tutorial/ai-taste-training';
  static const String aiTasteTrainingTutorial =
      '/tutorial/ai-taste-training-tutorial';
  static const String slotMachineTutorial = '/tutorial/slot-machine';
  static const String promiseAgreementTutorial = '/tutorial/promise-agreement';
  static const String seasonMeetingIntro = '/tutorial/season-meeting-intro';
  static const String bambooForestIntroTutorial =
      '/tutorial/bamboo-forest-intro';
  static const String bambooForestSafetyTutorial =
      '/tutorial/bamboo-forest-safety';
  static const String bambooForestWriteTutorial =
      '/tutorial/bamboo-forest-write';

  // Main (탭 루트)
  static const String main = '/main';
  static const String matching = '/matching';
  static const String community = '/community';
  static const String event = '/event';
  static const String chat = '/chat';
  static const String profile = '/profile';

  // Matching (1:1)
  static const String mysteryCard = '/matching/mystery-card';
  static const String profileDiscovery = '/matching/profile-discovery';
  static const String aiMatchCard = '/matching/ai-match-card';
  static const String profileSpecificDetail =
      '/matching/profile-specific-detail';
  static const String profileDetail = '/matching/profile-detail';
  static const String profileExpanded = '/matching/profile-expanded';
  static const String aiPreference = '/matching/ai-preference';

  // Chat
  static const String premiumChatList = '/chat/list';
  static const String chatRoom = '/chat/room';
  static const String supportUserDirectory = '/chat/support-users';
  static const String groupChat = '/chat/group';
  static const String safetyStampFollowUp = '/chat/safety-stamp-follow-up';

  // Community (대나무숲)
  static const String postDetail = '/community/post';
  static const String postWrite = '/community/write';

  // Profile (내 페이지)
  static const String myPage = '/profile/my-page';
  static const String heartCharge = '/profile/charge';
  static const String friendsList = '/profile/friends';
  static const String profileEdit = '/profile/edit';
  static const String receivedHearts = '/profile/hearts';
  static const String sentHearts = '/profile/sent-hearts';
  static const String settings = '/profile/settings';
  static const String accountManagement = '/profile/account-management';
  static const String consentSettings = '/profile/consent-settings';
  static const String privacyRightsInquiry = '/profile/privacy-rights-inquiry';
  static const String notificationSettings = '/profile/notification-settings';
  static const String safetyStampLogs = '/profile/safety-stamp-logs';
  static const String contactBlock = '/profile/contact-block';
  static const String kakaoFriendMessageTest =
      '/profile/kakao-friend-message-test';
  static const String asksInbox = '/profile/asks-inbox';
  static const String termsWebview = '/profile/terms-webview';
  static const String faq = '/profile/faq';
  static const String inquiry = '/profile/inquiry';

  static const String notifications = '/notifications';
  static const String issueReport = '/profile/issue-report';

  // Event
  static const String teamSetup = '/event/team-setup';
  static const String eventAddFriend = '/event/add-friend';
  static const String eventTeamFriendPicker = '/event/team-friend-picker';
  static const String eventTeamInviteResponse = '/event/team-invite-response';
  static const String seasonMeetingRoulette = '/event/season-meeting-roulette';
  static const String seasonMeetingPaymentGuide =
      '/event/season-meeting-payment-guide';
  static const String matchResult = '/event/match-result';
  static const String randomMathcingWait =
      '/event/random-matching-wait'; // 신청 내역 (typo 유지)
  static const String threeVsThreeMatch = '/event/three-vs-three-match';
  static const String teamRequests = '/event/team-requests';
  static const String teamRequestDeclined = '/event/team-request-declined';
  static const String groupMatch = '/event/3v3';
  static const String groupLobby = '/event/3v3/lobby';
  static const String slotMachine = '/event/slot-machine';
  static const String groupProfile = '/event/group-profile';
  static const String partnership = '/event/partnership';

  // 3:3 미팅 아이스브레이킹 룰렛 (시즌 미팅 / 블라인드 취향 미팅 진행 중)
  static const String meetingIcebreakerBombTimer =
      '/event/meeting-icebreaker/bomb-timer';

  // Blind taste meeting (3:3 블라인드 취향 미팅)
  static const String blindTasteMeetingParty =
      '/event/blind-taste-meeting/team';
  static const String blindTasteMeetingPartyFriendPicker =
      '/event/blind-taste-meeting/team/friends';
  static const String blindTasteMeeting = '/event/blind-taste-meeting';
  static const String blindTasteMeetingDna = '/event/blind-taste-meeting/dna';
  static const String blindTasteMeetingSchedule =
      '/event/blind-taste-meeting/schedule';
  static const String blindTasteMeetingWaiting =
      '/event/blind-taste-meeting/waiting';
  static const String blindTasteMeetingResult =
      '/event/blind-taste-meeting/result';
  static const String blindTasteMeetingFollowUp =
      '/event/blind-taste-meeting/follow-up';
  static const String blindTasteMeetingFeedback =
      '/event/blind-taste-meeting/feedback';

  // ---------------------------------------------------------------------------
  // Legacy 3:3 랜덤 미팅 deep link 호환
  //
  // 기존 링크·푸시가 그대로 살아 있으므로 경로 문자열을 삭제하지 않고
  // 블라인드 취향 미팅 화면으로 redirect 한다. (AppRouter 참고)
  // ---------------------------------------------------------------------------
  static const String legacyRandomMatching = '/event/random-matching';
  static const String legacyRandomMeeting = '/event/random-meeting';
  static const String legacyMeetingApplication = '/meeting/application';

  static const List<String> legacyBlindMeetingAliases = <String>[
    legacyRandomMatching,
    legacyRandomMeeting,
    legacyMeetingApplication,
  ];
}
