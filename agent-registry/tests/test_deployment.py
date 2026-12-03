"""Protect the source-upload boundary without needing cloud credentials in CI."""

import importlib.util
import json
import shutil
import subprocess
from pathlib import Path
from unittest.mock import Mock

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "deploy_registry.py"
SPEC = importlib.util.spec_from_file_location("deploy_registry", SCRIPT)
deploy = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(deploy)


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


@pytest.fixture
def release(monkeypatch, tmp_path):
    """A synthetic release with no cloud credentials, network, or real settings."""
    sha = "a" * 40
    for key, value in {
        "GITHUB_SHA": sha, "GITHUB_EVENT_NAME": "push", "GITHUB_REF": "refs/heads/main",
        "GITHUB_REPOSITORY": "OpenBeavs/OpenBeavsV2", "GITHUB_RUN_ID": "123",
        "GITHUB_RUN_ATTEMPT": "1", "GITHUB_OUTPUT": str(tmp_path / "output"),
        "GITHUB_STEP_SUMMARY": str(tmp_path / "summary"),
        "REGISTRY_BUILD_ACCOUNT": "openbeavs-registry-build@osu-genesis-hub.iam.gserviceaccount.com",
    }.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setattr(deploy.time, "sleep", lambda _: None)
    state = {"sha": sha, "previous": "old", "candidate": "new",
             "url": "https://candidate.example.test", "audience": "https://service.example.test"}
    path = tmp_path / "release.json"
    path.write_text(json.dumps(state), encoding="utf-8")
    return path, state


@pytest.mark.parametrize("key,value", [
    ("GITHUB_EVENT_NAME", "pull_request"), ("GITHUB_REF", "refs/heads/dev"),
    ("GITHUB_REPOSITORY", "someone/another-repo"), ("GITHUB_SHA", "invalid"),
])
def test_release_refuses_other_events_branches_and_repositories(release, monkeypatch, key, value):
    monkeypatch.setenv(key, value)
    run = Mock()
    monkeypatch.setattr(deploy, "command", run)
    with pytest.raises(RuntimeError, match="requires a push"):
        deploy.guard()
    run.assert_not_called()


def test_release_refuses_superseded_main(release, monkeypatch):
    _, state = release
    monkeypatch.setattr(deploy, "command", Mock(side_effect=[state["sha"], "", "b" * 40]))
    with pytest.raises(RuntimeError, match="Main has moved"):
        deploy.guard()


def test_release_refuses_untested_checkout(release, monkeypatch):
    monkeypatch.setattr(deploy, "command", Mock(return_value="b" * 40))
    with pytest.raises(RuntimeError, match="tested commit"):
        deploy.guard()


def test_candidate_readiness_failure_never_moves_traffic(release, monkeypatch):
    path, state = release
    monkeypatch.setattr(deploy, "guard", lambda: state["sha"])
    monkeypatch.setattr(deploy, "ready", Mock(side_effect=RuntimeError("not ready")))
    move = Mock()
    monkeypatch.setattr(deploy, "traffic", move)
    with pytest.raises(RuntimeError, match="not ready"):
        deploy.promote(path)
    move.assert_not_called()


def test_new_push_during_readiness_prevents_promotion(release, monkeypatch):
    path, state = release
    monkeypatch.setattr(deploy, "guard", Mock(side_effect=[state["sha"], RuntimeError("new main")]))
    monkeypatch.setattr(deploy, "ready", Mock())
    move = Mock()
    monkeypatch.setattr(deploy, "traffic", move)
    with pytest.raises(RuntimeError, match="new main"):
        deploy.promote(path)
    move.assert_not_called()


def status(revision):
    return {"traffic": [{"revisionName": revision, "percent": 100}]}


def test_live_readiness_failure_restores_previous_revision(release, monkeypatch):
    path, state = release
    monkeypatch.setattr(deploy, "guard", lambda: state["sha"])
    monkeypatch.setattr(deploy, "service", Mock(side_effect=[
        status("old"), status("new"), status("new"), status("old"),
    ]))
    monkeypatch.setattr(deploy, "ready", Mock(side_effect=[None, RuntimeError("live failed")]))
    move = Mock()
    monkeypatch.setattr(deploy, "traffic", move)
    with pytest.raises(RuntimeError, match="live failed"):
        deploy.promote(path)
    assert [call.args for call in move.call_args_list] == [("new",), ("old",)]


def test_manual_traffic_change_is_not_overwritten(release, monkeypatch):
    path, state = release
    monkeypatch.setattr(deploy, "guard", lambda: state["sha"])
    monkeypatch.setattr(deploy, "service", lambda: status("operator-revision"))
    monkeypatch.setattr(deploy, "ready", Mock())
    move = Mock()
    monkeypatch.setattr(deploy, "traffic", move)
    with pytest.raises(RuntimeError, match="Live traffic changed"):
        deploy.promote(path)
    move.assert_not_called()


def test_success_promotes_explicit_revision_and_checks_live_url(release, monkeypatch):
    path, state = release
    monkeypatch.setattr(deploy, "guard", lambda: state["sha"])
    monkeypatch.setattr(deploy, "service", Mock(side_effect=[status("old"), status("new")]))
    probe, move = Mock(), Mock()
    monkeypatch.setattr(deploy, "ready", probe)
    monkeypatch.setattr(deploy, "traffic", move)
    deploy.promote(path)
    move.assert_called_once_with("new")
    assert [call.args for call in probe.call_args_list] == [(state["url"],), (state["audience"],)]


def test_failed_build_never_deploys(release, monkeypatch):
    path, state = release
    monkeypatch.setattr(deploy, "guard", lambda: state["sha"])
    monkeypatch.setattr(deploy, "service", lambda: status("old"))
    monkeypatch.setattr(deploy, "cloud", Mock(return_value={"status": "FAILURE"}))
    run = Mock(return_value="build-id")
    monkeypatch.setattr(deploy, "command", run)
    with pytest.raises(RuntimeError, match="FAILURE"):
        deploy.prepare(path)
    assert len(run.call_args_list) == 1
    assert run.call_args.args[1:3] == ("builds", "submit")


def test_candidate_uses_digest_without_replacing_runtime_settings(release, monkeypatch):
    path, state = release
    monkeypatch.setattr(deploy, "guard", lambda: state["sha"])
    candidate_status = status("old")
    candidate_status["url"] = state["audience"]
    candidate_status["traffic"].append({
        "tag": deploy.TAG, "revisionName": f"{deploy.SERVICE}-ci-123-1", "url": state["url"],
    })
    monkeypatch.setattr(deploy, "service", Mock(side_effect=[status("old"), status("old"), candidate_status]))
    digest = "sha256:" + "b" * 64
    monkeypatch.setattr(deploy, "cloud", Mock(return_value={
        "status": "SUCCESS", "results": {"images": [{
            "name": f"{deploy.IMAGE}:{state['sha']}", "digest": digest,
        }]},
    }))
    run = Mock(return_value="build-id")
    monkeypatch.setattr(deploy, "command", run)
    deploy.prepare(path)
    args = run.call_args.args
    assert "--no-traffic" in args
    assert f"--image={deploy.IMAGE}@{digest}" in args
    assert not any("secret" in arg or "env-vars" in arg or "allow-unauthenticated" in arg for arg in args)
    assert json.loads(path.read_text())["previous"] == "old"


@pytest.mark.parametrize("data", [
    {"status": "not_ready", "checks": {"database": "failed"}},
    {"status": "ready", "checks": {}},
])
def test_ready_rejects_missing_or_failed_checks(release, monkeypatch, data):
    monkeypatch.setenv("REGISTRY_TEST_ID_TOKEN", "synthetic-test-token")
    response = Mock()
    response.__enter__ = Mock(return_value=response)
    response.__exit__ = Mock(return_value=False)
    response.read.return_value = json.dumps(data).encode()
    opener = Mock()
    opener.open.return_value = response
    monkeypatch.setattr(deploy.urllib.request, "build_opener", Mock(return_value=opener))
    with pytest.raises(RuntimeError, match="readiness failed"):
        deploy.ready("https://candidate.example.test")


def test_ready_authenticates_without_following_redirects(release, monkeypatch):
    monkeypatch.setenv("REGISTRY_TEST_ID_TOKEN", "synthetic-test-token")
    data = {"status": "ready", "checks": dict.fromkeys(
        ("database", "public_url", "auth", "model", "model_key"), "ok",
    )}
    response = Mock()
    response.__enter__ = Mock(return_value=response)
    response.__exit__ = Mock(return_value=False)
    response.read.return_value = json.dumps(data).encode()
    opener = Mock()
    opener.open.return_value = response
    factory = Mock(return_value=opener)
    monkeypatch.setattr(deploy.urllib.request, "build_opener", factory)
    deploy.ready("https://candidate.example.test")
    request = opener.open.call_args.args[0]
    assert request.full_url == "https://candidate.example.test/ready"
    assert request.get_header("Authorization") == "Bearer synthetic-test-token"
    redirect_handler = factory.call_args.args[0]()
    assert redirect_handler.redirect_request(None, None, 302, None, {}, "https://elsewhere.test") is None
