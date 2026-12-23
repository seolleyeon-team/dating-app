import 'package:flutter/cupertino.dart';

/// The two balances of `users/{uid}` (MONEY-C2). They are separate wallets:
/// the server pays one charge wholly from one of them and the client never
/// adds them.
class HeartBalances {
  const HeartBalances({required this.hearts, required this.testHearts});

  /// The real balance (`heartBalance`).
  final int hearts;

  /// `testHeartBalance`, written by the server only; absent = 0.
  final int testHearts;

  /// Only a designated account ever has a test balance: an ordinary account
  /// is never shown the row.
  bool get showsTestBalance => testHearts > 0;

  static HeartBalances fromUserDocument(Map<String, dynamic>? data) {
    final hearts = data?['heartBalance'];
    final test = data?['testHeartBalance'];
    return HeartBalances(
      hearts: hearts is num ? hearts.toInt() : 0,
      testHearts: test is num ? test.toInt() : 0,
    );
  }
}

/// What the charge screen says after a purchase the server credited to the
/// test wallet. Never "hearts were charged".
String testPurchaseNoticeText(int? testHeartBalance) {
  const base = '테스트 결제로 확인되어 테스트 하트로 적립됐어요. 보유 하트는 바뀌지 않아요.';
  return testHeartBalance == null ? base : '$base (테스트 하트 $testHeartBalance개)';
}

/// What the charge screen says when the server answered that a purchase had
/// been processed before and that this delivery added nothing. It names no
/// number: the balance on screen is the server's.
const String replayedPurchaseNoticeText =
    '이미 처리된 결제예요. 이번에는 하트가 새로 추가되지 않았어요. 보유 하트를 확인해 주세요.';

/// The test balance, labelled as such and apart from the real balance.
class TestHeartBalanceRow extends StatelessWidget {
  const TestHeartBalanceRow({super.key, required this.balance});

  final int balance;

  @override
  Widget build(BuildContext context) {
    return Padding(
      key: const ValueKey('test-heart-balance-row'),
      padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 4),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          const Flexible(
            child: Text(
              '테스트 하트 (보유 하트와 별도 · 테스트 전용)',
              style: TextStyle(
                fontSize: 12,
                color: CupertinoColors.systemGrey,
                fontWeight: FontWeight.w500,
              ),
            ),
          ),
          Text(
            '$balance개',
            key: const ValueKey('test-heart-balance-value'),
            style: const TextStyle(
              fontSize: 12,
              color: CupertinoColors.systemGrey,
              fontWeight: FontWeight.w600,
            ),
          ),
        ],
      ),
    );
  }
}
