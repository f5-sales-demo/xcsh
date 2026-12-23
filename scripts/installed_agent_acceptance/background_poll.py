"""Replay sanitized background polling through an owned Herdr pane."""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from http import HTTPStatus
from typing import TYPE_CHECKING, TypeVar

from .common import AcceptanceError, Json, fail, require, text_content, write_json
from .fixtures import Fixture
from .profiles import make_profile, messages_in, persisted_entries
from .provider import message_events

if TYPE_CHECKING:
    from collections.abc import Callable

    from .fixtures import FixtureResponse

NAMESPACE = "poll-fixture"
BALANCER = "poll-lb"
REQUEST = "req-exact"
SECOND_TURN = 2
THIRD_TURN = 3
D11_OVERLAP_DELAY_SECONDS = 23
CADENCE_BOUNDS_MS = (29_800, 31_500)
SseEvents = list[tuple[str, Json]]
Operation = tuple[str, Json] | str
T = TypeVar("T")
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
LIVE_CASES = {"D01", "D07", "D13", "H02", "H05"}
TERMINAL_CASES = {"D03", "D13", "D14", "D18", "H05"}
WAIT_CASES = {"D01", "D02", "D15", "D16", "H06"}
HEALTH_CASES = {"D04", "H01"}
TOOLS_READY = 15.0
BASELINE_RELEASE_MS = 10_000
ESCAPE_LIMIT_MS = 3_500
WAIT_CASE_MS = 2_000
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
        self.started = 0.0
        self.phase = 0
        self.reads: list[Json] = []
        self.read_lock = threading.Lock()
        self.health: list[Json] = []
        self.schemas: list[Json] = []
        self.actions: list[Json] = []
        self.job_id = ""
        self.confirmed_exit_terminal: str | None = None
        self.answers: list[str] = []

    def elapsed(self) -> int:
        """Measure elapsed time from the prompt's admission on the fixture clock."""
        return round((time.monotonic() - self.started) * 1000)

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
                "phase": self.phase,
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
            if self.phase == SECOND_TURN:
                return "WORKING"
            if self.phase == THIRD_TURN:
                return (
                    "FIXTURE_THIRD_DONE"
                    if results
                    else ("clock_sleep", {"duration_ms": 12_000})
                )
        if self.case != "baseline":
            return None
        if self.phase != 1:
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
        if self.case == "H04" and self.phase == SECOND_TURN:
            return (
                "FIXTURE_OLD_JOB_LOOKUP"
                if results
                else ("poll", {"jobs": [self.job_id]})
            )
        if not results:
            return "xcsh_api", self.watch_arguments()
        started = re.search(r"Started telemetry watch (telemetry-[\w-]+)", results[-1])
        if started:
            self.job_id = started[1]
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


def herdr(*args: str) -> str:
    """Run a pane operation against the inherited Herdr server."""
    binary = shutil.which("herdr")
    if not binary:
        fail("Herdr is required for this replay")
    return subprocess.run(  # noqa: S603 - resolved executable and fixture-owned pane
        [binary, "pane", *args], check=True, capture_output=True, text=True
    ).stdout


def wait_for(pane: str, marker: str, timeout_ms: int = 15_000) -> None:
    """Wait for the response marker within the owned pane."""
    herdr("wait-output", pane, "--match", marker, "--timeout", str(timeout_ms))


def until(  # noqa: UP047 - the acceptance runner supports Python 3.11
    condition: Callable[[], T], description: str, seconds: float = TOOLS_READY
) -> T:
    """Wait for fresh fixture or journal evidence before issuing the next input."""
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = condition()
        if result:
            return result
        time.sleep(0.02)
    return fail(f"Timed out waiting for {description}")


def submit_prompt(pane: str, profile: pathlib.Path, prompt: str) -> None:
    """Submit a prompt and confirm admission before evaluating the fixture."""
    users = sum(message.get("role") == "user" for message in messages_in(profile))

    def accepted() -> bool:
        return (
            sum(message.get("role") == "user" for message in messages_in(profile))
            > users
        )

    herdr("send-text", pane, prompt)
    herdr("send-keys", pane, "enter")
    try:
        until(accepted, "prompt admission", seconds=2.0)
    except AcceptanceError:
        visible = herdr("read", pane, "--source", "visible")
        if not accepted() and prompt[:24] in visible:
            herdr("send-keys", pane, "enter")
        until(accepted, "the submitted prompt")


def exit_fixture(pane: str, marker: str) -> None:
    """Interrupt a failed disposable session if needed and await process exit."""
    herdr("send-keys", pane, "esc", "ctrl+u")
    herdr("send-text", pane, "/exit")
    herdr("send-keys", pane, "enter")
    try:
        wait_for(pane, "Review exit session", 600)
    except subprocess.CalledProcessError:
        pass
    else:
        herdr("send-keys", pane, "down", "enter")
    try:
        wait_for(pane, marker, 5_000)
    except subprocess.CalledProcessError:
        herdr("send-keys", pane, "ctrl+c")
        herdr("send-text", pane, "/exit")
        herdr("send-keys", pane, "enter")
        wait_for(pane, marker, 5_000)


def tool_results(fixture: PollFixture) -> list[str]:
    """Read what the model actually received from the tool calls."""
    return [part for item in fixture.schemas for part in item["results"]]


def watch_completion(profile: pathlib.Path, job_id: str) -> list[Json]:
    """Find the completed or cancelled outcome in the owning journal."""
    try:
        return [
            entry
            for entry in persisted_entries(profile)
            if entry.get("customType") == "async-result-" + job_id
        ]
    except json.JSONDecodeError:
        return []


def finish_background(pane: str, profile: pathlib.Path, fixture: PollFixture) -> None:
    """Drive the user interaction and verify a single independent completion."""
    job_id = until(lambda: fixture.job_id, "telemetry job ID")
    case = fixture.case
    if case == "D11":
        fixture.phase = SECOND_TURN
        submit_prompt(pane, profile, "Reply with WORKING.")
        until(lambda: "WORKING" in fixture.answers, "the second turn")
        require(
            len(fixture.reads) == 1,
            "The second turn must finish while the watch is running",
        )
        delay = fixture.reads[0]["at"] + D11_OVERLAP_DELAY_SECONDS - time.monotonic()
        if delay > 0:
            time.sleep(delay)
        fixture.phase = THIRD_TURN
        submit_prompt(pane, profile, "Wait twelve seconds and then reply.")
        until(
            lambda: any(action["tool"] == "clock_sleep" for action in fixture.actions),
            "the overlapping third turn",
        )
    elif case == "D12":
        herdr("run", pane, f"/stop {job_id}")
    elif case == "D17":
        until(lambda: fixture.reads, "the first scoped read")
        herdr("run", pane, "/namespace poll-other")
        wait_for(pane, "127:poll-other")
    elif case == "H04":
        until(lambda: fixture.reads, "the first scoped read")
        herdr("run", pane, "/new")
        wait_for(pane, "Confirm change")
        herdr("send-keys", pane, "down", "enter")
        until(
            lambda: watch_completion(profile, job_id),
            "the owner journal after switching",
        )
        fixture.phase = SECOND_TURN
        submit_prompt(pane, profile, f"Look up the old job {job_id}.")
        until(
            lambda: "FIXTURE_OLD_JOB_LOOKUP" in fixture.answers,
            "lookup in the replacement session",
        )
        require(
            any("No matching jobs found" in part for part in tool_results(fixture)),
            "Old job remained accessible",
        )
    records = until(
        lambda: watch_completion(profile, job_id),
        "the background completion",
        seconds=38,
    )
    require(len(records) == 1, "Expected exactly one persisted completion")
    outcome = records[0]["details"]["watch"]
    expected = {
        "D11": {"matched"},
        "D12": {"cancelled"},
        "D17": {"cancelled", "scope_changed"},
        "H02": {"matched"},
        "H04": {"cancelled", "scope_changed"},
    }[case]
    require(outcome["status"] in expected, "Unexpected background outcome")
    if case == "D11":
        wait_for(pane, "match observed")
        require(
            "FIXTURE_THIRD_DONE" not in fixture.answers,
            "Completion did not render during the active turn",
        )
        until(
            lambda: "FIXTURE_THIRD_DONE" in fixture.answers,
            "the end of the overlapping turn",
        )
        require(
            len(fixture.reads) == SECOND_TURN,
            "Expected the initial read and the 30-second read",
        )
        cadence = fixture.reads[1]["elapsedMs"] - fixture.reads[0]["elapsedMs"]
        require(
            CADENCE_BOUNDS_MS[0] <= cadence <= CADENCE_BOUNDS_MS[1],
            f"Unexpected real cadence {cadence} ms",
        )
    if case == "D12":
        require(not fixture.reads, "The delayed watch dispatched after cancellation")
    if case == "H02":
        require(
            outcome.get("firstObserved") == "access",
            "The watch did not stop on the first source",
        )


def exercise_case(
    pane: str,
    profile: pathlib.Path,
    cwd: pathlib.Path,
    prompt: str,
    fixture: PollFixture,
) -> None:
    """Exercise one frozen prompt and confirm its semantic evidence."""
    case = fixture.case
    file_timer = None
    if case == "D02":
        file_timer = threading.Timer(
            0.65, (cwd / "ready.txt").write_text, args=("ready\n",)
        )
        file_timer.start()
    try:
        submit_prompt(pane, profile, with_target(prompt, case))
        if case in {"D15", "D16", "H06"}:
            until(lambda: fixture.actions, "clock_sleep dispatch")
            time.sleep(0.4)
            if case == "D15":
                submit_prompt(pane, profile, fixture.spec["steering"])
                until(
                    lambda: "STEERED" in fixture.answers,
                    "the steered response",
                    seconds=3.0,
                )
            elif case == "D16":
                herdr("send-text", pane, fixture.spec["queuedMessage"])
                herdr("send-keys", pane, "ctrl+enter")
                until(lambda: "SECOND" in fixture.answers, "the queued response")
                require(
                    fixture.answers == ["FIRST", "SECOND"],
                    "The queued prompt did not wait its turn",
                )
                require(
                    any("Wait complete" in part for part in tool_results(fixture)),
                    "The queued prompt shortened the wait",
                )
            else:
                herdr("send-keys", pane, "esc")
                wait_for(pane, "idle", 2_000)
                require(
                    fixture.elapsed() < ESCAPE_LIMIT_MS,
                    "Escape did not end the wait promptly",
                )
                require(
                    len(fixture.actions) == 1,
                    "The first wait was followed by another tool",
                )
            return
        if case in BACKGROUND_CASES:
            wait_for(pane, "FIXTURE_WATCH_STARTED")
            finish_background(pane, profile, fixture)
            return
        if case in WATCH_CASES:
            wait_for(pane, "FIXTURE_WATCH_DONE")
            verify_foreground_watch(fixture)
            return
        if case in TERMINAL_CASES:
            wait_for(pane, "FIXTURE_TERMINAL_DONE")
            verify_terminal(pane, profile, fixture)
            return
        if case in HEALTH_CASES:
            wait_for(pane, "FIXTURE_HEALTH_READY")
            require(fixture.health[-1]["ready"], "No ready health observation")
            minimum = 3 if case == "D04" else 1
            require(len(fixture.health) >= minimum, "Missing health observations")
            return
        until(lambda: fixture.answers, "the post-wait answer")
        if case == "D01":
            require(
                fixture.elapsed() - fixture.actions[0]["elapsedMs"] >= WAIT_CASE_MS,
                "The wait returned too early",
            )
        if case == "D02":
            require(
                [action["tool"] for action in fixture.actions]
                == ["clock_sleep", "read"],
                "File read did not follow the wait",
            )
            require(
                any("ready" in part for part in tool_results(fixture)),
                "The delayed file was unavailable",
            )
    finally:
        if file_timer is not None:
            file_timer.cancel()
            file_timer.join()


def verify_foreground_watch(fixture: PollFixture) -> None:
    """Check positive, negative, and partial coverage in the tool result."""
    results = "\n".join(tool_results(fixture))
    fragments = {
        "D05": ("requested match observed", "Access logs", "partial"),
        "D06": ("requested match observed", "Security events"),
        "D07": ("requested match observed", "First observed in security events"),
        "D08": ("requested match observed", "1 failed"),
        "D09": ("time budget reached", "no exact match in successful reads", "empty"),
        "D10": (
            "time budget reached",
            "Access logs",
            "exact match observed",
            "no conclusive read",
        ),
        "H03": ("requested match observed", "1 partial", "1 failed"),
    }[fixture.case]
    require(
        all(fragment in results for fragment in fragments),
        "Unexpected foreground watch coverage",
    )
    if fixture.case in {"D05", "D06"}:
        source = "access" if fixture.case == "D05" else "security"
        require(
            {read["source"] for read in fixture.reads} == {source},
            "The watch read an unrequested source",
        )
    require(
        all(f'vh_name="{HOST}"' in read["query"] for read in fixture.reads),
        "A watch omitted its exact load balancer",
    )


def verify_terminal(pane: str, profile: pathlib.Path, fixture: PollFixture) -> None:
    """Confirm the PTY identity, ordered input and output, and final status."""
    results = "\n".join(tool_results(fixture))
    ids = list(
        dict.fromkeys(re.findall(r"Terminal (terminal-[\w-]+) running", results))
    )
    if fixture.case == "D18":
        require(
            len(ids) == SECOND_TURN, "Expected two independently retained terminals"
        )
        herdr("run", pane, "/ps")
        wait_for(pane, "Terminal sessions")
        for terminal_id in ids:
            wait_for(pane, terminal_id)
        herdr("send-keys", pane, "esc")
        herdr("run", pane, f"/stop {ids[0]}")
        until(
            lambda: watch_completion(profile, ids[0]), "the selected terminal outcome"
        )
        require(
            not watch_completion(profile, ids[1]),
            "Stopping one terminal stopped the other",
        )
        fixture.confirmed_exit_terminal = ids[1]
        return
    expected = {
        "D03": ("build failed", "exited with status 7"),
        "D13": ("echo:hello", "exited with status 0"),
        "D14": ("first", "second", "third", "exited with status 0"),
        "H05": ("answers:one,two", "exited with status 12"),
    }[fixture.case]
    require(len(ids) == 1, "Expected exactly one resumed PTY identity")
    require(
        all(fragment in results for fragment in expected),
        "Missing PTY output or exit status",
    )
    if fixture.case == "D14":
        for line in expected[:3]:
            require(
                len(re.findall(rf"(?m)^{line}$", results)) == 1, "Output was duplicated"
            )


def exercise_live(
    pane: str, profile: pathlib.Path, prompt: str, fixture: PollFixture
) -> Json:
    """Qualify the configured model family from observed actions and results."""
    submit_prompt(pane, profile, with_target(prompt, fixture.case))

    def assistant_finished() -> list[Json]:
        messages = messages_in(profile)
        if any(
            message.get("role") == "assistant" and message.get("stopReason") == "stop"
            for message in messages
        ):
            return messages
        return []

    messages = until(assistant_finished, "a complete live-model turn", seconds=105)
    calls = [
        block
        for message in messages
        if message.get("role") == "assistant"
        for block in message.get("content", [])
        if block.get("type") == "toolCall"
    ]
    results = [message for message in messages if message.get("role") == "toolResult"]
    case = fixture.case
    if case == "D01":
        require(
            any(
                result.get("toolName") == "clock_sleep"
                and result.get("details", {}).get("elapsed_ms", 0) >= WAIT_CASE_MS
                for result in results
            ),
            "The live model did not complete the requested wait",
        )
        require(
            any(
                text_content(message).strip() == "WAIT_DONE"
                for message in messages
                if message.get("role") == "assistant"
            ),
            "The live model did not return the requested reply",
        )
    elif case == "D07":
        watches = [result.get("details", {}).get("watch") or {} for result in results]
        require(
            any(
                watch.get("status") == "matched"
                and watch.get("firstObserved") in {"access", "security"}
                and all(
                    watch.get("sources", {}).get(source, {}).get("firstObservedAt")
                    for source in ("access", "security")
                )
                for watch in watches
            ),
            "The live model did not complete the two-source watch",
        )
    elif case == "H02":
        jobs = [
            result.get("details", {}).get("watchJobId")
            for result in results
            if result.get("details")
        ]
        job_id = next((job for job in jobs if job), None)
        if not job_id:
            return fail("The live model did not start a background watch")
        outcome = until(
            lambda: watch_completion(profile, job_id),
            "the live background watch outcome",
            seconds=40,
        )
        require(
            len(outcome) == 1
            and outcome[0]["details"]["watch"].get("status") == "matched"
            and outcome[0]["details"]["watch"].get("firstObserved")
            in {"access", "security"},
            "The live watch did not deliver the first match",
        )
    else:
        terminal_results = [
            result["details"]
            for result in results
            if result.get("toolName") == "write_stdin" and result.get("details")
        ]
        required_exit = 0 if case == "D13" else 12
        required_text = "echo:hello" if case == "D13" else "answers:one,two"
        require(
            any(result.get("exitCode") == required_exit for result in terminal_results),
            "Missing live terminal exit status",
        )
        require(
            required_text
            in "".join(result.get("output", "") for result in terminal_results),
            "Missing live terminal output",
        )
        require(
            len({result["session_id"] for result in terminal_results}) == 1,
            "Live model switched terminal IDs",
        )
    return {
        "tools": [call["name"] for call in calls],
        "toolResults": len(results),
        "assertions": "passed",
    }


def with_target(prompt: str, case: str) -> str:
    """Supply the inputs needed to run the frozen prompt in isolation."""
    if case == "H05":
        return prompt + " Use the two fixture inputs in answers.txt."
    if case in WATCH_CASES:
        target = f"Fixture namespace {NAMESPACE}, HTTP load balancer {BALANCER}."
        if case not in {"D06", "H02"}:
            target += f" Fixture request ID {REQUEST}."
        return prompt + " " + target
    return prompt


def certificate(directory: pathlib.Path) -> None:
    """Create a one-day certificate limited to the loopback fixture."""
    openssl = shutil.which("openssl")
    if not openssl:
        fail("OpenSSL is required for the loopback fixture")
    subprocess.run(  # noqa: S603 - resolved executable and fixed fixture arguments
        [
            openssl,
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-keyout",
            str(directory / "key.pem"),
            "-out",
            str(directory / "certificate.pem"),
            "-subj",
            "/CN=127.0.0.1",
            "-addext",
            "subjectAltName=IP:127.0.0.1",
        ],
        check=True,
        capture_output=True,
    )


def prepare_workspace(
    cwd: pathlib.Path, private: pathlib.Path, fixture: PollFixture
) -> None:
    """Seed the local program, its input file, or its loopback certificate."""
    case = fixture.case
    if case in CASE_SCRIPTS:
        name, content = CASE_SCRIPTS[case]
        script = cwd / name
        script.write_text(f"#!/bin/sh\n{content}\n")
        script.chmod(0o700)
    if case == "H05":
        (cwd / "answers.txt").write_text("".join(fixture.spec["input"]))
    if case in HEALTH_CASES:
        shutil.copyfile(private / "certificate.pem", cwd / "fixture-ca.pem")


def replay(args: argparse.Namespace) -> Json:
    """Exercise the installed application and report sanitized observations."""
    require(
        os.environ.get("HERDR_ENV") == "1", "Run the replay in a managed Herdr pane"
    )
    case = load_cases().get(args.case)
    prompt = case["prompt"] if case else ""
    scope = args.scope or (
        "tenant" if args.case in WATCH_CASES or args.case == "baseline" else "general"
    )
    with tempfile.TemporaryDirectory(
        prefix="xcsh-poll-replay-", dir=args.scratch
    ) as directory:
        private = pathlib.Path(directory)
        certificate(private)
        fixture = PollFixture(private, private, scope, args.case)
        try:
            profile, cwd, env, launch = make_profile(
                private,
                fixture,
                args.binary,
                "deterministic",
                private,
                None,
                scripted_family=True,
            )
            tool_option = launch.index("--tools")
            del launch[tool_option : tool_option + 2]
            config_path = profile / "config/agent/config.yml"
            config = json.loads(config_path.read_text())
            config["context"] = {"loadingMode": args.loading}
            if args.async_enabled is not None:
                config["async"] = {"enabled": args.async_enabled}
            if args.live_model_dir:
                require(
                    args.case in LIVE_CASES,
                    "Select a supported live representative case",
                )
                models = config_path.with_name("models.yml")
                models.unlink()
                models.symlink_to(
                    (args.live_model_dir / "models.yml").resolve(strict=True)
                )
                audits = config_path.parent / "litellm-audit"
                for receipt_directory in (
                    args.live_model_dir / "litellm-audit"
                ).iterdir():
                    if receipt_directory.is_dir():
                        (audits / receipt_directory.name).symlink_to(
                            receipt_directory.resolve()
                        )
            write_json(config_path, config)
            if scope == "general":
                env.update(
                    XCSH_API_URL=fixture.urls["context-a"],
                    XCSH_API_TOKEN=fixture.state.tokens["context-a"],
                    XCSH_NAMESPACE=NAMESPACE,
                )
            prepare_workspace(cwd, private, fixture)
            command = (
                "cd "
                + shlex.quote(str(cwd))
                + " && "
                + shlex.join(
                    [
                        "env",
                        "-i",
                        *[f"{key}={value}" for key, value in env.items()],
                        *launch,
                    ]
                )
            )
            # Keep the shell command and profile secrets out of the pane input and receipt.
            launch_file = private / "launch.sh"
            run_id = uuid.uuid4().hex
            start_marker = "XCSH_FIXTURE_START_" + run_id
            exit_marker = "XCSH_FIXTURE_EXIT_" + run_id
            launch_file.write_text(
                "printf '%s\\n' "
                + shlex.quote(start_marker)
                + "\n"
                + command
                + "\nprintf '%s\\n' "
                + shlex.quote(exit_marker)
                + "\n"
            )
            live_result = None
            herdr("run", args.pane, shlex.join(["/bin/sh", str(launch_file)]))
            try:
                wait_for(args.pane, start_marker)
                wait_for(args.pane, "idle", 25_000)
                if scope == "tenant":
                    herdr("run", args.pane, f"/namespace {NAMESPACE}")
                    wait_for(args.pane, f"127:{NAMESPACE}")
                fixture.started = time.monotonic()
                fixture.phase = 1
                if args.case == "baseline":
                    submit_prompt(
                        args.pane,
                        profile,
                        f"Check access logs once for {REQUEST} on {BALANCER} in {NAMESPACE}.",
                    )
                    wait_for(args.pane, "FIXTURE_INITIAL_EMPTY")
                    fixture.phase = 2
                    submit_prompt(
                        args.pane,
                        profile,
                        "Keep checking both sources every 30 seconds and let me keep working.",
                    )
                    wait_for(args.pane, "FIXTURE_BASELINE_NO_WATCH")
                    require(
                        len(fixture.reads) == 1 and fixture.reads[0]["records"] == 0,
                        "Baseline must show one empty read",
                    )
                    require(
                        any(
                            '"logs":[]' in part.replace(" ", "")
                            for item in fixture.schemas
                            for part in item["results"]
                        ),
                        "Missing baseline tool result",
                    )
                    require(
                        not any(item["apiWatch"] for item in fixture.schemas),
                        "Baseline unexpectedly exposed the watch",
                    )
                elif args.live_model_dir:
                    live_result = exercise_live(args.pane, profile, prompt, fixture)
                else:
                    exercise_case(args.pane, profile, cwd, prompt, fixture)
                return {
                    "case": args.case,
                    "scope": scope,
                    "async": args.async_enabled,
                    "providerRequests": fixture.schemas,
                    "telemetry": [
                        {key: value for key, value in read.items() if key != "at"}
                        for read in fixture.reads
                    ],
                    "live": live_result,
                    "health": fixture.health,
                    "actions": fixture.actions,
                    "journalToolResults": sum(
                        message.get("role") == "toolResult"
                        for message in messages_in(profile)
                    ),
                }
            except (AcceptanceError, subprocess.CalledProcessError):
                if not args.live_model_dir:
                    print(
                        json.dumps(
                            {
                                "case": args.case,
                                "actions": [
                                    action["tool"] for action in fixture.actions
                                ],
                                "results": tool_results(fixture)[-4:],
                                "answers": fixture.answers[-4:],
                                "telemetryReads": len(fixture.reads),
                                "healthReads": len(fixture.health),
                            }
                        ),
                        file=sys.stderr,
                    )
                raise
            finally:
                exit_fixture(args.pane, exit_marker)
                if fixture.confirmed_exit_terminal:
                    outcomes = watch_completion(
                        profile, fixture.confirmed_exit_terminal
                    )
                    require(
                        len(outcomes) == 1
                        and outcomes[0]["details"]["status"] == "cancelled",
                        "Confirmed exit did not cancel and record the remaining terminal",
                    )
        finally:
            fixture.close()


def main() -> None:
    """Parse replay arguments and print the receipt."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=pathlib.Path, required=True)
    parser.add_argument("--scratch", type=pathlib.Path, required=True)
    parser.add_argument(
        "--pane", required=True, help="ID of a caller-owned idle Herdr pane"
    )
    parser.add_argument("--case", choices=("baseline", *load_cases()), required=True)
    parser.add_argument("--scope", choices=("general", "tenant"))
    parser.add_argument(
        "--loading", choices=("progressive", "eager"), default="progressive"
    )
    parser.add_argument(
        "--async", dest="async_enabled", action=argparse.BooleanOptionalAction
    )
    parser.add_argument(
        "--live-model-dir",
        type=pathlib.Path,
        help="Use the configured LiteLLM model files on the managed MacBook",
    )
    args = parser.parse_args()
    args.binary = args.binary.resolve(strict=True)
    print(json.dumps(replay(args), indent=2))


if __name__ == "__main__":
    main()
