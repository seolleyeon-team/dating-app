"""RECS / G8, OWNER-Q-03 — the 1:1 recommender on seeded synthetic populations.

Each case starts ``tests/recsys_scale_harness.py`` in a process of its own
(clean module state, its own peak memory) and reads the JSON it writes. The
harness runs the real SVD / KNN / RRF / daily entry points against an
in-memory stand-in for Firestore; nothing leaves this machine.

Sizes: ``RECSYS_SCALE_SIZES`` (comma separated), default ``100`` (about three
minutes for the whole file). 1,000 and 10,000 are selected explicitly, because
one 1,000 run takes minutes and the file starts six of them:

    RECSYS_SCALE_SIZES=1000  python -m pytest -q tests/test_recsys_scale_synthetic.py
    RECSYS_SCALE_SIZES=10000 python -m pytest -q tests/test_recsys_scale_synthetic.py -k hard_rule

No skip marker is used for the larger sizes (tests/test_python_skip_inventory.py
pins every skip): a size that is not selected is simply not parametrized.
``RECSYS_SCALE_REPORT_DIR`` keeps the JSON results.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from functools import lru_cache
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
HARNESS = REPO_ROOT / "tests" / "recsys_scale_harness.py"
SEED = 20261223
SIZES = [int(part) for part in os.environ.get("RECSYS_SCALE_SIZES", "100").split(",") if part.strip()]
# Controls and the repeat run are bounded: they multiply the run time.
CONTROL_SIZES = [size for size in SIZES if size <= 1000]
ZONE_MIXES = ["uniform", "dominant", "two_zone"]

sys.path.insert(0, str(REPO_ROOT / "tests"))
sys.path.insert(0, str(REPO_ROOT / "lib" / "ai_recommend_model"))


def _run(users: int, zone_mix: str, seed: int, variant: str, repeat: int = 0) -> dict:
    report_dir = os.environ.get("RECSYS_SCALE_REPORT_DIR")
    name = f"scale_{users}_{zone_mix}_{variant}_{seed}_{repeat}.json"
    out = Path(report_dir) / name if report_dir else None
    env = dict(os.environ)
    env["PYTHONPATH"] = str(REPO_ROOT)
    env["PYTHONIOENCODING"] = "utf-8"
    command = [
        sys.executable, str(HARNESS),
        "--users", str(users), "--zone-mix", zone_mix, "--seed", str(seed), "--variant", variant,
    ]
    if out is not None:
        out.parent.mkdir(parents=True, exist_ok=True)
        command += ["--out", str(out)]
    done = subprocess.run(command, cwd=str(REPO_ROOT), env=env, capture_output=True, text=True, encoding="utf-8")
    assert done.returncode == 0, done.stderr[-3000:]
    return json.loads(out.read_text(encoding="utf-8") if out is not None else done.stdout)


@lru_cache(maxsize=None)
def _result(users: int, zone_mix: str, seed: int = SEED, variant: str = "full", repeat: int = 0) -> dict:
    return _run(users, zone_mix, seed, variant, repeat)


@pytest.mark.parametrize("zone_mix", ZONE_MIXES)
@pytest.mark.parametrize("users", SIZES)
def test_no_recommendation_breaks_a_hard_rule(users: int, zone_mix: str):
    result = _result(users, zone_mix)

    # Every document the batch wrote (svd, knn, rrf sources and the daily
    # top 3): no pair across zones, nobody without a valid zone on either
    # side, no restricted / hidden / stale candidate, no blocked or
    # friend-excluded pair, no same-department pair one side opted out of.
    assert result["violations"] == {key: 0 for key in result["violations"]}, result["violations"]
    assert result["daily"]["zonelessUsersWithRecommendations"] == 0
    assert result["daily"]["restrictedUsersWithRecommendations"] == 0

    # The population really contains what the rules are about ...
    population = result["population"]
    assert population["zoneless"] > 0 and population["restricted"] > 0 and population["hidden"] > 0
    assert all(count > 0 for count in population["excludedPairs"].values())
    assert population["zoneCounts"]["sinchonOnly"] > 0 and population["zoneCounts"]["songdoOnly"] > 0
    # ... and the batch really produced recommendations (0 violations of
    # nothing would prove nothing).
    for source in ("svd", "knn", "rrf", "daily"):
        assert result["sources"][source]["withItems"] > 0, source
    assert result["daily"]["eligibleViewersWithRecommendations"] >= population["eligibleViewers"] // 2
    # A pair whose members both switched the avoidance off is recommended again.
    assert result["control"]["inactiveFriendPairShown"] > 0
    assert result["clipSource"] == "not run"


@pytest.mark.parametrize("users", CONTROL_SIZES)
def test_the_output_is_deterministic_for_a_fixed_seed(users: int):
    # Same seed, same (pinned) clock, a second process: the same documents
    # with the same accounts in the same order and the same scores.
    first = _result(users, "uniform")
    again = _result(users, "uniform", repeat=1)
    assert first["clock"] == again["clock"] == "pinned"
    assert again["digest"] == first["digest"]
    assert again["scoreDigest"] == first["scoreDigest"]
    assert again["sources"] == first["sources"]
    assert again["daily"] == first["daily"]


def test_another_seed_gives_another_population():
    size = min(SIZES)
    assert _result(size, "uniform", seed=SEED + 1)["digest"] != _result(size, "uniform")["digest"]


@pytest.mark.parametrize("users", CONTROL_SIZES)
def test_control_the_exclusions_are_what_removes_the_excluded_pairs(users: int):
    # Same seed, same events, but no block and no friend-exclusion document:
    # the very pairs that never appear in the full run appear here.
    assert _result(users, "uniform")["control"]["excludedPairShown"] == 0
    control = _result(users, "uniform", variant="no_exclusions")
    assert control["control"]["excludedPairShown"] > 0
    assert control["violations"]["crossZone"] == 0


@pytest.mark.parametrize("users", CONTROL_SIZES)
def test_control_the_zone_gate_is_what_removes_the_cross_zone_pairs(users: int):
    # Same seed, same events, everybody with a zone moved into ONE zone: pairs
    # that are cross-zone under the real assignment are recommended now, so the
    # model does propose them and the zone gate is what keeps them out.
    assert _result(users, "uniform")["control"]["crossZoneByOriginalAssignment"] == 0
    control = _result(users, "uniform", variant="one_zone")
    assert control["control"]["crossZoneByOriginalAssignment"] > 0
    # Users without a valid zone stay excluded even then.
    assert control["violations"]["zonelessViewer"] == 0
    assert control["violations"]["zonelessCandidate"] == 0
    assert control["daily"]["zonelessUsersWithRecommendations"] == 0


def test_the_checker_rejects_every_damaged_zone_value():
    import recsys_scale_harness as harness

    for shape in harness.NO_ZONE_SHAPES:
        assert harness._valid_zones(harness._zone_value(shape)) == set(), shape
    assert harness._valid_zones(["sinchon"]) == {"sinchon"}
    assert harness._valid_zones(["sinchon", "songdo"]) == {"sinchon", "songdo"}


def test_an_operations_account_is_no_viewer_and_no_candidate():
    # Found by the scale run: the per-source exports and the RRF merge wrote a
    # feed FOR an operations account (the daily job did not).
    from seolleyeon_recommendation_privacy import build_recommendation_privacy_policy

    ready = {"isStudentVerified": True, "initialSetupComplete": True, "status": "active"}
    policy = build_recommendation_privacy_policy(
        [
            ("member_a", ready),
            ("member_b", ready),
            ("staff", {**ready, "accountType": "operations"}),
            ("staff_upper", {**ready, "accountType": " Operations "}),
        ],
        [],
        date_key="20261223",
    )
    assert policy.ready_user_ids == frozenset({"member_a", "member_b"})
    assert policy.candidate_user_ids == frozenset({"member_a", "member_b"})
    assert policy.allows("member_a", "member_b") is True
    assert policy.allows("staff", "member_a") is False
    assert policy.allows("member_a", "staff") is False
    assert policy.filter_items("staff", [{"uid": "member_a"}]) == []
