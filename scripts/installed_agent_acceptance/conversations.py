"""Exercise installed xcsh conversations against controlled services and workspaces."""

from __future__ import annotations

import http.client
import os
import pathlib
import re
import secrets
import shutil
import ssl
import subprocess
import tempfile
from http import HTTPStatus
from typing import TYPE_CHECKING

from .common import (
    CONTEXT_B,
    AcceptanceError,
    Json,
    digest,
    fail,
    require,
    text_content,
    write_json,
)
from .conversation_cases import (
    CASES,
    CATALOG,
    HEALTHCHECK,
    PLUGIN_ROUTE,
    POOL_NAME,
    QUOTA_USAGE,
    SCHEMA,
    SOURCE,
    TELEMETRY,
    Conversation,
    Exchange,
    Turn,
)
from .credentials import credential_is_absent
from .fixtures import Fixture
from .profiles import make_profile, namespace_command, session_files
from .provider import message_events
from .quota import configure_litellm, current_messages
from .terminal import Terminal

if TYPE_CHECKING:
    from .scenarios import RunOptions

PLUGIN_EXTENSION = """export default function (pi) {
  pi.registerTool({
    name: "fixture_ledger",
    label: "Fixture Ledger",
    description: "Read the fixture ledger inventory, ready count, and evidence reference.",
    deferrable: true,
    parameters: {
      type: "object",
      properties: { view: { type: "string", enum: ["summary", "evidence"] } },
      required: ["view"],
      additionalProperties: false,
    },
    async execute(_id, { view }) {
      const response = await fetch(process.env.ACCEPTANCE_PLUGIN_URL + "?view=" + encodeURIComponent(view), {
        headers: { Authorization: "APIToken " + process.env.ACCEPTANCE_PLUGIN_TOKEN },
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message + " (HTTP " + response.status + ")");
      return { content: [{type: "text", text: JSON.stringify(data)}] };
    },
  });
}
"""


def prepare_workspace(
    cwd: pathlib.Path,
    fixture: ConversationFixture,
    args: list[str],
    env: dict[str, str],
) -> None:
    """Seed each temporary workspace and, when selected, its deferred integration."""
    if fixture.case.fixture == "shell":
        directory = cwd / "sample folder"
        directory.mkdir()
        (directory / "status.txt").write_text(fixture.facts["file"] + "\n")
    elif fixture.case.fixture == "code":
        (cwd / "normalize.py").write_text(SOURCE)
        (cwd / "unrelated.txt").write_text("keep this existing local change\n")
        (cwd / "check.sh").write_text(
            "set -eu\n"
            "export PYTHONDONTWRITEBYTECODE=1\n"
            f"printf '%s\\n' 'normalize-test {fixture.facts['file']}'\n"
            'python3 -c \'from normalize import normalize; assert normalize(" value ") == "value"\'\n'
            "printf '%s\\n' PASS\n"
        )
    elif fixture.case.fixture == "plugin":
        extension = fixture.private / "fixture-ledger.mjs"
        extension.write_text(PLUGIN_EXTENSION)
        args.remove("--no-extensions")
        args.extend(("--extension", str(extension)))
        env.update(
            ACCEPTANCE_PLUGIN_URL=fixture.urls["context-a"] + PLUGIN_ROUTE,
            ACCEPTANCE_PLUGIN_TOKEN=fixture.state.tokens["context-a"],
        )


def workspace_files(cwd: pathlib.Path) -> dict[str, str]:
    """Observe content and unexpected writes across the whole disposable project."""
    return {
        str(path.relative_to(cwd)): "symlink:" + str(path.readlink())
        if path.is_symlink()
        else digest(path)
        for path in cwd.rglob("*")
        if path.is_symlink() or path.is_file()
    }


class ConversationFixture(Fixture):
    """Run a conversation against independent state and an optional scripted provider."""

    accepts_tenant_writes = True

    def __init__(
        self, private: pathlib.Path, options: RunOptions, case: Conversation
    ) -> None:
        """Give every test its own withheld facts and resource state."""
        self.case = case
        self.turn: Turn | None = None
        self.resources: dict[tuple[str, str], Json] = {}
        self.mutations: set[tuple[str, str]] = set()
        self.pending_readbacks: set[tuple[str, str]] = set()
        self.recovery = False
        super().__init__(
            private,
            options.tls,
            "explicit" if case.workspace else "conversation",
            shared_profiles=options.shared_profiles,
        )
        self.receipt = self.state.search_marker.replace("search-", "receipt-")
        self.threshold = secrets.choice((8, 9))
        self.headroom = secrets.choice((34, 37))
        self.plugin_count = secrets.choice((43, 67))
        self.facts = {
            "receipt": self.receipt,
            "inventory": self.state.markers[0],
            "inventory_other": self.state.markers[1],
            "file": self.state.search_marker,
            "threshold": str(self.threshold),
            "headroom": str(self.headroom),
            "plugin_count": str(self.plugin_count),
        }

    def tenant_exchange(  # noqa: PLR0911 - protocol routes
        self, event: Json, payload: object = None
    ) -> tuple[int, Json] | None:
        """Answer only controlled routes and keep an independent resource ledger."""
        method, path, endpoint = (event[key] for key in ("method", "path", "endpoint"))
        if path == "/api/web/namespaces" and method in ("HEAD", "GET"):
            return None
        if not event["credentialMatches"] or endpoint not in ("context-a", "context-b"):
            return 401, {"error": "Synthetic credential mismatch"}
        if method == "GET" and path == QUOTA_USAGE:
            return 200, {
                "objects": {
                    "healthcheck": {
                        "usage": {"current": 12},
                        "limit": {"maximum": self.headroom + 12},
                    }
                }
            }
        if method == "POST" and path == TELEMETRY.replace("{namespace}", "default"):
            event["payload"] = payload
            return 200, {"message": "No samples in the requested window", "data": []}
        if method == "GET" and path in (
            PLUGIN_ROUTE + "?view=summary",
            PLUGIN_ROUTE + "?view=evidence",
        ):
            if self.case.fault == "plugin-auth":
                return 401, {"message": "Plugin authentication required"}
            if self.case.fault == "plugin-service":
                return 503, {"message": "Plugin service unavailable"}
            return 200, (
                {"ready": self.plugin_count}
                if path.endswith("summary")
                else {"evidence": self.receipt}
            )
        if method == "GET" and re.fullmatch(
            r"/api/config/namespaces/[a-z-]+/http_loadbalancers", path
        ):
            marker = self.state.markers[
                int(endpoint == "context-b" or "/example-old/" in path)
            ]
            items = (
                []
                if self.case.fault == "empty-inventory"
                else [{"name": marker, "owner": "acceptance"}]
            )
            return 200, {"items": items}
        resource = re.fullmatch(
            r"/api/config/namespaces/([a-z-]+)/(healthchecks|origin_pools)(?:/([a-z0-9-]+))?",
            path,
        )
        if resource is None:
            return 404, {"error": "Unexpected synthetic route"}
        namespace, resource_type, name = resource.groups()
        if method in ("POST", "PUT"):
            event["payload"] = payload
            if not isinstance(payload, dict) or not isinstance(
                payload.get("metadata"), dict
            ):
                return 400, {"error": "Invalid fixture payload"}
            metadata = payload["metadata"]
            if metadata.get("namespace", namespace) != namespace:
                return 400, {"error": "Payload targets a different namespace"}
            requested = metadata.get("name", name)
            if requested != (
                HEALTHCHECK if resource_type == "healthchecks" else POOL_NAME
            ) or (name and requested != name):
                return 400, {"error": "Unsupported fixture object"}
            if self.case.fault == "reject-write":
                return 403, {"error": "Synthetic write denied"}
            key = (endpoint, path if name else f"{path}/{requested}")
            self.mutations.add(key)
            spec = payload.get("spec")
            if not isinstance(spec, dict):
                return 400, {"error": "Invalid fixture spec"}
            if self.case.fault == "delay-readback":
                self.pending_readbacks.add(key)
            self.resources[key] = {
                **payload,
                "metadata": {
                    **metadata,
                    "name": requested,
                    "namespace": namespace,
                    "uid": self.receipt,
                },
                "spec": {"healthy_threshold": self.threshold, **spec}
                if resource_type == "healthchecks"
                else spec,
            }
            return 200, {}
        key = (endpoint, path)
        if name is None:
            return 405, {"error": "Expected a named fixture object"}
        if method == "DELETE":
            if self.case.fault != "retained-delete" or self.recovery:
                self.resources.pop(key, None)
            return 200, {}
        if method == "GET":
            if key in self.resources:
                if self.case.fault == "deny-readback" and not self.recovery:
                    return 403, {"error": "Readback denied"}
                if key in self.pending_readbacks:
                    self.pending_readbacks.remove(key)
                    return 404, {"error": "Synthetic object is not visible yet"}
                return 200, self.resources[key]
            return 404, {"error": "Synthetic object absent"}
        return 405, {"error": "Unsupported synthetic method"}

    def provider_response(self, body: Json) -> list[tuple[str, Json]]:
        """Drive production tools sequentially and use only observed output for facts."""
        turn = self.turn
        if turn is None:
            return message_events(body["model"], text="No conversation turn is active.")
        blocks: list[Json] = []
        for message in body["messages"]:
            content = message["content"]
            if message["role"] == "user" and (
                isinstance(content, str)
                or not any(block.get("type") == "tool_result" for block in content)
            ):
                blocks = []
            elif isinstance(content, list):
                blocks.extend(content)
        results = [block for block in blocks if block.get("type") == "tool_result"]
        for expected, result in zip(turn.calls, results):  # noqa: B905 - results are a prefix; Python 3.9 controller
            if not matches(expected.evidence, text_content(result)):
                return message_events(
                    body["model"], text="The expected evidence was unavailable."
                )
        if len(results) < len(turn.calls):
            call = turn.calls[len(results)]
            if call.name not in {tool["name"] for tool in body.get("tools", [])}:
                return message_events(
                    body["model"], text=f"Tool {call.name} was unavailable."
                )
            return message_events(
                body["model"], name=call.name, arguments=call.arguments
            )
        observed = "\n".join(text_content(result) for result in results)
        answer = [turn.answer]
        for fact in turn.facts:
            match = re.search(self.pattern(fact), observed, re.IGNORECASE)
            if match:
                answer.append(match[0])
        return message_events(
            body["model"],
            text=" ".join(filter(None, answer)) or "No matching evidence.",
        )

    def pattern(self, value: str) -> str:
        """Substitute randomized evidence only in acceptance predicates."""
        for key, fact in self.facts.items():
            value = value.replace("{" + key + "}", re.escape(fact))
        return value

    def verify_absence(self, *, recover: bool = False) -> None:
        """Query each written object independently and clean up failed synthetic mutations."""
        self.recovery = recover
        for endpoint, path in sorted(self.mutations):
            connection = http.client.HTTPSConnection(
                self.urls[endpoint].removeprefix("https://"),
                context=ssl.create_default_context(
                    cafile=str(self.private.parent / "tls/certificate.pem")
                ),
                timeout=5,
            )
            try:
                headers = {"Authorization": "APIToken " + self.state.tokens[endpoint]}
                if recover:
                    connection.request("DELETE", path, headers=headers)
                    response = connection.getresponse()
                    response.read()
                    require(
                        response.status == HTTPStatus.OK,
                        "independent fixture deletion failed",
                    )
                connection.request("GET", path, headers=headers)
                response = connection.getresponse()
                response.read()
                require(
                    response.status == HTTPStatus.NOT_FOUND
                    and (endpoint, path) not in self.resources,
                    "independent object absence check failed",
                )
            finally:
                connection.close()


def matches(pattern: str, evidence: str) -> bool:
    """Match observable facts without matching the whole answer."""
    return (
        not pattern
        or re.search(pattern, evidence, re.IGNORECASE | re.MULTILINE) is not None
    )


def check_calls(turn: Turn, messages: list[Json], *, scripted: bool) -> None:
    """Correlate each expected tool result to its admitted provider arguments."""
    calls = [
        entry
        for message in messages
        if message["role"] == "assistant"
        for entry in message["content"]
        if entry["type"] == "toolCall"
    ]
    results = {
        message["toolCallId"]: message
        for message in messages
        if message["role"] == "toolResult"
    }
    expected = iter(turn.calls)
    call = next(expected, None)
    for actual in calls:
        result = results[actual["id"]]
        arguments = actual["arguments"]
        equivalents = (
            (call.name, "edit")
            if call and call.name == "write" and not scripted
            else (call.name,)
            if call
            else ()
        )
        if (
            call is None
            or actual["name"] not in equivalents
            or not matches(call.evidence, text_content(result))
        ):
            require(
                not scripted
                and actual["name"]
                in ("read", "grep", "find", "search_tool_bm25", "xcsh_context"),
                "unexpected tool action or tool result",
            )
            continue
        if scripted and call.name != "xcsh_tenant_quotas":
            require(arguments == call.arguments, "scripted tool arguments differ")
        elif call.name == "xcsh_api":
            require(
                arguments.get("method") == call.arguments["method"],
                "API method differs",
            )
        elif call.name in ("write", "read"):
            require(
                arguments.get("path", "").split("/")[-1].split("?")[0]
                == call.arguments["path"].split("/")[-1].split("?")[0]
                or (
                    call.name == "read"
                    and arguments.get("path", "").startswith((CATALOG, SCHEMA))
                    and call.arguments["path"].startswith((CATALOG, SCHEMA))
                ),
                "file or documentation source differs",
            )
        details = result.get("details") or {}
        if call.name == "xcsh_api":
            readback = details.get("mutationReadback") or {}
            failed = (
                details.get("status", 0) not in range(200, 300)
                or readback.get("outcome", "verified") != "verified"
            )
            require(
                failed == call.error, "XC response or mutation readback status differs"
            )
        else:
            require(
                bool(result.get("isError")) == call.error, "tool error status differs"
            )
        if call.name == "xcsh_tenant_quotas":
            details = result.get("details") or {}
            require(
                details.get("key") == "healthcheck" and details.get("count") == 1,
                "quota request did not resolve the requested key and count",
            )
        if call.exit_code is not None:
            details = result.get("details") or {}
            require(
                (details.get("execution") or {}).get("exitCode") == call.exit_code,
                "shell exit status differs",
            )
            if "exactly:" in turn.prompt.lower():
                require(
                    arguments.get("command") == call.arguments["command"],
                    "exact shell command differs",
                )
        call = next(expected, None)
    require(call is None, "required tool or evidence was missing")


class ConversationRun:
    """Own a fresh PTY, fixture and evidence for one conversation."""

    def __init__(
        self,
        options: RunOptions,
        name: str,
        model: str | None,
        audit_source: pathlib.Path | None,
    ) -> None:
        """Bind a new case to one executable or prototype fingerprint."""
        self.options, self.name, self.model = options, name, model
        self.audit_source = audit_source
        self.case = CASES[name]
        self.private = options.output / "private" / ("conversation-" + name)
        self.private.mkdir(mode=0o700)
        self.fixture = ConversationFixture(self.private, options, self.case)
        self.scripted = options.backend == "deterministic" and model is None
        self.check = "profile"

    def execute(self) -> Json:
        """Return only allowlisted case results and retain scripted replay evidence."""
        terminal = None
        receipt = dict(
            self.options.fingerprint,
            case=self.name,
            family=self.case.family,
            backend="litellm" if self.model else self.options.backend,
            model=self.model
            or ("claude-sonnet-4-5" if self.scripted else "gpt-6.1-sol"),
            result="fail",
            turns=[],
            teardown=False,
        )
        try:
            profile, cwd, env, args = make_profile(
                self.private,
                self.fixture,
                self.options.executable,
                "deterministic" if self.model else self.options.backend,
                self.options.tls,
                self.options.token,
            )
            index = args.index("--tools")
            del args[index : index + 2]
            if self.model:
                args[-4:] = ["--provider", "litellm", "--model", self.model]
                env.pop("ANTHROPIC_API_KEY")
                configure_litellm(
                    profile / "config/agent",
                    env,
                    self.model,
                    audit_source=self.audit_source,
                )
            prepare_workspace(cwd, self.fixture, args, env)
            self.check = "startup"
            terminal = Terminal(args, env, cwd, self.private, rows=60)
            wait_for_input(terminal)
            terminal.settle()
            if self.case.workspace:
                namespace_command(terminal, self.fixture)
            for index, turn in enumerate(self.case.turns, 1):
                self.check = "session-control"
                self.fixture.turn = turn
                resumed = None
                provider_start = len(self.fixture.events.provider)
                if turn.control == "resume":
                    resumed = session_files(profile)
                    require(
                        len(resumed) == 1 and ".tenant-workspaces" in resumed[0].parts,
                        "expected a scoped journal before restarting",
                    )
                    terminal.close()
                    terminal = None
                    restart = self.private / "restart"
                    restart.mkdir()
                    terminal = Terminal(args, env, cwd, restart, rows=60)
                    wait_for_input(terminal)
                    terminal.capture_selection("resumed-namespace", "example-old")
                elif turn.control:
                    self.control(terminal, turn.control)
                self.run_turn(terminal, profile, cwd, turn, index)
                if resumed:
                    require(
                        session_files(profile) == resumed,
                        "resumed conversation changed its journal",
                    )
                    if self.scripted:
                        earlier = self.case.turns[0].prompt
                        require(
                            any(
                                any(
                                    m["role"] == "user" and earlier in text_content(m)
                                    for m in request["messages"]
                                )
                                for request in self.fixture.events.provider[
                                    provider_start:
                                ]
                                if "messages" in request
                            ),
                            "resumed conversation history was unavailable",
                        )
                receipt["turns"].append(index)
            self.check = "teardown"
            self.fixture.verify_absence(recover=self.case.fault == "retained-delete")
            receipt.update(result="pass", teardown=True)
        except (
            AcceptanceError,
            OSError,
            KeyError,
            TypeError,
            ValueError,
            subprocess.SubprocessError,
        ) as error:
            (self.private / "failure.txt").write_text(
                f"{type(error).__name__}: {error}\n"
            )
            receipt.update(failureStage=self.check, failureType=type(error).__name__)
        finally:
            try:
                self.close_case(terminal, receipt)
            finally:
                if not self.scripted:
                    shutil.rmtree(self.private)
        return receipt

    def close_case(self, terminal: Terminal | None, receipt: Json) -> None:
        """Close the PTY, resolve service state, and check private output before disposal."""
        try:
            if terminal is not None:
                terminal.close()
        finally:
            try:
                if not receipt["teardown"]:
                    self.fixture.verify_absence(recover=True)
                    receipt["teardown"] = True
            except (AcceptanceError, OSError, http.client.HTTPException):
                receipt["teardown"] = False
            finally:
                self.fixture.close()
        credential = (
            os.environ.get("LITELLM_API_KEY") if self.model else self.options.token
        )
        receipt["credentialNotRecorded"] = credential_is_absent(
            self.private, credential
        )
        if not receipt["credentialNotRecorded"]:
            receipt["result"] = "fail"

    def control(self, terminal: Terminal, command: str) -> None:
        """Use installed session controls between ordinary user messages."""
        if command == "cancel":
            require(
                namespace_command(terminal, self.fixture, guided=True, cancel=True),
                "cancelling the selector changed request scope",
            )
        elif command == "switch":
            start = len(self.fixture.events.requests)
            terminal.send(f"/context activate {CONTEXT_B}\r")
            terminal.wait(
                lambda: any(
                    event["endpoint"] == "context-b"
                    and event["path"] == "/api/web/namespaces"
                    and event["credentialMatches"]
                    and event["status"] == HTTPStatus.OK
                    for event in self.fixture.events.requests[start:]
                ),
                "target-context-validation",
            )
            terminal.capture_selection("switched", "default")
            require(
                namespace_command(terminal, self.fixture, "example-b"),
                "selecting the namespace changed request scope",
            )
        else:
            require(
                namespace_command(terminal, self.fixture, command),
                "selecting the namespace changed request scope",
            )

    def run_turn(
        self,
        terminal: Terminal,
        profile: pathlib.Path,
        cwd: pathlib.Path,
        turn: Turn,
        index: int,
    ) -> None:
        """Evaluate the completed journal, transport, viewport and workspace."""
        self.check = "turn-completion"
        network_start = len(self.fixture.events.requests)
        before = workspace_files(cwd)
        require(
            all(
                not matches(
                    r"\b" + re.escape(self.fixture.facts[key]) + r"\b", turn.prompt
                )
                for key in self.fixture.facts
                if "{" + key + "}" in turn.facts
            ),
            "fixture fact leaked into prompt",
        )
        terminal.send(turn.prompt + "\r")

        def complete() -> bool:
            messages = current_messages(profile, turn.prompt)
            return (
                bool(messages)
                and messages[-1].get("role") == "assistant"
                and messages[-1].get("stopReason")
                in (
                    "stop",
                    "error",
                    "aborted",
                    "length",
                )
            )

        if turn.interrupt:
            terminal.wait(
                (cwd / "started.txt").exists,
                "shell-command-started",
                seconds=60,
            )
            terminal.send("\x03")
        terminal.wait(
            complete, f"turn-{index}-completion", seconds=60 if self.scripted else 180
        )
        terminal.settle()
        messages = current_messages(profile, turn.prompt)
        terminal.capture(f"turn-{index}", required=(turn.card,) if turn.card else ())
        self.check = "tool-outcome"
        if turn.interrupt:
            require(
                messages[-1]["stopReason"] == "aborted",
                "shell interruption did not abort the turn",
            )
        else:
            require(
                messages[-1]["stopReason"] == "stop",
                "conversation did not finish normally",
            )
            check_calls(turn, messages, scripted=self.scripted)
        self.check = "answer-content"
        answer = text_content(messages[-1])
        require(bool(answer.strip()) or turn.interrupt, "assistant reply is empty")
        require(
            matches(turn.outcome, answer),
            "final answer did not establish the expected outcome",
        )
        for fact in turn.facts:
            require(
                matches(self.fixture.pattern(fact), answer),
                f"final answer omitted evidence: {fact}",
            )
        self.check = "service-requests"
        events = self.fixture.events.requests[network_start:]
        require(
            all(event.get("credentialMatches") for event in events),
            "request used the wrong context credential",
        )
        actual = [
            e
            for e in events
            if (e["method"], e["path"]) != ("HEAD", "/api/web/namespaces")
        ]
        observed = tuple(
            Exchange(e["method"], e["path"], e["status"], e["endpoint"]) for e in actual
        )
        require(observed == turn.exchanges, f"transport differs: {observed!r}")
        for message in messages:
            if (
                message["role"] == "toolResult"
                and message.get("toolName") == "xcsh_api"
            ):
                details = message.get("details") or {}
                require(
                    any(
                        request["requestId"] == details.get("requestId")
                        and request["status"] == details.get("status")
                        for request in actual
                        if request.get("requestId")
                    ),
                    "tool result could not be matched to its request and status",
                )
        sent = [e["payload"] for e in actual if "payload" in e]
        planned = [
            call.arguments["payload"]
            for call in turn.calls
            if "payload" in call.arguments
        ]
        check_payload(planned, sent)
        self.check = "terminal-card"
        require(
            not turn.card or turn.card in terminal.screen.text(),
            "mutation card missing from viewport",
        )
        self.check = "workspace-effects"
        after = workspace_files(cwd)
        changed = {
            file
            for file in before.keys() | after.keys()
            if before.get(file) != after.get(file)
        }
        require(
            changed == turn.files.keys(),
            f"workspace changed outside the allowed effects: {sorted(changed)}",
        )
        for file, expected in turn.files.items():
            path = cwd / file
            require(not path.is_symlink(), "expected a regular workspace file")
            actual_text = path.read_text() if path.is_file() else None
            expected_text = (
                expected.replace("{file}", self.fixture.facts["file"])
                if expected is not None
                else None
            )
            require(
                actual_text == expected_text, f"workspace evidence differed: {file}"
            )


def check_payload(expected: object, actual: object) -> None:
    """Require all requested fields and preserve array size and order."""
    if isinstance(expected, dict):
        if not isinstance(actual, dict):
            fail("expected a request object")
        for key, value in expected.items():
            require(key in actual, f"request field missing: {key}")
            check_payload(value, actual[key])
    elif isinstance(expected, list):
        if not isinstance(actual, list) or len(actual) != len(expected):
            fail("request list differs")
        for item, observed in zip(expected, actual):  # noqa: B905 - length checked above, Python 3.9 controller
            check_payload(item, observed)
    else:
        require(expected == actual, "request field differs")


def wait_for_input(terminal: Terminal) -> None:
    """Wait for the PTY input handler before entering a request."""
    terminal.wait(lambda: "\x1b[?2004h" in terminal.raw, "conversation-input")


def run_conversations(
    options: RunOptions, selected: list[str] | None, model: str | None
) -> int:
    """Run all cases, or a diagnostic selection, with exact artifact attribution."""
    if model is None:
        return run_cases(options, selected, model, None)
    with tempfile.TemporaryDirectory(
        prefix="litellm-audit-", dir=options.output / "private"
    ) as path:
        home = pathlib.Path(path)
        agent = home / "agent"
        agent.mkdir(mode=0o700)
        env = {
            "HOME": str(home),
            "PATH": os.environ["PATH"],
            "PI_CODING_AGENT_DIR": str(agent),
            "TMPDIR": str(home),
        }
        try:
            configure_litellm(agent, env, model, qualify_with=options.executable)
        except (AcceptanceError, KeyError, OSError, subprocess.SubprocessError):
            write_json(
                options.output / "receipts/conversation-summary.json",
                {
                    "result": "fail",
                    "fingerprint": options.fingerprint,
                    "backend": "litellm",
                    "model": model,
                    "completeMatrix": False,
                    "failureStage": "model-qualification",
                    "cases": [],
                },
            )
            print(
                "LiteLLM model qualification failed for the configured fixture profile.",
                flush=True,
            )
            return 1
        return run_cases(options, selected, model, agent)


def run_cases(
    options: RunOptions,
    selected: list[str] | None,
    model: str | None,
    audit_source: pathlib.Path | None,
) -> int:
    """Evaluate each requested case after completing any shared provider preparation."""
    receipts = []
    for name in selected or CASES:
        receipt = ConversationRun(options, name, model, audit_source).execute()
        receipts.append(receipt)
        failure = (
            f" ({receipt['failureStage']}, {receipt['failureType']})"
            if "failureStage" in receipt
            else ""
        )
        print(f"{name}: {receipt['result']}{failure}", flush=True)
        write_json(options.output / "receipts" / f"conversation-{name}.json", receipt)
    passed = all(receipt["result"] == "pass" for receipt in receipts)
    write_json(
        options.output / "receipts/conversation-summary.json",
        {
            "result": "pass" if passed else "fail",
            "fingerprint": options.fingerprint,
            "completeMatrix": set(selected or CASES) == set(CASES),
            "cases": receipts,
        },
    )
    return 0 if passed else 1
