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
import tempfile
import threading
import time
from http import HTTPStatus
from typing import TYPE_CHECKING

from .common import Json, fail, require, text_content, write_json
from .fixtures import Fixture
from .profiles import make_profile, messages_in, persisted_entries
from .provider import message_events

if TYPE_CHECKING:
    from .fixtures import FixtureResponse

NAMESPACE = "poll-fixture"
BALANCER = "poll-lb"
REQUEST = "req-exact"
SECOND_TURN = 2
CADENCE_BOUNDS_MS = (29_800, 31_500)
SseEvents = list[tuple[str, Json]]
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
        self.health: list[Json] = []
        self.schemas: list[Json] = []
        self.actions: list[Json] = []
        self.job_id = ""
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
                    {"intervalMs": 1_000, "timeoutMs": self.spec.get("budgetMs", 5_000)}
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

    def tenant_exchange(  # noqa: PLR0911 - disjoint HTTP routes and outcomes
        self, event: Json, payload: object = None
    ) -> FixtureResponse | None:
        """Dispatch only namespace discovery and the two exact telemetry endpoints."""
        path = event["path"]
        if event["method"] in ("GET", "HEAD"):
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
        route = ROUTES.get(path)
        if event["method"] != "POST" or route is None or not isinstance(payload, dict):
            return None
        if not event["credentialMatches"]:
            return HTTPStatus.UNAUTHORIZED, {}
        source, collection = route
        elapsed = self.elapsed()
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

    def provider_response(self, body: Json) -> SseEvents:  # noqa: PLR0911 - distinct fixture exchanges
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

        def tool(name: str, arguments: Json) -> SseEvents:
            require(name in tools, f"Fixture expected {name} in provider schema")
            self.actions.append(
                {"tool": name, "args": arguments, "elapsedMs": self.elapsed()}
            )
            return message_events(body["model"], name=name, arguments=arguments)

        def answer(text: str) -> SseEvents:
            self.answers.append(text)
            return message_events(body["model"], text=text)

        if self.phase == SECOND_TURN and self.case == "D11":
            return answer("WORKING")
        if self.case == "baseline":
            if self.phase == 1 and not results:
                return tool(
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
            if self.phase == 1:
                return answer("FIXTURE_INITIAL_EMPTY")
            return answer("FIXTURE_BASELINE_NO_WATCH")
        if self.case in WATCH_CASES:
            if self.case == "H04" and self.phase == SECOND_TURN:
                if results:
                    return answer("FIXTURE_OLD_JOB_LOOKUP")
                return tool("poll", {"jobs": [self.job_id]})
            if results:
                started = re.search(
                    r"Started telemetry watch (telemetry-[\w-]+)", results[-1]
                )
                if started:
                    self.job_id = started[1]
                return answer(
                    "FIXTURE_WATCH_STARTED" if started else "FIXTURE_WATCH_DONE"
                )
            return tool("xcsh_api", self.watch_arguments())
        if self.case in TERMINAL_CASES:
            operation = self.terminal_operation(results)
            return tool(*operation) if operation else answer("FIXTURE_TERMINAL_DONE")
        user_text = text_content(messages[-1]) if messages else ""
        if self.case in WAIT_CASES:
            if self.case == "D15" and "STEERED" in user_text:
                return answer("STEERED")
            if self.case == "D16" and "Reply SECOND" in user_text:
                return answer("SECOND")
            if results:
                if self.case == "D02" and self.actions[-1]["tool"] == "clock_sleep":
                    return tool("read", {"path": "ready.txt"})
                return answer(
                    {"D01": "WAIT_DONE", "D16": "FIRST"}.get(
                        self.case, "FIXTURE_WAIT_DONE"
                    )
                )
            duration_ms = {
                "D01": 2000,
                "D02": 1000,
                "D15": 5000,
                "D16": 2000,
                "H06": 10000,
            }
            return tool("clock_sleep", {"duration_ms": duration_ms[self.case]})
        if self.case in HEALTH_CASES:
            if results and "ready" in results[-1]:
                return answer("FIXTURE_HEALTH_READY")
            latest = self.actions[-1]["tool"] if self.actions else None
            if latest == "bash" or (self.case == "H01" and not latest):
                return tool(
                    "clock_sleep", {"duration_ms": 4500 if self.case == "H01" else 1000}
                )
            return tool(
                "bash",
                {
                    "command": f"curl --cacert fixture-ca.pem -fsS {self.urls['context-a']}/health",
                },
            )
        return fail(f"Unsupported fixture case {self.case}")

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
        require(terminal, "Fixture expected a yielded terminal ID")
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


def until(condition, description: str, seconds: float = TOOLS_READY):  # noqa: ANN201, ANN001 - generic receipt predicate
    """Wait for fresh fixture or journal evidence before issuing the next input."""
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = condition()
        if result:
            return result
        time.sleep(0.02)
    return fail(f"Timed out waiting for {description}")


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
        herdr("run", pane, "Reply with WORKING.")
        until(lambda: "WORKING" in fixture.answers, "the second turn")
        require(
            len(fixture.reads) == 1,
            "The second turn must finish while the watch is running",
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
        fixture.phase = SECOND_TURN
        herdr("run", pane, f"Look up the old job {job_id}.")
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
        herdr(
            "run",
            pane,
            f"{prompt} Fixture namespace {NAMESPACE}, HTTP load balancer {BALANCER}, request {REQUEST}.",
        )
        if case in {"D15", "D16", "H06"}:
            until(lambda: fixture.actions, "clock_sleep dispatch")
            time.sleep(0.4)
            if case == "D15":
                herdr("run", pane, fixture.spec["steering"])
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
            write_json(config_path, config)
            if scope == "general":
                env.update(
                    XCSH_API_URL=fixture.urls["context-a"],
                    XCSH_API_TOKEN=fixture.state.tokens["context-a"],
                    XCSH_NAMESPACE=NAMESPACE,
                )
            if args.case in CASE_SCRIPTS:
                name, content = CASE_SCRIPTS[args.case]
                script = cwd / name
                script.write_text(f"#!/bin/sh\n{content}\n")
                script.chmod(0o700)
            if args.case in HEALTH_CASES:
                shutil.copyfile(private / "certificate.pem", cwd / "fixture-ca.pem")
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
            launch_file.write_text(command + "\n")
            herdr("run", args.pane, shlex.join(["/bin/sh", str(launch_file)]))
            try:
                wait_for(args.pane, "idle", 25_000)
                if scope == "tenant":
                    herdr("run", args.pane, f"/namespace {NAMESPACE}")
                    wait_for(args.pane, f"127:{NAMESPACE}")
                fixture.started = time.monotonic()
                fixture.phase = 1
                if args.case == "baseline":
                    herdr(
                        "run",
                        args.pane,
                        f"Check access logs once for {REQUEST} on {BALANCER} in {NAMESPACE}.",
                    )
                    wait_for(args.pane, "FIXTURE_INITIAL_EMPTY")
                    fixture.phase = 2
                    herdr(
                        "run",
                        args.pane,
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
                else:
                    exercise_case(args.pane, profile, cwd, prompt, fixture)
                return {
                    "case": args.case,
                    "scope": scope,
                    "async": args.async_enabled,
                    "providerRequests": fixture.schemas,
                    "telemetry": fixture.reads,
                    "health": fixture.health,
                    "actions": fixture.actions,
                    "journalToolResults": sum(
                        message.get("role") == "toolResult"
                        for message in messages_in(profile)
                    ),
                }
            finally:
                herdr("run", args.pane, "/exit")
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
    args = parser.parse_args()
    args.binary = args.binary.resolve(strict=True)
    print(json.dumps(replay(args), indent=2))


if __name__ == "__main__":
    main()
