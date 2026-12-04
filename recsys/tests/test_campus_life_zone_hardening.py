"""생활권 정책의 장애/손상 데이터 semantics (Python 런타임).

두 가지를 고정한다.

1. activation read failure 가 fail-open 이 되지 않는다.
   "아직 활성화한 적 없음"(문서 없음)과 "지금 상태를 모름"(조회 실패)은
   다른 상태이고, 배치는 후자에서 추천을 새로 쓰지 않는다.
2. canonical 이 아닌 생활권 값은 생활권으로 인정하지 않는다.
"""

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
for path in (ROOT, ROOT / "lib" / "ai_recommend_model"):
    if str(path) not in sys.path:
        sys.path.insert(0, str(path))

from campus_life_zone_policy import (  # noqa: E402
    ACTIVATION_ENFORCED,
    ACTIVATION_OFF,
    CampusLifeZoneActivationUnknown,
    campus_life_zone_activation_from_config,
    campus_life_zone_policy_version_from_config,
    has_compatible_campus_life_zone,
    load_campus_life_zone_activation,
    load_campus_life_zone_activation_with_version,
    load_campus_life_zone_enforced,
    normalize_campus_life_zones,
    read_campus_life_zones_from_user_doc,
    read_persisted_campus_life_zones,
    shared_campus_life_zones,
)

SINCHON = "sinchon"
SONGDO = "songdo"


class _Snapshot:
    def __init__(self, data):
        self._data = data

    def to_dict(self):
        return self._data


class _DocRef:
    def __init__(self, data):
        self._data = data

    def get(self):
        return _Snapshot(self._data)


class _Collection:
    def __init__(self, data):
        self._data = data

    def document(self, _doc_id):
        return _DocRef(self._data)


class _Db:
    """조회에 성공하는 Firestore stub."""

    def __init__(self, data):
        self._data = data

    def collection(self, _name):
        return _Collection(self._data)


class _FailingDb:
    """조회 자체가 실패하는 Firestore stub (네트워크/권한 장애)."""

    def __init__(self, error=None):
        self._error = error or RuntimeError("deadline exceeded")

    def collection(self, _name):
        raise self._error


# ---------------------------------------------------------------- activation


# AUD-26 (owner decision): same-zone is a hard eligibility constraint with no
# switch. The tests below used to pin the rollout flag ("missing document =
# explicit OFF", "read failure = UNKNOWN and the batch aborts", "diagnostic
# tools may opt into OFF"). That policy is reversed; they now pin ENFORCED.


def test_missing_document_is_enforced():
    assert load_campus_life_zone_activation(_Db(None)) == ACTIVATION_ENFORCED
    assert load_campus_life_zone_activation(_Db({})) == ACTIVATION_ENFORCED
    assert load_campus_life_zone_enforced(_Db(None)) is True
    assert ACTIVATION_OFF != ACTIVATION_ENFORCED


def test_explicit_true_is_enforced():
    assert (
        load_campus_life_zone_activation(_Db({"campusLifeZoneEnforced": True}))
        == ACTIVATION_ENFORCED
    )
    assert load_campus_life_zone_enforced(_Db({"campusLifeZoneEnforced": True})) is True


def test_no_config_value_can_disable_the_policy():
    for value in (False, "false", 0, None, "true", 1, "ON", [True], {"value": True}):
        assert (
            campus_life_zone_activation_from_config({"campusLifeZoneEnforced": value})
            == ACTIVATION_ENFORCED
        ), value
        assert (
            load_campus_life_zone_activation(_Db({"campusLifeZoneEnforced": value}))
            == ACTIVATION_ENFORCED
        ), value


def test_read_failure_is_enforced_not_unknown():
    """An unreadable config never means "no filter", and it no longer stops
    the batch either: the batch enforces regardless of the document."""
    assert load_campus_life_zone_activation(_FailingDb()) == ACTIVATION_ENFORCED
    assert load_campus_life_zone_enforced(_FailingDb()) is True
    assert load_campus_life_zone_activation_with_version(_FailingDb()) == (
        ACTIVATION_ENFORCED,
        0,
    )
    # the exception type survives for callers that still catch it
    assert issubclass(CampusLifeZoneActivationUnknown, RuntimeError)


def test_read_only_tools_cannot_opt_into_off():
    assert load_campus_life_zone_enforced(_FailingDb(), on_unknown="off") is True
    assert load_campus_life_zone_enforced(_Db(None), on_unknown="off") is True


def test_permission_denied_is_also_enforced():
    class _PermissionDenied(Exception):
        pass

    assert (
        load_campus_life_zone_activation(_FailingDb(_PermissionDenied("denied")))
        == ACTIVATION_ENFORCED
    )


def test_explicit_off_requests_are_refused_not_honoured():
    from campus_life_zone_policy import (
        CampusLifeZoneCannotBeDisabled,
        campus_life_zone_disable_request_ignored,
        campus_zone_compatibility,
        resolve_campus_life_zone_override,
    )

    assert resolve_campus_life_zone_override(None) == ACTIVATION_ENFORCED
    assert resolve_campus_life_zone_override(True) == ACTIVATION_ENFORCED
    with pytest.raises(CampusLifeZoneCannotBeDisabled):
        resolve_campus_life_zone_override(False)
    with pytest.raises(CampusLifeZoneCannotBeDisabled):
        campus_zone_compatibility([], ["sinchon"], allow_missing_campus_zone=True)
    assert campus_life_zone_disable_request_ignored(None) is False
    assert campus_life_zone_disable_request_ignored({}) is False
    assert campus_life_zone_disable_request_ignored({"campusLifeZoneEnforced": True}) is False
    assert campus_life_zone_disable_request_ignored({"campusLifeZoneEnforced": False}) is True


def test_policy_version_is_read_with_the_state():
    state, version = load_campus_life_zone_activation_with_version(
        _Db({"campusLifeZoneEnforced": True, "campusLifeZonePolicyVersion": 3})
    )
    assert (state, version) == (ACTIVATION_ENFORCED, 3)
    assert campus_life_zone_policy_version_from_config({}) == 0
    assert campus_life_zone_policy_version_from_config(
        {"campusLifeZonePolicyVersion": "3"}
    ) == 0
    assert campus_life_zone_policy_version_from_config(
        {"campusLifeZonePolicyVersion": True}
    ) == 0


# ------------------------------------------------------------ malformed data


@pytest.mark.parametrize(
    "value",
    [
        ["garbage"],
        [SINCHON, "garbage"],
        ["SINCHON"],
        ["신촌"],
        [""],
        [SINCHON, ""],
        [SINCHON, None],
        [SINCHON, 1],
        [None],
        [123],
        [],
    ],
)
def test_malformed_zone_values_are_rejected(value):
    assert read_persisted_campus_life_zones(value) == set()


@pytest.mark.parametrize("value", ["sinchon", 123, None, True, {"zone": SINCHON}])
def test_invalid_stored_types_are_rejected(value):
    """§12 — canonical 스키마는 List<String> 이다. raw string 도 무효."""
    assert read_persisted_campus_life_zones(value) == set()


def test_canonical_values_are_accepted():
    assert read_persisted_campus_life_zones([SINCHON]) == {SINCHON}
    assert read_persisted_campus_life_zones([SONGDO]) == {SONGDO}
    assert read_persisted_campus_life_zones([SINCHON, SONGDO]) == {SINCHON, SONGDO}


def test_garbage_never_matches_even_against_itself():
    """§10 — 같은 손상 값끼리도 호환으로 보지 않는다."""
    assert has_compatible_campus_life_zone(["garbage"], ["garbage"]) is False
    assert has_compatible_campus_life_zone(["garbage"], [SINCHON]) is False
    assert has_compatible_campus_life_zone([SINCHON, "garbage"], [SINCHON]) is False


def test_dual_zone_still_bridges_both_sides():
    assert has_compatible_campus_life_zone([SINCHON, SONGDO], [SONGDO]) is True
    assert has_compatible_campus_life_zone([SINCHON, SONGDO], [SINCHON]) is True


def test_group_intersection_rejects_malformed_member():
    """그룹 한 명이라도 손상된 값이면 공통 생활권이 없다 (fail-closed)."""
    assert shared_campus_life_zones([[SINCHON], [SINCHON], ["garbage"]]) == set()
    assert shared_campus_life_zones([[SINCHON], [SINCHON], [SINCHON]]) == {SINCHON}


def test_user_document_reader_uses_persisted_schema_validation():
    assert read_campus_life_zones_from_user_doc(
        {"onboarding": {"campusLifeZones": [SINCHON]}}
    ) == {SINCHON}
    # raw string 으로 저장된 손상 문서
    assert (
        read_campus_life_zones_from_user_doc(
            {"onboarding": {"campusLifeZones": SINCHON}}
        )
        == set()
    )
    # canonical 이 아닌 토큰
    assert (
        read_campus_life_zones_from_user_doc(
            {"onboarding": {"campusLifeZones": ["sinchon-campus"]}}
        )
        == set()
    )


def test_in_memory_helper_still_accepts_sets_and_tuples():
    """내부 helper 는 컬렉션 타입을 편하게 받는다 (스키마 검증과 분리)."""
    assert normalize_campus_life_zones({SINCHON}) == {SINCHON}
    assert normalize_campus_life_zones((SINCHON, SONGDO)) == {SINCHON, SONGDO}
    assert normalize_campus_life_zones({"garbage"}) == set()
