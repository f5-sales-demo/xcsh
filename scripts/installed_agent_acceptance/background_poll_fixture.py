"""Serve the loopback backend and deterministic model for background polling replay."""

from __future__ import annotations

import json
import pathlib
import re
import threading
import time
from dataclasses import dataclass, field
from http import HTTPStatus
from typing import TYPE_CHECKING

from .common import CONTEXT_A, CONTEXT_B, Json, fail, require, text_content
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

NAMED_LOAD_BALANCER = (
    f"/api/config/namespaces/{NAMESPACE}/http_loadbalancers/{BALANCER}"
)
WATCH_OUTCOME_MARKER = "Background watch outcomes from xcsh."
OVERLAP_CASES = {"I01", "J01"}
CERTIFICATE_CASES = {"I02", "J06"}
TERMINAL_PAIR_CASES = {"I04", "J02"}
CONCURRENT_CASES = CERTIFICATE_CASES | TERMINAL_PAIR_CASES | {"I03"}
HELD_READ_CASES = {"I05", "I06", "I07", "J03", "J04"}
INTEGRATION_WATCHES: dict[str, Json] = {
    "I01": {"source": "both", "access": ["empty", "match"], "security": ["match"]},
    "I02": {"source": "access", "budgetMs": 45_000},
    "I03": {"source": "access", "budgetMs": 45_000},
    "I04": {"source": "access", "budgetMs": 45_000},
    "I05": {"source": "access", "access": ["match"], "budgetMs": 30_000},
    "I06": {
        "source": "both",
        "access": ["match"],
        "security": ["match"],
        "budgetMs": 30_000,
    },
    "I07": {"source": "access", "access": ["match"], "budgetMs": 45_000},
    "I08": {"source": "access", "initialDelayMs": 12_000, "budgetMs": 20_000},
    "I09": {
        "source": "both",
        "access": ["empty", "partial"],
        "security": ["empty", "503"],
        "budgetMs": 2_700,
    },
    "I10": {"source": "access", "matchAtMs": 3_500, "budgetMs": 10_000},
    "I11": {"source": "access", "matchAtMs": 12_000, "budgetMs": 25_000},
    "I12": {"source": "access", "matchAtMs": 1_500},
    "J01": {
        "source": "both",
        "access": ["empty", "match"],
        "security": ["empty", "match"],
    },
    "J02": {"source": "access", "budgetMs": 45_000},
    "J03": {"source": "access", "access": ["match"], "budgetMs": 40_000},
    "J04": {"source": "access", "access": ["match"], "budgetMs": 30_000},
    "J05": {
        "source": "access",
        "access": ["partial"],
        "budgetMs": 45_000,
        "initialDelayMs": 20_000,
    },
    "J06": {"source": "access", "budgetMs": 45_000},
}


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


def load_integration_cases(*, include_holdouts: bool = False) -> dict[str, Json]:
    """Read the holdout partition only for explicitly enabled qualification."""
    partitions = (
        ("integration-development.json", "integration-holdout.json")
        if include_holdouts
        else ("integration-development.json",)
    )
    return {
        case["id"]: case
        for partition in partitions
        for case in json.loads(PROMPTS.with_name(partition).read_text())
        if case["id"] in INTEGRATION_WATCHES
    }


@dataclass
class PollReplay:
    """Keep per-replay clock and job handles together."""

    started: float = 0
    phase: int = 0
    job_id: str = ""
    confirmed_exit_terminal: str | None = None


@dataclass
class CompoundFixtureState:
    """Keep the compound replay's auxiliary observations and release gates together."""

    named_reads: list[Json] = field(default_factory=list)
    trace_reads: list[str] = field(default_factory=list)
    other_job: str | None = None
    task_started: threading.Event = field(default_factory=threading.Event)
    release_task: threading.Event = field(default_factory=threading.Event)
    late_request: threading.Event = field(default_factory=threading.Event)
    release_late_request: threading.Event = field(default_factory=threading.Event)


class PollFixture(Fixture):
    """Serve prerecorded telemetry and literal scripted model tool calls."""

    accepts_tenant_writes = True  # The XC query endpoints use read-only POST.

    def __init__(
        self, private: pathlib.Path, tls: pathlib.Path, scope: str, case: str
    ) -> None:
        """Create a fresh backend, provider, and receipt for one installed replay."""
        general_context = scope == "general" and case in INTEGRATION_WATCHES
        scenario = (
            "explicit"
            if scope == "tenant"
            else ("saved-general" if general_context else "no-context")
        )
        super().__init__(
            private, tls, scenario, shared_profiles=scope == "tenant" or general_context
        )
        self.case = case
        self.spec = INTEGRATION_WATCHES.get(case) or load_cases().get(case, {}).get(
            "fixture", {}
        )
        self.replay = PollReplay()
        self.reads: list[Json] = []
        self.read_lock = threading.Lock()
        self.health: list[Json] = []
        self.schemas: list[Json] = []
        self.actions: list[Json] = []
        self.answers: list[str] = []
        self.integration = CompoundFixtureState()

    def elapsed(self) -> int:
        """Measure elapsed time from the prompt's admission on the fixture clock."""
        return round((time.monotonic() - self.replay.started) * 1000)

    def release_status(self, source: str, elapsed: int) -> str:
        """Select the prerecorded response at the current read ordinal or time."""
        if self.case == "baseline":
            return "empty" if elapsed < BASELINE_RELEASE_MS else "match"
        if self.case in CONCURRENT_CASES:
            return (
                "match" if self.integration.release_late_request.is_set() else "empty"
            )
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
                    if self.case in {"D06", "H02", "J01"}
                    else {"requestId": REQUEST}
                ),
                "source": self.spec.get("source", "both"),
                "mode": (
                    "background"
                    if self.case in BACKGROUND_CASES or self.case in INTEGRATION_WATCHES
                    else "foreground"
                ),
                **({"match": "any"} if self.case == "H02" else {}),
                **(
                    {
                        "intervalMs": 1_000,
                        "timeoutMs": self.spec.get(
                            "budgetMs", 15_000 if self.case == "D12" else 5_000
                        ),
                    }
                    if self.case not in OVERLAP_CASES | {"D11"}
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
        path = event["path"].split("?", 1)[0]
        managed_tenant = None
        if self.case == "I07":
            if path == "/api/web/namespaces/system/managed_tenants_by_user":
                return HTTPStatus.OK, {
                    "access_config": [{"name": "alpha-id", "link": {"name": "alpha"}}]
                }
            if path.startswith("/managed_tenant/alpha/"):
                managed_tenant = "alpha-id"
                path = path.removeprefix("/managed_tenant/alpha")
        if event["method"] in ("GET", "HEAD"):
            return (
                self.read_named_load_balancer(
                    path, event["credentialMatches"], event["endpoint"]
                )
                if path == NAMED_LOAD_BALANCER
                else self.read_resource(path, managed_tenant)
            )
        route = ROUTES.get(path)
        if event["method"] != "POST" or route is None or not isinstance(payload, dict):
            return None
        if not event["credentialMatches"]:
            return HTTPStatus.UNAUTHORIZED, {}
        source, collection = route
        if self.case == "I11" and "vh_name" not in payload.get("query", ""):
            self.integration.trace_reads.append(source)
            self.integration.late_request.set()
            require(
                self.integration.release_late_request.wait(15),
                "The driver did not release the trace",
            )
            return HTTPStatus.OK, {collection: [], "total_hits": 0}
        if (
            self.case == "J01"
            and source == "access"
            and any(read["source"] == source for read in self.reads)
        ):
            time.sleep(0.15)
        if self.case in HELD_READ_CASES:
            self.integration.late_request.set()
            require(
                self.integration.release_late_request.wait(20),
                "The driver did not release the held telemetry response",
            )
        with self.read_lock:
            started = self.reads[0]["at"] if self.reads else time.monotonic()
            return self.telemetry_response(source, collection, payload, started)

    def read_named_load_balancer(
        self, path: str, credential_matches: bool, endpoint: str
    ) -> FixtureResponse:
        """Return only the selected synthetic certificate and load balancer."""
        row = {"path": path, "credentialMatches": credential_matches}
        if self.case == "J03":
            row["endpoint"] = endpoint
        self.integration.named_reads.append(row)
        if not credential_matches:
            return HTTPStatus.UNAUTHORIZED, {}
        if self.case == "J06":
            self.integration.task_started.set()
            require(
                self.integration.release_task.wait(20),
                "The ready certificate read was never released",
            )
        return HTTPStatus.OK, {
            "metadata": {
                "name": BALANCER,
                "namespace": NAMESPACE,
                "uid": "fixture-lb-uid",
            },
            "spec": {
                "domains": ["127.0.0.1" if self.case == "J06" else "fixture.invalid"],
                "https_auto_cert": {"port": 443},
                "cert_state": "CertificateValid"
                if self.case == "J06"
                else "AutoCertStarted",
            },
        }

    def read_resource(
        self, path: str, managed_tenant: str | None = None
    ) -> FixtureResponse | None:
        """Serve the fixture namespace catalog and optional local readiness."""
        if path == "/health" and self.case in HEALTH_CASES:
            elapsed = self.elapsed()
            ready = elapsed >= self.spec["readyAtMs"]
            self.health.append({"elapsedMs": elapsed, "ready": ready})
            return HTTPStatus.OK, b"ready" if ready else b"starting"
        if path == "/api/web/namespaces":
            return HTTPStatus.OK, {
                "items": [
                    {
                        "name": name,
                        **({"tenant": managed_tenant} if managed_tenant else {}),
                    }
                    for name in ("default", NAMESPACE, "poll-other")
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
        if self.case == "I03" and "submit_result" in tools:
            self.integration.task_started.set()
            require(
                self.integration.release_task.wait(25),
                "Background task was never released",
            )
            return message_events(
                body["model"],
                name="submit_result",
                arguments={
                    "result": {"data": {"summary": "FIXTURE_BACKGROUND_TASK_DONE"}}
                },
            )
        active_messages: list[Json] = []
        for message in reversed(messages):
            if message.get("role") == "assistant":
                break
            active_messages.insert(0, message)
        results = [
            text_content(block)
            for message in active_messages
            for block in (
                message["content"] if isinstance(message.get("content"), list) else []
            )
            if block.get("type") == "tool_result"
        ]
        watch_outcomes = [
            text
            for message in messages
            if (text := text_content(message)).startswith(WATCH_OUTCOME_MARKER)
        ]
        self.schemas.append(
            {
                "phase": self.replay.phase,
                "tools": sorted(tools),
                "apiWatch": "watch"
                in (tools.get("xcsh_api") or {}).get("properties", {}),
                "bashYield": "yield_time_ms"
                in (tools.get("bash") or {}).get("properties", {}),
                "results": results,
                "watchOutcomes": watch_outcomes,
                "systemChars": len(text_content({"content": body.get("system") or []})),
                "toolPayloadChars": len(
                    json.dumps(
                        body.get("tools") or [],
                        separators=(",", ":"),
                        ensure_ascii=False,
                    )
                ),
            }
        )

        if self.case == "I03" and any(
            "FIXTURE_BACKGROUND_TASK_DONE" in text_content(message)
            for message in messages
        ):
            self.answers.append("FIXTURE_TASK_FOLLOWUP")
            return message_events(body["model"], text="FIXTURE_TASK_FOLLOWUP")
        if (
            self.case == "J06"
            and self.integration.other_job
            and any(
                f"Background job {self.integration.other_job} has completed." in text
                for text in map(text_content, messages)
            )
            and self.replay.phase == 1
        ):
            self.answers.append("FIXTURE_CERTIFICATE_FOLLOWUP")
            return message_events(body["model"], text="FIXTURE_CERTIFICATE_FOLLOWUP")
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
        if self.case in WATCH_CASES or self.case in INTEGRATION_WATCHES:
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
        if self.case in OVERLAP_CASES | {"D11"} and self.replay.phase in {
            SECOND_TURN,
            THIRD_TURN,
        }:
            if self.replay.phase == SECOND_TURN:
                return (
                    ("clock_curr_time", {})
                    if self.case == "J01" and not results
                    else "WORKING"
                )
            return (
                "FIXTURE_THIRD_DONE"
                if results
                else ("clock_sleep", {"duration_ms": 12_000})
            )
        if self.case in INTEGRATION_WATCHES and self.replay.phase > 1:
            return self.integration_followup(results)
        if self.case != "baseline":
            return None
        if self.replay.phase != 1:
            return "FIXTURE_BASELINE_NO_WATCH"
        return (
            "FIXTURE_INITIAL_EMPTY"
            if results
            else (
                "xcsh_api",
                {
                    "method": "POST",
                    "path": next(iter(ROUTES)),
                    "payload": {
                        "namespace": NAMESPACE,
                        "query": '{req_id="req-exact"}',
                    },
                },
            )
        )

    def integration_followup(self, results: list[str]) -> Operation:
        """Handle explicit consumers within the second integration turn."""
        if (
            self.case == "I11"
            and self.replay.phase == THIRD_TURN
            and len(self.actions) == THIRD_TURN
        ):
            return "tls_audit", {
                "namespace": NAMESPACE,
                "loadBalancer": BALANCER,
                "verifyListener": False,
            }
        if self.replay.phase == SECOND_TURN:
            if self.case == "I11":
                return self.read_only_operation()
            if self.case == "J03":
                return self.change_context_operations()
            if self.case == "I10" and not results:
                return "poll", {"jobs": [self.replay.job_id]}
            if self.case in TERMINAL_PAIR_CASES and not any(
                "exited with status 7" in result for result in results
            ):
                return "write_stdin", {
                    "session_id": self.integration.other_job,
                    "chars": "" if results else "hello\n",
                    "yield_time_ms": 10 if self.case == "J02" and not results else 750,
                }
        return "FIXTURE_NEXT_DONE"

    def concurrent_operation(self, results: list[str]) -> Operation:
        """Start and identify the other job while leaving telemetry active."""
        if self.case in CERTIFICATE_CASES and len(self.actions) == 1:
            return "domain_challenge_pending", {
                "action": "start",
                "namespace": NAMESPACE,
                "name": BALANCER,
                "maxMinutes": 1,
            }
        if self.case == "I03":
            if len(self.actions) == 1:
                return "task", {
                    "agent": "explore",
                    "tasks": [
                        {
                            "id": "FixtureTask",
                            "description": "Run the independent fixture task",
                            "assignment": "Return the supplied summary marker using submit_result.",
                        }
                    ],
                }
            require(
                "Started 1 background task job" in results[-1],
                "The fixture task did not start",
            )
            return "FIXTURE_WATCH_STARTED"
        if self.case in TERMINAL_PAIR_CASES and len(self.actions) == 1:
            wait = "sleep 0.4; " if self.case == "J02" else ""
            return "bash", {
                "command": f"IFS= read -r line; {wait}printf 'terminal-receipt:%s\\n' \"$line\"; exit 7",
                "yield_time_ms": 300,
            }
        pattern = (
            r"Certificate job (\w+) started"
            if self.case in CERTIFICATE_CASES
            else r"Terminal (terminal-[\w-]+) running"
        )
        started = re.search(pattern, results[-1])
        if not started:
            return fail("Expected the second background job to be admitted")
        self.integration.other_job = started[1]
        return "FIXTURE_WATCH_STARTED"

    def read_only_operation(self) -> Operation:
        """Compose one named read, request trace and saved TLS audit."""
        phase = len(self.actions)
        if phase == 1:
            return "xcsh_api", {"method": "GET", "path": NAMED_LOAD_BALANCER}
        if phase == SECOND_TURN:
            return "xcsh_api", {
                "method": "POST",
                "trace": {
                    "namespace": NAMESPACE,
                    "requestId": REQUEST,
                    "startTime": "2026-12-23T20:00:00Z",
                    "endTime": "2026-12-23T20:01:00Z",
                },
            }
        return "FIXTURE_NEXT_DONE"

    def change_context_operations(self) -> Operation:
        """Use two admitted context selections before each exact resource read."""
        operations: list[Operation] = [
            ("xcsh_context", {"action": "activate", "selector": CONTEXT_B}),
            ("xcsh_api", {"method": "GET", "path": NAMED_LOAD_BALANCER}),
            ("xcsh_context", {"action": "activate", "selector": CONTEXT_A}),
            ("xcsh_api", {"method": "GET", "path": NAMED_LOAD_BALANCER}),
            "FIXTURE_NEXT_DONE",
        ]
        return operations[min(len(self.actions) - 1, len(operations) - 1)]

    def another_watch(self, job_id: str) -> Operation:
        """Keep the delayed and partial watch distinct for stop and coverage assertions."""
        if self.replay.job_id:
            self.integration.other_job = job_id
            return "FIXTURE_WATCH_STARTED"
        self.replay.job_id = job_id
        arguments = self.watch_arguments()
        watch = arguments["watch"]
        watch.update(
            initialDelayMs=0, timeoutMs=8_000, filter={"requestId": "req-partial"}
        )
        return "xcsh_api", arguments

    def watch_operation(self, results: list[str]) -> Operation:
        """Start the declared watch or look up its old ID after a session change."""
        if self.case == "H04" and self.replay.phase == SECOND_TURN:
            return (
                "FIXTURE_OLD_JOB_LOOKUP"
                if results
                else ("poll", {"jobs": [self.replay.job_id]})
            )
        if self.case in OVERLAP_CASES and not self.actions:
            return "xcsh_api", {"method": "GET", "path": NAMED_LOAD_BALANCER}
        if not results or (self.case in OVERLAP_CASES and len(self.actions) == 1):
            return "xcsh_api", self.watch_arguments()
        started = re.search(r"Started telemetry watch (telemetry-[\w-]+)", results[-1])
        if started and self.case == "J05":
            return self.another_watch(started[1])
        if started:
            self.replay.job_id = started[1]
        if self.case in CONCURRENT_CASES:
            return self.concurrent_operation(results)
        return "FIXTURE_WATCH_STARTED" if started else "FIXTURE_WATCH_DONE"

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
