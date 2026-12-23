// K8 / AUD-15 (MONEY-C1..C4): the server decides what a purchase is. The
// client finishes a transaction that will never be granted, keeps one that
// is still being verified, and shows a test credit apart from real hearts.

import 'dart:async';
import 'dart:io';

import 'package:cloud_functions/cloud_functions.dart';
import 'package:flutter/cupertino.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:in_app_purchase/in_app_purchase.dart';
import 'package:seolleyeon/features/shop/services/heart_products.dart';
import 'package:seolleyeon/features/shop/services/heart_purchase_gateway.dart';
import 'package:seolleyeon/features/shop/services/iap_service.dart';
import 'package:seolleyeon/features/shop/widgets/heart_balance_rows.dart';

class _FakeStore implements InAppPurchase {
  final StreamController<List<PurchaseDetails>> events =
      StreamController<List<PurchaseDetails>>.broadcast();
  final List<PurchaseDetails> completed = [];

  @override
  Stream<List<PurchaseDetails>> get purchaseStream => events.stream;

  @override
  Future<bool> isAvailable() async => false;

  @override
  Future<void> completePurchase(PurchaseDetails purchase) async {
    completed.add(purchase);
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _FakeGateway implements HeartPurchaseGateway {
  final List<String> grantedTransactionIds = [];
  final List<Object> answers = [];

  @override
  Future<HeartGrantResult> grantPurchasedHearts({
    required String productId,
    required HeartPurchasePlatform platform,
    required String transactionId,
    required String verificationData,
    required String verificationSource,
    required String? purchaseDate,
  }) async {
    grantedTransactionIds.add(transactionId);
    final answer = answers.length > 1 ? answers.removeAt(0) : answers.first;
    if (answer is HeartGrantResult) return answer;
    throw answer;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

FirebaseFunctionsException _refusal(String code, {String? reason}) =>
    FirebaseFunctionsException(
      code: 'failed-precondition',
      message: 'server text',
      details: <String, Object?>{'code': code, 'reason': ?reason},
    );

final String _productId = HeartProducts.productIdsFor(
  HeartPurchasePlatform.ios,
).first;

PurchaseDetails _purchase({String id = 'tx-1'}) => PurchaseDetails(
  purchaseID: id,
  productID: _productId,
  verificationData: PurchaseVerificationData(
    localVerificationData: 'local',
    serverVerificationData: 'signed-transaction',
    source: 'app_store',
  ),
  transactionDate: '1700000000000',
  status: PurchaseStatus.purchased,
)..pendingCompletePurchase = true;

class _Harness {
  _Harness(this.store, this.gateway, this.service);

  final _FakeStore store;
  final _FakeGateway gateway;
  final IapService service;

  Future<void> deliver(PurchaseDetails purchase) async {
    store.events.add([purchase]);
    await pumpEventQueue();
  }
}

Future<_Harness> _start(List<Object> answers) async {
  debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
  addTearDown(() => debugDefaultTargetPlatformOverride = null);
  final store = _FakeStore();
  final gateway = _FakeGateway()..answers.addAll(answers);
  final service = IapService.forTesting(
    inAppPurchase: store,
    purchaseGateway: gateway,
  );
  addTearDown(service.dispose);
  addTearDown(store.events.close);
  await service.initialize();
  return _Harness(store, gateway, service);
}

void main() {
  group('grant answers', () {
    test('a real purchase carries no test wallet', () {
      final result = HeartGrantResult.fromCallable(const {
        'granted': true,
        'alreadyGranted': false,
        'heartBalance': 40,
      })!;
      expect(result.heartBalance, 40);
      expect(result.isTestPurchase, isFalse);
      expect(result.testHeartBalance, isNull);
    });

    test('a test purchase keeps the two balances apart', () {
      final result = HeartGrantResult.fromCallable(const {
        'granted': true,
        'alreadyGranted': false,
        'heartBalance': 40,
        'heartWallet': 'test',
        'testPurchase': true,
        'testHeartBalance': 30,
      })!;
      expect(result.isTestPurchase, isTrue);
      expect(result.heartBalance, 40, reason: 'the real balance, unchanged');
      expect(result.testHeartBalance, 30);
    });

    test('a test balance is read only with the server\'s test marker', () {
      final result = HeartGrantResult.fromCallable(const {
        'granted': false,
        'alreadyGranted': true,
        'heartBalance': 40,
        'testHeartBalance': 30,
      })!;
      expect(result.isTestPurchase, isFalse);
      expect(result.testHeartBalance, isNull);
    });

    test('an answer without the real balance is not a grant', () {
      expect(HeartGrantResult.fromCallable(null), isNull);
      expect(HeartGrantResult.fromCallable(const {'granted': true}), isNull);
      expect(
        HeartGrantResult.fromCallable(const {
          'granted': true,
          'testHeartBalance': 30,
          'heartWallet': 'test',
        }),
        isNull,
      );
    });

    test('the three stable refusals; everything else is not one', () {
      expect(
        heartGrantRefusalOf(_refusal('IAP_TEST_PURCHASE_NOT_ALLOWED')),
        HeartGrantRefusal.testPurchaseNotAllowed,
      );
      expect(
        heartGrantRefusalOf(_refusal('IAP_PURCHASE_VOIDED')),
        HeartGrantRefusal.voided,
      );
      for (final reason in [
        'store_payment_pending',
        'environment_unverified',
      ]) {
        expect(
          heartGrantRefusalOf(
            _refusal('IAP_PURCHASE_VERIFICATION_PENDING', reason: reason),
          ),
          HeartGrantRefusal.verificationPending,
        );
      }
      expect(
        HeartGrantRefusal.testPurchaseNotAllowed.finishesTransaction,
        true,
      );
      expect(HeartGrantRefusal.voided.finishesTransaction, true);
      expect(HeartGrantRefusal.verificationPending.finishesTransaction, false);

      expect(heartGrantRefusalOf(_refusal('SOMETHING_ELSE')), isNull);
      expect(heartGrantRefusalOf(StateError('x')), isNull);
      expect(
        heartGrantRefusalOf(
          FirebaseFunctionsException(
            code: 'failed-precondition',
            message: 'IAP_PURCHASE_VOIDED',
          ),
        ),
        isNull,
        reason: 'the message is never matched',
      );
    });
  });

  group('purchase handling', () {
    test('a real purchase is granted, finished and reported', () async {
      final h = await _start([
        const HeartGrantResult(
          granted: true,
          alreadyGranted: false,
          heartBalance: 40,
        ),
      ]);
      final purchase = _purchase();
      await h.deliver(purchase);

      expect(h.gateway.grantedTransactionIds, ['tx-1']);
      expect(h.store.completed, [purchase]);
      expect(h.service.lastSuccessProductId, _productId);
      expect(h.service.lastPurchaseWasTest, isFalse);
      expect(h.service.lastError, isNull);
      expect(h.service.lastHeldNotice, isNull);
    });

    // Review F7: `{granted: false, alreadyGranted: true}` — a purchase the
    // server had processed before (MONEY-C1 replay, MONEY-C4 redelivery).
    // It is finished like a grant, but nothing was added by this delivery,
    // so the "hearts were charged" banner must not appear.
    test('a replay that added nothing is finished but NOT reported as a '
        'charge', () async {
      final h = await _start([
        const HeartGrantResult(
          granted: false,
          alreadyGranted: true,
          heartBalance: 40,
        ),
      ]);
      final purchase = _purchase();
      await h.deliver(purchase);

      expect(h.gateway.grantedTransactionIds, ['tx-1']);
      expect(h.store.completed, [purchase], reason: 'finished as today');
      expect(h.service.lastSuccessProductId, isNull);
      expect(h.service.lastPurchaseWasReplay, isTrue);
      expect(h.service.lastPurchaseWasTest, isFalse);
      expect(h.service.lastError, isNull);
      expect(h.service.lastHeldNotice, isNull);

      // Delivered again by the store: not asked again.
      await h.deliver(purchase);
      expect(h.gateway.grantedTransactionIds, ['tx-1']);
    });

    test('a grant is still reported; it is not a replay', () async {
      final h = await _start([
        const HeartGrantResult(
          granted: true,
          alreadyGranted: false,
          heartBalance: 40,
        ),
      ]);
      await h.deliver(_purchase());
      expect(h.service.lastSuccessProductId, _productId);
      expect(h.service.lastPurchaseWasReplay, isFalse);
    });

    test('the replay notice names no balance and no charge; the screen '
        'shows it instead of the success banner', () {
      expect(replayedPurchaseNoticeText, isNot(contains('충전됐')));
      expect(RegExp(r'\d').hasMatch(replayedPurchaseNoticeText), isFalse);

      final screen = File(
        'lib/features/profile/screens/heart_charge_screen.dart',
      ).readAsStringSync();
      final replay = screen.indexOf('_iapService.lastPurchaseWasReplay');
      final success = screen.indexOf(
        '_iapService.lastSuccessProductId != null',
      );
      expect(replay, greaterThan(0));
      expect(success, greaterThan(replay), reason: 'the replay is asked first');
      final service = File(
        'lib/features/shop/services/iap_service.dart',
      ).readAsStringSync();
      expect(
        service,
        contains(
          '_lastSuccessProductId = result.granted ? purchase.productID : null;',
        ),
      );
    });

    test(
      'a test purchase is finished but never reported as a charge',
      () async {
        final h = await _start([
          const HeartGrantResult(
            granted: true,
            alreadyGranted: false,
            heartBalance: 40,
            isTestPurchase: true,
            testHeartBalance: 30,
          ),
        ]);
        await h.deliver(_purchase());

        expect(h.store.completed, hasLength(1));
        expect(h.service.lastSuccessProductId, isNull);
        expect(h.service.lastPurchaseWasTest, isTrue);
        expect(h.service.lastTestHeartBalance, 30);
        expect(h.service.lastError, isNull);
      },
    );

    for (final (code, refusal) in const [
      (
        'IAP_TEST_PURCHASE_NOT_ALLOWED',
        HeartGrantRefusal.testPurchaseNotAllowed,
      ),
      ('IAP_PURCHASE_VOIDED', HeartGrantRefusal.voided),
    ]) {
      test('$code: finished, explained, never asked again', () async {
        final h = await _start([_refusal(code)]);
        final purchase = _purchase();
        await h.deliver(purchase);

        expect(h.store.completed, [purchase], reason: 'finished');
        expect(h.service.lastError, refusal.userMessage);
        expect(h.service.lastSuccessProductId, isNull);
        expect(h.service.lastPurchaseWasTest, isFalse);
        expect(h.service.lastHeldNotice, isNull);

        // The store delivers it again: no second request to the server.
        await h.deliver(_purchase());
        expect(h.gateway.grantedTransactionIds, ['tx-1']);
      });
    }

    test('verification pending: kept unfinished and held, asked again on '
        'the next delivery', () async {
      final h = await _start([
        _refusal(
          'IAP_PURCHASE_VERIFICATION_PENDING',
          reason: 'store_payment_pending',
        ),
        const HeartGrantResult(
          granted: true,
          alreadyGranted: false,
          heartBalance: 40,
        ),
      ]);
      await h.deliver(_purchase());

      expect(h.store.completed, isEmpty, reason: 'NOT finished');
      expect(
        h.service.lastHeldNotice,
        HeartGrantRefusal.verificationPending.userMessage,
      );
      expect(h.service.lastError, isNull, reason: 'held is not an error');
      expect(h.service.lastSuccessProductId, isNull);
      expect(h.gateway.grantedTransactionIds, [
        'tx-1',
      ], reason: 'no retry loop');

      // Later the store delivers the same purchase again and it is confirmed.
      final again = _purchase();
      await h.deliver(again);
      expect(h.gateway.grantedTransactionIds, ['tx-1', 'tx-1']);
      expect(h.store.completed, [again]);
      expect(h.service.lastHeldNotice, isNull);
      expect(h.service.lastSuccessProductId, _productId);
    });

    test('any other error keeps the transaction for a redelivery', () async {
      final h = await _start([
        FirebaseFunctionsException(code: 'unavailable', message: 'x'),
      ]);
      await h.deliver(_purchase());

      expect(h.store.completed, isEmpty);
      expect(h.service.lastError, isNotNull);
      expect(h.service.lastHeldNotice, isNull);
      await h.deliver(_purchase());
      expect(h.gateway.grantedTransactionIds, ['tx-1', 'tx-1']);
    });
  });

  group('balances', () {
    test('the two balances are read apart and never added', () {
      final balances = HeartBalances.fromUserDocument(const {
        'heartBalance': 12,
        'testHeartBalance': 30,
      });
      expect(balances.hearts, 12);
      expect(balances.testHearts, 30);
      expect(balances.showsTestBalance, isTrue);
    });

    test('an ordinary account has no test balance to show', () {
      for (final data in <Map<String, dynamic>?>[
        null,
        const {'heartBalance': 12},
        const {'heartBalance': 12, 'testHeartBalance': 0},
        const {'heartBalance': 12, 'testHeartBalance': 'x'},
      ]) {
        expect(
          HeartBalances.fromUserDocument(data).showsTestBalance,
          isFalse,
          reason: '$data',
        );
      }
    });

    testWidgets('the test balance row is labelled as a test balance', (
      tester,
    ) async {
      await tester.pumpWidget(
        const CupertinoApp(
          home: CupertinoPageScaffold(
            child: Center(child: TestHeartBalanceRow(balance: 30)),
          ),
        ),
      );
      expect(find.textContaining('테스트 하트'), findsOneWidget);
      expect(find.textContaining('보유 하트와 별도'), findsOneWidget);
      expect(
        tester
            .widget<Text>(
              find.byKey(const ValueKey('test-heart-balance-value')),
            )
            .data,
        '30개',
      );
    });

    test('the test-purchase notice never says hearts were charged', () {
      for (final text in [
        testPurchaseNoticeText(null),
        testPurchaseNoticeText(30),
      ]) {
        expect(text, contains('테스트'));
        expect(text, contains('보유 하트는 바뀌지 않아요'));
        expect(text, isNot(contains('충전')));
      }
      expect(testPurchaseNoticeText(30), contains('30개'));
    });
  });

  group('source contract', () {
    final gateway = File(
      'lib/features/shop/services/heart_purchase_gateway.dart',
    ).readAsStringSync();
    final screen = File(
      'lib/features/profile/screens/heart_charge_screen.dart',
    ).readAsStringSync();

    test('the request names no wallet and no environment', () {
      final start = gateway.indexOf(".httpsCallable('grantPurchasedHearts')");
      final end = gateway.indexOf('});', start);
      final request = gateway.substring(start, end);
      final keys = RegExp(
        r"'([A-Za-z]+)':",
      ).allMatches(request).map((m) => m.group(1)).toSet();
      expect(keys, {
        'productId',
        'platform',
        'transactionId',
        'verificationData',
        'verificationSource',
        'purchaseDate',
      });
    });

    test('the charge screen shows the test balance in its own row', () {
      expect(screen, contains('if (balances.showsTestBalance)'));
      expect(
        screen,
        contains('TestHeartBalanceRow(balance: balances.testHearts)'),
      );
      expect(screen, isNot(contains('hearts + ')));
      expect(screen, isNot(contains('+ balances.testHearts')));
    });
  });
}
