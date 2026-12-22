import 'dart:io';

import 'package:cloud_functions/cloud_functions.dart'
    show FirebaseFunctionsException;
import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/features/account_sanction/models/account_sanction.dart';
import 'package:seolleyeon/features/account_sanction/services/account_state_refresh_service.dart';
import 'package:seolleyeon/features/account_sanction/services/sign_in_refusal_memory.dart';

// CLIENT_CONTRACT §4.1 / §4.4: what `refreshMyAccountState` answers and how
// the client reads it; what the process remembers of a refused sign-in.

const String _ticketValue = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE';
final DateTime _serverNow = DateTime.utc(2026, 12, 6, 12);

Map<String, Object?> _response({
  String state = 'suspended',
  Object? sanction = const <String, Object?>{
    'actionType': 'temporary_suspension',
    'categoryCode': 'harassment',
    'endsAtMs': 1797000000000,
  },
  Object? appeal,
  bool normalised = false,
  bool storedStatusActive = false,
  Object? restriction = _derived,
}) {
  return <String, Object?>{
    'serverNow': _serverNow.millisecondsSinceEpoch,
    'state': state,
    'normalised': normalised,
    'storedStatusActive': storedStatusActive,
    'sanction': sanction,
    // The server's decision (RIGHTS / OWNER-Q-08): only an active account
    // whose stored status is active is "not in force".
    'restriction': identical(restriction, _derived)
        ? <String, Object?>{
            'inForce': !(state == 'active' && storedStatusActive),
            'kind': switch (state) {
              'active' => storedStatusActive ? 'none' : 'pending_restore',
              'banned' => 'permanent_ban',
              'suspended' => 'timed_suspension',
              'withdrawn' => 'deletion_pending',
              _ => 'inactive',
            },
            'endsAtMs': state == 'suspended' ? 1797000000000 : null,
            'remainingMs': state == 'suspended' ? 90000 : null,
          }
        : restriction,
    'appeal': appeal,
  };
}

const Object _derived = Object();

FirebaseFunctionsException _error(String code, [Object? details]) {
  return FirebaseFunctionsException(
    code: code,
    message: 'server text that is never shown',
    details: details,
  );
}

SanctionSignInRefusal _refusal({
  bool withTicket = true,
  String ticket = _ticketValue,
  DateTime? expiresAt,
  bool withRights = false,
}) {
  return SanctionSignInRefusal.fromDetails(<String, Object?>{
    'detail': 'rejoin_restricted',
    'sanction': <String, Object?>{
      'kind': 'suspension',
      'categoryCode': 'harassment',
      'endsAtMs': null,
    },
    if (withTicket)
      'appeal': <String, Object?>{
        'ticket': ticket,
        'expiresAtMs':
            (expiresAt ?? _serverNow.add(const Duration(minutes: 30)))
                .millisecondsSinceEpoch,
      },
    if (withRights)
      'rights': <String, Object?>{
        'expiresAtMs': _serverNow
            .add(const Duration(minutes: 30))
            .millisecondsSinceEpoch,
        'tickets': <String, Object?>{
          'privacy_inquiry': _inquiryTicketValue,
          'account_withdrawal': _withdrawalTicketValue,
        },
      },
  })!;
}

const String _inquiryTicketValue =
    'PrivacyInquiry0123456789-_abcdefghijklmnopq';
const String _withdrawalTicketValue =
    'Withdrawal0123456789-_abcdefghijklmnopqrstu';

void main() {
  setUp(SignInRefusalMemory.clear);

  group('refreshMyAccountState response', () {
    test('a timed suspension: state, kind, category, end and server time', () {
      final parsed = AccountStateRefresh.fromCallable(_response())!;

      expect(parsed.serverNow.toUtc(), _serverNow);
      expect(parsed.state, AccountServerState.suspended);
      expect(parsed.isRestricted, isTrue);
      expect(parsed.normalised, isFalse);
      expect(parsed.storedStatusActive, isFalse);
      expect(parsed.sanction!.kind, AccountSanctionKind.timedSuspension);
      expect(parsed.sanction!.categoryCode, 'harassment');
      expect(parsed.sanction!.endsAt!.millisecondsSinceEpoch, 1797000000000);
      expect(parsed.appeal, isNull);
      expect(parsed.restriction.inForce, isTrue);
      expect(parsed.restriction.kind, AccountRestrictionKind.timedSuspension);
      expect(parsed.restriction.endsAt!.millisecondsSinceEpoch, 1797000000000);
      expect(parsed.restriction.remaining, const Duration(seconds: 90));
    });

    test('the restriction is the decision; an answer without it is no '
        'answer', () {
      // No `restriction`, or one without a boolean `inForce`: never "active".
      for (final restriction in <Object?>[
        null,
        'none',
        <String, Object?>{},
        <String, Object?>{'inForce': 'false', 'kind': 'none'},
        <String, Object?>{'kind': 'none'},
      ]) {
        expect(
          AccountStateRefresh.fromCallable(
            _response(
              state: 'active',
              sanction: null,
              storedStatusActive: true,
              restriction: restriction,
            ),
          ),
          isNull,
          reason: '$restriction',
        );
      }

      // `inForce` wins over what `state` alone would suggest.
      final pendingRestore = AccountStateRefresh.fromCallable(
        _response(state: 'active', sanction: null),
      )!;
      expect(pendingRestore.state, AccountServerState.active);
      expect(pendingRestore.isRestricted, isTrue);
      expect(
        pendingRestore.restriction.kind,
        AccountRestrictionKind.pendingRestore,
      );

      // An unknown kind stays in force; a bad remaining time is "none given".
      final odd = AccountStateRefresh.fromCallable(
        _response(
          restriction: <String, Object?>{
            'inForce': true,
            'kind': 'brand_new_kind',
            'endsAtMs': 'soon',
            'remainingMs': -5,
          },
        ),
      )!;
      expect(odd.isRestricted, isTrue);
      expect(odd.restriction.endsAt, isNull);
      expect(odd.restriction.remaining, isNull);
    });

    test(
      'every action type maps to its kind; only timed kinds keep an end',
      () {
        AccountSanctionNotice read(String state, String? actionType) {
          return AccountStateRefresh.fromCallable(
            _response(
              state: state,
              sanction: <String, Object?>{
                'actionType': actionType,
                'categoryCode': null,
                'endsAtMs': 1797000000000,
              },
            ),
          )!.sanction!;
        }

        expect(
          read('suspended', 'temporary_suspension').kind,
          AccountSanctionKind.timedSuspension,
        );
        expect(
          read('suspended', 'investigation_restriction').kind,
          AccountSanctionKind.investigationRestriction,
        );
        final indefinite = read('suspended', 'indefinite_suspension');
        expect(indefinite.kind, AccountSanctionKind.indefiniteSuspension);
        expect(indefinite.endsAt, isNull);
        final banned = read('banned', 'permanent_ban');
        expect(banned.kind, AccountSanctionKind.permanentBan);
        expect(banned.endsAt, isNull);
        // A missing action type is still a restriction, with the policy copy.
        final unnamed = read('suspended', null);
        expect(unnamed.kind, AccountSanctionKind.indefiniteSuspension);
        expect(
          unnamed.categoryText,
          accountSanctionCategoryCopy['policy_violation'],
        );
      },
    );

    test('a restricted state without a sanction map is still restricted', () {
      final parsed = AccountStateRefresh.fromCallable(
        _response(state: 'banned', sanction: null),
      )!;
      expect(parsed.isRestricted, isTrue);
      expect(parsed.sanction!.kind, AccountSanctionKind.permanentBan);
    });

    test('active after normalisation carries no sanction', () {
      final parsed = AccountStateRefresh.fromCallable(
        _response(
          state: 'active',
          sanction: null,
          normalised: true,
          storedStatusActive: true,
        ),
      )!;
      expect(parsed.state, AccountServerState.active);
      expect(parsed.isRestricted, isFalse);
      expect(parsed.normalised, isTrue);
      expect(parsed.storedStatusActive, isTrue);
      expect(parsed.sanction, isNull);
    });

    // CHANGED (OWNER-Q-08). Before: `isRestricted` was derived from `state`
    // on the client and read false here. It is the server's
    // `restriction.inForce` now, which stays true for these states; they
    // still carry no sanction notice.
    test('withdrawn / inactive are not sanctions, and the server keeps them '
        'out', () {
      for (final state in ['withdrawn', 'inactive']) {
        final parsed = AccountStateRefresh.fromCallable(
          _response(state: state, sanction: null),
        )!;
        expect(parsed.isRestricted, isTrue, reason: state);
        expect(parsed.sanction, isNull, reason: state);
      }
    });

    test('the appeal: status, times and submittedToday only', () {
      SafetyAppealStatus read(String status, {bool today = false}) {
        return AccountStateRefresh.fromCallable(
          _response(
            appeal: <String, Object?>{
              'status': status,
              'submittedAtMs': 1796000000000,
              'decidedAtMs': status == 'open' ? null : 1796500000000,
              'submittedToday': today,
              // Never part of the contract; must not be read.
              'text': 'appeal text',
              'decidedBy': 'operator-1',
            },
          ),
        )!.appeal!;
      }

      final open = read('open', today: true);
      expect(open.outcome, SafetyAppealOutcome.open);
      expect(open.submittedToday, isTrue);
      expect(open.submittedAt!.millisecondsSinceEpoch, 1796000000000);
      expect(open.decidedAt, isNull);

      final accepted = read('accepted');
      expect(accepted.outcome, SafetyAppealOutcome.accepted);
      expect(accepted.submittedToday, isFalse);
      expect(accepted.decidedAt!.millisecondsSinceEpoch, 1796500000000);

      expect(read('rejected').outcome, SafetyAppealOutcome.rejected);
      expect(
        AccountStateRefresh.fromCallable(
          _response(appeal: <String, Object?>{'status': 'escalated'}),
        )!.appeal,
        isNull,
        reason: 'an unknown appeal status is not shown as anything',
      );
    });

    test('an answer that is not the contract shape is not an answer', () {
      expect(AccountStateRefresh.fromCallable(null), isNull);
      expect(AccountStateRefresh.fromCallable('active'), isNull);
      expect(
        AccountStateRefresh.fromCallable(<String, Object?>{'state': 'active'}),
        isNull,
        reason: 'no serverNow',
      );
      expect(
        AccountStateRefresh.fromCallable(
          _response(state: 'something_new', sanction: null),
        ),
        isNull,
        reason: 'an unknown state is never read as active',
      );
    });
  });

  group('refresh gateway', () {
    test('a server answer is "known"', () async {
      var calls = 0;
      final gateway = FirebaseAccountStateRefreshGateway(
        call: () async {
          calls += 1;
          return _response();
        },
      );
      final outcome = await gateway.refresh();
      expect(calls, 1);
      expect(outcome.kind, AccountStateRefreshKind.known);
      expect(outcome.isKnown, isTrue);
      expect(outcome.state!.state, AccountServerState.suspended);
    });

    test(
      'not-found (callable not deployed) is "unknown", never active',
      () async {
        final gateway = FirebaseAccountStateRefreshGateway(
          call: () async => throw _error('not-found'),
        );
        final outcome = await gateway.refresh();
        expect(outcome.kind, AccountStateRefreshKind.unknown);
        expect(outcome.state, isNull);
        expect(outcome.isKnown, isFalse);
      },
    );

    test('unauthenticated is the ended session', () async {
      final gateway = FirebaseAccountStateRefreshGateway(
        call: () async => throw _error('unauthenticated'),
      );
      expect(
        (await gateway.refresh()).kind,
        AccountStateRefreshKind.sessionEnded,
      );
    });

    test('every other failure and a malformed answer are "unknown"', () async {
      for (final code in [
        'unavailable',
        'internal',
        'deadline-exceeded',
        'permission-denied',
        'failed-precondition',
        'resource-exhausted',
      ]) {
        final gateway = FirebaseAccountStateRefreshGateway(
          call: () async => throw _error(code),
        );
        expect(
          (await gateway.refresh()).kind,
          AccountStateRefreshKind.unknown,
          reason: code,
        );
      }
      expect(
        (await FirebaseAccountStateRefreshGateway(
          call: () async => throw StateError('offline'),
        ).refresh()).kind,
        AccountStateRefreshKind.unknown,
      );
      expect(
        (await FirebaseAccountStateRefreshGateway(
          call: () async => <String, Object?>{'ok': true},
        ).refresh()).kind,
        AccountStateRefreshKind.unknown,
      );
    });

    test('the callable name and the empty request are the contract', () {
      expect(
        FirebaseAccountStateRefreshGateway.callableName,
        'refreshMyAccountState',
      );
      final source = File(
        'lib/features/account_sanction/services/'
        'account_state_refresh_service.dart',
      ).readAsStringSync();
      expect(source, contains('.call<Object?>(const <String, dynamic>{})'));
      expect(source, contains('firebaseFunctionsRegion'));
      // One call per trigger: nothing in the feature repeats on a period.
      for (final file
          in Directory('lib/features/account_sanction')
              .listSync(recursive: true)
              .whereType<File>()
              .where((file) => file.path.endsWith('.dart'))) {
        expect(
          file.readAsStringSync(),
          isNot(contains('Timer.periodic')),
          reason: file.path,
        );
      }
    });
  });

  group('account-state denial of a gated callable', () {
    test('permission-denied with an account_ detail only', () {
      for (final detail in [
        'account_suspended',
        'account_banned',
        'account_withdrawn',
        'account_inactive',
      ]) {
        expect(
          isAccountStateDenial(
            _error('permission-denied', <String, Object?>{'detail': detail}),
          ),
          isTrue,
          reason: detail,
        );
      }
      expect(
        isAccountStateDenial(
          _error('permission-denied', <String, Object?>{'detail': 'not_owner'}),
        ),
        isFalse,
      );
      expect(isAccountStateDenial(_error('permission-denied')), isFalse);
      expect(
        isAccountStateDenial(
          _error('failed-precondition', <String, Object?>{
            'detail': 'account_suspended',
          }),
        ),
        isFalse,
      );
      expect(isAccountStateDenial(StateError('account_suspended')), isFalse);
      expect(isAccountStateDenial(null), isFalse);
    });
  });

  group('remaining time', () {
    test('days, hours and minutes, rounded down', () {
      expect(
        formatSanctionRemaining(const Duration(days: 3, hours: 4, minutes: 59)),
        '3일 4시간',
      );
      expect(formatSanctionRemaining(const Duration(days: 2)), '2일');
      expect(
        formatSanctionRemaining(const Duration(hours: 5, minutes: 12)),
        '5시간 12분',
      );
      expect(formatSanctionRemaining(const Duration(hours: 1)), '1시간');
      expect(
        formatSanctionRemaining(const Duration(minutes: 12, seconds: 59)),
        '12분',
      );
      expect(formatSanctionRemaining(const Duration(seconds: 59)), '1분 미만');
      expect(formatSanctionRemaining(Duration.zero), '곧 종료돼요');
      expect(formatSanctionRemaining(const Duration(seconds: -5)), '곧 종료돼요');
    });
  });

  group('refusal without details', () {
    test('plain rejoin_restricted is a refusal without a notice', () {
      final plain = _error('failed-precondition', <String, Object?>{
        'detail': 'rejoin_restricted',
      });
      expect(SanctionSignInRefusal.fromError(plain), isNull);
      expect(SanctionSignInRefusal.isRefusalWithoutDetails(plain), isTrue);
    });

    test('a refusal with a notice, and other errors, are not that case', () {
      final withNotice = _error('failed-precondition', <String, Object?>{
        'detail': 'rejoin_restricted',
        'sanction': <String, Object?>{
          'kind': 'permanent_ban',
          'categoryCode': 'harassment',
          'endsAtMs': null,
        },
      });
      expect(
        SanctionSignInRefusal.isRefusalWithoutDetails(withNotice),
        isFalse,
      );
      expect(
        SanctionSignInRefusal.isRefusalWithoutDetails(
          _error('failed-precondition', <String, Object?>{
            'detail': 'terms_required',
          }),
        ),
        isFalse,
      );
      expect(
        SanctionSignInRefusal.isRefusalWithoutDetails(
          _error('permission-denied', <String, Object?>{
            'detail': 'rejoin_restricted',
          }),
        ),
        isFalse,
      );
      expect(
        SanctionSignInRefusal.isRefusalWithoutDetails(
          _error('failed-precondition'),
        ),
        isFalse,
      );
      expect(
        SanctionSignInRefusal.isRefusalWithoutDetails(StateError('x')),
        isFalse,
      );
    });
  });

  group('refusal memory (process memory only)', () {
    // CHANGED (T02). Before: `held(DateTime)` compared the ticket's
    // `expiresAtMs` with a wall clock. The age is monotonic now.
    test('a ticket stays usable until it is 30 minutes old (monotonic)', () {
      var monotonic = Duration.zero;
      sanctionMonotonicNow = () => monotonic;
      addTearDown(resetSanctionMonotonicNow);
      final refusal = _refusal();
      SignInRefusalMemory.remember(refusal);

      monotonic = const Duration(minutes: 29);
      expect(SignInRefusalMemory.held(), same(refusal));
      monotonic = const Duration(minutes: 30);
      expect(SignInRefusalMemory.held(), isNull);
      // Expired once, gone for good.
      monotonic = Duration.zero;
      expect(SignInRefusalMemory.held(), isNull);
    });

    test('a refusal without a ticket never replaces a held ticket', () {
      final withTicket = _refusal();
      SignInRefusalMemory.remember(withTicket);
      SignInRefusalMemory.remember(_refusal(withTicket: false));
      expect(SignInRefusalMemory.held(), same(withTicket));
    });

    test('a used ticket is not offered again; a newer one replaces it', () {
      final first = _refusal();
      SignInRefusalMemory.remember(first);
      SignInRefusalMemory.markTicketUsed(first.appealTicket!);
      expect(SignInRefusalMemory.held(), isNull);

      final second = _refusal(
        ticket: 'ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210-_ZyXwV',
      );
      SignInRefusalMemory.remember(second);
      expect(SignInRefusalMemory.held(), same(second));
    });

    // Review F4: the rights tickets of a refusal are held like its appeal
    // ticket (memory only, the same 30 monotonic minutes).
    test('a refusal that carries only rights tickets is held', () {
      final refusal = _refusal(withTicket: false, withRights: true);
      expect(refusal.appealTicket, isNull);
      SignInRefusalMemory.remember(refusal);

      final held = SignInRefusalMemory.held();
      expect(held, isNotNull);
      expect(held!.appealTicket, isNull);
      expect(held.rightsTickets, same(refusal.rightsTickets));
    });

    test('the appeal ticket was used: the rights tickets stay held, the used '
        'appeal ticket is not handed out again', () {
      final refusal = _refusal(withRights: true);
      SignInRefusalMemory.remember(refusal);
      expect(SignInRefusalMemory.held(), same(refusal));

      SignInRefusalMemory.markTicketUsed(refusal.appealTicket!);
      final held = SignInRefusalMemory.held();
      expect(held, isNotNull);
      expect(held!.appealTicket, isNull);
      expect(held.rightsTickets, same(refusal.rightsTickets));
      expect(
        held.rightsTickets!.has(RightsTicketPurpose.accountWithdrawal),
        isTrue,
      );
    });

    test('held rights tickets end with their last ticket and with the 30 '
        'monotonic minutes', () {
      var monotonic = Duration.zero;
      sanctionMonotonicNow = () => monotonic;
      addTearDown(resetSanctionMonotonicNow);

      final spent = _refusal(withTicket: false, withRights: true);
      SignInRefusalMemory.remember(spent);
      spent.rightsTickets!
        ..discard(RightsTicketPurpose.privacyInquiry)
        ..discard(RightsTicketPurpose.accountWithdrawal);
      expect(SignInRefusalMemory.held(), isNull);

      final aged = _refusal(withTicket: false, withRights: true);
      SignInRefusalMemory.remember(aged);
      monotonic = const Duration(minutes: 29);
      expect(SignInRefusalMemory.held(), isNotNull);
      monotonic = const Duration(minutes: 30);
      expect(SignInRefusalMemory.held(), isNull);
      monotonic = Duration.zero;
      expect(SignInRefusalMemory.held(), isNull, reason: 'gone for good');
    });

    test('a refusal with rights tickets but no appeal ticket keeps a usable '
        'appeal ticket that is already held', () {
      final first = _refusal();
      SignInRefusalMemory.remember(first);
      final second = _refusal(withTicket: false, withRights: true);
      SignInRefusalMemory.remember(second);

      final held = SignInRefusalMemory.held()!;
      expect(held.appealTicket, same(first.appealTicket));
      expect(held.rightsTickets, same(second.rightsTickets));
    });

    test('no string form of what is held shows a ticket', () {
      final refusal = _refusal(withRights: true);
      SignInRefusalMemory.remember(refusal);
      final text =
          '${SignInRefusalMemory.held()} '
          '${SignInRefusalMemory.held()!.rightsTickets}';
      for (final value in [
        _ticketValue,
        _inquiryTicketValue,
        _withdrawalTicketValue,
      ]) {
        expect(text, isNot(contains(value)));
      }
    });

    test('one error object is presented once', () {
      final error = _error('failed-precondition', <String, Object?>{
        'detail': 'rejoin_restricted',
      });
      expect(SignInRefusalMemory.claimPresentation(error), isTrue);
      expect(SignInRefusalMemory.claimPresentation(error), isFalse);
      expect(
        SignInRefusalMemory.claimPresentation(
          _error('failed-precondition', <String, Object?>{
            'detail': 'rejoin_restricted',
          }),
        ),
        isTrue,
        reason: 'another refusal is another presentation',
      );
    });

    test('clear() forgets the ticket and the presented error', () {
      final refusal = _refusal();
      final error = _error('failed-precondition');
      SignInRefusalMemory.remember(refusal);
      SignInRefusalMemory.claimPresentation(error);

      SignInRefusalMemory.clear();
      expect(SignInRefusalMemory.held(), isNull);
      expect(SignInRefusalMemory.claimPresentation(error), isTrue);
    });

    test('nothing in the memory can reach disk, logs or a string form', () {
      final source = File(
        'lib/features/account_sanction/services/sign_in_refusal_memory.dart',
      ).readAsStringSync();
      for (final banned in const [
        'import \'dart:io\'',
        'SharedPreferences',
        'StorageService',
        'FlutterSecureStorage',
        'debugPrint',
        'print(',
        'jsonEncode',
        'toString',
      ]) {
        expect(source, isNot(contains(banned)), reason: banned);
      }
      expect(
        const AccountSanctionRouteArgs.refusedWithoutDetails().toString(),
        isNot(contains(_ticketValue)),
      );
      expect(
        AccountSanctionRouteArgs.refusedSignIn(_refusal()).toString(),
        isNot(contains(_ticketValue)),
      );
    });
  });
}
