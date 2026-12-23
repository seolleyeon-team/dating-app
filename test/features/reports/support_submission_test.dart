import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:cloud_functions/cloud_functions.dart'
    show FirebaseFunctionsException;
import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart' show PlatformException;
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/reports/inquiry_screen.dart';
import 'package:seolleyeon/features/reports/issue_report_screen.dart';
import 'package:seolleyeon/router/route_names.dart';
import 'package:seolleyeon/services/inquiry_service.dart';
import 'package:seolleyeon/services/issue_report_service.dart';
import 'package:seolleyeon/services/protected_local_store.dart';
import 'package:seolleyeon/services/storage_service.dart';
import 'package:seolleyeon/services/support_draft_store.dart';
import 'package:seolleyeon/services/support_submission_result.dart';
import 'package:shared_preferences/shared_preferences.dart';

// RIGHTS-C2 (AUD-13 / T05): one composed inquiry, one `clientRequestId`, one
// receipt — on a second tap, on a retry after a lost answer and after an app
// restart while the draft exists.

final RegExp _serverIdPattern = RegExp(r'^[A-Za-z0-9_-]{16,64}$');

FirebaseFunctionsException _refused(String code, String detail) {
  return FirebaseFunctionsException(
    code: code,
    message: 'server text that is never shown',
    details: <String, Object?>{'detail': detail},
  );
}

Map<String, Object?> _answer({
  String receipt = 'INQ-20261223-0001',
  String? room = 'support-room-1',
  bool duplicate = false,
}) {
  return <String, Object?>{
    'caseId': 'case-1',
    'receiptNumber': receipt,
    'supportRoomId': room,
    'duplicate': duplicate,
    'assignment': room == null ? 'unassigned' : 'assigned',
  };
}

typedef _Sent = ({String id, String category, String content, bool followUp});

Finder _key(String key) => find.byKey(ValueKey(key));

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues(<String, Object>{});
  });

  group('callable services', () {
    test('submitInquiry sends the request id with the unchanged fields and '
        'reads the receipt', () async {
      final payloads = <Map<String, dynamic>>[];
      final service = InquiryService(
        hasSession: () => true,
        call: (payload) async {
          payloads.add(payload);
          return _answer(room: null);
        },
      );

      final result = await service.submitInquiry(
        clientRequestId: 'request-id-0123456789',
        category: '채팅',
        content: ' 채팅이 열리지 않아요 ',
        allowOperationsFollowUp: false,
      );

      expect(payloads.single.keys.toSet(), {
        'clientRequestId',
        'category',
        'content',
        'allowOperationsFollowUp',
        'sourceScreen',
        'platform',
      });
      expect(payloads.single['clientRequestId'], 'request-id-0123456789');
      expect(payloads.single['content'], '채팅이 열리지 않아요');
      expect(payloads.single['sourceScreen'], 'settings_inquiry');
      expect(result.receiptNumber, 'INQ-20261223-0001');
      expect(result.supportRoomId, isNull);
      expect(result.hasSupportChat, isFalse);
      expect(result.duplicate, isFalse);
    });

    test(
      'submitIssueReport does the same with its own source screen',
      () async {
        final payloads = <Map<String, dynamic>>[];
        final service = IssueReportService(
          hasSession: () => true,
          call: (payload) async {
            payloads.add(payload);
            return _answer(duplicate: true);
          },
        );
        final result = await service.submitIssueReport(
          clientRequestId: 'request-id-0123456789',
          category: '알림',
          content: '알림이 오지 않아요',
          allowOperationsFollowUp: true,
        );
        expect(payloads.single['clientRequestId'], 'request-id-0123456789');
        expect(payloads.single['sourceScreen'], 'settings_issue_report');
        expect(result.duplicate, isTrue);
        expect(result.supportRoomId, 'support-room-1');
      },
    );

    test('the stable refusals are their own failures', () async {
      Future<SupportSubmissionFailure> failureOf(Object error) async {
        final service = InquiryService(
          hasSession: () => true,
          call: (_) async => throw error,
        );
        try {
          await service.submitInquiry(
            clientRequestId: 'request-id-0123456789',
            category: '기타',
            content: '내용',
            allowOperationsFollowUp: false,
          );
        } on SupportSubmissionException catch (failure) {
          return failure.failure;
        }
        fail('no failure');
      }

      expect(
        await failureOf(
          _refused('invalid-argument', 'client_request_id_invalid'),
        ),
        SupportSubmissionFailure.requestIdInvalid,
      );
      expect(
        await failureOf(_refused('resource-exhausted', 'support_rate_limited')),
        SupportSubmissionFailure.rateLimited,
      );
      expect(
        await failureOf(_refused('unavailable', 'something_else')),
        SupportSubmissionFailure.retryLater,
      );
      expect(
        await failureOf(StateError('socket')),
        SupportSubmissionFailure.retryLater,
      );
    });

    test('an id the server would refuse is not sent; an answer without a '
        'receipt is not a confirmation', () async {
      var calls = 0;
      final service = IssueReportService(
        hasSession: () => true,
        call: (_) async {
          calls += 1;
          return <String, Object?>{'caseId': 'case-1'};
        },
      );
      Future<SupportSubmissionFailure?> send(String id) async {
        try {
          await service.submitIssueReport(
            clientRequestId: id,
            category: '기타',
            content: '내용',
            allowOperationsFollowUp: false,
          );
          return null;
        } on SupportSubmissionException catch (failure) {
          return failure.failure;
        }
      }

      expect(await send('short'), SupportSubmissionFailure.requestIdInvalid);
      expect(
        await send('has spaces in the id 0123'),
        SupportSubmissionFailure.requestIdInvalid,
      );
      expect(calls, 0);
      expect(
        await send('request-id-0123456789'),
        SupportSubmissionFailure.retryLater,
      );
      expect(calls, 1);
    });

    test('each failure has its own copy', () {
      final copies = SupportSubmissionFailure.values
          .map(
            (failure) =>
                SupportSubmissionException(failure).userMessage(noun: '문의를'),
          )
          .toSet();
      expect(copies, hasLength(SupportSubmissionFailure.values.length));
    });
  });

  group('draft store', () {
    var uid = 'account-a';
    var ids = 0;
    SupportDraftStore store([
      SupportDraftKind kind = SupportDraftKind.inquiry,
    ]) => SupportDraftStore(
      kind: kind,
      currentUid: () => uid,
      newRequestId: () => 'request-id-${(ids++).toString().padLeft(10, '0')}',
    );

    setUp(() {
      uid = 'account-a';
      ids = 0;
    });

    test('the default id is a UUID that fits the server pattern', () async {
      final draft = await SupportDraftStore(
        kind: SupportDraftKind.inquiry,
        currentUid: () => 'account-a',
      ).prepare(category: '기타', content: '내용', allowOperationsFollowUp: false);
      expect(_serverIdPattern.hasMatch(draft.clientRequestId), isTrue);
    });

    test('the same composition keeps its id — also in a NEW store (app '
        'restart)', () async {
      final first = await store().prepare(
        category: '채팅',
        content: '채팅이 열리지 않아요',
        allowOperationsFollowUp: true,
      );
      // A new store object: nothing in memory, only what was persisted.
      final afterRestart = store();
      final restored = await afterRestart.load();
      expect(restored!.clientRequestId, first.clientRequestId);
      expect(restored.category, '채팅');
      expect(restored.content, '채팅이 열리지 않아요');
      expect(restored.allowOperationsFollowUp, isTrue);

      final again = await afterRestart.prepare(
        category: '채팅',
        content: '채팅이 열리지 않아요',
        allowOperationsFollowUp: true,
      );
      expect(again.clientRequestId, first.clientRequestId);
      expect(ids, 1, reason: 'no second id was made');
    });

    test(
      'a changed text, category or follow-up choice is another inquiry',
      () async {
        final s = store();
        final a = await s.prepare(
          category: '채팅',
          content: '내용 하나',
          allowOperationsFollowUp: false,
        );
        final b = await s.prepare(
          category: '채팅',
          content: '내용 둘',
          allowOperationsFollowUp: false,
        );
        final c = await s.prepare(
          category: '기타',
          content: '내용 둘',
          allowOperationsFollowUp: false,
        );
        final d = await s.prepare(
          category: '기타',
          content: '내용 둘',
          allowOperationsFollowUp: true,
        );
        expect(
          {a, b, c, d}.map((draft) => draft.clientRequestId).toSet(),
          hasLength(4),
        );
      },
    );

    test('a confirmed draft is gone; the next inquiry has a new id', () async {
      final s = store();
      final first = await s.prepare(
        category: '기타',
        content: '내용',
        allowOperationsFollowUp: false,
      );
      await s.clear();
      expect(await store().load(), isNull);
      final next = await s.prepare(
        category: '기타',
        content: '내용',
        allowOperationsFollowUp: false,
      );
      expect(next.clientRequestId, isNot(first.clientRequestId));
    });

    test(
      'another account never gets the draft; the two forms are apart',
      () async {
        await store().prepare(
          category: '기타',
          content: '계정 A 의 문의',
          allowOperationsFollowUp: false,
        );
        expect(await store(SupportDraftKind.issueReport).load(), isNull);

        uid = 'account-b';
        expect(await store().load(), isNull);
        // And it is removed, not kept for later.
        uid = 'account-a';
        expect(await store().load(), isNull);
      },
    );

    test(
      'a stored value that is not a draft (or has a bad id) is dropped',
      () async {
        SharedPreferences.setMockInitialValues(<String, Object>{
          'support_draft_v1_inquiry': jsonEncode({
            'owner': 'account-a',
            'clientRequestId': 'bad id',
            'category': '기타',
            'content': '내용',
          }),
          'support_draft_v1_issue_report': 'not json',
        });
        expect(await store().load(), isNull);
        expect(await store(SupportDraftKind.issueReport).load(), isNull);
        final prefs = await SharedPreferences.getInstance();
        expect(prefs.getKeys(), isEmpty);
      },
    );

    test('without a session nothing is stored', () async {
      final s = SupportDraftStore(
        kind: SupportDraftKind.inquiry,
        currentUid: () => null,
      );
      await s.prepare(
        category: '기타',
        content: '내용',
        allowOperationsFollowUp: false,
      );
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getKeys(), isEmpty);
    });

    // RES-14: the draft is the user's own text. Where user defaults travel
    // in a device backup (iOS) it is kept in the backup-excluded store and
    // never in SharedPreferences.
    group('where user defaults are backed up', () {
      late _ProtectedBackend backend;

      setUp(() {
        backend = _ProtectedBackend();
        ProtectedLocalStore.instance = ProtectedLocalStore(backend: backend);
        addTearDown(ProtectedLocalStore.resetInstance);
      });

      test('the draft is kept in the protected store only, survives a '
          'restart there, and is removed from it on confirmation', () async {
        final first = await store().prepare(
          category: '채팅',
          content: '채팅이 열리지 않아요',
          allowOperationsFollowUp: true,
        );
        final prefs = await SharedPreferences.getInstance();
        expect(prefs.getKeys(), isEmpty);
        expect(backend.files.keys, ['support_draft_v1_inquiry']);

        final afterRestart = store();
        final restored = await afterRestart.load();
        expect(restored?.clientRequestId, first.clientRequestId);
        expect(restored?.content, '채팅이 열리지 않아요');

        await afterRestart.clear();
        expect(backend.files, isEmpty);
        expect(prefs.getKeys(), isEmpty);
      });

      test('when the protected store cannot be used the draft is not '
          'persisted anywhere; the id stays the same on this screen', () async {
        backend.failure = PlatformException(code: 'unavailable');
        final s = store();
        final first = await s.prepare(
          category: '기타',
          content: '내용',
          allowOperationsFollowUp: false,
        );
        final prefs = await SharedPreferences.getInstance();
        expect(prefs.getKeys(), isEmpty, reason: 'better lost than backed up');
        expect(backend.files, isEmpty);

        final retry = await s.prepare(
          category: '기타',
          content: '내용',
          allowOperationsFollowUp: false,
        );
        expect(retry.clientRequestId, first.clientRequestId);
      });
    });

    // Review F2: a draft is free text bound to a uid; it leaves the device
    // with the session (sign-out, account withdrawal).
    test('clearUserScopedSession removes the draft of BOTH forms', () async {
      await store().prepare(
        category: '채팅',
        content: '보내지 못한 문의',
        allowOperationsFollowUp: true,
      );
      await store(SupportDraftKind.issueReport).prepare(
        category: '오류',
        content: '보내지 못한 신고',
        allowOperationsFollowUp: false,
      );
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getKeys(), {
        'support_draft_v1_inquiry',
        'support_draft_v1_issue_report',
      });

      await StorageService().clearUserScopedSession('account-a');

      expect(
        prefs.getKeys().where((key) => key.startsWith('support_draft')),
        isEmpty,
      );
      expect(await store().load(), isNull);
      expect(await store(SupportDraftKind.issueReport).load(), isNull);
    });

    test('where user defaults are backed up, clearUserScopedSession removes '
        'the drafts from the protected store', () async {
      final backend = _ProtectedBackend();
      ProtectedLocalStore.instance = ProtectedLocalStore(backend: backend);
      addTearDown(ProtectedLocalStore.resetInstance);
      await store().prepare(
        category: '채팅',
        content: '보내지 못한 문의',
        allowOperationsFollowUp: true,
      );
      await store(SupportDraftKind.issueReport).prepare(
        category: '오류',
        content: '보내지 못한 신고',
        allowOperationsFollowUp: false,
      );
      expect(backend.files.keys.toSet(), {
        'support_draft_v1_inquiry',
        'support_draft_v1_issue_report',
      });

      await StorageService().clearUserScopedSession('account-a');

      expect(
        backend.files.keys.where((key) => key.startsWith('support_draft')),
        isEmpty,
      );
    });

    test('a draft of account A is not offered to account B (and is dropped '
        'when B opens the form)', () async {
      await store().prepare(
        category: '채팅',
        content: 'A 의 문의',
        allowOperationsFollowUp: true,
      );
      uid = 'account-b';
      expect(await store().load(), isNull);
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getKeys(), isEmpty);
    });

    test('the draft store names no SharedPreferences', () {
      final source = File(
        'lib/services/support_draft_store.dart',
      ).readAsStringSync();
      expect(source, isNot(contains('shared_preferences')));
      expect(source, contains('fallbackToPreferences: false'));
    });
  });

  group('inquiry screen', () {
    late List<_Sent> sent;
    late List<Object> answers;
    late List<RouteSettings> pushed;
    late List<Object?> popped;
    var ids = 0;

    setUp(() {
      sent = <_Sent>[];
      answers = <Object>[];
      pushed = <RouteSettings>[];
      popped = <Object?>[];
      ids = 0;
    });

    SupportDraftStore newStore(SupportDraftKind kind) => SupportDraftStore(
      kind: kind,
      currentUid: () => 'account-a',
      newRequestId: () => 'request-id-${(ids++).toString().padLeft(10, '0')}',
    );

    Future<SupportSubmissionResult?> onSubmit({
      required String clientRequestId,
      required String category,
      required String content,
      required bool allowOperationsFollowUp,
    }) async {
      sent.add((
        id: clientRequestId,
        category: category,
        content: content,
        followUp: allowOperationsFollowUp,
      ));
      final answer = answers.removeAt(0);
      final resolved = answer is Completer<Object>
          ? await answer.future
          : answer;
      if (resolved is Exception) throw resolved;
      return SupportSubmissionResult.fromCallable(resolved);
    }

    Future<void> open(WidgetTester tester, {bool issueReport = false}) async {
      tester.view.physicalSize = const Size(1080, 2600);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);
      // A second `open` in one test is a fresh app: no route survives.
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pumpWidget(
        MaterialApp(
          onGenerateRoute: (settings) {
            pushed.add(settings);
            return MaterialPageRoute<void>(
              settings: settings,
              builder: (_) => Scaffold(body: Text('route:${settings.name}')),
            );
          },
          home: Builder(
            builder: (context) => Center(
              child: TextButton(
                onPressed: () async {
                  popped.add(
                    await Navigator.of(context).push<Object?>(
                      CupertinoPageRoute<Object?>(
                        builder: (_) => issueReport
                            ? IssueReportScreen(
                                onSubmit: onSubmit,
                                draftStore: newStore(
                                  SupportDraftKind.issueReport,
                                ),
                              )
                            : InquiryScreen(
                                onSubmit: onSubmit,
                                draftStore: newStore(SupportDraftKind.inquiry),
                              ),
                      ),
                    ),
                  );
                },
                child: const Text('open'),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('open'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 600));
      for (var i = 0; i < 4; i++) {
        await tester.pump();
      }
    }

    Future<void> flush(WidgetTester tester) async {
      for (var i = 0; i < 4; i++) {
        await tester.pump();
      }
      await tester.pump(const Duration(milliseconds: 600));
      for (var i = 0; i < 4; i++) {
        await tester.pump();
      }
    }

    Future<void> compose(
      WidgetTester tester, {
      String category = '채팅',
      String content = '채팅이 열리지 않아요',
    }) async {
      await tester.tap(find.text(category));
      await tester.pump();
      await tester.enterText(_key('support-content'), content);
      await tester.pump();
    }

    Future<void> submit(WidgetTester tester) async {
      await tester.tap(_key('support-submit'));
      await flush(tester);
    }

    testWidgets('a double tap sends ONE request and shows its receipt '
        'number', (tester) async {
      final answer = Completer<Object>();
      answers.add(answer);
      await open(tester);
      await compose(tester);

      await tester.tap(_key('support-submit'));
      await tester.pump();
      await tester.tap(_key('support-submit'), warnIfMissed: false);
      await tester.pump();
      expect(sent, hasLength(1));
      expect(_serverIdPattern.hasMatch(sent.single.id), isTrue);

      answer.complete(_answer(room: null));
      await flush(tester);
      expect(sent, hasLength(1));
      expect(
        tester.widget<Text>(_key('support-receipt-number')).data,
        contains('INQ-20261223-0001'),
      );
      // No chat room: nothing to open, nothing navigated.
      expect(_key('support-open-chat'), findsNothing);
      await tester.tap(_key('support-receipt-ok'));
      await flush(tester);
      expect(pushed, isEmpty);
      expect(popped, [true]);
      // Confirmed: no draft is left behind.
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getKeys(), isEmpty);
    });

    testWidgets('a lost answer: the retry carries the SAME id', (tester) async {
      answers.addAll([
        StateError('timeout'),
        _answer(duplicate: true, room: null),
      ]);
      await open(tester);
      await compose(tester);

      await submit(tester);
      expect(_key('support-submit-error'), findsOneWidget);
      expect(_key('support-receipt-number'), findsNothing);
      await tester.tap(find.text('확인'));
      await flush(tester);

      await submit(tester);
      expect(sent.map((request) => request.id), [
        'request-id-0000000000',
        'request-id-0000000000',
      ]);
      expect(_key('support-receipt-number'), findsOneWidget);
    });

    testWidgets('after an app restart the unconfirmed draft is back and is '
        'sent with the SAME id', (tester) async {
      answers.add(StateError('the app was killed before the answer'));
      await open(tester);
      await compose(tester, content: '결제 후 하트가 들어오지 않았어요');
      await submit(tester);
      await tester.tap(find.text('확인'));
      await flush(tester);

      // A fresh screen with a fresh store: only persisted state survives.
      answers.add(_answer(room: null));
      await open(tester);
      expect(_key('support-restored-draft'), findsOneWidget);
      expect(
        tester
            .widget<CupertinoTextField>(_key('support-content'))
            .controller!
            .text,
        '결제 후 하트가 들어오지 않았어요',
      );
      await submit(tester);

      expect(sent.map((request) => request.id), [
        'request-id-0000000000',
        'request-id-0000000000',
      ]);
      expect(sent.last.category, '채팅');
      expect(ids, 1, reason: 'no new id after the restart');
    });

    testWidgets('an edited draft is another inquiry: a new id', (tester) async {
      answers.addAll([StateError('timeout'), _answer(room: null)]);
      await open(tester);
      await compose(tester);
      await submit(tester);
      await tester.tap(find.text('확인'));
      await flush(tester);

      await tester.enterText(_key('support-content'), '채팅이 열리지 않아요. 안드로이드예요.');
      await tester.pump();
      await submit(tester);
      expect(sent.map((request) => request.id), [
        'request-id-0000000000',
        'request-id-0000000001',
      ]);
    });

    testWidgets('with a chat room the user may open it; the room id is a '
        'route argument, the receipt is still shown', (tester) async {
      answers.add(_answer());
      await open(tester);
      await compose(tester);
      await submit(tester);

      expect(_key('support-receipt-number'), findsOneWidget);
      await tester.tap(_key('support-open-chat'));
      await flush(tester);
      expect(pushed.single.name, RouteNames.chatRoom);
    });

    testWidgets('the daily limit is its own message, nothing is retried and '
        'the draft stays for tomorrow', (tester) async {
      answers.add(_refused('resource-exhausted', 'support_rate_limited'));
      await open(tester);
      await compose(tester);
      await submit(tester);

      expect(
        tester.widget<Text>(_key('support-submit-error')).data,
        const SupportSubmissionException(
          SupportSubmissionFailure.rateLimited,
        ).userMessage(noun: '문의를'),
      );
      await tester.pump(const Duration(seconds: 30));
      expect(sent, hasLength(1), reason: 'no automatic retry');
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getKeys(), ['support_draft_v1_inquiry']);
    });

    testWidgets('a refused request id is its own message; the next attempt '
        'has a new id', (tester) async {
      answers.addAll([
        _refused('invalid-argument', 'client_request_id_invalid'),
        _answer(room: null),
      ]);
      await open(tester);
      await compose(tester);
      await submit(tester);
      expect(
        tester.widget<Text>(_key('support-submit-error')).data,
        const SupportSubmissionException(
          SupportSubmissionFailure.requestIdInvalid,
        ).userMessage(noun: '문의를'),
      );
      await tester.tap(find.text('확인'));
      await flush(tester);

      await submit(tester);
      expect(sent.map((request) => request.id), [
        'request-id-0000000000',
        'request-id-0000000001',
      ]);
    });

    testWidgets('the issue report form behaves the same', (tester) async {
      answers.addAll([StateError('timeout'), _answer(room: null)]);
      await open(tester, issueReport: true);
      await compose(tester, category: '알림', content: '알림이 오지 않아요');
      await submit(tester);
      await tester.tap(find.text('확인'));
      await flush(tester);
      await submit(tester);

      expect(sent.map((request) => request.id), [
        'request-id-0000000000',
        'request-id-0000000000',
      ]);
      expect(
        tester.widget<Text>(_key('support-receipt-number')).data,
        contains('INQ-20261223-0001'),
      );
    });
  });

  test('source contract: the router passes the id through and flattens no '
      'refusal; no direct Firestore create of a case', () {
    final router = File('lib/router/app_router.dart').readAsStringSync();
    expect(router, contains('clientRequestId: clientRequestId'));
    expect(router, isNot(contains('Inquiry submit error')));
    expect(router, isNot(contains('Issue report submit error')));
    for (final file
        in Directory('lib')
            .listSync(recursive: true)
            .whereType<File>()
            .where((file) => file.path.endsWith('.dart'))) {
      final source = file.readAsStringSync();
      expect(
        source,
        isNot(contains("collection('app_inquiries')")),
        reason: file.path,
      );
      expect(
        source,
        isNot(contains("collection('app_issue_reports')")),
        reason: file.path,
      );
    }
  });
}

class _ProtectedBackend implements ProtectedStorageBackend {
  final Map<String, String> files = <String, String>{};
  Object? failure;

  void _maybeFail() {
    final failure = this.failure;
    if (failure != null) throw failure;
  }

  @override
  Future<String?> read(String key) async {
    _maybeFail();
    return files[key];
  }

  @override
  Future<void> write(String key, String value) async {
    _maybeFail();
    files[key] = value;
  }

  @override
  Future<void> delete(String key) async {
    _maybeFail();
    files.remove(key);
  }

  @override
  Future<void> deleteAll() async {
    _maybeFail();
    files.clear();
  }
}
