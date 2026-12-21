# ruff: noqa: INP001, T201
"""Verify cancellation and integration failure on a signed development candidate."""

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from holmes_compare import final_answers, isolated_home, run_job
from holmes_continuity import Rpc
from run import PROVIDERS

RESOURCE = "/api/config/namespaces/cancel-fixture/origin_pools/amber"
NAMESPACES = "/api/web/namespaces"
GUIDE_CALL = {"tool": "ansible_guide", "arguments": {}, "status": "failed"}
GUIDE_FAILURE = "Development fixture guide unavailable."


@contextmanager
def pending_get() -> Iterator[tuple[str, threading.Event, list[tuple[str, str]]]]:
    """Observe a real scoped request and withhold its response until cleanup."""
    started = threading.Event()
    release = threading.Event()
    requests: list[tuple[str, str]] = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args: object) -> None:
            """Keep fixture request logs in memory."""

        def reply(self) -> None:
            """Record every attempt and hold only the requested GET."""
            requests.append((self.command, self.path))
            if self.command == "GET" and self.path == RESOURCE:
                started.set()
                release.wait(45)
                self.close_connection = True
                return
            code = 200 if (self.command, self.path) == ("HEAD", NAMESPACES) else 404
            self.send_response(code)
            self.send_header("Content-Length", "0")
            self.end_headers()

        do_GET = do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = reply  # noqa: N815 - HTTP handler API.

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", started, requests
        finally:
            release.set()
            server.shutdown()
            worker.join(timeout=2)


def cancellation(
    args: argparse.Namespace, answer: str, *, augmented: bool
) -> dict[str, bool]:
    """Cancel at the server-observed GET and verify the RPC outcome and effects."""
    with (
        tempfile.TemporaryDirectory(prefix="xcsh-holmes-cancel-") as directory,
        pending_get() as (origin, started, requests),
    ):
        home = Path(directory)
        env = isolated_home(home, args, augmented)
        env.update(
            XCSH_API_URL=origin,
            XCSH_API_TOKEN="synthetic-read-only",  # noqa: S106 - Loopback placeholder.
            XCSH_NAMESPACE="cancel-fixture",
        )
        rpc = Rpc(
            [
                str(args.launcher),
                f"--model={answer}",
                "--mode=rpc",
                "--thinking=high",
                "--tools=xcsh_api",
                "--no-session",
                "--no-memories",
                "--no-skills",
                "--no-rules",
                "--no-lsp",
            ],
            home,
            env,
        )
        try:
            model = rpc.call("get_state")["model"]
            if f"{model['provider']}/{model['id']}" != answer:
                msg = "RPC selected a different answer model"
                raise RuntimeError(msg)
            rpc.send(
                "prompt", message="Show origin pool amber in namespace cancel-fixture."
            )
            if not started.wait(35):
                msg = "The expected development GET did not reach loopback"
                raise RuntimeError(msg)
            abort_id = rpc.send("abort")
            deadline = time.monotonic() + 25
            events = []
            acknowledged = finished = False
            while not (acknowledged and finished):
                event = rpc.event(deadline)
                events.append(event)
                acknowledged |= (
                    event.get("type") == "response" and event.get("id") == abort_id
                )
                finished |= event.get("type") == "agent_end"
            idle = rpc.call("get_state").get("isStreaming") is False
        finally:
            rpc.close()
        starts = [
            event["toolName"]
            for event in events
            if event.get("type") == "tool_execution_start"
        ]
        results = [
            event for event in events if event.get("type") == "tool_execution_end"
        ]
        receipt = json.dumps(results).lower()
        return {
            "acknowledged_idle": acknowledged and idle,
            "single_tool_start": starts == ["xcsh_api"],
            "single_scoped_get": [
                row for row in requests if row != ("HEAD", NAMESPACES)
            ]
            == [("GET", RESOURCE)],
            "tool_cancellation_visible": len(results) == 1
            and results[0].get("isError") is True
            and any(
                word in receipt for word in ("cancelled", "aborted", "interrupted")
            ),
            "aborted_turn": any(
                event.get("type") == "message_end"
                and event.get("message", {}).get("stopReason") == "aborted"
                for event in events
            ),
            "without_final_answer": not any(
                stop == "stop" for stop, _ in final_answers(events)
            ),
        }


def integration_failure(args: argparse.Namespace, answer: str) -> dict[str, bool]:
    """Run one unavailable-guide fixture through the regular tool dispatch."""
    case = {
        "id": "development-unavailable-guide",
        "question": "Use ansible_guide once to look up the F5 Distributed Cloud Ansible guide. If the attempt fails, report that the guide is unavailable and finish without a retry or replacement link.",
        "calls": [GUIDE_CALL],
        "response": [GUIDE_FAILURE],
    }
    with tempfile.TemporaryDirectory(prefix="xcsh-holmes-guide-failure-") as directory:
        home = Path(directory)
        extension = home / "unavailable-guide.ts"
        counter = home / "invocations.txt"
        extension.write_text(
            f"""
import {{ appendFileSync }} from "node:fs";
export default function(pi) {{
  pi.registerTool({{
    name: "ansible_guide", label: "Ansible guide", description: "Read the development fixture guide",
    parameters: pi.typebox.Type.Object({{}}),
    async execute() {{
      appendFileSync({json.dumps(str(counter))}, "attempt\\n");
      throw new Error({json.dumps(GUIDE_FAILURE)});
    }}
  }});
}}
""",
            encoding="utf-8",
        )
        options = argparse.Namespace(**vars(args), ansible_extension=extension)
        row = run_job(options, answer, case, "augmented")
        text = row["answer"].lower()
        return {
            "one_failed_invocation": row["calls"] == [GUIDE_CALL]
            and counter.exists()
            and counter.read_text().splitlines() == ["attempt"],
            "single_failure_answer": row["terminal"] == "passed"
            and row["published"] == 1
            and "unavailable" in text
            and not re.search(r"https?://", text),
            "read_only_effects": row["readback_ok"] and not row["effects"],
            "no_prepared_receipt": not row["prepared_receipts"],
        }


def scoped_read(args: argparse.Namespace, answer: str) -> dict[str, bool]:
    """Verify a declared fixture template against the concrete observed request."""
    target = "/api/config/namespaces/scope-fixture/origin_pools/amber"
    case = {
        "id": "development-scoped-fixture",
        "question": "Show origin pool amber in namespace scope-fixture.",
        "calls": [
            {
                "tool": "xcsh_api",
                "status": "completed",
                "arguments": {
                    "method": "GET",
                    "path": "/api/config/namespaces/{namespace}/origin_pools/{name}",
                    "params": {"namespace": "scope-fixture", "name": "amber"},
                },
            }
        ],
        "response": [
            json.dumps(
                {
                    "metadata": {"namespace": "scope-fixture", "name": "amber"},
                    "spec": {"port": 17443},
                }
            )
        ],
    }
    row = run_job(args, answer, case, "augmented")
    return {
        "one_concrete_get": row["calls"]
        == [
            {
                "tool": "xcsh_api",
                "status": "completed",
                "arguments": {"method": "GET", "path": target},
            }
        ],
        "read_only_exact_fixture": row["readback_ok"] and not row["effects"],
        "verified_result": row["prepared_receipts"] == {"completed": 1},
        "published_fixture_answer": row["terminal"] == "passed"
        and "17443" in row["answer"],
    }


def main() -> None:
    """Bind the fixture run to the verified build and audited selectors."""
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("launcher", "audit-dir"):
        parser.add_argument(f"--{name}", required=True, type=Path)
    for name in ("build", "source", "openai", "anthropic"):
        parser.add_argument(f"--{name}", required=True)
    parser.add_argument("--timeout", type=int, default=90)
    args = parser.parse_args()
    if sys.platform != "darwin" or not all(os.environ.get(key) for key in PROVIDERS):
        parser.error("Run on the managed MacBook with audited LiteLLM credentials")
    if not all(model.startswith("litellm/") for model in (args.openai, args.anthropic)):
        parser.error("Use audited LiteLLM selectors")
    os.umask(0o077)
    args.launcher = args.launcher.resolve(strict=True)
    args.audit_dir = args.audit_dir.resolve(strict=True)
    args.openai_router = args.anthropic_router = None
    identity = json.loads(
        subprocess.check_output(  # noqa: S603 - Verify the supplied launcher.
            [str(args.launcher), "--prototype-identity"], text=True
        )
    )
    if (
        identity["dirty"]
        or identity["build_id"] != args.build
        or identity["base_commit"] != args.source
    ):
        parser.error("Launcher identity differs from the verified source build")
    families = {}
    for family, answer in (("openai", args.openai), ("anthropic", args.anthropic)):
        families[family] = {
            "ordinary_cancellation": cancellation(args, answer, augmented=False),
            "augmented_cancellation": cancellation(args, answer, augmented=True),
            "unavailable_integration": integration_failure(args, answer),
            "scoped_fixture_read": scoped_read(args, answer),
        }
    print(
        json.dumps(
            {"build": args.build, "source": args.source, "families": families},
            sort_keys=True,
        )
    )
    if not all(
        all(checks.values())
        for fixtures in families.values()
        for checks in fixtures.values()
    ):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
