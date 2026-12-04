#!/usr/bin/env python3
"""생활권(campus life zone) 추천 eligibility 정책 — 순수 모듈.

1:1 추천, 3:3 블라인드 취향 미팅, 3:3 시즌 미팅이 모두 이 모듈의 semantics를
공유한다. numpy/torch/firestore 같은 무거운 의존성 없이 단독으로 import 되어야
하므로 표준 라이브러리만 사용한다 (recsys/jobs/meeting_verify_policy.py 와 같은
pure-policy 분리 패턴).

핵심 원칙
---------
- 생활권 분류 자체는 클라이언트의 ``CampusLifeZoneResolver``
  (lib/constants/campus_life_zones.dart) 가 유일한 source of truth이고,
  결과는 ``users/{uid}.onboarding.campusLifeZones`` 에 저장된다.
  추천기는 grade/department/RA 로 절대 재계산하지 않고 저장된 값만 읽는다.
- 생활권은 랭킹 점수가 아니라 **hard eligibility** 조건이다.
- 한 사용자가 여러 생활권(신촌+송도)을 가질 수 있으므로 비교는 언제나
  집합 교집합이며, 단일 값 equality 로 구현하지 않는다.
- 값이 없거나 비어 있으면 **fail-closed** (추천 불가). 다른 생활권으로
  대체 추천하지 않는다.
"""

from __future__ import annotations

from typing import Any, Iterable, Mapping, Optional, Sequence, Set, Tuple

CAMPUS_LIFE_ZONE_FIELD = "campusLifeZones"

# -----------------------------------------------------------------------------
# enforcement state (AUD-26, owner decision 2026-11)
#
# Same-zone is a HARD ELIGIBILITY CONSTRAINT of every matching path. It is not
# a rollout that can be switched on later, and there is no switch that turns it
# off:
#
#   config document missing            -> enforced
#   field missing / malformed / False  -> enforced
#   config read failed                 -> enforced
#   CLI ``--no_enforce_campus_life_zone`` / ``--allow_missing_campus_zone``
#                                      -> refused (the job stops)
#
# History: this used to be a rollout flag (`recommendationConfig/current
# .campusLifeZoneEnforced`, missing document = OFF). Production never had that
# document, so the constraint was dormant in every pipeline. The document is
# still read, but only for the policy version (provenance).
#
# ``ACTIVATION_OFF`` / ``ACTIVATION_UNKNOWN`` stay as names because stored
# documents and audit tools still carry / compare those strings; nothing in
# this module returns them any more.
# -----------------------------------------------------------------------------

RECOMMENDATION_CONFIG_COLLECTION = "recommendationConfig"
RECOMMENDATION_CONFIG_DOC = "current"
CAMPUS_LIFE_ZONE_ENFORCED_FIELD = "campusLifeZoneEnforced"
CAMPUS_LIFE_ZONE_POLICY_VERSION_FIELD = "campusLifeZonePolicyVersion"

ACTIVATION_OFF = "off"
ACTIVATION_ENFORCED = "enforced"
ACTIVATION_UNKNOWN = "unknown"


class CampusLifeZoneActivationUnknown(RuntimeError):
    """Kept for callers that still catch it. No longer raised by this module:

    an unreadable config document does not make the state unknown, because the
    state does not depend on the document.
    """


class CampusLifeZoneCannotBeDisabled(ValueError):
    """An operator asked a pipeline to run without the same-zone constraint."""


def campus_life_zone_activation_from_config(config: Any) -> str:
    """Enforcement state for a config document that was read successfully.

    Always ENFORCED: no document content (missing, empty, ``False``,
    malformed) can disable the constraint.
    """
    return ACTIVATION_ENFORCED


def campus_life_zone_enforced_from_config(config: Any) -> bool:
    """Boolean form of [campus_life_zone_activation_from_config]. Always True."""
    return campus_life_zone_activation_from_config(config) == ACTIVATION_ENFORCED


def campus_life_zone_disable_request_ignored(config: Any) -> bool:
    """True when the document carries a value the retired flag read as "off".

    The value is ignored; this only makes the ignored request observable.
    """
    if not isinstance(config, Mapping):
        return False
    if CAMPUS_LIFE_ZONE_ENFORCED_FIELD not in config:
        return False
    return config.get(CAMPUS_LIFE_ZONE_ENFORCED_FIELD) is not True


def campus_life_zone_policy_version_from_config(config: Any) -> int:
    """정책 세대(epoch). 세 런타임이 같은 정책 버전을 쓰는지 확인할 때 쓴다.

    값이 없거나 정수가 아니면 0 (초기 세대).
    """
    if not isinstance(config, Mapping):
        return 0
    raw = config.get(CAMPUS_LIFE_ZONE_POLICY_VERSION_FIELD)
    if isinstance(raw, bool) or not isinstance(raw, int):
        return 0
    return raw if raw > 0 else 0


def load_campus_life_zone_activation_with_version(db: Any) -> Tuple[str, int]:
    """Enforcement state and policy version (one read).

    The state is ENFORCED on every path. A failed read only loses the policy
    version (0): an outage must never be what lets two zones meet, and it is
    no reason to stop a batch either, since the batch enforces regardless.
    """
    try:
        snap = (
            db.collection(RECOMMENDATION_CONFIG_COLLECTION)
            .document(RECOMMENDATION_CONFIG_DOC)
            .get()
        )
        data = snap.to_dict() or {}
    except Exception:
        return ACTIVATION_ENFORCED, 0
    return (
        campus_life_zone_activation_from_config(data),
        campus_life_zone_policy_version_from_config(data),
    )


def load_campus_life_zone_activation(db: Any) -> str:
    """Enforcement state. Always ENFORCED (missing / unreadable included)."""
    state, _version = load_campus_life_zone_activation_with_version(db)
    return state


def load_campus_life_zone_enforced(db: Any, *, on_unknown: str = "raise") -> bool:
    """Boolean form. Always True.

    ``on_unknown`` is kept for the rollout-era call sites; there is no unknown
    state any more and ``"off"`` cannot disable the constraint.
    """
    return load_campus_life_zone_activation(db) == ACTIVATION_ENFORCED


def resolve_campus_life_zone_override(override: Optional[bool]) -> str:
    """State for a pipeline's ``--enforce/--no_enforce_campus_life_zone`` flag.

    ``None`` / ``True`` -> ENFORCED. ``False`` is refused: a pipeline that was
    asked to run without the constraint stops instead of silently enforcing
    (the operator would otherwise believe it was off) or silently disabling.
    """
    if override is False:
        raise CampusLifeZoneCannotBeDisabled(
            "the same campus life zone constraint cannot be disabled "
            "(--no_enforce_campus_life_zone is not supported, AUD-26)"
        )
    return ACTIVATION_ENFORCED


__all__ = [
    "ACTIVATION_ENFORCED",
    "ACTIVATION_OFF",
    "ACTIVATION_UNKNOWN",
    "CAMPUS_LIFE_ZONE_ENFORCED_FIELD",
    "CAMPUS_LIFE_ZONE_FIELD",
    "CAMPUS_LIFE_ZONE_POLICY_VERSION_FIELD",
    "CANONICAL_CAMPUS_LIFE_ZONES",
    "CampusLifeZoneActivationUnknown",
    "CampusLifeZoneCannotBeDisabled",
    "campus_life_zone_disable_request_ignored",
    "resolve_campus_life_zone_override",
    "RECOMMENDATION_CONFIG_COLLECTION",
    "RECOMMENDATION_CONFIG_DOC",
    "campus_life_zone_activation_from_config",
    "campus_life_zone_enforced_from_config",
    "campus_life_zone_policy_version_from_config",
    "load_campus_life_zone_activation",
    "load_campus_life_zone_activation_with_version",
    "read_persisted_campus_life_zones",
    "campus_life_zone_rejection",
    "campus_zone_compatibility",
    "has_compatible_campus_life_zone",
    "load_campus_life_zone_enforced",
    "normalize_campus_life_zones",
    "read_campus_life_zones_from_user_doc",
    "shared_campus_life_zones",
]


# canonical 생활권 값은 온보딩 resolver(lib/constants/campus_life_zones.dart)가
# 만드는 두 개뿐이다. 그 밖의 토큰은 손상된 값이며 생활권으로 인정하지 않는다.
CAMPUS_LIFE_ZONE_SINCHON = "sinchon"
CAMPUS_LIFE_ZONE_SONGDO = "songdo"
CANONICAL_CAMPUS_LIFE_ZONES = frozenset(
    {CAMPUS_LIFE_ZONE_SINCHON, CAMPUS_LIFE_ZONE_SONGDO}
)


def normalize_campus_life_zones(value: Any) -> Set[str]:
    """생활권 값을 canonical 집합으로 읽는다. 손상된 값은 전부 빈 집합.

    - canonical 이 아닌 토큰이 하나라도 있으면 **값 전체를 무효**로 본다
      (``["sinchon", "garbage"]`` 도 무효). 손상된 문서를 부분적으로 신뢰해
      실제로 만날 수 없는 상대를 추천하는 것보다 보충을 요구하는 편이 안전하다.
    - 빈 집합은 곧 fail-closed 이므로 호출부가 따로 분기할 필요가 없다.

    이 함수는 in-memory 값(집합/리스트/튜플)도 편의상 받는다. Firestore 에
    저장된 문서를 읽을 때는 타입까지 검증하는
    [read_persisted_campus_life_zones] 를 쓴다.
    """
    if isinstance(value, (list, tuple, set, frozenset)):
        items: Iterable[Any] = value
    elif isinstance(value, str):
        items = [value]
    else:
        return set()
    zones: Set[str] = set()
    for item in items:
        if not isinstance(item, str):
            return set()
        text = item.strip()
        if text not in CANONICAL_CAMPUS_LIFE_ZONES:
            return set()
        zones.add(text)
    return zones


def read_persisted_campus_life_zones(value: Any) -> Set[str]:
    """Firestore 에 저장된 ``campusLifeZones`` 필드를 읽는다 (스키마 검증 포함).

    canonical 스키마는 ``List<String>`` 이다. raw string ``"sinchon"`` 처럼
    타입이 다른 값은 손상으로 보고 빈 집합을 돌려준다 (fail-closed).
    """
    if not isinstance(value, (list, tuple)):
        return set()
    return normalize_campus_life_zones(value)


def read_campus_life_zones_from_user_doc(doc: Any) -> Set[str]:
    """raw ``users/{uid}`` 문서에서 생활권을 읽는다.

    canonical 위치는 중첩된 ``onboarding`` 맵이다. 필드를 flatten 하는
    index/projection 도 동작하도록 top level 도 함께 허용한다.
    """
    if not isinstance(doc, Mapping):
        return set()
    onboarding = doc.get("onboarding")
    if isinstance(onboarding, Mapping):
        zones = read_persisted_campus_life_zones(
            onboarding.get(CAMPUS_LIFE_ZONE_FIELD)
        )
        if zones:
            return zones
    return read_persisted_campus_life_zones(doc.get(CAMPUS_LIFE_ZONE_FIELD))


def has_compatible_campus_life_zone(left: Any, right: Any) -> bool:
    """두 사용자는 생활권이 교차할 때만 서로 추천될 수 있다.

    equality 가 아니라 집합 교집합이다. 복수 생활권 사용자
    (``['sinchon', 'songdo']``) 는 양쪽 단일 생활권 모두와 호환된다.
    """
    left_zones = normalize_campus_life_zones(left)
    right_zones = normalize_campus_life_zones(right)
    if not left_zones or not right_zones:
        return False
    return bool(left_zones & right_zones)


def shared_campus_life_zones(zone_values: Iterable[Any]) -> Set[str]:
    """그룹 전원이 공유하는 생활권 (교집합).

    3:3 미팅에서 쓴다. 전원이 실제로 함께 만날 수 있어야 하므로 다수결·
    대표자·첫 멤버 기준은 절대 허용되지 않는다. 한 명이라도 생활권 정보가
    없으면 빈 집합을 돌려준다 (fail-closed).
    """
    shared: Optional[Set[str]] = None
    saw_any = False
    for value in zone_values:
        saw_any = True
        zones = normalize_campus_life_zones(value)
        if not zones:
            return set()
        shared = zones if shared is None else (shared & zones)
        if not shared:
            return set()
    if not saw_any:
        return set()
    return shared or set()


def campus_life_zone_rejection(
    actor_meta: Optional[Mapping[str, Any]],
    candidate_meta: Optional[Mapping[str, Any]],
) -> Optional[str]:
    """1:1 추천 pair 가 거부되면 skip 사유를, 통과하면 None 을 돌려준다.

    boolean predicate 와 분리해 두어 호출부가 생활권 사유를 일반 "policy"
    카운터에 뭉뚱그리지 않고 구분해서 관측할 수 있게 한다.
    """
    actor_zones = normalize_campus_life_zones(
        (actor_meta or {}).get(CAMPUS_LIFE_ZONE_FIELD)
    )
    candidate_zones = normalize_campus_life_zones(
        (candidate_meta or {}).get(CAMPUS_LIFE_ZONE_FIELD)
    )
    if not actor_zones or not candidate_zones:
        return "missing_campus_life_zones"
    if not (actor_zones & candidate_zones):
        return "campus_life_zone_mismatch"
    return None


def campus_zone_compatibility(
    left_zones: Sequence[str],
    right_zones: Sequence[str],
    *,
    allow_missing_campus_zone: bool = False,
) -> Tuple[bool, Optional[str]]:
    """두 그룹의 공통 생활권 판정. ``regionId`` 정책과 완전히 독립이다.

    ``regionId`` 는 대학/파티션 키이고 생활권은 신촌/송도 캠퍼스 생활권으로
    서로 다른 축이다. 두 정책은 각각 독립적으로 적용된다.

    Returns:
        ``(ok, skip_reason)``. 통과하면 ``(True, None)``.
    """
    left = normalize_campus_life_zones(list(left_zones))
    right = normalize_campus_life_zones(list(right_zones))
    if not left or not right:
        # AUD-26: a group whose zone cannot be determined is matched with
        # nobody. ``allow_missing_campus_zone`` used to waive this; it is kept
        # in the signature for the call sites and refused when set.
        if allow_missing_campus_zone:
            raise CampusLifeZoneCannotBeDisabled(
                "allow_missing_campus_zone is not supported: a missing campus "
                "life zone is never compatible (AUD-26)"
            )
        return False, "missing_campus_life_zones"
    if left & right:
        return True, None
    return False, "campus_life_zone_mismatch"
