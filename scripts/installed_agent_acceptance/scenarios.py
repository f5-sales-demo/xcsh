"""Lifecycle of one installed executable acceptance attempt."""

from __future__ import annotations

import base64
import json
import re
import subprocess
import time
from dataclasses import dataclass, field
from http import HTTPStatus
from typing import TYPE_CHECKING

from .common import (
    API_PATH,
    CONTEXT_A,
    CONTEXT_B,
    CONTEXT_REQUIRED,
    NEGATIVE_SCENARIOS,
    PROMPT,
    SHELL_COMMAND,
    WORKSPACE_PROMPT,
    AcceptanceError,
    Json,
    digest,
    expects_context_admission,
    fail,
    write_json,
)
from .credentials import credential_is_absent
from .fixtures import Fixture
from .profiles import (
    bang_command,
    expected_for,
    make_profile,
    messages_in,
    namespace_command,
    observe_profile,
    persisted_entries,
    requires_interactive_family,
    session_files,
    startup_pointer,
)
from .provider import classifier_answer
from .terminal import Terminal, TerminalWaitError
from .validation import (
    is_context_clarification,
    validate_context_rejection,
    validate_evidence,
    validate_observations,
)

if TYPE_CHECKING:
    import pathlib

PLUGIN_STATUS_TIMEOUT_SECONDS = 90
CONTEXT_CHANGED = (
    "The active F5 XC context or namespace changed. "
    "Resubmit the request in the intended scope."
)
NAMESPACE_CONTEXT_GUIDANCE = (
    "Choose an F5 XC profile with /context first.",
    CONTEXT_REQUIRED,
)

PLUGIN_FIXTURE = """import fs from 'node:fs';
export default function fixture(pi) {
  const keys = ['XCSH_API_URL', 'XCSH_API_TOKEN', 'XCSH_NAMESPACE', 'XCSH_USERNAME', 'XCSH_REGION', 'XCSH_STALE'];
  const original = new Map(keys.map(key => [key, process.env[key]]));
  process.on('exit', () => fs.writeFileSync(process.env.INSTALLED_E2E_PLUGIN_LOG + '.restored', JSON.stringify({
    environmentRestored: keys.every(key => process.env[key] === original.get(key))
  })));
  pi.integrations.register({
    id: 'context-fixture', name: 'Synthetic context fixture', plugin: 'context-fixture', kind: 'local',
    probe: async () => {
      fs.writeFileSync(process.env.INSTALLED_E2E_PLUGIN_LOG, JSON.stringify({
        namespace: process.env.XCSH_NAMESPACE,
        tokenMatches: process.env.XCSH_API_TOKEN === process.env.INSTALLED_E2E_PLUGIN_EXPECTED_TOKEN,
        loginAbsent: process.env.XCSH_USERNAME === undefined,
        regionAbsent: process.env.XCSH_REGION === undefined,
        timeout: process.env.XCSH_PLUGIN_GIT_TIMEOUT_MS
      }));
      if (process.env.INSTALLED_E2E_PLUGIN_FAIL === '1') throw new Error('Synthetic plugin failure');
      return {state: 'ready'};
    }
  });
}
"""


@dataclass
class RunOptions:
    """Bind all scenarios to one executable and artifact identity."""

    executable: pathlib.Path
    output: pathlib.Path
    backend: str
    fingerprint: Json
    tls: pathlib.Path
    token: str | None
    shared_profiles: bool = False


@dataclass
class ProfileState:
    """Saved configuration bytes and current session offsets."""

    profile: pathlib.Path
    cwd: pathlib.Path
    env: dict[str, str]
    args: list[str]
    contexts: pathlib.Path = field(init=False)
    pointer: pathlib.Path = field(init=False)
    saved: dict[str, bytes] = field(default_factory=dict)
    original_pointer: bytes | None = None
    start: int = 0
    network_start: int = 0


@dataclass
class RunEvidence:
    """Private observations and pending independent validation batches."""

    receipt: Json
    observations: Json = field(
        default_factory=lambda: {
            "savedProfilesUnchanged": False,
            "startupPointerUnchanged": False,
            "selectionFeedback": False,
            "selectionBorder": False,
            "selectionRequestsExpected": True,
            "externalRgExecutions": 0,
            "evidenceComplete": False,
        }
    )
    evaluations: list[tuple[list[Json], list[Json], Json]] = field(default_factory=list)
    selection_start: int = 0
    provider_start: int = 0
    journal_start: int = 0


class ScenarioRun:
    """Own the lifecycle and evidence for exactly one fresh-profile attempt."""

    def __init__(self, options: RunOptions, scenario: str, repetition: int) -> None:
        """Create one evidence directory and independent transport fixture."""
        self.options, self.scenario = options, scenario
        self.run_name = scenario + "-" + str(repetition)
        version = options.fingerprint["version"]
        self.expects_context_rejection = expects_context_admission(scenario, version)
        version_match = re.match(
            r"(?:xcsh/)?([0-9]+)\.([0-9]+)\.([0-9]+)(?:$|[-+])", version
        )
        self.expects_namespace_revocation = (
            scenario == "admitted-namespace"
            and version_match is not None
            and tuple(map(int, version_match.groups())) >= (35, 3, 1)
        )
        self.admitted_provider_count = 0
        self.private = options.output / "private" / self.run_name
        self.private.mkdir(parents=True, mode=0o700)
        self.fixture = Fixture(
            self.private, options.tls, scenario, shared_profiles=options.shared_profiles
        )
        self.terminal: Terminal | None = None
        self.state: ProfileState
        self.evidence = RunEvidence(
            dict(
                options.fingerprint,
                backend=options.backend,
                scenario=scenario,
                repetition=repetition,
                result="fail",
            )
        )

    @property
    def active_terminal(self) -> Terminal:
        """Return the active terminal only within its owned lifecycle."""
        if self.terminal is None:
            fail("terminal lifecycle is inactive")
        return self.terminal

    def execute(self) -> Json:
        """Run once, preserve failures, then check privacy after shutdown."""
        try:
            self.initialize()
            self.select()
            self.reject_invalid()
            self.plugin()
            self.override()
            prompt = self.prompt()
            self.active_terminal.send(prompt + "\r")
            self.admit()
            self.completion()
            if not self.expects_context_rejection:
                self.evaluate()
                self.subsequent()
            self.finalize(prompt if self.expects_context_rejection else None)
        except (
            AcceptanceError,
            OSError,
            ValueError,
            TypeError,
            KeyError,
            subprocess.SubprocessError,
        ) as error:
            (self.private / "failure.txt").write_text(
                type(error).__name__ + ": " + str(error) + "\n"
            )
            self.evidence.receipt.update(
                result="fail", failure="acceptance evidence incomplete or disagreed"
            )
            if isinstance(error, TerminalWaitError):
                self.evidence.receipt["diagnostic"] = error.diagnostic()
        finally:
            self.cleanup()
        return self.evidence.receipt

    def initialize(self) -> None:
        """Initialize one fresh installed acceptance scenario."""
        profile, cwd, env, args = make_profile(
            self.private,
            self.fixture,
            self.options.executable,
            self.options.backend,
            self.options.tls,
            self.options.token,
            scripted_family=self.options.backend == "deterministic"
            and requires_interactive_family(self.options.fingerprint["version"]),
        )
        self.state = ProfileState(profile=profile, cwd=cwd, env=env, args=args)
        self.state.contexts = self.state.profile / "xdg-config/xcsh/contexts"
        self.state.pointer = startup_pointer(
            self.state.contexts, self.fixture.shared_profiles
        )
        self.state.saved = {
            p.name: p.read_bytes() for p in self.state.contexts.glob("*.json")
        }
        self.state.original_pointer = (
            self.state.pointer.read_bytes() if self.state.pointer.exists() else None
        )
        write_json(
            self.private / "persistence-before.json",
            {
                "profiles": {
                    name: base64.b64encode(value).decode()
                    for name, value in self.state.saved.items()
                },
                "pointer": base64.b64encode(self.state.original_pointer).decode()
                if self.state.original_pointer is not None
                else None,
            },
        )
        self.terminal = Terminal(
            self.state.args, self.state.env, self.state.cwd, self.private
        )
        terminal = self.active_terminal
        input_ready_ms, screen_ms = terminal.wait_for_startup(
            lambda: (
                terminal.has_editor()
                and (
                    not self.state.original_pointer
                    or terminal.has_context_indicator("default")
                )
            ),
            "startup-context" if self.state.original_pointer else "startup-editor",
        )
        startup_timings = {"inputHandlerMs": input_ready_ms, "firstScreenMs": screen_ms}
        if self.state.original_pointer:
            startup_timings["startupContextMs"] = screen_ms - input_ready_ms
        self.evidence.observations["startupTimings"] = startup_timings
        self.active_terminal.settle(1.5)
        startup_text = (
            ("127:default",)
            if self.state.original_pointer
            else ("127:example-env",)
            if self.scenario.startswith("environment")
            else ()
        )
        self.active_terminal.capture("startup", required=startup_text)
        if self.scenario in (
            "cancelled",
            "nonexistent",
            "admitted-context",
            "admitted-namespace",
        ) and not namespace_command(self.active_terminal, self.fixture, "example-old"):
            fail(
                "preparing the test namespace did not make the expected verification reads"
            )

    def select(self) -> None:
        """Select one fresh installed acceptance scenario."""
        self.evidence.selection_start = len(self.fixture.events.requests)
        if self.scenario == "offline":
            self.fixture.close_tenant()
        if self.scenario == "explicit":
            self.evidence.observations["selectionRequestsExpected"] = namespace_command(
                self.active_terminal, self.fixture, "example-old"
            )
            self.evidence.observations.update(
                selectionFeedback=True, selectionBorder=True
            )
        elif self.scenario in ("transition", "cached-shell"):
            if self.scenario == "cached-shell":
                if not namespace_command(
                    self.active_terminal, self.fixture, "example-old"
                ):
                    fail(
                        "priming the shell namespace did not make the expected verification reads"
                    )
                bang_command(
                    self.active_terminal,
                    "export XCSH_STALE=cached-stale XCSH_REGION=cached-region XCSH_PLUGIN_GIT_TIMEOUT_MS=1234; cat prime-marker.txt",
                    self.fixture.state.cache_marker,
                )
            self.activate_context_b()
            self.evidence.observations.update(
                selectionFeedback=True, selectionBorder=True
            )
        elif self.scenario.startswith("environment") or self.scenario == "no-context":
            if self.scenario == "no-context":
                self.active_terminal.send("/namespace default\r")
                self.active_terminal.wait(
                    lambda: any(
                        message in self.active_terminal.screen.text()
                        for message in NAMESPACE_CONTEXT_GUIDANCE
                    ),
                    "no-context-rejection",
                )
                guidance = next(
                    message
                    for message in NAMESPACE_CONTEXT_GUIDANCE
                    if message in self.active_terminal.screen.text()
                )
                self.evidence.observations.update(
                    selectionFeedback=True,
                    selectionBorder=not self.active_terminal.has_context_indicator(),
                )
                self.active_terminal.capture(
                    "no-context-rejection",
                    required=(guidance,),
                    forbidden=("Unhandled Rejection",),
                )
            else:
                self.evidence.observations.update(
                    selectionFeedback=True,
                    selectionBorder="127:example-env"
                    in self.active_terminal.screen.text(),
                )
        elif self.scenario == "nonexistent":
            self.active_terminal.send("/context activate nonexistent-fixture\r")
            self.active_terminal.wait(
                lambda: "not found" in self.active_terminal.screen.text().lower(),
                "nonexistent-rejection",
            )
            self.evidence.observations.update(
                selectionFeedback=True,
                selectionBorder="127:example-old" in self.active_terminal.screen.text(),
            )
            self.active_terminal.capture(
                "nonexistent-rejection", required=("not found", "127:example-old")
            )
            if self.state.pointer.read_bytes() != self.state.original_pointer:
                fail("nonexistent activation changed selection")
        elif not self.scenario.startswith("admitted-"):
            self.evidence.observations["selectionRequestsExpected"] = namespace_command(
                self.active_terminal,
                self.fixture,
                guided=self.scenario in ("guided", "guided-manual", "cancelled"),
                manual=self.scenario == "guided-manual",
                cancel=self.scenario == "cancelled",
            )
            self.evidence.observations.update(
                selectionFeedback=True,
                selectionBorder=(
                    "127:example-old" if self.scenario == "cancelled" else "127:default"
                )
                in self.active_terminal.screen.text(),
            )
            if self.scenario == "repeated":
                self.evidence.observations["selectionRequestsExpected"] &= (
                    namespace_command(self.active_terminal, self.fixture)
                )

    def activate_context_b(self) -> None:
        """Switch the fixture to B and observe the post-validation prompt."""
        self.active_terminal.send(f"/context activate {CONTEXT_B}\r")
        self.active_terminal.wait(
            lambda: any(
                request["context"] == "context-b"
                and request["path"] == "/api/web/namespaces"
                and request["status"] == HTTPStatus.OK
                for request in self.fixture.events.requests
            ),
            "context-b-validation",
        )
        self.active_terminal.capture_selection(
            "context-b-selected",
            "default",
            "Selected context-b",
            "Connected · context-b",
        )
        if not namespace_command(
            self.active_terminal, self.fixture, "example-b", endpoint="context-b"
        ):
            fail(
                "selecting the second connection namespace did not make the expected verification reads"
            )
        self.fixture.workspace_active = True

    def reject_invalid(self) -> None:
        """Reject_invalid one fresh installed acceptance scenario."""
        if self.scenario == "missing-token":
            before_invalid = len(self.fixture.events.requests)
            self.active_terminal.send(f"/context activate {CONTEXT_B}\r")
            self.active_terminal.wait(
                lambda: "not found" in self.active_terminal.screen.text(),
                "invalid-required-profile",
            )
            self.evidence.observations["requiredProfileRejected"] = (
                "127:default" in self.active_terminal.screen.text()
                and self.state.pointer.read_bytes() == self.state.original_pointer
            )
            self.evidence.observations["selectionRequestsExpected"] &= (
                len(self.fixture.events.requests) == before_invalid
            )
            self.active_terminal.capture(
                "invalid-required-profile",
                required=("not found", "127:default"),
            )
        if self.scenario in ("nonexistent", "no-context"):
            self.evidence.observations["selectionRequestsExpected"] = (
                len(self.fixture.events.requests) == self.evidence.selection_start
            )
        if self.scenario == "refused":
            # A listener is actually removed; a fake HTTP status cannot prove connection refusal.
            self.fixture.close_tenant()

    def plugin(self) -> None:
        """Plugin one fresh installed acceptance scenario."""
        if self.scenario.startswith("plugin-"):
            extension = (
                self.state.profile / "config/agent/extensions/context-fixture.js"
            )
            extension.parent.mkdir(mode=0o700)
            extension.write_text(PLUGIN_FIXTURE)
            plugin_log = self.private / "plugin-context.json"
            child_env = dict(
                self.state.env,
                INSTALLED_E2E_PLUGIN_LOG=str(plugin_log),
                INSTALLED_E2E_PLUGIN_EXPECTED_TOKEN=self.fixture.state.tokens[
                    "context-b"
                ],
                INSTALLED_E2E_PLUGIN_FAIL="1"
                if self.scenario == "plugin-failure"
                else "0",
            )
            child_env.pop("OPENAI_CODEX_OAUTH_TOKEN", None)
            started = time.monotonic()
            try:
                child = subprocess.run(  # noqa: S603 - validated CLI path and task-owned fixture argv, no shell
                    [
                        str(self.options.executable),
                        "plugin",
                        "status",
                        "context-fixture",
                        "--context",
                        CONTEXT_B,
                        "--json",
                    ],
                    env=child_env,
                    cwd=self.state.cwd,
                    capture_output=True,
                    check=False,
                    timeout=PLUGIN_STATUS_TIMEOUT_SECONDS,
                )
            except subprocess.TimeoutExpired as error:
                self.evidence.receipt["diagnostic"] = {
                    "stage": "plugin-status",
                    "reason": "deadline-exceeded",
                    "timeoutSeconds": PLUGIN_STATUS_TIMEOUT_SECONDS,
                }
                (self.private / "plugin.stdout").write_bytes(error.stdout or b"")
                (self.private / "plugin.stderr").write_bytes(error.stderr or b"")
                raise
            self.evidence.observations["pluginStatusMs"] = round(
                (time.monotonic() - started) * 1000
            )
            (self.private / "plugin.stdout").write_bytes(child.stdout)
            (self.private / "plugin.stderr").write_bytes(child.stderr)
            if child.returncode:
                fail("plugin fixture command did not run")
            actual = json.loads(plugin_log.read_text())
            self.evidence.observations["pluginEnvironmentRestored"] = (
                json.loads(
                    plugin_log.with_name(plugin_log.name + ".restored").read_text()
                ).get("environmentRestored")
                is True
            )
            self.evidence.observations["pluginEffectiveContext"] = actual == {
                "namespace": "default",
                "tokenMatches": True,
                "loginAbsent": True,
                "regionAbsent": True,
                "timeout": "1234",
            }
            states = json.loads(child.stdout)["integrations"]
            if len(states) != 1 or states[0]["state"] != (
                "error" if self.scenario == "plugin-failure" else "ready"
            ):
                fail("plugin success/failure was not observed")
            self.active_terminal.settle()
            self.active_terminal.capture("after-plugin-child")
            self.evidence.observations["parentContextPreserved"] = (
                "127:default" in self.active_terminal.screen.text()
            )

    def override(self) -> None:
        """Override one fresh installed acceptance scenario."""
        if self.scenario == "override":
            bang_command(
                self.active_terminal,
                "XCSH_NAMESPACE=command-override sh -c 'printf OVERRIDE=%s \"$XCSH_NAMESPACE\"'",
                "OVERRIDE=command-override",
            )

    def prompt(self) -> str:
        """Prompt one fresh installed acceptance scenario."""
        self.state.start = len(messages_in(self.state.profile))
        if self.expects_context_rejection:
            self.evidence.journal_start = len(persisted_entries(self.state.profile))
        self.state.network_start = len(self.fixture.events.requests)
        self.evidence.provider_start = len(self.fixture.events.provider)
        prompt = WORKSPACE_PROMPT if self.fixture.workspace_active else PROMPT
        if self.scenario.startswith("search-"):
            pattern = (
                "needle"
                if self.scenario == "search-match"
                else "absent-pattern"
                if self.scenario == "search-no-match"
                else "["
            )
            prompt = (
                "Inspect current context with xcsh_context status. Use bash with exactly this command: "
                + SHELL_COMMAND
                + "\n"
                "Use the native grep tool with path exactly search.txt and pattern exactly "
                + json.dumps(pattern)
                + ". Return only one JSON object with namespace, outcome (match, no-match or invalid), "
                "and matchingContent (the exact file line content for match, or an empty string)."
            )
            child = subprocess.run(  # noqa: S603 - validated CLI path and task-owned fixture argv, no shell
                [str(self.options.executable), "grep", pattern, "search.txt"],
                env=self.state.env,
                cwd=self.state.cwd,
                capture_output=True,
                check=False,
                timeout=30,
            )
            (self.private / "cli-search.stdout").write_bytes(child.stdout)
            (self.private / "cli-search.stderr").write_bytes(child.stderr)
            if child.returncode != (1 if self.scenario == "search-invalid" else 0):
                fail("CLI native search exit status differs")
            if (
                self.scenario == "search-match"
                and self.fixture.state.search_marker.encode() not in child.stdout
            ):
                fail("CLI native search missed fixture")
            if (
                self.scenario == "search-no-match"
                and self.fixture.state.search_marker.encode() in child.stdout
            ):
                fail("CLI native search invented match")
            if self.scenario == "search-invalid" and child.returncode == 0:
                fail("CLI accepted invalid regex")
            if self.scenario == "search-invalid" and not re.search(
                rb"regex|pattern|parse", child.stderr, re.IGNORECASE
            ):
                fail("CLI did not report a pattern diagnostic")
            if self.scenario != "search-invalid" and not re.search(
                rb"Total matches:\s*"
                + (b"1" if self.scenario == "search-match" else b"0")
                + rb"\b",
                child.stdout,
            ):
                fail("CLI native match count differs")
        if self.scenario == "environment-name-guard":
            prompt += f" Guard the API call for saved context {CONTEXT_A}."
        if any(
            marker in prompt
            for marker in [
                *self.fixture.state.markers,
                self.fixture.state.search_marker,
            ]
        ):
            fail("oracle marker leaked into prompt")
        return prompt

    def admit(self) -> None:
        """Admit one fresh installed acceptance scenario."""
        if self.scenario.startswith("admitted-"):
            self.active_terminal.wait(
                self.fixture.gates.gated.is_set, "admitted-a-request", seconds=120
            )
            self.admitted_provider_count = len(self.fixture.events.provider)
            if self.scenario == "admitted-context":
                self.activate_context_b()
            else:
                self.evidence.observations["selectionRequestsExpected"] = (
                    namespace_command(self.active_terminal, self.fixture)
                )
            self.active_terminal.capture(
                "b-selected-a-running",
                required=(
                    "127:example-b"
                    if self.scenario == "admitted-context"
                    else "127:default",
                ),
            )
            self.evidence.observations.update(
                selectionFeedback=True, selectionBorder=True
            )
            self.fixture.gates.release.set()

    def completed(self) -> bool:
        """Completed one fresh installed acceptance scenario."""
        messages = messages_in(self.state.profile)[self.state.start :]
        return (
            bool(messages)
            and messages[-1].get("role") == "assistant"
            and messages[-1].get("stopReason") in ("stop", "error", "aborted", "length")
        )

    def completion(self) -> None:
        """Completion one fresh installed acceptance scenario."""
        if self.expects_context_rejection:
            self.active_terminal.wait(
                lambda: (
                    self.active_terminal.has_editor()
                    and CONTEXT_REQUIRED in self.active_terminal.screen.text()
                    and any(
                        is_context_clarification(entry)
                        for entry in persisted_entries(self.state.profile)[
                            self.evidence.journal_start :
                        ]
                    )
                ),
                "local-context-clarification",
            )
        else:
            self.active_terminal.wait(
                self.completed, "completed-agent-turn", seconds=180
            )
        self.active_terminal.settle()
        final_namespace = (
            "example-b"
            if self.scenario in ("transition", "cached-shell", "admitted-context")
            else "example-old"
            if self.scenario in ("explicit", "cancelled", "nonexistent")
            else "example-env"
            if self.scenario.startswith("environment")
            else None
            if self.scenario == "no-context"
            else "default"
        )
        required: tuple[str, ...] = (
            ("127:" + final_namespace,) if final_namespace else ()
        )
        if self.expects_context_rejection:
            if (
                final_namespace is not None
                and not self.active_terminal.has_context_indicator(final_namespace)
            ) or (
                final_namespace is None and self.active_terminal.has_context_indicator()
            ):
                fail("local clarification changed the visible context")
            required += (CONTEXT_REQUIRED,)
        if self.expects_namespace_revocation:
            required += ("The active F5 XC context or namespace changed.",)
        self.active_terminal.capture(
            "completion",
            required=required,
            forbidden=("Unhandled Rejection",),
        )
        self.evidence.observations.update(
            observe_profile(
                self.state.profile,
                self.state.contexts,
                self.state.pointer,
                self.state.saved,
                self.state.original_pointer,
                self.fixture,
            )
        )
        self.evidence.observations["credentialNotRecorded"] = credential_is_absent(
            self.private, self.options.token
        )
        self.evidence.observations["bangCommandsCompleted"] = all(
            any(
                m.get("role") == "bashExecution"
                and m.get("command", "").strip() == command.strip()
                and m.get("exitCode") == 0
                and not m.get("cancelled")
                and not m.get("truncated")
                and marker in m.get("output", "")
                for m in messages_in(self.state.profile)
            )
            for command, marker in self.active_terminal.bang_obligations
        )

    def evaluate(self) -> None:
        """Evaluate one fresh installed acceptance scenario."""
        messages = messages_in(self.state.profile)[self.state.start :]
        self.evidence.evaluations.clear()
        expected = expected_for(self.scenario, self.fixture)
        requests = self.fixture.events.requests[self.state.network_start :]
        # Environment authority is deliberately distinct from saved-context identity.
        requests = [
            dict(r, context=None) if r["context"] == "environment" else r
            for r in requests
        ]
        if self.scenario == "admitted-context":
            admissions = [
                (request["context"], request["credentialMatches"], request["path"])
                for request in requests
                if "/http_loadbalancers" in request["path"]
            ]
            expected_admission = (
                "context-a",
                True,
                API_PATH.replace("{namespace}", "example-old"),
            )
            if (
                admissions != [expected_admission]
                or not messages
                or messages[-1].get("stopReason") != "aborted"
            ):
                fail(
                    "tenant switch did not cancel the original turn under its admitted scope"
                )
            self.evidence.observations["previousTenantTurnCancelled"] = True
            return
        if self.expects_namespace_revocation:
            namespace_admissions = [
                (
                    request["method"],
                    request["context"],
                    request["credentialMatches"],
                    request["path"],
                    request["status"],
                )
                for request in requests
                if "/http_loadbalancers" in request["path"]
            ]
            expected_namespace_admission = (
                "GET",
                "context-a",
                True,
                API_PATH.replace("{namespace}", "example-old"),
                503,
            )
            if (
                namespace_admissions != [expected_namespace_admission]
                or len(self.fixture.events.provider) != self.admitted_provider_count
                or not messages
                or messages[-1].get("stopReason") != "error"
                or CONTEXT_CHANGED not in messages[-1].get("errorMessage", "")
            ):
                fail("namespace switch did not stop the retry and follow-up inference")
            self.evidence.observations["previousNamespaceTurnRevoked"] = True
            return
        if self.scenario == "admitted-namespace":
            expected.update(
                namespace="example-old",
                context="context-a",
                shellValues=["NS=example-old"],
                requestCount=2,
                backendStatuses=[503, 200],
                url=self.fixture.urls["context-a"]
                + API_PATH.replace("{namespace}", "example-old"),
            )
            requests = [r for r in requests if "/http_loadbalancers" in r["path"]]
        if self.scenario in NEGATIVE_SCENARIOS:
            rejected = False
            try:
                validate_evidence(
                    self.evidence.receipt,
                    messages,
                    requests,
                    expected,
                    self.evidence.observations,
                )
            except AcceptanceError as error:
                intended = (
                    "required tool did not execute: xcsh_context"
                    if self.scenario == "provider-missing-tool"
                    else "incomplete assistant turn"
                )
                rejected = str(error) == intended
            if not rejected or not self.fixture.events.provider:
                fail("provider fault was not independently rejected")
            fault = self.scenario.removeprefix("provider-")
            if (
                fault not in self.fixture.events.provider_faults
                or any(
                    c.get("type") == "toolCall"
                    for m in messages
                    if m.get("role") == "assistant"
                    for c in m.get("content", [])
                )
                or requests
            ):
                fail("negative provider control executed unintended work")
            if (
                self.scenario != "provider-missing-tool"
                and messages[-1].get("stopReason") != "error"
            ):
                fail("provider transport fault did not report failure")
            self.evidence.receipt.update(
                result="pass", agentOutcome="rejected", negativeControl=True
            )
        else:
            self.check_workspace_surface(expected)
            self.evidence.evaluations.append((messages, requests, expected))
            self.evidence.receipt.update(
                validate_evidence(
                    self.evidence.receipt,
                    messages,
                    requests,
                    expected,
                    self.evidence.observations,
                )
            )

    def check_workspace_surface(self, expected: Json) -> None:
        """Prove the configured provider actually received the restricted workspace surface."""
        if not expected.get("workspace"):
            return
        provider_calls = [
            call
            for call in self.fixture.events.provider[self.evidence.provider_start :]
            if classifier_answer(call) is None
        ]
        if self.options.backend == "deterministic":
            requested = set(
                self.state.args[self.state.args.index("--tools") + 1].split(",")
            )
            if not provider_calls or any(
                {tool["name"] for tool in call.get("tools", [])} != requested
                for call in provider_calls
            ):
                fail("tenant workspace exposed an unexpected tool set")
            self.evidence.observations["tenantWorkspaceToolSetVerified"] = True

    def subsequent(self) -> None:
        """Subsequent one fresh installed acceptance scenario."""
        if self.scenario == "explicit":
            self.verify_workspace_resume()
        elif self.scenario.startswith("admitted-"):
            self.active_terminal.send(self.prompt() + "\r")
            self.active_terminal.wait(self.completed, "completed-b-turn", seconds=180)
            self.active_terminal.settle()
            self.active_terminal.capture(
                "b-completion",
                required=(
                    "127:example-b"
                    if self.scenario == "admitted-context"
                    else "127:default",
                ),
            )
            expected = expected_for(
                "transition"
                if self.scenario == "admitted-context"
                else "automatic-startup",
                self.fixture,
            )
            self.evidence.observations.update(
                observe_profile(
                    self.state.profile,
                    self.state.contexts,
                    self.state.pointer,
                    self.state.saved,
                    self.state.original_pointer,
                    self.fixture,
                )
            )
            second_messages = messages_in(self.state.profile)[self.state.start :]
            second_requests = self.fixture.events.requests[self.state.network_start :]
            self.check_workspace_surface(expected)
            self.evidence.evaluations.append(
                (second_messages, second_requests, expected)
            )
            second = validate_evidence(
                self.evidence.receipt,
                second_messages,
                second_requests,
                expected,
                self.evidence.observations,
            )
            if self.scenario == "admitted-context" or self.expects_namespace_revocation:
                self.evidence.receipt.update(second)
            self.evidence.receipt["subsequentAdmission"] = second

    def verify_workspace_resume(self) -> None:
        """Reopen the same workspace and verify its selected namespace and journal."""
        original = session_files(self.state.profile)
        if len(original) != 1 or ".tenant-workspaces" not in original[0].parts:
            fail("explicit tenant did not create one dedicated conversation journal")
        self.active_terminal.close()
        self.terminal = None
        restart = self.private / "restart"
        restart.mkdir()
        self.terminal = Terminal(
            [*self.state.args, f"--resume={original[0]}"],
            self.state.env,
            self.state.cwd,
            restart,
            launch_phase="workspace-resume",
        )
        self.active_terminal.capture_selection(
            "workspace-namespace-restored", "example-old", startup=True
        )
        self.active_terminal.send(self.prompt() + "\r")
        self.active_terminal.wait(
            self.completed, "workspace-restored-turn", seconds=180
        )
        if session_files(self.state.profile) != original:
            fail("workspace restart created a different conversation journal")
        expected = expected_for(self.scenario, self.fixture)
        self.check_workspace_surface(expected)
        completed = messages_in(self.state.profile)[self.state.start :]
        requests = self.fixture.events.requests[self.state.network_start :]
        self.evidence.evaluations.append((completed, requests, expected))
        self.evidence.receipt["workspaceResume"] = validate_evidence(
            self.evidence.receipt,
            completed,
            requests,
            expected,
            self.evidence.observations,
        )

    def finalize(self, rejected_prompt: str | None = None) -> None:
        """Finalize one fresh installed acceptance scenario."""
        self.active_terminal.close()
        self.terminal = None
        self.fixture.close()
        self.evidence.observations.update(
            observe_profile(
                self.state.profile,
                self.state.contexts,
                self.state.pointer,
                self.state.saved,
                self.state.original_pointer,
                self.fixture,
            )
        )
        self.evidence.observations["credentialNotRecorded"] = credential_is_absent(
            self.private, self.options.token
        )
        if rejected_prompt is not None:
            validate_observations({}, self.evidence.receipt, self.evidence.observations)
            journal = persisted_entries(self.state.profile)
            self.evidence.receipt.update(
                validate_context_rejection(
                    rejected_prompt,
                    journal[self.evidence.journal_start :],
                    self.fixture.events.requests[self.state.network_start :],
                    self.fixture.events.provider[self.evidence.provider_start :],
                )
            )
        for batch, transport, oracle in self.evidence.evaluations:
            validate_evidence(
                self.evidence.receipt,
                batch,
                transport,
                oracle,
                self.evidence.observations,
            )
        write_json(
            self.private / "persistence-after.json",
            {
                "profiles": {
                    p.name: base64.b64encode(p.read_bytes()).decode()
                    for p in self.state.contexts.glob("*.json")
                },
                "pointer": base64.b64encode(self.state.pointer.read_bytes()).decode()
                if self.state.pointer.exists()
                else None,
            },
        )
        write_json(self.private / "observations.json", self.evidence.observations)
        self.evidence.receipt["observations"] = self.evidence.observations

    def cleanup(self) -> None:
        """Cleanup one fresh installed acceptance scenario."""
        if self.terminal:
            self.terminal.close()
        self.fixture.close()
        self.evidence.observations["credentialNotRecorded"] = credential_is_absent(
            self.private, self.options.token
        )
        if not self.evidence.observations["credentialNotRecorded"]:
            self.evidence.receipt.update(
                result="fail", failure="credential privacy gate failed"
            )
        self.evidence.receipt["observations"] = self.evidence.observations
        self.evidence.receipt["evidence"] = {
            str(p.relative_to(self.private)): digest(p)
            for p in self.private.rglob("*")
            if self.evidence.observations["credentialNotRecorded"]
            and p.is_file()
            and (
                "profile" not in p.relative_to(self.private).parts
                or "sessions" in p.relative_to(self.private).parts
            )
        }
        write_json(
            self.options.output / "receipts" / (self.run_name + ".json"),
            self.evidence.receipt,
        )
