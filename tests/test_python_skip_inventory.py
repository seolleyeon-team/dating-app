"""T12 — every skip in the Python suites is listed here with its reason.

A skipped test is a test nobody reads the result of. This file pins the
complete inventory of skip sites in ``tests/`` and ``recsys/tests/`` so that a
new skip (or a new ``xfail`` / ``importorskip``) cannot be added without
editing this list and saying why.

Inventory (2026-12-23):

* ``tests/test_deploy_functions_guarded_contract.py`` — 8 decorators, 16 test
  ids (two are parametrized x4 and x6). Platform condition: they drive the
  POSIX shell wrapper ``scripts/deploy_functions_guarded.sh`` with ``#!/bin/sh``
  shims on PATH. Skipped on Windows only; they RUN on the Linux CI runner.
* ``tests/test_avatar_release_inventory.py`` — 1 test. Platform condition the
  other way round (Windows process-tree kill): runs on Windows, skipped on
  Linux CI.
* ``tests/test_functions_bootstrap_env_guard.py`` — 1 test. Intended
  condition: it checks the committed one-off recreate manifest IF one is
  committed; the file was removed on purpose after its use. The same parsing
  path is covered without a skip by
  ``test_recreate_manifest_accepts_absent_function_after_cloud_run_is_absent``.
* ``tests/test_clip_job_service.py`` (6) and
  ``tests/test_avatar_generation_worker.py`` (2) — optional dependency Flask.
  CI installs Flask and then checks the import explicitly, so these run there;
  they also run locally wherever Flask is installed.

Expected skip counts: Linux CI 2, Windows 17 (16 + 1), anything else is new.
"""

from __future__ import annotations

import re
from collections import Counter
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
SUITE_DIRS = ("tests", "recsys/tests")

# The marker names are assembled so that this file does not match itself.
_SKIP_SITE = re.compile(
    r"pytest\.(?:skip|xfail|importorskip)\(|"
    r"pytest\.mark\.(?:skip|skipif|xfail)\b|"
    r"unittest\.(?:skip|skipIf|skipUnless|expectedFailure)\b|"
    r"\bSkipTest\b"
)

# (file, reason text that must appear on the same line) -> number of sites.
EXPECTED_SKIP_SITES = {
    (
        "tests/test_deploy_functions_guarded_contract.py",
        'os.name == "nt", reason="shell wrapper integration runs in CI on POSIX"',
    ): 8,
    (
        "tests/test_avatar_release_inventory.py",
        'os.name != "nt", reason="Windows process-tree timeout regression"',
    ): 1,
    (
        "tests/test_functions_bootstrap_env_guard.py",
        'pytest.skip("committed recreate manifest is absent after cleanup")',
    ): 1,
    (
        "tests/test_clip_job_service.py",
        'clip_job_service.Flask is None, reason="flask is not installed"',
    ): 6,
    (
        "tests/test_avatar_generation_worker.py",
        'pytest.skip("Flask is unavailable")',
    ): 2,
}


def _skip_sites() -> list[tuple[str, int, str]]:
    sites: list[tuple[str, int, str]] = []
    for suite in SUITE_DIRS:
        for path in sorted((REPO_ROOT / suite).rglob("*.py")):
            if path.resolve() == Path(__file__).resolve():
                continue
            relative = path.relative_to(REPO_ROOT).as_posix()
            text = path.read_text(encoding="utf-8")
            for number, line in enumerate(text.splitlines(), start=1):
                if _SKIP_SITE.search(line):
                    sites.append((relative, number, line.strip()))
    return sites


def test_every_skip_site_is_in_the_inventory():
    found: Counter[tuple[str, str]] = Counter()
    unknown: list[str] = []
    for relative, number, line in _skip_sites():
        for (expected_file, expected_text) in EXPECTED_SKIP_SITES:
            if relative == expected_file and expected_text in line:
                found[(expected_file, expected_text)] += 1
                break
        else:
            unknown.append(f"{relative}:{number}: {line}")

    assert unknown == [], (
        "a skip that is not in the T12 inventory; add it to EXPECTED_SKIP_SITES "
        "with its reason or make the test run:\n" + "\n".join(unknown)
    )
    assert dict(found) == EXPECTED_SKIP_SITES


def test_the_recreate_manifest_skip_has_a_running_equivalent():
    # The one test that runs on no platform today must not be the only test of
    # the absent-only manifest path.
    text = (REPO_ROOT / "tests/test_functions_bootstrap_env_guard.py").read_text(
        encoding="utf-8"
    )
    body = text.split(
        "def test_recreate_manifest_accepts_absent_function_after_cloud_run_is_absent", 1
    )[1].split("\ndef ", 1)[0]
    assert "skip" not in body
    assert 'allowed_function_states == {"ABSENT"}' in body
    assert "allow_absent_function is True" in body
    assert not (REPO_ROOT / "scripts/functions_bootstrap_recreate_manifest.json").exists(), (
        "the recreate manifest is committed again: the conditional test now runs; "
        "update the inventory text above"
    )


def test_ci_installs_the_optional_dependency_the_flask_skips_wait_for():
    workflow = (REPO_ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
    full = workflow.split("  python-full:", 1)[1].split("\n  secret-scan:", 1)[0]
    assert '"Flask>=3.0.0,<4.0.0"' in full
    assert "import numpy, pandas, PIL, sklearn, httpx, flask" in full
    assert "pytest -q tests" in full
