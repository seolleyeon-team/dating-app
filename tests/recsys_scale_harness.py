"""Offline scale harness for the 1:1 recommender (RECS / G8, OWNER-Q-03).

What runs: the REAL entry points of the batch, in this process, in the order
the Cloud Run jobs run them --

    seolleyeon_svd_train_export_v3.main()   (recs-svd)
    seolleyeon_knn_train_export_v3.main()   (recs-knn)
    seolleyeon_rrf_export.main()            (recs-rrf)
    recsys.jobs.daily_job.run_daily()       (recs-daily)

-- against an in-memory stand-in for Firestore that is filled with a seeded,
purely synthetic population. No network, no cloud resource, no real user data.

What does NOT run: the CLIP source (it needs real images and the CLIP model).
Production fuses ``clip,svd,knn`` with ``clip`` required; here RRF is called
with ``--sources svd,knn`` and no required source. Cold-start users therefore
get nothing in this harness; that is a limit of the harness, not a finding.

The checks at the end do not call the production policy functions: the
eligibility oracle below is written from the product rules, so that a bug in
the policy code cannot hide itself.

CLI (one run, JSON result):
    python tests/recsys_scale_harness.py --users 1000 --zone-mix uniform \
        --seed 20261223 --out result.json [--variant full|no_exclusions|one_zone]
"""

from __future__ import annotations

import argparse
import contextlib
import csv
import hashlib
import io
import json
import os
import random
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple

REPO_ROOT = Path(__file__).resolve().parents[1]
MODEL_DIR = REPO_ROOT / "lib" / "ai_recommend_model"

ZONES = ("sinchon", "songdo")
ZONE_MIXES = {
    # share of [sinchon only, songdo only, both] among users WITH a valid zone
    "uniform": (0.45, 0.45, 0.10),
    "dominant": (0.85, 0.10, 0.05),
    "two_zone": (0.30, 0.30, 0.40),
}
# Shapes of a missing / damaged zone value; every one must fail closed.
NO_ZONE_SHAPES = ("missing", "empty", "garbage", "partly_garbage", "string", "null", "number")
RESTRICTED_SHAPES = (
    "suspended",
    "banned",
    "withdrawn",
    "deleted_status",
    "inactive_flag",
    "deleted_flag",
    "suspended_flag",
    "unverified",
    "setup_incomplete",
    "operations",
)
_RESTRICTED_STATUSES = {"suspended", "banned", "withdrawn", "deleted", "blocked", "restricted_rejoin"}


# ---------------------------------------------------------------------------
# In-memory Firestore stand-in (only what the batch uses)
# ---------------------------------------------------------------------------

SERVER_TIMESTAMP = "__server_timestamp__"


class _Snapshot:
    def __init__(self, ref: "_DocRef", data: Optional[dict]):
        self.reference = ref
        self.id = ref.id
        self.exists = data is not None
        self._data = data

    def to_dict(self):
        return None if self._data is None else dict(self._data)

    def get(self, field):
        return (self._data or {}).get(field)


class _DocRef:
    def __init__(self, store: "FakeFirestore", path: str):
        self._store = store
        self.path = path
        self.id = path.rsplit("/", 1)[-1]

    def get(self):
        return _Snapshot(self, self._store.docs.get(self.path))

    def set(self, payload, merge=False):
        self._store.write(self.path, payload, merge)

    def collection(self, name: str) -> "_CollectionRef":
        return _CollectionRef(self._store, f"{self.path}/{name}")


class _CollectionRef:
    def __init__(self, store: "FakeFirestore", path: str):
        self._store = store
        self.path = path

    def document(self, doc_id: str) -> _DocRef:
        return _DocRef(self._store, f"{self.path}/{doc_id}")

    def where(self, *args, **kwargs):
        # The batch only filters events by time; every synthetic event is
        # inside the look-back window, so the filter is the identity here.
        return self

    def stream(self):
        for doc_id in sorted(self._store.children.get(self.path, ())):
            ref = self.document(doc_id)
            data = self._store.docs.get(ref.path)
            if data is not None:
                yield _Snapshot(ref, data)

    def list_documents(self):
        # Like Firestore: also parents that exist only as a path prefix.
        for doc_id in sorted(self._store.children.get(self.path, ())):
            yield self.document(doc_id)


class _Writer:
    def __init__(self, store: "FakeFirestore"):
        self._store = store

    def set(self, ref: _DocRef, payload, merge=False):
        self._store.write(ref.path, payload, merge)

    def close(self):
        pass

    def commit(self):
        pass


class FakeFirestore:
    def __init__(self):
        self.docs: Dict[str, dict] = {}
        self.children: Dict[str, Set[str]] = {}
        self.writes = 0

    def write(self, path: str, payload, merge: bool = False):
        parts = path.split("/")
        for depth in range(1, len(parts), 2):
            self.children.setdefault("/".join(parts[:depth]), set()).add(parts[depth])
        if merge and path in self.docs:
            merged = dict(self.docs[path])
            merged.update(payload)
            self.docs[path] = merged
        else:
            self.docs[path] = dict(payload)
        self.writes += 1

    # client surface
    def collection(self, name: str) -> _CollectionRef:
        return _CollectionRef(self, name)

    def document(self, path: str) -> _DocRef:
        return _DocRef(self, path)

    def collection_group(self, name: str):
        store = self

        class _Group:
            def stream(self_inner):
                for path in sorted(store.docs):
                    parts = path.split("/")
                    if len(parts) >= 2 and parts[-2] == name:
                        yield _Snapshot(_DocRef(store, path), store.docs[path])

        return _Group()

    def bulk_writer(self):
        return _Writer(self)

    def batch(self):
        return _Writer(self)


# ---------------------------------------------------------------------------
# Synthetic population
# ---------------------------------------------------------------------------


def _uid(index: int) -> str:
    # Never the shape of a bundled AI profile id (female_12 / male_3).
    return f"su{index:06d}"


def _zone_value(shape: str):
    return {
        "missing": None,  # the field is left out
        "empty": [],
        "garbage": ["gangnam"],
        "partly_garbage": ["sinchon", "gangnam"],
        "string": "sinchon",
        "null": None,
        "number": [1],
    }[shape]


def build_population(n_users: int, zone_mix: str, seed: int, now: datetime) -> dict:
    """Seeded synthetic users, events, blocks and friend exclusions."""
    rng = random.Random(seed)
    mix = ZONE_MIXES[zone_mix]
    n_clusters = max(4, n_users // 50)
    departments = [f"dept{i:02d}" for i in range(12)]
    users: Dict[str, dict] = {}
    info: Dict[str, dict] = {}

    for index in range(n_users):
        uid = _uid(index)
        roll = rng.random()
        gender = "male" if rng.random() < 0.6 else "female"  # deliberate imbalance
        onboarding: Dict[str, Any] = {
            "gender": gender,
            "birthYear": rng.randint(1999, 2006),
            "department": rng.choice(departments),
        }
        doc: Dict[str, Any] = {
            "status": "active",
            "isActive": True,
            "isStudentVerified": True,
            "initialSetupComplete": True,
            "studentEmail": f"{uid}@yonsei.ac.kr",
            "onboarding": onboarding,
            "idealType": {"preferredGenders": ["female" if gender == "male" else "male"]},
            "avatar": {"status": "approved", "approvedAvatarUrl": f"https://cdn.example.org/avatars/{uid}.png"},
            "lastActiveAt": now - timedelta(days=1),
        }
        tags = {"zone": "valid", "restricted": None, "hidden": False, "avatar": True, "stale": False, "cold": False}

        # zones
        if roll < 0.08:
            shape = NO_ZONE_SHAPES[index % len(NO_ZONE_SHAPES)]
            tags["zone"] = f"none:{shape}"
            if shape != "missing":
                onboarding["campusLifeZones"] = _zone_value(shape)
            zones: Tuple[str, ...] = ()
        else:
            pick = rng.random()
            if pick < mix[0]:
                zones = ("sinchon",)
            elif pick < mix[0] + mix[1]:
                zones = ("songdo",)
            else:
                zones = ZONES
            onboarding["campusLifeZones"] = list(zones)

        # account state (independent of the zone draw)
        state_roll = rng.random()
        if state_roll < 0.06:
            shape = RESTRICTED_SHAPES[index % len(RESTRICTED_SHAPES)]
            tags["restricted"] = shape
            if shape in ("suspended", "banned", "withdrawn"):
                doc["status"] = shape
                if shape != "banned":
                    doc["isActive"] = False
            elif shape == "deleted_status":
                doc["status"] = "deleted"
            elif shape == "inactive_flag":
                doc["isActive"] = False
            elif shape == "deleted_flag":
                doc["isDeleted"] = True
            elif shape == "suspended_flag":
                doc["isSuspended"] = True
            elif shape == "unverified":
                doc["isStudentVerified"] = False
            elif shape == "setup_incomplete":
                doc["initialSetupComplete"] = False
            elif shape == "operations":
                doc["accountType"] = "operations"
        elif state_roll < 0.09:
            tags["hidden"] = True
            doc["profileVisible"] = False
        elif state_roll < 0.13:
            tags["avatar"] = False
            doc["avatar"] = {"status": "pending"}
        elif state_roll < 0.17:
            tags["stale"] = True
            doc["lastActiveAt"] = now - timedelta(days=60)
        if rng.random() < 0.10:
            doc["privacySettings"] = {"avoidSameDepartment": True}

        users[uid] = doc
        info[uid] = {
            "gender": gender,
            "zones": zones,
            "cluster": rng.randrange(n_clusters),
            "department": onboarding["department"],
            "avoidDept": bool(doc.get("privacySettings", {}).get("avoidSameDepartment")),
            **tags,
        }

    def viewer_ok(uid: str) -> bool:
        row = info[uid]
        return row["restricted"] is None and bool(row["zones"])

    def candidate_ok(uid: str) -> bool:
        row = info[uid]
        return viewer_ok(uid) and not row["hidden"] and row["avatar"] and not row["stale"]

    # Pairs that WOULD be recommended (same taste cluster, opposite gender,
    # shared zone, both displayable) and are taken out by a block or a Kakao
    # friend exclusion.
    by_cluster: Dict[Tuple[int, str], List[str]] = {}
    for uid, row in info.items():
        if candidate_ok(uid):
            by_cluster.setdefault((row["cluster"], row["gender"]), []).append(uid)

    def draw_pair() -> Optional[Tuple[str, str]]:
        for _ in range(50):
            a = _uid(rng.randrange(n_users))
            if not candidate_ok(a):
                continue
            row = info[a]
            pool = by_cluster.get((row["cluster"], "female" if row["gender"] == "male" else "male"), [])
            pool = [b for b in pool if set(info[b]["zones"]) & set(row["zones"])]
            if pool:
                return a, rng.choice(pool)
        return None

    pair_kinds = (
        "block_both",
        "block_one_direction",
        "block_event",
        "report_event",
        "friend_active",
        "friend_legacy_shape",
        "friend_one_direction",
        "friend_inactive",  # nobody keeps avoidance on: NOT an exclusion
    )
    pairs: Dict[str, List[Tuple[str, str]]] = {kind: [] for kind in pair_kinds}
    taken: Set[frozenset] = set()
    per_kind = max(3, n_users // 40)
    for kind in pair_kinds:
        while len(pairs[kind]) < per_kind:
            pair = draw_pair()
            if pair is None:
                break
            key = frozenset(pair)
            if key in taken:
                continue
            taken.add(key)
            pairs[kind].append(pair)
    protected: Dict[str, Set[str]] = {}
    for kind_pairs in pairs.values():
        for a, b in kind_pairs:
            protected.setdefault(a, set()).add(b)
            protected.setdefault(b, set()).add(a)

    # Events: taste is the cluster, NOT the zone, so that collaborative
    # filtering proposes cross-zone candidates and the zone gate has work to do.
    by_gender_cluster: Dict[Tuple[int, str], List[str]] = {}
    by_gender: Dict[str, List[str]] = {"male": [], "female": []}
    for uid, row in info.items():
        by_gender_cluster.setdefault((row["cluster"], row["gender"]), []).append(uid)
        by_gender[row["gender"]].append(uid)
    events: List[Tuple[str, str, str, str]] = []
    for uid, row in info.items():
        if rng.random() < 0.15:
            row["cold"] = True  # a new user: no interaction yet
            continue
        other = "female" if row["gender"] == "male" else "male"
        same_cluster = by_gender_cluster.get((row["cluster"], other), [])
        everyone = by_gender[other]
        if not everyone:
            continue
        seen: Set[str] = set()
        for _ in range(rng.randint(10, 22)):
            pool = same_cluster if same_cluster and rng.random() < 0.8 else everyone
            target = rng.choice(pool)
            if target == uid or target in seen or target in protected.get(uid, ()):  # keep the pair unseen
                continue
            seen.add(target)
            stamp = (now - timedelta(days=rng.uniform(0.5, 25))).strftime("%Y-%m-%dT%H:%M:%S.000Z")
            kind_roll = rng.random()
            if kind_roll < 0.10:
                events.append((uid, target, "nope", stamp))
                continue
            events.append((uid, target, "like", stamp))
            if kind_roll > 0.75:
                events.append((uid, target, "match_created", stamp))
            if kind_roll > 0.90:
                events.append((uid, target, "chat_first_message", stamp))
    stamp = (now - timedelta(days=2)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    for a, b in pairs["block_event"]:
        events.append((a, b, "block", stamp))
    for a, b in pairs["report_event"]:
        events.append((a, b, "report", stamp))

    return {"users": users, "info": info, "events": events, "pairs": pairs, "clusters": n_clusters}


def fill_store(store: FakeFirestore, population: dict, variant: str) -> None:
    info = population["info"]
    for uid, doc in population["users"].items():
        payload = json.loads(json.dumps(doc, default=str))  # deep copy
        payload["lastActiveAt"] = doc["lastActiveAt"]
        if variant == "one_zone" and info[uid]["zones"]:
            payload["onboarding"]["campusLifeZones"] = ["sinchon"]
        store.write(f"users/{uid}", payload)
    for index, (actor, target, kind, stamp) in enumerate(population["events"]):
        if variant == "no_exclusions" and kind in ("block", "report"):
            continue
        store.write(
            f"recEvents/e{index:08d}",
            {"userId": actor, "targetId": target, "type": kind, "createdAt": stamp},
        )
    if variant == "no_exclusions":
        return
    pairs = population["pairs"]
    for a, b in pairs["block_both"]:
        store.write(f"blocks/{a}/targets/{b}", {"blockedAt": SERVER_TIMESTAMP})
        store.write(f"blocks/{b}/targets/{a}", {"blockedAt": SERVER_TIMESTAMP})
    for a, b in pairs["block_one_direction"]:
        store.write(f"blocks/{a}/targets/{b}", {"blockedAt": SERVER_TIMESTAMP})

    def friend(a: str, b: str, payload: dict, both: bool = True) -> None:
        store.write(f"recommendationExclusions/{a}/targets/{b}", payload)
        if both:
            store.write(f"recommendationExclusions/{b}/targets/{a}", payload)

    for a, b in pairs["friend_active"]:
        friend(a, b, {"source": "kakao_friend_pair", "active": True, "enabledBy": {a: True, b: False}})
    for a, b in pairs["friend_legacy_shape"]:
        friend(a, b, {"source": "kakao_talk_friend", "enabledBy": {a: False, b: True}})
    for a, b in pairs["friend_one_direction"]:
        friend(a, b, {"source": "kakao_friend_pair", "active": True, "enabledBy": {a: True, b: False}}, both=False)
    for a, b in pairs["friend_inactive"]:
        friend(a, b, {"source": "kakao_talk_friend", "enabledBy": {a: False, b: False}})


# ---------------------------------------------------------------------------
# Running the real batch entry points
# ---------------------------------------------------------------------------


def _install_fake(store: FakeFirestore, clock: Optional[datetime] = None) -> None:
    for path in (str(MODEL_DIR), str(REPO_ROOT)):
        if path not in sys.path:
            sys.path.insert(0, path)
    import seolleyeon_knn_train_export_v3 as knn
    import seolleyeon_rec_common_v3 as common
    import seolleyeon_rrf_export as rrf
    import seolleyeon_svd_train_export_v3 as svd
    from recsys.jobs import daily_job

    fake = SimpleNamespace(Client=lambda **_kwargs: store, SERVER_TIMESTAMP=SERVER_TIMESTAMP)
    if clock is not None:
        # Pin the instant the time decay is measured from (see utc_now()).
        import pandas as pd

        pinned = pd.Timestamp(clock)
        common.utc_now = lambda: pinned
    for module in (common, svd, knn, rrf, daily_job):
        if hasattr(module, "firestore"):
            module.firestore = fake
        if hasattr(module, "require_firestore"):
            module.require_firestore = lambda: None


def _call_main(module, argv: List[str], log: io.StringIO) -> None:
    saved = sys.argv
    sys.argv = [module.__name__, *argv]
    try:
        with contextlib.redirect_stdout(log), contextlib.redirect_stderr(log):
            outcome = module.main()
    finally:
        sys.argv = saved
    if outcome not in (None, 0):
        raise RuntimeError(f"{module.__name__}.main() returned {outcome}")


def run_pipeline(
    store: FakeFirestore, population: dict, date_key: str, workdir: Path, clock: Optional[datetime] = None
) -> dict:
    _install_fake(store, clock)
    import seolleyeon_knn_train_export_v3 as knn
    import seolleyeon_rrf_export as rrf
    import seolleyeon_svd_train_export_v3 as svd
    from recsys.jobs import daily_job

    events_csv = workdir / "events.csv"
    with events_csv.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle)
        writer.writerow(["userId", "targetUserId", "eventType", "createdAt"])
        for path in sorted(store.docs):
            if path.startswith("recEvents/"):
                row = store.docs[path]
                writer.writerow([row["userId"], row["targetId"], row["type"], row["createdAt"]])

    # recsys/main.py build_model_script_args with the production defaults.
    model_args = [
        "--events_csv", str(events_csv),
        "--firestore_project", "demo-synthetic",
        "--date_key", date_key,
        "--apply_policy_filters",
        "--profile_index_collection", "profileIndex",
        "--policy_min_meta_coverage", "0.9",
        "--manner_min", "33.0",
        "--active_within_days", "14",
    ]
    log = io.StringIO()
    stages: Dict[str, float] = {}

    def timed(name: str, fn) -> None:
        started = time.perf_counter()
        fn()
        stages[name] = round(time.perf_counter() - started, 3)

    timed("svd", lambda: _call_main(svd, model_args, log))
    timed("knn", lambda: _call_main(knn, model_args, log))
    timed(
        "rrf",
        lambda: _call_main(
            rrf,
            [
                "--firestore_project", "demo-synthetic",
                "--date_key", date_key,
                # CLIP is not part of this harness (see the module docstring).
                "--sources", "svd,knn",
                "--topn", "400",
                "--max_items_per_source", "400",
                "--min_sources_per_user", "2",
                "--source_weights_json", '{"clip":1.0,"svd":0.35,"knn":0.25}',
            ],
            log,
        ),
    )

    def daily() -> None:
        with contextlib.redirect_stdout(log), contextlib.redirect_stderr(log):
            daily_job.run_daily(project="demo-synthetic", date_key=date_key)

    timed("daily", daily)
    return {"stages": stages, "logTail": log.getvalue()[-1500:]}


# ---------------------------------------------------------------------------
# Independent checks and measurements
# ---------------------------------------------------------------------------


def _valid_zones(value: Any) -> Set[str]:
    """Product rule: a list of known zone names, nothing else."""
    if not isinstance(value, list) or not value:
        return set()
    if any(not isinstance(item, str) or item not in ZONES for item in value):
        return set()
    return set(value)


def _account_ok(doc: dict) -> bool:
    if str(doc.get("status") or "active").lower() in _RESTRICTED_STATUSES:
        return False
    if doc.get("isActive") is False or doc.get("isDeleted") is True or doc.get("isSuspended") is True:
        return False
    if doc.get("isStudentVerified") is not True or doc.get("initialSetupComplete") is not True:
        return False
    return str(doc.get("accountType") or "") != "operations"


def _gini(values: List[int]) -> float:
    ordered = sorted(values)
    total = sum(ordered)
    if not ordered or total == 0:
        return 0.0
    n = len(ordered)
    cumulative = sum((index + 1) * value for index, value in enumerate(ordered))
    return round((2 * cumulative) / (n * total) - (n + 1) / n, 4)


def analyse(store: FakeFirestore, population: dict, date_key: str, now: datetime) -> dict:
    info = population["info"]
    stored_users = {path.split("/", 1)[1]: doc for path, doc in store.docs.items() if path.count("/") == 1 and path.startswith("users/")}
    zones_now = {uid: _valid_zones((doc.get("onboarding") or {}).get("campusLifeZones")) for uid, doc in stored_users.items()}
    original_zones = {uid: set(row["zones"]) for uid, row in info.items()}

    excluded: Set[frozenset] = set()
    for kind, kind_pairs in population["pairs"].items():
        if kind != "friend_inactive":
            excluded.update(frozenset(pair) for pair in kind_pairs)
    allowed_friend_pairs = {frozenset(pair) for pair in population["pairs"]["friend_inactive"]}

    violations = {
        "crossZone": 0, "zonelessViewer": 0, "zonelessCandidate": 0, "restrictedViewer": 0,
        "restrictedCandidate": 0, "hiddenCandidate": 0, "blockedOrFriendExcluded": 0, "self": 0,
        "sameGender": 0, "sameDepartmentAvoided": 0, "duplicateInList": 0, "unknownUid": 0,
        "noAvatarCandidateInDaily": 0, "staleCandidate": 0,
    }
    control = {"crossZoneByOriginalAssignment": 0, "excludedPairShown": 0, "inactiveFriendPairShown": 0}
    sources: Dict[str, dict] = {}
    # ``digest``: every document, its status and its ranked uids.
    # ``scoreDigest``: the scores as well. With the decay clock pinned (the
    # default here) both are reproducible; with the wall clock (production)
    # the raw svd / knn scores drift from one second to the next.
    digest = hashlib.sha256()
    score_digest = hashlib.sha256()
    exposure: Dict[str, int] = {}
    daily_sizes: Dict[int, int] = {}
    daily_status: Dict[str, int] = {}
    shown_pairs = 0

    def check(viewer: str, items: List[dict], source: str) -> None:
        nonlocal shown_pairs
        seen: Set[str] = set()
        viewer_doc = stored_users.get(viewer)
        for item in items:
            candidate = str(item.get("uid") or "")
            shown_pairs += 1
            if candidate in seen:
                violations["duplicateInList"] += 1
            seen.add(candidate)
            candidate_doc = stored_users.get(candidate)
            if viewer_doc is None or candidate_doc is None:
                violations["unknownUid"] += 1
                continue
            if candidate == viewer:
                violations["self"] += 1
            if not zones_now[viewer]:
                violations["zonelessViewer"] += 1
            if not zones_now[candidate]:
                violations["zonelessCandidate"] += 1
            if zones_now[viewer] and zones_now[candidate] and not (zones_now[viewer] & zones_now[candidate]):
                violations["crossZone"] += 1
            if not _account_ok(viewer_doc):
                violations["restrictedViewer"] += 1
            if not _account_ok(candidate_doc):
                violations["restrictedCandidate"] += 1
            if candidate_doc.get("profileVisible") is False:
                violations["hiddenCandidate"] += 1
            if info[candidate]["stale"]:
                violations["staleCandidate"] += 1
            pair = frozenset((viewer, candidate))
            if pair in excluded:
                violations["blockedOrFriendExcluded"] += 1
                control["excludedPairShown"] += 1
            if pair in allowed_friend_pairs:
                control["inactiveFriendPairShown"] += 1
            if info[viewer]["gender"] == info[candidate]["gender"]:
                violations["sameGender"] += 1
            if info[viewer]["department"] == info[candidate]["department"] and (info[viewer]["avoidDept"] or info[candidate]["avoidDept"]):
                violations["sameDepartmentAvoided"] += 1
            if source == "daily" and (candidate_doc.get("avatar") or {}).get("status") != "approved":
                violations["noAvatarCandidateInDaily"] += 1
            if original_zones[viewer] and original_zones[candidate] and not (original_zones[viewer] & original_zones[candidate]):
                control["crossZoneByOriginalAssignment"] += 1

    for path in sorted(store.docs):
        parts = path.split("/")
        doc = store.docs[path]
        if parts[0] == "modelRecs" and len(parts) == 6 and parts[3] == date_key:
            source, viewer = parts[5], parts[1]
        elif parts[0] == "dailyRecs" and len(parts) == 4 and parts[3] == date_key:
            source, viewer = "daily", parts[1]
        else:
            continue
        items = [item for item in (doc.get("items") or []) if isinstance(item, dict)]
        row = sources.setdefault(source, {"documents": 0, "withItems": 0, "items": 0, "statuses": {}})
        row["documents"] += 1
        row["withItems"] += 1 if items else 0
        row["items"] += len(items)
        status = str(doc.get("status"))
        row["statuses"][status] = row["statuses"].get(status, 0) + 1
        if items and (doc.get("policy") or {}).get("campusLifeZone") != "enforced":
            violations["unknownUid"] += 1  # a ready document without the enforced stamp
        check(viewer, items, source)
        digest.update(path.encode())
        digest.update(status.encode())
        for item in items:
            digest.update(f"|{item.get('uid')}|{item.get('rank')}".encode())
            score_digest.update(f"|{item.get('uid')}|{float(item.get('score', 0.0)):.6f}".encode())
        if source == "daily":
            daily_sizes[len(items)] = daily_sizes.get(len(items), 0) + 1
            daily_status[status] = daily_status.get(status, 0) + 1
            for item in items:
                exposure[str(item.get("uid"))] = exposure.get(str(item.get("uid")), 0) + 1

    def viewer_ok(uid: str) -> bool:
        return _account_ok(stored_users[uid]) and bool(zones_now[uid])

    def candidate_ok(uid: str) -> bool:
        return viewer_ok(uid) and not info[uid]["hidden"] and info[uid]["avatar"] and not info[uid]["stale"]

    eligible_viewers = [uid for uid in stored_users if viewer_ok(uid)]
    candidates = [uid for uid in stored_users if candidate_ok(uid)]
    daily_items_by_viewer = {
        path.split("/")[1]: len(doc.get("items") or [])
        for path, doc in store.docs.items()
        if path.startswith("dailyRecs/") and path.endswith(f"/days/{date_key}")
    }
    zoneless = [uid for uid in stored_users if not zones_now[uid]]
    restricted = [uid for uid in stored_users if not _account_ok(stored_users[uid])]
    received = lambda group: sum(1 for uid in group if daily_items_by_viewer.get(uid, 0) > 0)  # noqa: E731
    counts = sorted(exposure.values(), reverse=True)
    top_1pct = max(1, len(candidates) // 100)
    gender_of = lambda uid: info[uid]["gender"]  # noqa: E731

    return {
        "violations": violations,
        "control": control,
        "shownPairs": shown_pairs,
        "sources": sources,
        "population": {
            "users": len(stored_users),
            "eligibleViewers": len(eligible_viewers),
            "displayableCandidates": len(candidates),
            "zoneless": len(zoneless),
            "restricted": len(restricted),
            "hidden": sum(1 for row in info.values() if row["hidden"]),
            "coldStart": sum(1 for row in info.values() if row["cold"]),
            "male": sum(1 for row in info.values() if row["gender"] == "male"),
            "female": sum(1 for row in info.values() if row["gender"] == "female"),
            "zoneCounts": {
                "sinchonOnly": sum(1 for z in zones_now.values() if z == {"sinchon"}),
                "songdoOnly": sum(1 for z in zones_now.values() if z == {"songdo"}),
                "both": sum(1 for z in zones_now.values() if len(z) == 2),
            },
            "excludedPairs": {kind: len(kind_pairs) for kind, kind_pairs in population["pairs"].items()},
            "events": sum(1 for path in store.docs if path.startswith("recEvents/")),
            "tasteClusters": population["clusters"],
        },
        "daily": {
            "status": daily_status,
            "viewersByItemCount": {str(size): count for size, count in sorted(daily_sizes.items())},
            "eligibleViewersWithRecommendations": received(eligible_viewers),
            "eligibleViewersWithLessThan3": sum(1 for uid in eligible_viewers if daily_items_by_viewer.get(uid, 0) < 3),
            "eligibleColdStartViewersWithRecommendations": received([uid for uid in eligible_viewers if info[uid]["cold"]]),
            "zonelessUsersWithRecommendations": received(zoneless),
            "restrictedUsersWithRecommendations": received(restricted),
            "maleViewersWithRecommendations": received([uid for uid in eligible_viewers if gender_of(uid) == "male"]),
            "femaleViewersWithRecommendations": received([uid for uid in eligible_viewers if gender_of(uid) == "female"]),
            "distinctCandidatesShown": len(exposure),
            "maxExposureOfOneCandidate": counts[0] if counts else 0,
            "exposureGiniOverDisplayableCandidates": _gini([exposure.get(uid, 0) for uid in candidates]),
            "shareOfExposureOnTop1PercentCandidates": round(sum(counts[:top_1pct]) / sum(counts), 4) if counts else 0.0,
        },
        "digest": digest.hexdigest(),
        "scoreDigest": score_digest.hexdigest(),
    }


def peak_rss_mb() -> Optional[float]:
    try:
        if os.name == "nt":
            import ctypes
            from ctypes import wintypes

            class Counters(ctypes.Structure):
                _fields_ = [
                    ("cb", wintypes.DWORD), ("PageFaultCount", wintypes.DWORD),
                    ("PeakWorkingSetSize", ctypes.c_size_t), ("WorkingSetSize", ctypes.c_size_t),
                    ("QuotaPeakPagedPoolUsage", ctypes.c_size_t), ("QuotaPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t), ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                    ("PagefileUsage", ctypes.c_size_t), ("PeakPagefileUsage", ctypes.c_size_t),
                ]

            counters = Counters()
            counters.cb = ctypes.sizeof(Counters)
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            psapi = ctypes.WinDLL("psapi", use_last_error=True)
            kernel32.GetCurrentProcess.restype = wintypes.HANDLE
            psapi.GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.POINTER(Counters), wintypes.DWORD]
            if not psapi.GetProcessMemoryInfo(kernel32.GetCurrentProcess(), ctypes.byref(counters), counters.cb):
                return None
            return round(counters.PeakWorkingSetSize / (1024 * 1024), 1)
        import resource

        peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return round(peak / (1024 * 1024 if sys.platform == "darwin" else 1024), 1)
    except Exception:
        return None


def run(
    n_users: int,
    zone_mix: str,
    seed: int,
    variant: str = "full",
    dump: Optional[str] = None,
    wall_clock: bool = False,
) -> dict:
    started = time.perf_counter()
    # The synthetic clock is the start of the current UTC day, not the wall
    # clock: two runs on the same day get byte-identical input.
    now = datetime.now(tz=timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
    date_key = (datetime.now(tz=timezone.utc) + timedelta(hours=9)).strftime("%Y%m%d")
    population = build_population(n_users, zone_mix, seed, now)
    store = FakeFirestore()
    fill_store(store, population, variant)
    generated = round(time.perf_counter() - started, 3)
    with tempfile.TemporaryDirectory(prefix="recsys_scale_") as workdir:
        # The synthetic "now" is also the pipeline's clock, unless the caller
        # wants the production behaviour (decay measured from the wall clock).
        pipeline = run_pipeline(store, population, date_key, Path(workdir), None if wall_clock else now)
    check_started = time.perf_counter()
    result = analyse(store, population, date_key, now)
    if dump:
        ranked = {
            path: [[item.get("uid"), item.get("rank"), item.get("score")] for item in (doc.get("items") or [])]
            for path, doc in sorted(store.docs.items())
            if path.startswith(("modelRecs/", "dailyRecs/"))
        }
        Path(dump).write_text(json.dumps(ranked, sort_keys=True), encoding="utf-8")
    result.update(
        {
            "users": n_users,
            "zoneMix": zone_mix,
            "seed": seed,
            "variant": variant,
            "synthetic": True,
            "clipSource": "not run",
            "clock": "wall" if wall_clock else "pinned",
            "stageSeconds": {"generate": generated, **pipeline["stages"], "check": round(time.perf_counter() - check_started, 3)},
            "totalSeconds": round(time.perf_counter() - started, 3),
            "peakRssMb": peak_rss_mb(),
            "documentsWritten": store.writes,
            "python": sys.version.split()[0],
        }
    )
    return result


def main(argv: Optional[Iterable[str]] = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--users", type=int, required=True)
    parser.add_argument("--zone-mix", choices=sorted(ZONE_MIXES), default="uniform")
    parser.add_argument("--seed", type=int, default=20261223)
    parser.add_argument("--variant", choices=["full", "no_exclusions", "one_zone"], default="full")
    parser.add_argument("--out", type=str, default=None)
    parser.add_argument("--dump", type=str, default=None, help="write every ranked list (diagnosis)")
    parser.add_argument("--wall-clock", action="store_true", help="do not pin the decay clock (as in production)")
    args = parser.parse_args(list(argv) if argv is not None else None)
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    result = run(args.users, args.zone_mix, args.seed, args.variant, args.dump, args.wall_clock)
    text = json.dumps(result, indent=2, sort_keys=True)
    if args.out:
        Path(args.out).write_text(text, encoding="utf-8")
    else:
        print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
