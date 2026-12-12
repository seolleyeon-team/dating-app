import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/compatibility/required_update_screen.dart';

/// 업데이트 화면이 앱 전체를 덮어도 막으면 안 되는 것들.
///
/// 구버전 호환을 유지하지 않기로 했기 때문에 이 화면은 더 자주 뜬다. 그때
/// 탈퇴, 개인정보 요청, 이의신청, 문의로 가는 길이 이 화면에 없으면 그 권리가
/// 앱 업데이트 뒤에 갇힌다.
void main() {
  Future<List<Uri>> pumpScreen(WidgetTester tester, {String? storeUrl}) async {
    final opened = <Uri>[];
    await tester.pumpWidget(
      MaterialApp(
        home: RequiredUpdateScreen(
          storeUrl: storeUrl,
          onRetry: () async {},
          openExternal: (uri) async => opened.add(uri),
        ),
      ),
    );
    await tester.pumpAndSettle();
    return opened;
  }

  testWidgets('계정 삭제 안내는 업데이트 없이 열린다', (tester) async {
    final opened = await pumpScreen(tester);

    await tester.ensureVisible(
      find.byKey(const ValueKey('required-update-account-deletion')),
    );
    await tester.tap(
      find.byKey(const ValueKey('required-update-account-deletion')),
    );
    await tester.pumpAndSettle();

    expect(opened, [Uri.parse('https://seolleyeon.com/account-deletion')]);
  });

  testWidgets('고객지원 안내와 문의 메일이 보인다', (tester) async {
    final opened = await pumpScreen(tester);

    expect(find.text(RequiredUpdateScreen.supportEmail), findsOneWidget);
    expect(find.textContaining('이의신청'), findsOneWidget);

    await tester.ensureVisible(
      find.byKey(const ValueKey('required-update-support')),
    );
    await tester.tap(find.byKey(const ValueKey('required-update-support')));
    await tester.pumpAndSettle();

    expect(opened, [Uri.parse('https://seolleyeon.com/support')]);
  });

  testWidgets('스토어 주소가 없어도 안내 경로는 남는다', (tester) async {
    await pumpScreen(tester, storeUrl: null);

    // 갈 수 없는 스토어로 보내는 버튼은 없다.
    expect(find.text('업데이트하기'), findsNothing);
    expect(
      find.byKey(const ValueKey('required-update-account-deletion')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('required-update-support')),
      findsOneWidget,
    );
  });

  testWidgets('스토어 주소가 있으면 그 주소로만 보낸다', (tester) async {
    const store = 'https://play.google.com/store/apps/details?id=x';
    final opened = await pumpScreen(tester, storeUrl: store);

    await tester.tap(find.text('업데이트하기'));
    await tester.pumpAndSettle();

    expect(opened, [Uri.parse(store)]);
  });

  test('안내 주소는 실제로 게시되는 페이지를 가리킨다', () {
    // public/ 의 rewrite 대상과 같은 경로여야 한다
    // (test/account_deletion_hosting_contract_test.dart 가 rewrite 를 고정).
    expect(
      Uri.parse(RequiredUpdateScreen.accountDeletionGuideUrl).path,
      '/account-deletion',
    );
    expect(Uri.parse(RequiredUpdateScreen.supportGuideUrl).path, '/support');
  });
}
