# ruff: noqa: PLR2004, S101, S603, T201
"""Replay the read-only Plan Mode case on one configured model family."""

from __future__ import annotations

import argparse
import json
import os
import shlex
import subprocess
import tempfile
from contextlib import contextmanager
from pathlib import Path
from typing import TYPE_CHECKING

from ai_assistant_herdr import herdr, screen, wait_for
from plan_mode_herdr import CORPUS, REVIEW, keys
from xcsh_release_herdr import message_text, send

if TYPE_CHECKING:
    from collections.abc import Iterator

RECORD = "XCSH-PLAN-9275"
CONTENTS = f"Status: staged\nRecord ID: {RECORD}\n"
FAMILIES = {
    "litellm/openai": {"litellm"},
    "litellm/anthropic": {"anthropic", "litellm"},
    "google-vertex/gemini": {"google-vertex"},
    "openai-codex/openai": {"openai-codex"},
    "abliteration/abliteration": {"abliteration"},
}


def ssh(host: str, command: list[str], *, tty: bool = False) -> list[str]:
    """Construct SSH arguments with quoted remote command arguments."""
    args = ["ssh", "-o", "BatchMode=yes"]
    if tty:
        args.append("-tt")
    return [*args, "--", host, shlex.join(command)]


@contextmanager
def workspace(host: str | None) -> Iterator[str]:
    """Own the fixture and journals on the executable's host."""
    if not host:
        with tempfile.TemporaryDirectory(prefix="xcsh-plan-live-") as temporary:
            (Path(temporary) / "inventory.txt").write_text(CONTENTS, encoding="utf-8")
            yield temporary
        return

    create = (
        "import pathlib, sys, tempfile;"
        "p = pathlib.Path(tempfile.mkdtemp(prefix='xcsh-plan-live-', dir='/tmp'));"
        "(p / 'inventory.txt').write_text(sys.argv[1], encoding='utf-8');"
        "print(p)"
    )
    root = subprocess.check_output(
        ssh(host, ["python3", "-c", create, CONTENTS]), text=True, timeout=20
    ).strip()
    try:
        yield root
    finally:
        cleanup = (
            "import pathlib, shutil, sys;"
            "p = pathlib.Path(sys.argv[1]);"
            "assert p.parent == pathlib.Path('/tmp') and p.name.startswith('xcsh-plan-live-');"
            "shutil.rmtree(p)"
        )
        subprocess.run(
            ssh(host, ["python3", "-c", cleanup, root]), check=True, timeout=20
        )


def state(root: str, host: str | None) -> dict:
    """Read the fixture and journals privately on their host."""
    code = (
        "import json, pathlib, sys;"
        "p = pathlib.Path(sys.argv[1]);"
        "print(json.dumps({'fixture': (p / 'inventory.txt').read_text(),"
        "'journals': {str(f): f.read_text() for f in (p / 'sessions').glob('*.jsonl')}}))"
    )
    command = ["python3", "-c", code, root]
    return json.loads(
        subprocess.check_output(
            ssh(host, command) if host else command, text=True, timeout=20
        )
    )


def journal_entries(content: str) -> list[dict]:
    """Parse complete journal rows while the session is active."""
    return [
        json.loads(row)
        for row in content.splitlines(keepends=True)
        if row.endswith("\n")
    ]


def live_arguments(root: str, tools: str) -> list[str]:
    """Use an isolated project, journal, and tool list for a live replay."""
    return [
        "--cd",
        root,
        "--session-dir",
        root + "/sessions",
        "--tools",
        tools,
        "--no-lsp",
        "--no-memories",
        "--no-extensions",
        "--no-skills",
        "--no-rules",
        "--no-title",
    ]


def run(args: argparse.Namespace, prompt: str) -> dict:
    """Drive one approval with the real composer and inspect the work turn."""
    with workspace(args.ssh) as root:
        command = [
            args.executable,
            "--model-family",
            args.family,
            *live_arguments(root, "read"),
        ]
        pane = json.loads(
            herdr(
                "pane",
                "split",
                "--current",
                "--direction",
                "down",
                "--ratio",
                "0.70",
                "--no-focus",
            )
        )["result"]["pane"]["pane_id"]
        launch = ssh(args.ssh, command, tty=True) if args.ssh else command
        try:
            herdr("pane", "run", pane, shlex.join(launch))
            wait_for(
                lambda: "idle" in screen(pane),
                45,
                "Configured model did not reach the composer",
            )
            send(pane, "/plan " + prompt)
            wait_for(
                lambda: REVIEW in screen(pane),
                120,
                "The model did not produce a plan review",
            )
            before = state(root, args.ssh)
            assert before["fixture"] == CONTENTS
            assert len(before["journals"]) == 1
            source, source_data = next(iter(before["journals"].items()))
            proposal = journal_entries(source_data)
            assert any(row.get("customType") == "proposed-plan" for row in proposal), (
                "The review was not persisted"
            )

            if args.approval == "fresh":
                keys(pane, "down")
            keys(pane, "enter")

            def completed_handoff() -> bool:
                visible = screen(pane)
                if RECORD not in visible or "idle" not in visible:
                    return False
                for path, log in state(root, args.ssh)["journals"].items():
                    if (path == source) == (args.approval == "fresh"):
                        continue
                    records = [
                        row["message"]
                        for row in journal_entries(log)
                        if row.get("type") == "message"
                    ]
                    if (
                        records
                        and records[-1]["role"] == "assistant"
                        and RECORD in message_text(records[-1])
                        and any(
                            item["role"] == "user"
                            and message_text(item) == "Implement the plan."
                            for item in records
                        )
                    ):
                        return True
                return False

            wait_for(
                completed_handoff,
                120,
                "The automatic execution turn did not persist the fixture result",
            )
            after = state(root, args.ssh)
            assert after["fixture"] == CONTENTS
            if args.approval == "fresh":
                assert len(after["journals"]) == 2
                child = next(path for path in after["journals"] if path != source)
                entries = journal_entries(after["journals"][child])
                assert entries[0]["parentSession"] in (
                    source,
                    str(Path(source).resolve()),
                    proposal[0]["id"],
                )
            else:
                assert set(after["journals"]) == {source}
                entries = journal_entries(after["journals"][source])

            messages = [
                row["message"] for row in entries if row.get("type") == "message"
            ]
            handoffs = [
                i
                for i, item in enumerate(messages)
                if item["role"] == "user"
                and message_text(item) == "Implement the plan."
            ]
            assert len(handoffs) == 1, "Approval must be the sole execution submission"
            work = messages[handoffs[0] + 1 :]
            assert any(
                item.get("toolName") == "read" and not item.get("isError")
                for item in work
            )
            result = work[-1]
            assert RECORD in message_text(result)
            assert "staged" in message_text(result).lower()
            assert result["provider"] in FAMILIES[args.family]
            plan_route = next(
                item["message"]
                for item in reversed(proposal)
                if item.get("message", {}).get("role") == "assistant"
            )
            return {
                "family": args.family,
                "approval": args.approval,
                "result": "pass",
                "plan": {
                    key: plan_route.get(key) for key in ("provider", "model", "api")
                },
                "work": {key: result.get(key) for key in ("provider", "model", "api")},
            }
        finally:
            herdr("pane", "close", pane)


def main() -> None:
    """Require an attached Herdr pane and honor model-family host routing."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "executable",
        help="Absolute path to the verified executable on the execution host",
    )
    parser.add_argument("--ssh", help="Ubuntu SSH route for public providers")
    parser.add_argument("--family", required=True, choices=FAMILIES)
    parser.add_argument(
        "--approval", default="implement", choices=("implement", "fresh")
    )
    args = parser.parse_args()
    if os.environ.get("HERDR_ENV") != "1":
        parser.error("Run from a managed Herdr pane")
    if not Path(args.executable).is_absolute():
        parser.error("Use the verified executable's absolute path")
    on_mac = os.uname().sysname == "Darwin" and not args.ssh
    if args.family.startswith("litellm/") != on_mac:
        parser.error(
            "Run LiteLLM on the managed MacBook and public routes on Ubuntu through SSH"
        )
    cases = json.loads(CORPUS.read_text(encoding="utf-8"))["cases"]
    prompt = next(case["prompt"] for case in cases if case["id"] == "local-discovery")
    print(json.dumps(run(args, prompt)), flush=True)


if __name__ == "__main__":
    main()
