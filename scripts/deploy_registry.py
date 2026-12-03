"""Release an already-tested main commit, preserving the existing Cloud Run config.

Two phases let GitHub mint a fresh, short-lived readiness ID token after the build.
Only non-secret release metadata is written to the state file and job summary.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROJECT = "osu-genesis-hub"
REGION = "us-west1"
SERVICE = "openbeavs-v2-agent-registry"
IMAGE = f"{REGION}-docker.pkg.dev/{PROJECT}/cloud-run-source-deploy/agent-registry"
SOURCE = f"gs://{PROJECT}_cloudbuild/source/registry"
TAG = "registry-candidate"


def command(*args: str, cwd: Path = ROOT) -> str:
    """Capture CLI output; never dump credential-bearing environments or API bodies."""
    result = subprocess.run(args, cwd=cwd, capture_output=True, text=True, check=False)
    if result.returncode:
        raise RuntimeError(f"{args[0]} {args[1]} failed; inspect the cloud operation.")
    return result.stdout.strip()


def cloud(*args: str, fields: str) -> dict:
    """Select only release metadata, excluding service settings and secret values."""
    return json.loads(command(
        "gcloud", *args, f"--project={PROJECT}", f"--region={REGION}",
        f"--format=json({fields})", "--quiet",
    ))


def service() -> dict:
    """Read status only; the service template can contain sensitive configuration."""
    return cloud("run", "services", "describe", SERVICE, fields="status")["status"]


def guard() -> str:
    """Reject PRs, another repository, a dirty source tree, or a superseded main SHA."""
    sha = os.environ["GITHUB_SHA"]
    if (os.environ.get("GITHUB_EVENT_NAME") != "push"
            or os.environ.get("GITHUB_REF") != "refs/heads/main"
            or os.environ.get("GITHUB_REPOSITORY") != "OpenBeavs/OpenBeavsV2"
            or not re.fullmatch(r"[a-f0-9]{40}", sha)):
        raise RuntimeError("Deployment requires a push to OpenBeavs/OpenBeavsV2 main.")
    if command("git", "rev-parse", "HEAD") != sha:
        raise RuntimeError("Checkout does not match the tested commit.")
    command("git", "diff", "--exit-code", "HEAD", "--", "agent-registry")
    tip = command("git", "ls-remote", "origin", "refs/heads/main").split()
    if not tip or tip[0] != sha:
        raise RuntimeError("Main has moved; the newer commit must pass checks and deploy.")
    return sha


def serving_revision(status: dict) -> str:
    """Require one explicit rollback target; do not replace a manual traffic split."""
    traffic = [row for row in status.get("traffic", []) if row.get("percent", 0)]
    if len(traffic) != 1 or traffic[0]["percent"] != 100:
        raise RuntimeError("Expected one serving revision at 100%; review traffic manually.")
    return traffic[0]["revisionName"]


def summary(text: str) -> None:
    """Append only non-secret release evidence for the supervisor's Actions demo."""
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as stream:
        stream.write(text + "\n")


def prepare(state_path: Path) -> None:
    """Build a digest and deploy a tagged candidate without moving live traffic."""
    sha = guard()
    previous = serving_revision(service())  # Fails before building if service is absent.
    account = os.environ["REGISTRY_BUILD_ACCOUNT"]
    if account != f"openbeavs-registry-build@{PROJECT}.iam.gserviceaccount.com":
        raise RuntimeError("Unexpected Registry build identity.")
    build_id = command(
        "gcloud", "builds", "submit", ".", "--config=cloudbuild.yaml",
        f"--project={PROJECT}", f"--region={REGION}", "--async", "--quiet",
        f"--gcs-source-staging-dir={SOURCE}",
        f"--substitutions=_IMAGE={IMAGE},_COMMIT_SHA={sha},_BUILD_ACCOUNT={account}",
        "--format=value(id)", cwd=ROOT / "agent-registry",
    )
    summary(f"### Registry release\n\nCommit: `{sha}`\n\nBuild: `{build_id}`")
    for _ in range(200):
        build = cloud("builds", "describe", build_id, fields="status,results.images")
        if build["status"] == "SUCCESS":
            break
        if build["status"] not in {"QUEUED", "PENDING", "WORKING", "STATUS_UNKNOWN"}:
            raise RuntimeError(f"Cloud Build finished with {build['status']}; traffic unchanged.")
        time.sleep(5)
    else:
        raise RuntimeError("Cloud Build polling timed out; traffic unchanged.")
    images = build.get("results", {}).get("images", [])
    digests = [row["digest"] for row in images if row["name"] == f"{IMAGE}:{sha}"]
    if len(digests) != 1 or not re.fullmatch(r"sha256:[a-f0-9]{64}", digests[0]):
        raise RuntimeError("Build did not return the expected image digest.")
    image = f"{IMAGE}@{digests[0]}"
    guard()
    if serving_revision(service()) != previous:
        raise RuntimeError("Live traffic changed during the build; review before deploying.")
    run_id = os.environ["GITHUB_RUN_ID"]
    attempt = os.environ["GITHUB_RUN_ATTEMPT"]
    if not run_id.isdigit() or not attempt.isdigit():
        raise RuntimeError("Invalid GitHub run identity.")
    suffix = f"ci-{run_id}-{attempt}"
    candidate = f"{SERVICE}-{suffix}"
    command(
        "gcloud", "run", "deploy", SERVICE, f"--project={PROJECT}",
        f"--region={REGION}", f"--image={image}", f"--revision-suffix={suffix}",
        "--no-traffic", f"--tag={TAG}", "--quiet", "--format=none",
    )
    status = service()
    urls = [row["url"] for row in status.get("traffic", [])
            if row.get("tag") == TAG and row.get("revisionName") == candidate]
    if len(urls) != 1 or serving_revision(status) != previous:
        raise RuntimeError("Candidate tag or preserved traffic did not match the release.")
    state = {"sha": sha, "previous": previous, "candidate": candidate,
             "url": urls[0], "audience": status["url"], "image": image}
    state_path.write_text(json.dumps(state), encoding="utf-8")
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as stream:
        stream.write(f"audience={state['audience']}\n")
    summary(f"\nImage: `{image}`\n\nPrevious revision: `{previous}`\n\n"
            f"Candidate: `{candidate}` (no live traffic)")


def ready(url: str) -> None:
    """Test the private deployed revision; keep the ID token in process memory."""
    token = os.environ["REGISTRY_TEST_ID_TOKEN"]
    # Never follow a redirect that could forward the bearer token elsewhere.
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None

    opener = urllib.request.build_opener(NoRedirect)
    for attempt in range(6):
        try:
            request = urllib.request.Request(
                url + "/ready", headers={"Authorization": f"Bearer {token}"},
            )
            with opener.open(request, timeout=20) as response:
                data = json.load(response)
            if not isinstance(data, dict) or not isinstance(data.get("checks"), dict):
                continue
            checks = data["checks"]
            if data.get("status") == "ready" and all(
                checks.get(key) == "ok"
                for key in ("database", "public_url", "auth", "model", "model_key")
            ):
                return
        except (urllib.error.URLError, TimeoutError, ValueError):
            pass
        if attempt < 5:
            time.sleep(5)
    raise RuntimeError("Deployed Registry readiness failed; inspect Cloud Run logs.")


def traffic(revision: str) -> None:
    """Move traffic to an explicit revision, never to an ambiguous latest revision."""
    command("gcloud", "run", "services", "update-traffic", SERVICE,
            f"--project={PROJECT}", f"--region={REGION}",
            f"--to-revisions={revision}=100", "--quiet", "--format=none")


def promote(state_path: Path) -> None:
    """Promote only a ready current-main candidate, reverting failed live readiness."""
    state = json.loads(state_path.read_text(encoding="utf-8"))
    if guard() != state["sha"]:
        raise RuntimeError("Candidate does not match the tested commit.")
    ready(state["url"])
    guard()  # A newer push while readiness was running must supersede this release.
    if serving_revision(service()) != state["previous"]:
        raise RuntimeError("Live traffic changed; refusing to overwrite it.")
    try:
        traffic(state["candidate"])
        if serving_revision(service()) != state["candidate"]:
            raise RuntimeError("Traffic promotion was not confirmed.")
        ready(state["audience"])
    except RuntimeError:
        # Do not undo another operator's traffic change if one occurred concurrently.
        if serving_revision(service()) == state["candidate"]:
            traffic(state["previous"])
            if serving_revision(service()) != state["previous"]:
                raise RuntimeError("Rollback was not confirmed; inspect traffic immediately.")
            summary(f"\nRelease failed; restored traffic to `{state['previous']}`.")
        raise
    summary("\nCandidate and live readiness passed. Candidate now serves 100% of traffic."
            "\n\nReadiness checks configuration/database access; it does not call Gemini."
            " Repeat the synthetic Chris → Registry → expert test after release.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=("guard", "prepare", "promote"))
    parser.add_argument("--state", type=Path)
    args = parser.parse_args()
    try:
        if args.phase == "guard":
            guard()
        elif args.state is None:
            parser.error("--state is required for prepare/promote")
        elif args.phase == "prepare":
            prepare(args.state)
        else:
            promote(args.state)
    except (RuntimeError, KeyError, OSError, ValueError) as exc:
        # Do not print provider responses, tokens, or exception bodies from HTTP.
        print(f"Registry deployment stopped: {exc}", file=sys.stderr)
        sys.exit(1)
