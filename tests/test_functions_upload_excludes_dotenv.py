"""RES-13: the Functions upload archive must not carry dotenv files.

`firebase deploy` reads `functions/.env.<project>` on the operator machine and
sets the values on each service; the runtime gets them from the service
configuration, never from a file. The upload archive is built separately, from
the source directory minus `functions.ignore` in firebase.json. Without an
ignore entry the operator's real dotenv file was zipped into every source
archive in the `gcf-v2-sources-*` bucket (three dotenv files, checked with the
CLI's own directory walk on 2026-11-23), readable by anyone with read access
to that bucket.

This is a static contract: it needs no deploy.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]


def _functions_config() -> dict:
    firebase = json.loads((REPO_ROOT / "firebase.json").read_text(encoding="utf-8"))
    functions = firebase["functions"]
    configs = functions if isinstance(functions, list) else [functions]
    default = [c for c in configs if c.get("codebase", "default") == "default"]
    assert len(default) == 1, "exactly one default Functions codebase is expected"
    return default[0]


def test_dotenv_files_are_excluded_from_the_upload_archive():
    ignore = _functions_config().get("ignore", [])
    # `.env` and every `.env.<suffix>` (project file, examples, backups).
    assert ".env" in ignore
    assert ".env.*" in ignore
    # The entries the packaging relied on before stay.
    for kept in ("node_modules", ".git"):
        assert kept in ignore


def test_runtime_never_reads_a_dotenv_file():
    # If any function read its configuration from a file at runtime, excluding
    # the file from the archive would break it. Configuration comes from
    # process.env / params only.
    source_root = REPO_ROOT / "functions" / "src"
    offenders = []
    pattern = re.compile(
        r"""require\(\s*['"]dotenv['"]\s*\)|from\s+['"]dotenv['"]|dotenv\.config\(|readFileSync\([^)]*\.env\b"""
    )
    for path in source_root.rglob("*.ts"):
        if path.name.endswith((".test.ts", ".emulator-test.ts")):
            continue
        if pattern.search(path.read_text(encoding="utf-8")):
            offenders.append(path.relative_to(REPO_ROOT).as_posix())
    assert offenders == []

    package = json.loads(
        (REPO_ROOT / "functions" / "package.json").read_text(encoding="utf-8")
    )
    assert "dotenv" not in package.get("dependencies", {})


def test_the_operator_dotenv_stays_where_the_guarded_deploy_reads_it():
    # The guarded wrapper and the Firebase CLI read the file locally from the
    # functions directory; excluding it from the archive must not move it.
    script = (REPO_ROOT / "scripts" / "deploy_functions_guarded.sh").read_text(
        encoding="utf-8"
    )
    assert "functions/.env.seolleyeon-final" in script
    assert _functions_config().get("source") == "functions"
