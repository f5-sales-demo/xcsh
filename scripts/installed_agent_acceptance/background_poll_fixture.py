"""Serve the loopback backend and deterministic model for background polling replay."""

from __future__ import annotations

import json
import pathlib
import re
import threading
import time
from dataclasses import dataclass
from http import HTTPStatus
from typing import TYPE_CHECKING

from .common import Json, fail, require, text_content
from .fixtures import Fixture
from .provider import message_events

if TYPE_CHECKING:
    from .fixtures import FixtureResponse

NAMESPACE = "poll-fixture"
BALANCER = "poll-lb"
REQUEST = "req-exact"
SECOND_TURN = 2
THIRD_TURN = 3
SseEvents = list[tuple[str, Json]]
Operation = tuple[str, Json] | str
HOST = "ves-io-http-loadbalancer-" + BALANCER
ROUTES = {
    f"/api/data/namespaces/{NAMESPACE}/access_logs": ("access", "logs"),
    f"/api/data/namespaces/{NAMESPACE}/app_security/events": ("security", "events"),
}
PROMPTS = pathlib.Path(__file__).resolve().parents[2] / (
    "packages/coding-agent/test/fixtures/background-poll/prompts.json"
)


WATCH_CASES = {
    "D05",
    "D06",
    "D07",
    "D08",
    "D09",
    "D10",
    "D11",
    "D12",
    "D17",
    "H02",
    "H03",
    "H04",
}
BACKGROUND_CASES = {"D11", "D12", "D17", "H02", "H04"}
TERMINAL_CASES = {"D03", "D13", "D14", "D18", "H05"}
WAIT_CASES = {"D01", "D02", "D15", "D16", "H06"}
HEALTH_CASES = {"D04", "H01"}
BASELINE_RELEASE_MS = 10_000
CASE_SCRIPTS = {
    "D03": ("build.sh", "sleep 1.9\nprintf 'build failed\\n'\nexit 7"),
    "D13": (
        "repl.sh",
        "printf 'input> '\nIFS= read -r value\nprintf 'echo:%s\\n' \"$value\"",
    ),
    "D14": (
        "staged.sh",
        "printf 'first\\n'\nsleep 0.6\nprintf 'second\\n'\nsleep 0.6\nprintf 'third\\n'",
    ),
    "D18": ("repl.sh", "printf 'input> '\nIFS= read -r value"),
    "H05": (
        "two-inputs.sh",
        "printf 'first> '\nIFS= read -r one\nprintf 'second> '\nIFS= read -r two\nprintf 'answers:%s,%s\\n' \"$one\" \"$two\"\nexit 12",
    ),
}


def load_cases() -> dict[str, Json]:
    """Index the frozen prompts and their scenario inputs."""
    library = json.loads(PROMPTS.read_text())
    return {
        case["id"]: case
        for partition in ("development", "holdout")
        for case in library[partition]
    }


@dataclass
class PollReplay:
    """Keep per-replay clock and job handles together."""

    started: float = 0
    phase: int = 0
    job_id: str = ""
    confirmed_exit_terminal: str | None = None


class PollFixture(Fixture):
    """Serve prerecorded telemetry and literal scripted model tool calls."""

    accepts_tenant_writes = True  # The XC query endpoints use read-only POST.

    def __init__(
        self, private: pathlib.Path, tls: pathlib.Path, scope: str, case: str
    ) -> None:
        """Create a fresh backend, provider, and receipt for one installed replay."""
        super().__init__(
            private,
            tls,
            "explicit" if scope == "tenant" else "no-context",
            shared_profiles=scope == "tenant",
        )
        self.case = case
        self.spec = load_cases().get(case, {}).get("fixture", {})
        self.replay = PollReplay()
        self.reads: list[Json] = []
        self.read_lock = threading.Lock()
        self.health: list[Json] = []
        self.schemas: list[Json] = []
        self.actions: list[Json] = []
        self.answers: list[str] = []

    def elapsed(self) -> int:
        """Measure elapsed time from the prompt's admission on the fixture clock."""
        return round((time.monotonic() - self.replay.started) * 1000)

    def release_status(self, source: str, elapsed: int) -> str:
        """Select the prerecorded response at the current read ordinal or time."""
        if self.case == "baseline":
            return "empty" if elapsed < BASELINE_RELEASE_MS else "match"
        source_responses = self.spec.get(source)
        if isinstance(source_responses, list):
            ordinal = sum(read["source"] == source for read in self.reads)
            return source_responses[min(ordinal, len(source_responses) - 1)]
        threshold = self.spec.get(f"{source}AtMs", self.spec.get("matchAtMs"))
        return "match" if threshold is not None and elapsed >= threshold else "empty"

    def watch_arguments(self) -> Json:
        """Build the exact allowed watch operation from the frozen fixture inputs."""
        return {
            "method": "POST",
            "watch": {
                "namespace": NAMESPACE,
                "loadBalancer": BALANCER,
                "filter": (
                    {"path": "/poll/exact"}
                    if self.case in {"D06", "H02"}
                    else {"requestId": REQUEST}
                ),
                "source": self.spec.get("source", "both"),
                "mode": "background" if self.case in BACKGROUND_CASES else "foreground",
                **({"match": "any"} if self.case == "H02" else {}),
                **(
                    {
                        "intervalMs": 1_000,
                        "timeoutMs": self.spec.get(
                            "budgetMs", 15_000 if self.case == "D12" else 5_000
                        ),
                    }
                    if self.case != "D11"
                    else {}
                ),
                **(
                    {"initialDelayMs": self.spec["initialDelayMs"]}
                    if "initialDelayMs" in self.spec
                    else {}
                ),
            },
        }

    def tenant_exchange(
        self, event: Json, payload: object = None
    ) -> FixtureResponse | None:
        """Dispatch only namespace discovery and the two exact telemetry endpoints."""
        path = event["path"]
        if event["method"] in ("GET", "HEAD"):
            return self.read_resource(path)
        route = ROUTES.get(path)
        if event["method"] != "POST" or route is None or not isinstance(payload, dict):
            return None
        if not event["credentialMatches"]:
            return HTTPStatus.UNAUTHORIZED, {}
        source, collection = route
        with self.read_lock:
            started = self.reads[0]["at"] if self.reads else time.monotonic()
            return self.telemetry_response(source, collection, payload, started)

    def read_resource(self, path: str) -> FixtureResponse | None:
        """Serve the fixture namespace catalog and optional local readiness."""
        if path == "/health" and self.case in HEALTH_CASES:
            elapsed = self.elapsed()
            ready = elapsed >= self.spec["readyAtMs"]
            self.health.append({"elapsedMs": elapsed, "ready": ready})
            return HTTPStatus.OK, b"ready" if ready else b"starting"
        if path == "/api/web/namespaces":
            return HTTPStatus.OK, {
                "items": [
                    {"name": name} for name in ("default", NAMESPACE, "poll-other")
                ]
            }
        if path in (
            f"/api/web/namespaces/{NAMESPACE}",
            "/api/web/namespaces/poll-other",
        ):
            return HTTPStatus.OK, {
                "metadata": {"name": path.rsplit("/", 1)[1], "namespace": "system"},
                "spec": {},
            }
        return None

    def telemetry_response(
        self, source: str, collection: str, payload: Json, started: float
    ) -> FixtureResponse:
        """Release synthetic records relative to the first actual read."""
        now = time.monotonic()
        elapsed = round((now - started) * 1000)
        outcome = self.release_status(source, elapsed)
        record = {
            "namespace": NAMESPACE,
            "vh_name": HOST,
            "req_id": REQUEST,
            "req_path": "/poll/exact",
        }
        records = [record] if outcome == "match" else []
        if self.spec.get("includeDecoys") or outcome == "partial":
            records.extend(
                [
                    dict(
                        record, req_id=REQUEST + "-extra", req_path="/poll/exact/extra"
                    ),
                    dict(record, vh_name=HOST + "-other"),
                    dict(record, namespace="poll-other"),
                ]
            )
        self.reads.append(
            {
                "source": source,
                "at": now,
                "elapsedMs": elapsed,
                "query": payload.get("query"),
                "records": len(records),
                "outcome": outcome,
            }
        )
        if outcome == "503":
            return HTTPStatus.SERVICE_UNAVAILABLE, {
                "error": "fixture transient failure"
            }
        return HTTPStatus.OK, {
            collection: records,
            "total_hits": len(records) + (outcome == "partial"),
        }

    def provider_response(self, body: Json) -> SseEvents:
        """Emit a deterministic tool call or completion from the admitted tool schema."""
        tools = {
            tool["name"]: tool.get("input_schema") for tool in body.get("tools", [])
        }
        messages = body.get("messages", [])
        results = (
            [
                text_content(block)
                for block in messages[-1].get("content", [])
                if block.get("type") == "tool_result"
            ]
            if messages and isinstance(messages[-1].get("content"), list)
            else []
        )
        self.schemas.append(
            {
                "phase": self.replay.phase,
                "tools": sorted(tools),
                "apiWatch": "watch"
                in (tools.get("xcsh_api") or {}).get("properties", {}),
                "bashYield": "yield_time_ms"
                in (tools.get("bash") or {}).get("properties", {}),
                "results": results,
            }
        )

        operation = self.next_operation(
            results, text_content(messages[-1]) if messages else ""
        )
        if isinstance(operation, str):
            self.answers.append(operation)
            return message_events(body["model"], text=operation)
        name, arguments = operation
        require(name in tools, f"Fixture expected {name} in provider schema")
        self.actions.append(
            {"tool": name, "args": arguments, "elapsedMs": self.elapsed()}
        )
        return message_events(body["model"], name=name, arguments=arguments)

    def next_operation(self, results: list[str], user_text: str) -> Operation:
        """Select the next model action for the current case."""
        phase = self.phase_operation(results)
        if phase is not None:
            return phase
        if self.case in WATCH_CASES:
            return self.watch_operation(results)
        if self.case in TERMINAL_CASES:
            return self.terminal_operation(results) or "FIXTURE_TERMINAL_DONE"
        if self.case in WAIT_CASES:
            return self.wait_operation(results, user_text)
        if self.case in HEALTH_CASES:
            return self.health_operation(results)
        return fail(f"Unsupported fixture case {self.case}")

    def phase_operation(self, results: list[str]) -> Operation | None:
        """Handle the scripted baseline and the two overlapping follow-up turns."""
        if self.case == "D11":
            if self.replay.phase == SECOND_TURN:
                return "WORKING"
            if self.replay.phase == THIRD_TURN:
                return (
                    "FIXTURE_THIRD_DONE"
                    if results
                    else ("clock_sleep", {"duration_ms": 12_000})
                )
        if self.case != "baseline":
            return None
        if self.replay.phase != 1:
            return "FIXTURE_BASELINE_NO_WATCH"
        if results:
            return "FIXTURE_INITIAL_EMPTY"
        return "xcsh_api", {
            "method": "POST",
            "path": next(iter(ROUTES)),
            "payload": {"namespace": NAMESPACE, "query": '{req_id="req-exact"}'},
        }

    def watch_operation(self, results: list[str]) -> Operation:
        """Start the declared watch or look up its old ID after a session change."""
        if self.case == "H04" and self.replay.phase == SECOND_TURN:
            return (
                "FIXTURE_OLD_JOB_LOOKUP"
                if results
                else ("poll", {"jobs": [self.replay.job_id]})
            )
        if not results:
            return "xcsh_api", self.watch_arguments()
        started = re.search(r"Started telemetry watch (telemetry-[\w-]+)", results[-1])
        if started:
            self.replay.job_id = started[1]
            return "FIXTURE_WATCH_STARTED"
        return "FIXTURE_WATCH_DONE"

    def wait_operation(self, results: list[str], user_text: str) -> Operation:
        """Keep explicit steering and queued follow-up handling visible to the harness."""
        if self.case == "D15" and "STEERED" in user_text:
            return "STEERED"
        if self.case == "D16" and "Reply SECOND" in user_text:
            return "SECOND"
        if results:
            if self.case == "D02" and self.actions[-1]["tool"] == "clock_sleep":
                return "read", {"path": "ready.txt"}
            return {"D01": "WAIT_DONE", "D16": "FIRST"}.get(
                self.case, "FIXTURE_WAIT_DONE"
            )
        duration_ms = {"D01": 2000, "D02": 1000, "D15": 5000, "D16": 2000, "H06": 10000}
        return "clock_sleep", {"duration_ms": duration_ms[self.case]}

    def health_operation(self, results: list[str]) -> Operation:
        """Alternate fresh local readiness observations with waits."""
        if results and "ready" in results[-1]:
            return "FIXTURE_HEALTH_READY"
        latest = self.actions[-1]["tool"] if self.actions else None
        if latest == "bash" or (self.case == "H01" and not latest):
            return "clock_sleep", {"duration_ms": 4500 if self.case == "H01" else 1000}
        return "bash", {
            "command": f"curl --cacert fixture-ca.pem -fsS {self.urls['context-a']}/health"
        }

    def terminal_operation(self, results: list[str]) -> tuple[str, Json] | None:
        """Resume one terminal to completion or yield both for the slash-command case."""
        starts = sum(action["tool"] == "bash" for action in self.actions)
        if not results or (self.case == "D18" and starts < SECOND_TURN):
            return "bash", {
                "command": f"./{CASE_SCRIPTS[self.case][0]}",
                "yield_time_ms": 500,
            }
        if self.case == "D18" or re.search(r"exited with status \d+", results[-1]):
            return None
        output = results[-1]
        terminal = re.search(r"Terminal (terminal-[\w-]+) running", output)
        if terminal is None:
            return fail("Fixture expected a yielded terminal ID")
        chars = ""
        if self.case == "D13" and "input>" in output:
            chars = "hello\n"
        elif self.case == "H05":
            if "first>" in output:
                chars = "one\n"
            elif "second>" in output:
                chars = "two\n"
        return "write_stdin", {
            "session_id": terminal[1],
            "chars": chars,
            "yield_time_ms": 500,
        }
