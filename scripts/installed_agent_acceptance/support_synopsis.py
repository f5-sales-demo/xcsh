"""Qualify the production Support synopsis with frozen loopback cases and Codex OAuth."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import tempfile
import time
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

if TYPE_CHECKING:
    from .common import Json
    from .herdr_session import Pane

from . import quota
from .common import fail, write_json
from .credentials import load_enabled_credential_record
from .herdr_session import (
    ROOT,
    activate_fixture,
    herdr,
    run_session,
    source_pane,
    start_source,
)
from .scenarios import RunOptions
from .support_herdr import BASE, SPEC, SupportFixture

DRIVER = "scripts.installed_agent_acceptance.support_synopsis"
CORPUS = ROOT / "packages/coding-agent/test/fixtures/support-synopsis/cases.json"
PROMPT_SOURCE = ROOT / "packages/coding-agent/src/services/xcsh-support-synopsis.ts"
SUBMIT_DEADLINE = 30
MODEL_DEADLINE_MS = 15_000
MODEL = "openai-codex/gpt-6-luna"


def frozen_cases(split: str) -> list[Json]:
    """Check the evidence and answer key together before submitting the cases."""
    cases = json.loads(CORPUS.read_text())
    for case in cases:
        digest = case.pop("sha256")
        encoded = json.dumps(case, sort_keys=True, separators=(",", ":")).encode()
        if hashlib.sha256(encoded).hexdigest() != digest:
            fail(f"Frozen case {case['id']} digest mismatch")
        case["sha256"] = digest
    return [case for case in cases if case["split"] == split]


class SynopsisFixture(SupportFixture):
    """Serve the frozen evidence from the same XC routes as normal Support."""

    case: Json | None = None

    def tenant_response(self, route: str) -> tuple[int | None, Json] | None:
        """Return the selected case with the chosen evidence coverage."""
        case = self.case
        if case and route == f"{BASE}/customer_supports/{case['id']}":
            return 200, {
                "metadata": {"name": case["label"], "namespace": "system"},
                "spec": {
                    **SPEC,
                    "tp_id": case["id"],
                    "subject": case["problem"].capitalize(),
                    "description": f"The customer reported {case['problem']}.",
                    "status": "STATUS_CLOSED"
                    if case["status"] == "closed"
                    else "STATUS_OPEN",
                },
            }
        if (
            case
            and urlsplit(route).path
            == f"{BASE}/customer_support/{case['label']}/comments"
        ):
            if "2026-11-21" in route:
                return 503, {}
            return 200, {
                "all_comments_returned": case["coverage"] == "complete",
                "comments": [
                    {
                        "comment_id": f"reply-{index}",
                        "author_name": "Distributed Cloud",
                        "created_at": f"2026-11-{index + 21:02}T12:00:00Z",
                        "plain_text": text,
                    }
                    for index, text in reversed(list(enumerate(case["replies"])))
                ],
            }
        return super().tenant_response(route)


def stage_subscription(db: pathlib.Path, target: pathlib.Path) -> None:
    """Bind one enabled subscription to the temporary profile via the source storage API."""
    bun = shutil.which("bun")
    if bun is None:
        fail("Bun is required for source qualification")
    credential = load_enabled_credential_record(db)
    result = subprocess.run(  # noqa: S603 - fixed source and one private fixture path
        [
            bun,
            "-e",
            (
                'import { AuthStorage } from "./packages/ai/src/auth-storage";'
                "const storage = await AuthStorage.create(process.argv[1]);"
                'await storage.set("openai-codex", { ...(await Bun.stdin.json()), type: "oauth" });'
                "storage.close();"
            ),
            str(target),
        ],
        cwd=ROOT,
        input=json.dumps(credential),
        text=True,
        capture_output=True,
        check=False,
        timeout=60,
    )
    if result.returncode:
        fail(
            "The qualified native OAuth record could not be staged in the temporary profile"
        )
    target.chmod(0o600)


def observe_summary(pane: Pane, profile: pathlib.Path, prompt: str) -> tuple[Json, int]:
    """Wait for the active Support result and its fresh rendered synopsis."""
    request_start = time.monotonic()
    before = pane.submit(prompt)
    result: Json = {}

    def rendered(view: str) -> bool:
        """Require the current tool result and its text in the viewport."""
        messages = quota.current_messages(profile, prompt)
        found = next(
            (
                message
                for message in messages
                if message.get("toolName") == "xcsh_support"
            ),
            None,
        )
        if not found:
            return False
        result.update(found.get("details") or {})
        summary = result.get("synopsis", "")
        visible = pane.visible_text(view)
        return (
            bool(summary)
            and summary.split(".")[0][:35] in visible
            and "idle" in visible
        )

    pane.wait(prompt, rendered, before=before, timeout=SUBMIT_DEADLINE)
    elapsed = round((time.monotonic() - request_start) * 1000)
    return result, elapsed


def latest_timing(trace: pathlib.Path, attempt: int) -> Json:
    """Match one production utility trace to each submitted synopsis."""
    measurements = [
        item
        for line in trace.read_text().splitlines()
        if (item := json.loads(line)).get("type") == "xcsh_support_synopsis"
    ]
    return measurements[-1] if len(measurements) == attempt else {}


def in_pane(root: pathlib.Path, db: pathlib.Path, split: str) -> None:
    """Request summaries in xcsh and match the model receipt and rendered response."""
    pane, tab = source_pane("Support synopsis qualification")
    fixture = SynopsisFixture(
        root,
        RunOptions(
            pathlib.Path("bun"),
            root,
            "deterministic",
            {"version": "Ubuntu source"},
            root / "tls",
            None,
            shared_profiles=True,
        ),
    )
    attempts: list[Json] = []
    try:
        profile, project, env, args = quota.make_profile(
            root,
            fixture,
            pathlib.Path("bun"),
            "deterministic",
            root / "tls",
            None,
        )
        args = [
            *args[: args.index("--provider")],
            "--model-family",
            "openai-codex/openai",
        ]
        args[args.index("--tools") + 1] = "xcsh_support"
        env.pop("ANTHROPIC_API_KEY")
        (profile / "config/agent/models.yml").unlink()
        trace = root / "routing.jsonl"
        env["XCSH_ROUTING_BENCHMARK_TRACE"] = str(trace)
        stage_subscription(db, profile / "config/agent/agent.db")
        start_source(pane, project, env, args)
        activate_fixture(pane, quota.CONTEXT_A, fixture.events.requests)
        repeats = 2 if split == "heldout" else 1
        for repeat in range(repeats):
            for case in frozen_cases(split):
                fixture.case = case
                prompt = f"Summarize ticket {case['id']}" + ("." if repeat else "")
                result, elapsed = observe_summary(pane, profile, prompt)
                timing = latest_timing(trace, len(attempts) + 1)
                attempts.append(
                    {
                        "case": case["label"],
                        "sha256": case["sha256"],
                        "repeat": repeat + 1,
                        "synopsis": result["synopsis"],
                        "coverage": result.get("coverage"),
                        "model": timing.get("model"),
                        "reasoning": timing.get("reasoning"),
                        "firstTextMs": timing.get("firstTextMs"),
                        "completionMs": timing.get("completionMs"),
                        "renderMs": elapsed,
                        "withinDeadline": timing.get("model") == MODEL
                        and timing.get("reasoning") == "low"
                        and timing.get("completionMs", MODEL_DEADLINE_MS + 1)
                        <= MODEL_DEADLINE_MS
                        and elapsed <= SUBMIT_DEADLINE * 1000,
                    }
                )
        write_json(root / "result.json", {"attempts": attempts})
    except Exception as error:
        write_json(
            root / "result.json",
            {
                "error": str(error),
                "attempts": attempts,
                "diagnostics": [
                    line.strip()
                    for line in pane.screen.splitlines()
                    if any(
                        marker in line
                        for marker in (
                            "Error",
                            "Traceback",
                            "Model setup",
                            "Discover",
                            "failed",
                            "denied",
                            "credential",
                        )
                    )
                ][-8:],
            },
        )
        raise
    finally:
        fixture.close()
        herdr("tab", "close", tab)


def main() -> int:
    """Run the chosen split and print synthetic responses and measured timings."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--inside", type=pathlib.Path, help=argparse.SUPPRESS)
    parser.add_argument("--credential-db", type=pathlib.Path, required=True)
    parser.add_argument("--split", choices=("development", "heldout"), required=True)
    args = parser.parse_args()
    if args.inside:
        in_pane(args.inside, args.credential_db, args.split)
        return 0
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="xcsh-syn-") as temporary:
        report = run_session(
            pathlib.Path(temporary),
            150,
            42,
            "dark",
            "unicode",
            DRIVER,
            (
                "--credential-db",
                str(args.credential_db.resolve()),
                "--split",
                args.split,
            ),
        )
    print(
        json.dumps(
            {
                "split": args.split,
                "promptSha256": hashlib.sha256(PROMPT_SOURCE.read_bytes()).hexdigest(),
                **report,
            }
        ),
        flush=True,
    )
    return int(
        "error" in report
        or any(not item["withinDeadline"] for item in report["attempts"])
    )


if __name__ == "__main__":
    raise SystemExit(main())
