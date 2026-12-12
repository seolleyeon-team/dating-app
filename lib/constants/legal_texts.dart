class LegalTextSection {
  final String title;
  final String content;

  const LegalTextSection({required this.title, required this.content});
}

class LegalTextDocument {
  final String id;
  final String title;
  final String summary;
  final List<LegalTextSection> sections;

  const LegalTextDocument({
    required this.id,
    required this.title,
    required this.summary,
    required this.sections,
  });
}

class LegalTexts {
  LegalTexts._();

  static const version = '2026-12-12';

  static const serviceTerms = LegalTextDocument(
    id: 'termsOfService',
    title: '서비스 이용약관',
    summary: '설레연 서비스 이용과 관련한 회사와 이용자의 권리, 의무 및 책임사항',
    sections: [
      LegalTextSection(
        title: '제1조 목적',
        content:
            '본 약관은 설레연이 제공하는 대학생 인증 기반 매칭 커뮤니티 서비스의 이용과 관련하여 회사와 이용자 간의 권리, 의무 및 책임사항을 규정함을 목적으로 합니다.',
      ),
      LegalTextSection(
        title: '제2조 서비스의 내용',
        content:
            '설레연은 대학생 인증을 기반으로 한 프로필 생성, 매칭, 채팅, 커뮤니티, 신고 및 차단 기능 등을 제공합니다. 회사는 서비스 개선, 안전성 강화, 운영 정책 변경에 따라 서비스의 일부 내용을 변경하거나 중단할 수 있습니다.',
      ),
      LegalTextSection(
        title: '제3조 회원가입 및 계정 관리',
        content:
            '이용자는 연세메일 인증으로 로그인한 뒤, 청소년보호법상 청소년에 해당하지 않는 이용자임을 확인하기 위한 본인인증 및 성인 여부 확인을 완료해야 서비스를 이용할 수 있습니다. 카카오 정보 연동은 지인 추천 제외 등 서비스 기능을 위한 것이며 계정 인증 수단이 아닙니다. 이용자는 정확한 정보를 제공해야 하고 타인의 정보를 도용하거나 허위 정보를 입력해서는 안 됩니다.',
      ),
      LegalTextSection(
        title: '제4조 이용자의 의무',
        content:
            '이용자는 다음 행위를 해서는 안 됩니다.\n- 타인의 개인정보를 도용하는 행위\n- 허위 프로필을 생성하는 행위\n- 욕설, 성희롱, 혐오 표현, 위협, 스토킹 등 타인에게 피해를 주는 행위\n- 불법 촬영물, 음란물, 폭력적 콘텐츠를 게시하거나 전송하는 행위\n- 서비스 운영을 방해하거나 시스템을 악용하는 행위\n- 기타 관련 법령 및 서비스 운영정책을 위반하는 행위',
      ),
      LegalTextSection(
        title: '제5조 신고 및 제재',
        content:
            '회사는 이용자의 신고, 차단, 운영 모니터링 결과에 따라 경고, 이용 제한, 계정 정지, 영구 이용정지 등의 조치를 할 수 있습니다. 신고 접수만으로 자동 제재하지 않으며, 신고 건수만으로 위반 여부를 판단하지 않습니다.\n\n신고를 받은 이용자도 탈퇴할 수 있으나 탈퇴로 신고가 취소되지는 않으며, 회사는 탈퇴 후에도 조사를 계속할 수 있습니다. 같은 메일 주소로 다시 가입하면 유효한 경고·위반 이력, 진행 중인 정지의 남은 기간과 기존 차단 관계가 이어지며, 영구 이용정지된 이용자는 다시 가입할 수 없습니다. 제재를 피하기 위한 반복적인 탈퇴와 재가입, 고의로 사실과 다른 신고는 운영자가 검토하여 조치할 수 있습니다.\n\n이용 제한에 대해서는 앱의 이의신청 화면 또는 고객 문의(support@seolleyeon.com)로 이의를 제기할 수 있습니다. 관련 기록의 보관 기간과 파기 기준은 개인정보 처리방침에 따릅니다.',
      ),
      LegalTextSection(
        title: '제6조 서비스 이용 제한',
        content:
            '회사는 이용자가 본 약관 또는 운영정책을 위반한 경우 서비스 이용을 제한할 수 있습니다. 중대한 위반 행위가 확인되는 경우 사전 통지 없이 이용 제한 조치가 이루어질 수 있습니다.',
      ),
      LegalTextSection(
        title: '제7조 책임의 제한',
        content:
            '회사는 이용자 간의 실제 만남, 대화, 게시물, 외부 행위에 대해 직접적인 책임을 지지 않습니다. 다만 안전한 서비스 제공을 위해 신고 및 제재 시스템을 운영합니다.',
      ),
      LegalTextSection(
        title: '제8조 약관의 변경',
        content:
            '회사는 필요한 경우 관련 법령을 위반하지 않는 범위에서 본 약관을 변경할 수 있으며, 변경 시 앱 내 공지 또는 별도 방법으로 안내합니다.',
      ),
    ],
  );

  static const privacyPolicy = LegalTextDocument(
    id: 'privacyPolicy',
    title: '개인정보 처리방침',
    summary: '설레연이 수집하는 개인정보 항목, 이용 목적, 보유 기간 및 이용자 권리 안내',
    sections: [
      LegalTextSection(
        title: '개인정보 처리 원칙',
        content: '설레연은 이용자의 개인정보를 중요하게 생각하며, 관련 법령에 따라 개인정보를 안전하게 처리합니다.',
      ),
      LegalTextSection(
        title: '1. 수집하는 개인정보 항목',
        content:
            '설레연은 서비스 제공을 위해 다음 정보를 수집할 수 있습니다.\n- 연세메일 로그인 정보(연세메일 주소, 인증 결과)\n- 본인인증 정보: 이름, 휴대전화번호, 생년월일, 성인인증 결과, CI/DI 또는 이에 준하는 식별값\n- 카카오 계정 연동 정보(카카오 계정 식별값, 지인 추천 제외를 위해 연동 시 확인하는 카카오톡 친구 관계)\n- 프로필 정보, 프로필 사진 및 AI 아바타 생성을 위해 올린 사진\n- 성별, 나이, 학교, 관심사 등 이용자가 입력한 정보\n- 서비스 이용 기록, 접속 로그, 기기 정보\n- 신고, 차단, 제재, 이의신청 관련 기록\n- 탈퇴 후 안전 관리를 위한 안전 식별값(인증된 연세메일 주소를 서버 비밀키로 변환한 값)과 탈퇴한 계정의 내부 번호',
      ),
      LegalTextSection(
        title: '2. 개인정보 수집 및 이용 목적',
        content:
            '수집한 개인정보는 다음 목적으로 이용됩니다.\n- 성인 여부 확인 및 본인 확인\n- 대학생 인증 및 실사용자 확인\n- 중복 가입 및 악성 사용자 재가입 방지\n- 매칭, 채팅, 커뮤니티 기능 제공\n- 신고, 차단, 제재, 분쟁 대응 등 안전 관리\n- 서비스 품질 개선 및 부정 이용 방지\n- 고객 문의 대응 및 공지 전달\n\n본인인증은 연세메일 로그인 후에 진행되며, 본인인증을 완료해야 다음 단계를 진행할 수 있습니다.',
      ),
      LegalTextSection(
        title: '3. 개인정보 보유 및 이용 기간',
        content:
            '개인정보는 회원 탈퇴 시까지 보관하며, 탈퇴 후에는 지체 없이 파기합니다. 다만 다음 정보는 정해진 기간 동안만 분리 보관한 뒤 파기합니다.\n- 안전 식별값과 탈퇴한 계정의 내부 번호: 탈퇴 완료 후 30일 (재가입을 막는 기간이 아닙니다)\n- 조사 중인 신고와 그 증거: 조사와 필요한 후속 처리가 끝날 때까지\n- 확인된 경고 및 위반 이력: 확정일로부터 1년\n- 일시정지 기록: 정지 종료 후 1년\n- 영구정지 재가입 방지 정보: 3년마다 보관 필요성을 재평가\n- 차단 관계: 안전 식별값과 같은 기간\n- 삭제 이용자가 보낸 채팅 본문: 작성자 식별정보 제거 후 최대 90일\n- 계정 삭제로 비게 된 행사 팀 기록: 최대 30일\n\n신고에 대한 조사가 종결되고 필요한 후속 처리가 완료되면 신고 내용, 증거 및 관련 개인정보는 지체 없이 파기합니다. 유효한 위반·제재 이력, 진행 중인 이의신청, 법령상 보존이 필요한 자료만 필요한 최소 범위로 분리하여 보관하며, 그 목적이 끝나면 파기합니다.\n\n전체 내용은 개인정보 처리방침 전문(https://seolleyeon-final.web.app/privacy)에서 확인할 수 있습니다.',
      ),
      LegalTextSection(
        title: '4. 본인인증 정보의 공개 여부',
        content:
            '본인인증으로 확인한 이름, 휴대전화번호, 생년월일, CI/DI 또는 이에 준하는 식별값은 성인 여부 확인, 본인 확인, 중복 가입 방지, 신고 및 분쟁 대응, 부정 이용 방지 목적으로만 사용되며 다른 사용자에게 공개되지 않습니다.',
      ),
      LegalTextSection(
        title: '5. 개인정보의 제3자 제공',
        content:
            '설레연은 이용자의 개인정보를 원칙적으로 외부에 제공하지 않습니다. 다만 이용자의 동의가 있거나 법령에 따라 필요한 경우 예외적으로 제공될 수 있습니다.',
      ),
      LegalTextSection(
        title: '6. 개인정보 처리 위탁',
        content:
            '서비스 운영을 위해 Firebase, Google Cloud, Kakao, PortOne 및 본인인증 제공사, Resend(인증 메일 발송), Microsoft Azure OpenAI(AI 아바타 이미지 생성) 등 외부 플랫폼을 이용할 수 있으며, 이 과정에서 서비스 제공에 필요한 범위 내에서 개인정보가 처리될 수 있습니다.',
      ),
      LegalTextSection(
        title: '7. 이용자의 권리',
        content:
            '이용자는 언제든지 자신의 개인정보에 대한 열람, 수정, 삭제, 처리 정지를 요청할 수 있습니다. 회원 탈퇴를 통해 개인정보 삭제를 요청할 수 있습니다. 탈퇴 후 보관되는 안전 관리 정보에 대해서도 같은 요청을 할 수 있으며, 조사 중인 신고, 유효한 제재, 법적 보존 사유가 있는 경우에는 관련 법령이 허용하는 범위에서 요청이 제한될 수 있고 이 경우 그 사유를 알려 드립니다.',
      ),
      LegalTextSection(
        title: '8. 개인정보 보호를 위한 조치',
        content:
            '설레연은 개인정보의 안전한 처리를 위해 접근 권한 관리, 데이터 보안 설정, 신고 및 제재 시스템 운영 등 필요한 보호 조치를 수행합니다.',
      ),
      LegalTextSection(
        title: '9. 개인정보 관련 문의',
        content:
            '개인정보 관련 문의와 열람·정정·삭제·처리 정지 요청은 앱 내 문의 기능 또는 고객 문의(support@seolleyeon.com)로 접수할 수 있습니다.',
      ),
    ],
  );

  static const kakaoNamePhoneConsent = LegalTextDocument(
    id: 'kakaoNamePhone',
    title: '본인인증 정보 수집·이용 동의',
    summary: '본인인증 및 성인 여부 확인을 위한 이름, 전화번호, 생년월일, 식별값 이용 목적 안내',
    sections: [
      LegalTextSection(
        title: '본인인증 정보 수집·이용 동의',
        content:
            '설레연은 대학생 인증 기반 매칭 커뮤니티 서비스의 안전한 운영과 청소년 이용 제한을 위해 연세메일 로그인 후 본인확인기관 기반 본인인증을 진행합니다. 이름, 휴대전화번호, 생년월일 및 본인인증 결과는 본인확인기관 기반 본인인증 과정에서 확인·수집될 수 있으며, 실사용자 확인, 성인 여부 확인, 중복 가입 방지, 신고 및 분쟁 대응 등 안전한 서비스 운영을 위해 사용됩니다. 본인인증 정보와 카카오 연동 정보는 목적이 다르며, 인증된 정보는 다른 사용자에게 공개되지 않습니다.',
      ),
      LegalTextSection(
        title: '1. 수집 항목',
        content: '- 이름\n- 휴대전화번호\n- 생년월일\n- 성인인증 결과\n- CI/DI 또는 이에 준하는 식별값',
      ),
      LegalTextSection(
        title: '2. 수집 및 이용 목적',
        content:
            '- 성인 여부 확인 및 본인 확인\n- 실사용자 확인 및 중복 가입 방지\n- 악성 사용자 재가입 방지\n- 신고, 차단, 제재 및 분쟁 대응\n- 부정 이용 방지\n- 안전한 대학생 인증 기반 커뮤니티 환경 조성',
      ),
      LegalTextSection(
        title: '3. 보유 및 이용 기간',
        content:
            '- 회원 탈퇴 시까지 보관합니다.\n- 단, 관계 법령에 따라 보관이 필요한 경우 해당 법령에서 정한 기간 동안 보관할 수 있습니다.\n- 탈퇴 후 안전 관리를 위해 보관하는 정보와 그 기간은 개인정보 처리방침에 따릅니다.',
      ),
      LegalTextSection(
        title: '4. 동의를 거부할 권리 및 불이익',
        content:
            '- 사용자는 본인인증 정보 수집·이용에 대한 동의를 거부할 수 있습니다.\n- 다만 해당 정보는 안전한 서비스 운영, 청소년 이용 제한 및 사용자 보호를 위한 필수 항목이므로, 동의하지 않을 경우 설레연 회원가입 및 서비스 이용이 제한될 수 있습니다.',
      ),
      LegalTextSection(
        title: '5. 동의 여부 저장',
        content: '사용자가 동의한 경우, 동의 여부와 동의 시각을 저장할 수 있습니다.',
      ),
    ],
  );

  static const ageOver20Consent = LegalTextDocument(
    id: 'ageOver20',
    title: '성인 이용자 확인 동의',
    summary: '청소년보호법상 청소년에 해당하지 않는 이용자임을 확인하는 필수 동의',
    sections: [
      LegalTextSection(
        title: '성인 이용자 확인',
        content:
            '설레연은 대학생 인증 기반 매칭 커뮤니티 서비스로, 청소년보호법상 청소년에 해당하지 않는 이용자에 한해 가입 및 서비스 이용을 허용합니다.',
      ),
      LegalTextSection(
        title: '이용 제한 기준',
        content:
            '본인인증 결과 청소년보호법상 청소년에 해당하거나 연 나이 20세 이상 이용 대상에 해당하지 않는 경우 회원가입 및 서비스 이용이 제한될 수 있습니다.',
      ),
    ],
  );

  static const documents = [
    serviceTerms,
    privacyPolicy,
    kakaoNamePhoneConsent,
    ageOver20Consent,
  ];

  static LegalTextDocument? findById(String id) {
    for (final document in documents) {
      if (document.id == id) return document;
    }
    return null;
  }
}
