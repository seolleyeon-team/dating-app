"""A same-date export must not clobber the documents it just wrote.

Production finding (2026-12-12): the CLIP exporter wrote a status document
(``empty`` / ``skipped`` with a reason and the campus-life-zone policy stamp)
for every viewer, and then its "erase stale output" pass replaced every one
of them that had no recommendation with ``status: ineligible`` and no policy
stamp. With 23 users and no displayable pair, all 23 CLIP documents were
``ineligible``; the verify step counted them as a failed source and as a
policy-provenance mismatch, so ``recs-verify`` failed every day.
"""

from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

MODEL_DIR = Path(__file__).resolve().parents[2] / "lib" / "ai_recommend_model"
sys.path.insert(0, str(MODEL_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from seolleyeon_recommendation_privacy import (  # noqa: E402
    REASON_NO_DISPLAYABLE_CANDIDATE,
    REASON_VIEWER_PRIVACY_NOT_READY,
    build_recommendation_privacy_policy,
    plan_stale_source_documents,
)

DATE_KEY = "20261212"
POLICY = {"campusLifeZone": "enforced", "campusLifeZonePolicyVersion": 0}
READY = {"isStudentVerified": True, "initialSetupComplete": True}
NOT_READY = {"isStudentVerified": False, "initialSetupComplete": True}


# ---------------------------------------------------------------------------
# The planner
# ---------------------------------------------------------------------------


def test_a_viewer_the_run_wrote_is_never_replaced():
    plan = plan_stale_source_documents(
        written_viewer_ids={"a", "b"},
        known_viewer_ids={"a", "b"},
        ready_user_ids={"a"},
    )
    assert plan == {}


def test_ready_viewer_without_output_is_empty_not_ineligible():
    plan = plan_stale_source_documents(
        written_viewer_ids=set(),
        known_viewer_ids={"ready", "blocked"},
        ready_user_ids={"ready"},
    )
    assert plan == {
        "ready": {"status": "empty", "reason": REASON_NO_DISPLAYABLE_CANDIDATE},
        "blocked": {
            "status": "ineligible",
            "reason": REASON_VIEWER_PRIVACY_NOT_READY,
        },
    }


def test_blank_ids_are_ignored():
    assert (
        plan_stale_source_documents(
            written_viewer_ids=set(),
            known_viewer_ids={"", "  "},
            ready_user_ids=set(),
        )
        == {}
    )


# ---------------------------------------------------------------------------
# The exporters, against a fake Firestore
# ---------------------------------------------------------------------------


class _FakeWriter:
    def __init__(self, store):
        self._store = store

    def set(self, ref, payload, merge=False):
        assert merge is False
        self._store.setdefault(ref.path, []).append(dict(payload))

    def close(self):
        pass


class _FakeDb:
    def __init__(self, existing_viewers):
        self.writes: dict[str, list[dict]] = {}
        self._existing = list(existing_viewers)

    def bulk_writer(self):
        return _FakeWriter(self.writes)

    def document(self, path):
        return SimpleNamespace(path=path)

    def collection(self, name):
        assert name == "modelRecs"
        return SimpleNamespace(
            list_documents=lambda: [SimpleNamespace(id=uid) for uid in self._existing]
        )

    def final(self, uid, source):
        """The document as Firestore would hold it: the last write wins."""
        history = self.writes[f"modelRecs/{uid}/daily/{DATE_KEY}/sources/{source}"]
        return history[-1], len(history)


def _install(monkeypatch, module, db, user_records):
    policy = build_recommendation_privacy_policy(user_records, [], date_key=DATE_KEY)
    monkeypatch.setattr(module, "require_firestore", lambda: None)
    monkeypatch.setattr(
        module,
        "firestore",
        SimpleNamespace(Client=lambda **_kwargs: db, SERVER_TIMESTAMP="ts"),
    )
    monkeypatch.setattr(
        module, "load_recommendation_privacy_policy", lambda _db, date_key=None: policy
    )


def test_clip_keeps_the_status_documents_it_wrote(monkeypatch):
    import seolleyeon_clip_train_export_v3 as clip

    users = [("ready_a", READY), ("ready_b", READY), ("ready_c", READY), ("blocked", NOT_READY)]
    db = _FakeDb(existing_viewers=["ready_a", "ready_b", "ready_c", "blocked", "old_viewer"])
    _install(monkeypatch, clip, db, users)

    clip.export_to_firestore(
        "demo-project",
        DATE_KEY,
        {"ready_a": [{"uid": "ready_b", "score": 1.0}]},
        algorithm_version="test",
        model_meta={"type": "clip"},
        source_status_by_uid={
            "ready_a": {"status": "ready"},
            "ready_b": {"status": "empty", "reason": "no_candidate"},
            "ready_c": {"status": "skipped", "reason": "embedding_missing"},
            "blocked": {"status": "empty", "reason": "no_candidate"},
        },
        policy_provenance=POLICY,
    )

    ready_a, writes_a = db.final("ready_a", "clip")
    assert (ready_a["status"], ready_a["topN"], writes_a) == ("ready", 1, 1)

    # The regression: these two used to end as "ineligible" without a policy.
    ready_b, writes_b = db.final("ready_b", "clip")
    assert (ready_b["status"], ready_b["reason"], writes_b) == ("empty", "no_candidate", 1)
    ready_c, writes_c = db.final("ready_c", "clip")
    assert (ready_c["status"], ready_c["reason"], writes_c) == (
        "skipped",
        "embedding_missing",
        1,
    )

    blocked, _ = db.final("blocked", "clip")
    assert (blocked["status"], blocked["reason"], blocked["items"]) == (
        "ineligible",
        REASON_VIEWER_PRIVACY_NOT_READY,
        [],
    )
    old_viewer, _ = db.final("old_viewer", "clip")
    assert old_viewer["status"] == "ineligible"

    # Every document says which zone policy produced it.
    for path, history in db.writes.items():
        assert history[-1]["policy"] == POLICY, path


def test_clip_ready_status_with_every_candidate_filtered_becomes_empty(monkeypatch):
    import seolleyeon_clip_train_export_v3 as clip

    # "blocked" is not displayable, so ready_a's only candidate is removed.
    users = [("ready_a", READY), ("blocked", NOT_READY)]
    db = _FakeDb(existing_viewers=["ready_a"])
    _install(monkeypatch, clip, db, users)

    clip.export_to_firestore(
        "demo-project",
        DATE_KEY,
        {"ready_a": [{"uid": "blocked", "score": 1.0}]},
        algorithm_version="test",
        model_meta={"type": "clip"},
        source_status_by_uid={"ready_a": {"status": "ready"}},
        policy_provenance=POLICY,
    )

    doc, writes = db.final("ready_a", "clip")
    assert (doc["status"], doc["reason"], doc["items"], writes) == (
        "empty",
        REASON_NO_DISPLAYABLE_CANDIDATE,
        [],
        1,
    )
    assert doc["policy"] == POLICY


@pytest.mark.parametrize("source", ["svd", "knn"])
def test_collaborative_exporters_stamp_the_documents_they_erase(monkeypatch, source):
    module = __import__(f"seolleyeon_{source}_train_export_v3")
    users = [("ready_a", READY), ("ready_b", READY), ("blocked", NOT_READY)]
    db = _FakeDb(existing_viewers=["ready_a", "ready_b", "blocked"])
    _install(monkeypatch, module, db, users)

    module.export_to_firestore(
        "demo-project",
        DATE_KEY,
        {"ready_a": [{"uid": "ready_b", "score": 1.0}]},
        algorithm_version="test",
        model_meta={"type": source},
        policy_provenance=POLICY,
    )

    ready_a, writes_a = db.final("ready_a", source)
    assert (ready_a["status"], writes_a) == ("ready", 1)
    ready_b, _ = db.final("ready_b", source)
    assert (ready_b["status"], ready_b["reason"]) == (
        "empty",
        REASON_NO_DISPLAYABLE_CANDIDATE,
    )
    blocked, _ = db.final("blocked", source)
    assert blocked["status"] == "ineligible"
    for path, history in db.writes.items():
        assert history[-1]["policy"] == POLICY, path


# ---------------------------------------------------------------------------
# What the verify step makes of the result
# ---------------------------------------------------------------------------


def test_verify_treats_the_new_documents_as_a_data_shortage_not_a_failure():
    from recsys.jobs.verify_job import evaluate_verify_health

    covered = {"ready": 0, "empty": 2, "skipped": 0, "missing": 0, "failed": 0}
    skipped = {"ready": 0, "empty": 0, "skipped": 2, "missing": 0, "failed": 0}
    health = evaluate_verify_health(
        total_real_users=23,
        eligible_actors=2,
        candidate_pool=1,
        source_stats={"clip": covered, "svd": skipped, "knn": skipped, "rrf": covered},
        daily_stats=covered,
        compatible_pairs=0,
        policy_provenance={"campusLifeZonePolicyProvenanceHealthy": True},
    )
    assert health["fatal"] is False
    assert health["healthy"] is True
    assert health["degraded"] is True

    # The old CLIP output: "ineligible" is read as a failed source.
    broken = dict(covered, empty=0, failed=2)
    old = evaluate_verify_health(
        total_real_users=23,
        eligible_actors=2,
        candidate_pool=1,
        source_stats={"clip": broken, "svd": skipped, "knn": skipped, "rrf": covered},
        daily_stats=covered,
        compatible_pairs=0,
        policy_provenance={"campusLifeZonePolicyProvenanceHealthy": True},
    )
    assert old["fatal"] is True
    assert "failed_clip_source" in old["fatalReasons"]
