import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:seolleyeon/services/campus_life_zone_repair_service.dart';
import 'package:seolleyeon/shared/utils/campus_life_zone_values.dart';
import 'package:seolleyeon/shared/utils/recommendation_eligibility.dart';

Map<String, dynamic> _profile(dynamic zones) => <String, dynamic>{
  'onboarding': <String, dynamic>{'campusLifeZones': zones},
};

void main() {
  group('canonical 생활권 값 검증', () {
    test('canonical 값만 통과한다', () {
      expect(CampusLifeZoneValues.readPersisted(['sinchon']), {'sinchon'});
      expect(CampusLifeZoneValues.readPersisted(['songdo']), {'songdo'});
      expect(CampusLifeZoneValues.readPersisted(['sinchon', 'songdo']), {
        'sinchon',
        'songdo',
      });
    });

    test('손상된 값은 값 전체를 무효로 본다', () {
      for (final value in <List<dynamic>>[
        ['garbage'],
        ['sinchon', 'garbage'],
        ['SINCHON'],
        ['신촌'],
        [''],
        ['sinchon', ''],
        ['sinchon', null],
        ['sinchon', 1],
        <dynamic>[],
      ]) {
        expect(
          CampusLifeZoneValues.readPersisted(value),
          isEmpty,
          reason: '$value 는 생활권으로 인정되면 안 된다',
        );
      }
    });

    test('저장 타입이 다르면 무효다 (raw string 포함)', () {
      for (final value in <dynamic>[
        'sinchon',
        123,
        null,
        true,
        {'zone': 'sinchon'},
      ]) {
        expect(
          CampusLifeZoneValues.readPersisted(value),
          isEmpty,
          reason: '$value 는 List<String> 스키마가 아니다',
        );
      }
    });
  });

  group('serving guard 가 손상된 값을 인정하지 않는다', () {
    test('같은 손상 값끼리도 추천되지 않는다', () {
      expect(
        RecommendationEligibility.isCampusLifeZoneCompatible(
          _profile(['garbage']),
          _profile(['garbage']),
        ),
        isFalse,
      );
    });

    test('raw string 으로 저장된 프로필은 생활권이 없는 것으로 본다', () {
      expect(
        RecommendationEligibility.campusLifeZonesOf(_profile('sinchon')),
        isEmpty,
      );
      expect(
        RecommendationEligibility.hasCompatibleCampusLifeZone(const {
          'sinchon',
        }, RecommendationEligibility.campusLifeZonesOf(_profile('sinchon'))),
        isFalse,
      );
    });

    test('이중 생활권은 그대로 양쪽과 호환된다', () {
      expect(
        RecommendationEligibility.isCampusLifeZoneCompatible(
          _profile(['sinchon', 'songdo']),
          _profile(['songdo']),
        ),
        isTrue,
      );
    });

    test('보충 서비스도 손상된 값을 보충 필요 상태로 본다', () {
      expect(
        CampusLifeZoneRepairService.hasZones(_profile(['garbage'])),
        isFalse,
      );
      expect(
        CampusLifeZoneRepairService.hasZones(_profile('sinchon')),
        isFalse,
      );
      expect(
        CampusLifeZoneRepairService.hasZones(_profile(['sinchon'])),
        isTrue,
      );
    });
  });

  group('serving guard 는 무조건 적용된다 (stale 문서 포함)', () {
    // The server has no rollout switch. These tests used to pin when the
    // client guard was skipped (document stamped `off`, activation OFF or
    // unknown); the contract is now that nothing skips it.
    final service = File(
      'lib/services/ai_recommendation_service.dart',
    ).readAsStringSync();

    test('문서의 정책 stamp 를 읽지 않는다 (off 로 찍힌 문서도 걸러진다)', () {
      expect(service, isNot(contains('policyStateOf')));
      expect(service, isNot(contains('documentPolicyState')));
      expect(service, isNot(contains("['policy']")));
      expect(service, isNot(contains("'campusLifeZone'")));
    });

    test('activation 조회·판정 경로가 서비스에 없다', () {
      expect(service, isNot(contains('shouldEnforceCampusLifeZone')));
      expect(service, isNot(contains('CampusLifeZoneActivation')));
      expect(service, isNot(contains('loadActivation')));
      expect(service, isNot(contains('enforcedObserved')));
      expect(service, isNot(contains('passesCampusLifeZoneGate')));
      expect(service, isNot(contains('recommendationConfig')));
    });

    test('후보 hydrate 는 조건 없이 생활권 교집합을 요구한다', () {
      final start = service.indexOf(
        'Future<List<AiRecommendedProfile>> '
        '_hydrateProfiles(',
      );
      expect(start, isNonNegative);
      final body = service.substring(
        start,
        service.indexOf('_emptyFeedBecauseNoModelRecs(', start),
      );
      // The viewer zones are always read ...
      expect(
        body,
        contains(
          'final viewerZones = RecommendationEligibility.campusLifeZonesOf(',
        ),
      );
      // ... and every candidate goes through the fail-closed intersection.
      expect(
        body,
        contains('if (!RecommendationEligibility.hasCompatibleCampusLifeZone('),
      );
      expect(body, isNot(contains('enforce')));
      // The Play review feed uses the same hydrate: no exemption argument.
      expect(service, isNot(contains("'off'")));
    });

    test('생활권이 없는 viewer 는 문서와 무관하게 보충 안내만 받는다', () {
      final start = service.indexOf(
        'final viewerZones = RecommendationEligibility.campusLifeZonesOf(',
        service.indexOf(
          'Future<RecommendationFeedResult> fetchMysteryFeedResult',
        ),
      );
      expect(start, isNonNegative);
      final next = service.substring(start, start + 700);
      expect(next, contains('if (viewerZones.isEmpty) {'));
      expect(next, contains('RecommendationFeedStatus.campusLifeZoneRequired'));
      // Decided before any recommendation document is fetched.
      expect(
        service.indexOf('if (viewerZones.isEmpty) {', start),
        lessThan(service.indexOf("_fetchRawRecs(uid, 'rrf')")),
      );
    });

    test('차단 목록 조회는 ownerVisible 조건 그대로다', () {
      expect(
        service,
        contains('.where(ownerVisibleBlockField, isEqualTo: true)'),
      );
    });
  });

  group('activation 판정 규칙', () {
    // AUD-26: 정책이 flag 가 아니게 됐다 (이전: 정확히 boolean true 일 때만 ON).
    test('어떤 config 값으로도 꺼지지 않는다', () {
      for (final value in <dynamic>[true, 'true', 1, 'ON', false, null]) {
        expect(
          CampusLifeZoneRepairService.enforcedFromConfig(<String, dynamic>{
            'campusLifeZoneEnforced': value,
          }),
          isTrue,
        );
      }
    });
  });
}
