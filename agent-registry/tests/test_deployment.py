"""Protect the source-upload boundary without needing cloud credentials in CI."""

import shutil
import subprocess
from pathlib import Path


def test_upload_filters_exclude_local_state_and_keep_container_inputs(tmp_path) -> None:
    """Exercise the shared Git/gcloud ignore syntax against synthetic upload files.

    Git supplies the matcher for the basic patterns used here; deployment operators
    additionally inspect the real gcloud upload manifest by the README procedure.
    """
    root = Path(__file__).resolve().parents[1]
    shutil.copyfile(root / ".gcloudignore", tmp_path / ".gitignore")
    excluded = {
        ".gcloudignore", ".env", ".env.local", ".venv/pyvenv.cfg",
        "venv/pyvenv.cfg", "nested/.env", "nested/.env.production",
        "openbeavs.db", "openbeavs.db-wal", "openbeavs.db-shm",
        "openbeavs.db.backup", "snapshot.sqlite", "snapshot.sqlite-journal",
        "snapshot.sqlite.backup", "snapshot.sqlite3", "snapshot.sqlite3-wal",
        "snapshot.sqlite3.backup", "nested/openbeavs.db",
        "agent_registry/__pycache__/config.pyc", ".pytest_cache/README.md",
        ".ruff_cache/result", ".coverage", "htmlcov/index.html", "service.log",
        "tests/test_selection.py", "build/package", "dist/package.whl",
        "openbeavs.egg-info/PKG-INFO",
    }
    included = {
        "Dockerfile", ".dockerignore", "pyproject.toml", "uv.lock", "alembic.ini",
        "agent_registry/__init__.py", "agent_registry/llm.py",
        "migrations/env.py", "migrations/versions/example.py",
        "scripts/seed_agents.sql",
    }
    for relative in excluded | included:
        path = tmp_path / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("synthetic upload fixture\n", encoding="utf-8")
    subprocess.run(["git", "init", "--quiet", str(tmp_path)], check=True)
    result = subprocess.run(
        ["git", "-C", str(tmp_path), "check-ignore", "--no-index", "--stdin", "-z"],
        input=("\0".join(sorted(excluded | included)) + "\0").encode(),
        capture_output=True, check=False,
    )
    assert result.returncode == 0, result.stderr
    assert set(result.stdout.decode().rstrip("\0").split("\0")) == excluded
