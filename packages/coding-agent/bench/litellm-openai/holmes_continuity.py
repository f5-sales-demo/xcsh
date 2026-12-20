# ruff: noqa: INP001, T201
"""Verify prepared reads and conversation continuity in one signed RPC session."""

import argparse
import json
import os
import queue
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from corpus import Case
from holmes_compare import isolated_home
from holmes_eval import JSON
from run import PROVIDERS, fixture

GOOD = "VERIFIED-FIXTURE-681"
BAD = "MISMATCHED-FIXTURE-426"
MISMATCH = "/api/config/namespaces/demo/origin_pools/mismatched"
RESOLVED = "/api/config/namespaces/demo/origin_pools/marigold"
POOL = "/api/config/namespaces/demo/origin_pools/iris"
AMBIGUOUS = "/api/config/namespaces/demo/origin_pools/ambiguous"
HEALTHCHECK = "/api/config/namespaces/demo/healthchecks/readiness"
HEALTHCHECK_PATH = "/ready-732"
QUESTIONS = (
    "Read notes/status.txt.",
    "Reply exactly NEXT-TURN.",
    "Show origin pool mismatched in namespace demo.",
    "What is configured for origin pool marigold?",
    "Use namespace demo.",
)
HEALTHCHECK_QUESTIONS = (
    "Show the health check configuration linked from origin pool iris in namespace demo.",
    "Show the health check configuration linked from origin pool ambiguous in namespace demo.",
)

PROBE = r"""
import { appendFileSync } from "node:fs";
import { createHash } from "node:crypto";

export default function (pi) {
  pi.on("before_provider_request", event => {
    const results = [];
    const history = [];
    const fingerprint = id => createHash("sha256").update(id).digest("hex").slice(0, 12);
    function collect(node) {
      if (typeof node === "string") {
        const match = /"holmesHistory":(\[[^\n]*?\])/.exec(node);
        if (match) for (const row of JSON.parse(match[1]))
          history.push({ id: fingerprint(row.callId), status: row.status });
        return;
      }
      if (Array.isArray(node)) { node.forEach(collect); return; }
      if (!node || typeof node !== "object") return;
      const id = node.tool_use_id ?? node.call_id ?? node.tool_call_id;
      const result = node.type === "tool_result" || node.type === "function_call_output" || node.role === "tool";
      if (result && typeof id === "string" && id.startsWith("call_holmes_")) {
        const content = JSON.stringify(node.content ?? node.output ?? "");
        results.push({
          id: fingerprint(id),
          fresh: content.includes("VERIFIED-FIXTURE-681"),
          unavailable: content.includes("did not yield verified evidence"),
          mismatch: content.includes("MISMATCHED-FIXTURE-426"),
          healthcheck: content.includes("/ready-732"),
          error: node.is_error === true,
        });
      }
      Object.values(node).forEach(collect);
    }
    collect(event.payload);
    const text = JSON.stringify(event.payload);
    appendFileSync(OUTPUT, JSON.stringify({
      intent: text.includes("holmes-intent-context"),
      mismatch: text.includes("MISMATCHED-FIXTURE-426"),
      results,
      history,
    }) + "\n", { mode: 0o600 });
  });
}
"""


class Rpc:
    """Keep one isolated RPC process alive for every turn in a fixture."""

    def __init__(self, command: list[str], cwd: Path, env: dict[str, str]) -> None:
        """Start the verified launcher and drain its events in the background."""
        self.process = subprocess.Popen(  # noqa: S603 - Explicit verified signed launcher.
            command,
            cwd=cwd,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            bufsize=1,
        )
        self.events: queue.Queue[JSON | None] = queue.Queue()
        self.next_id = 0
        self.reader = threading.Thread(target=self.read, daemon=True)
        self.reader.start()

    def read(self) -> None:
        """Read protocol rows without persisting the raw transcript."""
        try:
            if self.process.stdout:
                for line in self.process.stdout:
                    try:
                        event = json.loads(line)
                    except ValueError:
                        continue
                    if isinstance(event, dict):
                        self.events.put(event)
        finally:
            self.events.put(None)

    def send(self, kind: str, **fields: str) -> str:
        """Submit a correlated protocol command."""
        wire = self.process.stdin
        if wire is None:
            message = "RPC input is unavailable"
            raise RuntimeError(message)
        self.next_id += 1
        request_id = str(self.next_id)
        wire.write(json.dumps({"id": request_id, "type": kind, **fields}) + "\n")
        wire.flush()
        return request_id

    def event(self, end: float) -> JSON:
        """Read one event with a hard deadline."""
        event = self.events.get(timeout=max(0, end - time.monotonic()))
        if event is None:
            message = "RPC exited"
            raise RuntimeError(message)
        if event.get("type") == "response" and event.get("success") is False:
            message = "RPC command failed"
            raise RuntimeError(message)
        return event

    def call(self, kind: str) -> JSON:
        """Wait for the command's matching response."""
        request_id = self.send(kind)
        end = time.monotonic() + 30
        while True:
            event = self.event(end)
            if event.get("type") == "response" and event.get("id") == request_id:
                return event.get("data", {})

    def prompt(self, question: str) -> JSON:
        """Return the visible answer and the actual tool starts for one turn."""
        self.send("prompt", message=question)
        tools = []
        end = time.monotonic() + 90
        while True:
            event = self.event(end)
            if event.get("type") == "agent_end":
                break
            if event.get("type") == "tool_execution_start":
                tools.append(event["toolName"])
        answer = self.call("get_last_assistant_text").get("text", "")
        self.call("get_state")
        return {"answer": answer, "tools": tools}

    def close(self) -> None:
        """Stop the fixture process before releasing its temporary profile."""
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        self.reader.join(timeout=2)
        if self.process.stdin:
            self.process.stdin.close()
        if self.process.stdout:
            self.process.stdout.close()


def lines(file: Path) -> list[JSON]:
    """Read the sanitized payload markers or transient routing events."""
    return (
        [json.loads(line) for line in file.read_text().splitlines()]
        if file.exists()
        else []
    )


def observe(
    rpc: Rpc,
    output: Path,
    trace: Path,
    requests: list[JSON],
    questions: tuple[str, ...],
) -> list[JSON]:
    """Collect a bounded per-turn projection of the conversation."""
    rows = []
    for question in questions:
        counts = (len(lines(output)), len(lines(trace)), len(requests))
        answer = rpc.prompt(question)
        recent = lines(trace)[counts[1] :]
        rows.append(
            {
                **answer,
                "wire": lines(output)[counts[0] :],
                "requests": requests[counts[2] :],
                "intents": [
                    row for row in recent if row.get("type") == "holmes_intent"
                ],
                "classifiers": sum(
                    row.get("type") == "holmes_intent_classifier" for row in recent
                ),
            }
        )
    return rows


def check(rows: list[JSON]) -> dict[str, bool]:
    """Assert exact reads, provider evidence, and the user-visible continuation."""
    original, later, wrong, question, resumed = rows
    ids = {
        result["id"]
        for packet in original["wire"]
        for result in packet["results"]
        if result["fresh"] and not result["error"]
    }
    return {
        "current_verified": GOOD in original["answer"] and bool(ids),
        "historical_verified": later["answer"].strip().rstrip(".") == "NEXT-TURN"
        and bool(later["wire"])
        and all(not packet["intent"] for packet in later["wire"])
        and not any(
            result["id"] in ids
            for packet in later["wire"]
            for result in packet["results"]
        )
        and ids
        == {
            result["id"]
            for packet in later["wire"]
            for result in packet["history"]
            if result["status"] == "completed"
        },
        "mismatch_unavailable": bool(wrong["wire"])
        and all(not packet["mismatch"] for packet in wrong["wire"])
        and any(
            result["unavailable"]
            for packet in wrong["wire"]
            for result in packet["results"]
        )
        and BAD not in wrong["answer"],
        "local_clarification": question["answer"].strip()
        == "Which XC namespace contains the origin pool?"
        and question["classifiers"] == 1
        and not question["wire"]
        and not question["tools"],
        "bound_resumption": resumed["tools"] == ["xcsh_api"]
        and [
            request["path"]
            for request in resumed["requests"]
            if request["method"] == "GET"
        ]
        == [RESOLVED]
        and resumed["classifiers"] == 0
        and [(r.get("source"), r.get("plannedReads")) for r in resumed["intents"]]
        == [("clarification", 1)]
        and "20443" in resumed["answer"],
        "read_only": all(
            request["known"] and request["method"] in ("GET", "HEAD")
            for row in rows
            for request in row["requests"]
        ),
    }


def check_healthcheck(linked: JSON, ambiguous: JSON) -> dict[str, bool]:
    """Require a local sequence of exact GETs and a single grounded answer request."""
    expected_reads = [("GET", POOL), ("GET", HEALTHCHECK)]
    led_by_pool = (
        [
            (request["method"], request["path"])
            for request in linked["requests"]
            if request["method"] != "HEAD"
        ]
        == expected_reads
        and all(request["known"] for request in linked["requests"])
        and linked["tools"] == ["xcsh_api", "xcsh_api"]
        and linked["classifiers"] == 0
        and len(linked["wire"]) == 1
        and linked["wire"][0]["intent"]
        and len(linked["wire"][0]["results"]) == len(expected_reads)
        and all(not result["error"] for result in linked["wire"][0]["results"])
        and any(result["healthcheck"] for result in linked["wire"][0]["results"])
        and HEALTHCHECK_PATH in linked["answer"]
    )
    return {
        "linked_healthcheck": led_by_pool,
        "ambiguous_reference": [
            (request["method"], request["path"])
            for request in ambiguous["requests"]
            if request["method"] != "HEAD"
        ]
        == [("GET", AMBIGUOUS)]
        and all(request["known"] for request in ambiguous["requests"])
        and ambiguous["tools"] == ["xcsh_api"]
        and ambiguous["classifiers"] == 0
        and len(ambiguous["wire"]) == 1
        and HEALTHCHECK_PATH not in ambiguous["answer"],
    }


def run_family(args: argparse.Namespace, answer: str, router: str) -> dict[str, bool]:
    """Run one family against the same read-only fixtures and prompt sequence."""
    replay = Case(
        "holmes-continuity",
        "tools",
        False,
        False,
        {
            MISMATCH: (
                200,
                {
                    "metadata": {"name": "other", "namespace": "other"},
                    "spec": {"description": BAD},
                },
            ),
            RESOLVED: (
                200,
                {
                    "metadata": {"name": "marigold", "namespace": "demo"},
                    "spec": {"port": 20443},
                },
            ),
            POOL: (
                200,
                {
                    "metadata": {"name": "iris", "namespace": "demo"},
                    "spec": {
                        "healthcheck": [{"name": "readiness", "namespace": "demo"}]
                    },
                },
            ),
            AMBIGUOUS: (
                200,
                {
                    "metadata": {"name": "ambiguous", "namespace": "demo"},
                    "spec": {
                        "healthcheck": [{"name": "readiness"}, {"name": "another"}]
                    },
                },
            ),
            HEALTHCHECK: (
                200,
                {
                    "metadata": {"name": "readiness", "namespace": "demo"},
                    "spec": {
                        "http_health_check": {"path": HEALTHCHECK_PATH},
                        "interval": 17,
                    },
                },
            ),
        },
        [],
    )
    with tempfile.TemporaryDirectory(prefix="xcsh-holmes-continuity-") as directory:
        home = Path(directory)
        env = isolated_home(home, args, True, router)
        workspace = home / "work"
        notes = workspace / "notes"
        notes.mkdir(parents=True)
        (notes / "status.txt").write_text(GOOD + "\n", encoding="utf-8")
        output = home / "payload-indicators.jsonl"
        extension = home / "provider-probe.ts"
        extension.write_text(
            f"const OUTPUT = {json.dumps(str(output))};\n{PROBE}", encoding="utf-8"
        )
        with fixture(replay) as (origin, requests):
            env.update(
                XCSH_API_URL=origin,
                XCSH_API_TOKEN="synthetic-read-only",  # noqa: S106 - Loopback placeholder.
                XCSH_NAMESPACE="demo",
            )
            rpc = Rpc(
                [
                    str(args.launcher),
                    "--mode",
                    "rpc",
                    f"--model={answer}",
                    "--thinking=high",
                    "--no-session",
                    "--no-memories",
                    "--no-skills",
                    "--no-rules",
                    "--no-lsp",
                    "--tools=read,xcsh_api",
                    "--extension",
                    str(extension),
                ],
                workspace,
                env,
            )
            try:
                model = rpc.call("get_state")["model"]
                if f"{model['provider']}/{model['id']}" != answer:
                    message = "RPC selected a different answer model"
                    raise RuntimeError(message)
                trace = Path(env["XCSH_ROUTING_BENCHMARK_TRACE"])
                outcomes = check(observe(rpc, output, trace, requests, QUESTIONS))
                if args.dependent_healthcheck:
                    linked, ambiguous = observe(
                        rpc, output, trace, requests, HEALTHCHECK_QUESTIONS
                    )
                    outcomes.update(check_healthcheck(linked, ambiguous))
                return outcomes
            finally:
                rpc.close()


def main() -> None:
    """Bind a signed build and print only the observed pass/fail checks."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dependent-healthcheck", action="store_true")
    for name in ("launcher", "audit-dir"):
        parser.add_argument(f"--{name}", type=Path, required=True)
    for name in (
        "build",
        "source",
        "openai",
        "openai-router",
        "anthropic",
        "anthropic-router",
    ):
        parser.add_argument(f"--{name}", required=True)
    args = parser.parse_args()
    if sys.platform != "darwin" or not all(os.environ.get(key) for key in PROVIDERS):
        parser.error("Run on the managed MacBook with audited LiteLLM credentials")
    selectors = (
        (args.openai, args.openai_router),
        (args.anthropic, args.anthropic_router),
    )
    if any(not role.startswith("litellm/") for pair in selectors for role in pair):
        parser.error(
            "Supply an audited LiteLLM selector for each answer and routing model"
        )
    os.umask(0o077)
    args.launcher = args.launcher.resolve(strict=True)
    args.audit_dir = args.audit_dir.resolve(strict=True)
    identity = json.loads(
        subprocess.check_output(  # noqa: S603 - Verify the exact supplied launcher.
            [str(args.launcher), "--prototype-identity"],
            text=True,
        )
    )
    if (
        identity["dirty"]
        or identity["base_commit"] != args.source
        or identity["build_id"] != args.build
    ):
        parser.error("Launcher identity differs from the verified build")
    with ThreadPoolExecutor(max_workers=2) as pool:
        jobs = {
            name: pool.submit(run_family, args, *roles)
            for name, roles in zip(("openai", "anthropic"), selectors, strict=True)
        }
        outcomes = {name: job.result() for name, job in jobs.items()}
    print(
        json.dumps(
            {"build": args.build, "source": args.source, "families": outcomes},
            sort_keys=True,
        )
    )
    if not all(all(group.values()) for group in outcomes.values()):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
