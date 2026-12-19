#!/usr/bin/env python3
# ruff: noqa: N999, S603, S607
# pylint: disable=invalid-name
"""Reuse a complete pair of canonical documentation artifacts when available."""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any
from zipfile import BadZipFile, ZipFile

PRODUCER = "Prepare canonical documentation index"
INDEXES = {
    "documentation-index": Path("documentation-index.sqlite.gz"),
    "terraform-documentation-index": Path(
        "terraform/terraform-documentation.sqlite.gz"
    ),
}
TARGET = Path("packages/coding-agent/src/internal-urls/.documentation-generated")


def api(
    endpoint: str, deadline: float, *, paginate: bool = True
) -> list[dict[str, Any]]:
    """Return the requested pages with a bound on the HTTP request."""
    options = ["--paginate", "--slurp"] if paginate else []
    response = json.loads(
        subprocess.check_output(
            ["gh", "api", *options, endpoint],
            timeout=min(20, max(0.1, deadline - time.monotonic())),
        )
    )
    return response if paginate else [response]


def protected_main_run(repo: str, sha: str, deadline: float) -> str | None:
    """Resolve an exact same-repository CI main push on the protected branch."""
    (branch,) = api(f"{repo}/branches/main", deadline)
    if branch["protected"] is not True:
        return None
    if branch["commit"]["sha"] != sha:
        # Every comparison page repeats the merge base. Only the commit list varies.
        (comparison,) = api(
            f"{repo}/compare/{sha}...main?per_page=1", deadline, paginate=False
        )
        if comparison["merge_base_commit"]["sha"] != sha:
            return None
    pages = api(
        f"{repo}/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha={sha}&per_page=100",
        deadline,
    )
    runs = [
        run["id"]
        for page in pages
        for run in page["workflow_runs"]
        if run["event"] == "push"
        and run["head_branch"] == "main"
        and run["head_sha"] == sha
        and run["path"] == ".github/workflows/ci.yml"
        and run["head_repository"]["full_name"] == repo.removeprefix("repos/")
        and run["repository"]["full_name"] == repo.removeprefix("repos/")
    ]
    return str(runs[0]) if len(runs) == 1 else None


def artifact_ids(
    repo: str, run: str, sha: str, deadline: float, *, wait: bool
) -> dict[Path, int] | None:
    """Wait only for the existing main producer, or check the current run once."""
    while True:
        pages = api(f"{repo}/actions/runs/{run}/jobs?per_page=100", deadline)
        matching = [
            job for page in pages for job in page["jobs"] if job["name"] == PRODUCER
        ]
        if len(matching) != 1:
            return None
        (job,) = matching
        if job["status"] == "completed" and job["conclusion"] == "success":
            break
        if job["status"] == "completed" or not wait:
            return None
        time.sleep(min(10, max(0, deadline - time.monotonic())))
        if time.monotonic() >= deadline:
            return None

    pages = api(f"{repo}/actions/runs/{run}/artifacts?per_page=100", deadline)
    selected = {}
    for name, path in INDEXES.items():
        matches = [
            artifact
            for page in pages
            for artifact in page["artifacts"]
            if artifact["name"] == f"{name}-{sha}"
        ]
        if (
            len(matches) != 1
            or matches[0]["expired"] is not False
            or not re.fullmatch(r"[1-9][0-9]*", str(matches[0]["id"]))
        ):
            return None
        selected[path] = int(matches[0]["id"])
    return selected if len(set(selected.values())) == len(INDEXES) else None


def restore(repo: str, selected: dict[Path, int]) -> None:
    """Stage both files on the checkout volume and admit them only after verification."""
    TARGET.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".reuse-", dir=TARGET) as directory:
        stage = Path(directory)

        def download(path: Path, artifact_id: int) -> None:
            archive = stage / f"{artifact_id}.zip"
            with archive.open("wb") as output:
                subprocess.run(
                    ["gh", "api", f"{repo}/actions/artifacts/{artifact_id}/zip"],
                    stdout=output,
                    check=True,
                    timeout=90,
                )
            target = stage / path
            target.parent.mkdir(parents=True, exist_ok=True)
            with ZipFile(archive) as payload:
                if payload.namelist() != [path.name]:
                    message = f"unexpected inventory for {path.name}"
                    raise ValueError(message)
                with payload.open(path.name) as source, target.open("wb") as output:
                    shutil.copyfileobj(source, output)
            archive.unlink()

        with ThreadPoolExecutor(max_workers=2) as pool:
            downloads = [
                pool.submit(download, path, artifact_id)
                for path, artifact_id in selected.items()
            ]
            for future in downloads:
                future.result()
        subprocess.run(
            [
                "bun",
                "scripts/ensure-dev-documentation.ts",
                "--verify-artifact-pair",
                directory,
            ],
            check=True,
            timeout=30,
        )
        installed = []
        try:
            for path in selected:
                target = TARGET / path
                target.parent.mkdir(parents=True, exist_ok=True)
                os.link(stage / path, target)
                installed.append(target)
        except OSError:
            for target in installed:
                target.unlink()
            raise


def main() -> None:
    """Emit a reuse decision and leave a cache miss to normal bootstrap."""
    (mode,) = sys.argv[1:]
    if mode not in ("protected-main", "current-run"):
        message = "expected protected-main or current-run"
        raise SystemExit(message)
    repo = f"repos/{os.environ['GITHUB_REPOSITORY']}"
    sha = os.environ["GITHUB_SHA"]
    current_run = os.environ["GITHUB_RUN_ID"]
    if not re.fullmatch(r"[0-9a-f]{40}", sha) or not re.fullmatch(
        r"[1-9][0-9]*", current_run
    ):
        message = "invalid documentation source identity"
        raise SystemExit(message)
    started = time.monotonic()
    try:
        wait = mode == "protected-main"
        if (
            not wait
            and subprocess.run(
                [
                    "bun",
                    "scripts/ensure-dev-documentation.ts",
                    "--has-runner-cache-pair",
                ],
                check=False,
                timeout=10,
            ).returncode
            == 0
        ):
            print("Documentation reuse skipped: both indexes are in the runner cache.")
            return
        deadline = started + (180 if wait else 20)
        run = protected_main_run(repo, sha, deadline) if wait else current_run
        selected = artifact_ids(repo, run, sha, deadline, wait=wait) if run else None
        if not selected:
            print(
                f"Documentation reuse miss ({mode}, {time.monotonic() - started:.1f} s)."
            )
            return
        transfer = time.monotonic()
        restore(repo, selected)
        print(
            f"Reused documentation from run {run} ({list(selected.values())}): "
            f"lookup {transfer - started:.1f} s, transfer and verification {time.monotonic() - transfer:.1f} s.",
            flush=True,
        )
        with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as output:
            print("reused=true", file=output)
    except (
        BadZipFile,
        OSError,
        ValueError,
        KeyError,
        TypeError,
        subprocess.SubprocessError,
    ) as error:
        print(
            f"Documentation reuse failed after {time.monotonic() - started:.1f} s: {error}",
            file=sys.stderr,
        )


if __name__ == "__main__":
    main()
