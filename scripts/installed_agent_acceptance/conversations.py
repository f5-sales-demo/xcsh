"""Exercise installed xcsh conversations against controlled services and workspaces."""

from __future__ import annotations

import http.client
import json
import os
import pathlib
import re
import secrets
import shutil
import subprocess
import tempfile
from collections import Counter
from dataclasses import replace
from http import HTTPStatus
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

from .common import (
    CONTEXT_B,
    AcceptanceError,
    Json,
    fail,
    require,
    text_content,
    write_json,
)
from .conversation_cases import (
    CASES,
    CATALOG,
    QUOTA_USAGE,
    RECONCILED_WRITE,
    SCHEMA,
    UNVERIFIED_WRITE,
    CardEvidence,
    Exchange,
    Turn,
)
from .conversation_diagnostics import describe_provider_turn
from .conversation_fixture import (
    ConversationFixture,
    check_workspace,
    extra_named_probe,
    implicit_namespace_probe,
    matches,
    prepare_workspace,
    workspace_files,
)
from .credentials import credential_is_absent
from .profiles import (
    make_profile,
    namespace_command,
    session_files,
)
from .quota import configure_litellm, current_messages
from .terminal import Terminal
from .xc_api_cases import (
    CASE_NAMES,
    CRUD_CASES,
    CatalogCase,
    catalog_case,
)
from .xc_api_fixture import CatalogFixture
from .xc_api_mutation_cases import check_certificate_completion, replay_call_arguments
from .xc_api_prompts import WHO

if TYPE_CHECKING:
    from .scenarios import RunOptions

AVAILABLE_CASES = (*CASES, *(f"xc-api-{name}" for name in CASE_NAMES))
STOCK_CASES = tuple(name for name in AVAILABLE_CASES if name != "xc-api-patch-fixture")


def confirmed_absent_delete(result: Json) -> bool:
    """Recognize a successful DELETE no-op verified by a named GET."""
    details = result.get("details") or {}
    preflight = details.get("mutationPreflight") or {}
    return (
        not result.get("isError")
        and details.get("method") == "DELETE"
        and details.get("writeAttempted") is False
        and details.get("status") == HTTPStatus.NOT_FOUND
        and preflight.get("status") == HTTPStatus.NOT_FOUND
        and preflight.get("outcome") == "absent"
    )


def check_calls(
    turn: Turn,
    messages: list[Json],
    *,
    scripted: bool,
    events: list[Json] | None = None,
    approved_arguments: Json | None = None,
) -> int | None:
    """Correlate each expected tool result to its admitted provider arguments."""
    calls = [
        entry
        for message in messages
        if message["role"] == "assistant"
        for entry in message["content"]
        if entry["type"] == "toolCall"
    ]
    if turn.strict_mutation:
        api_calls = [entry for entry in calls if entry["name"] == "xcsh_api"]
        require(
            len(api_calls) == 1
            and api_calls[0]["arguments"].get("method")
            == turn.calls[0].arguments["method"],
            "mutation turn must issue one model mutation and zero model GETs",
        )
    results = {
        message["toolCallId"]: message
        for message in messages
        if message["role"] == "toolResult"
    }
    expected = iter(turn.calls)
    call = next(expected, None)
    extra_read = None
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
        wrong_method = (
            not scripted
            and call is not None
            and call.name == actual["name"] == "xcsh_api"
            and arguments.get("method") != call.arguments["method"]
        )
        if (
            call is None
            or actual["name"] not in equivalents
            or not matches(call.evidence, text_content(result))
            or wrong_method
        ):
            if (
                not scripted
                and call is not None
                and extra_read is None
                and events is not None
            ):
                extra_read = extra_named_probe(turn, actual, result, events)
                if extra_read is not None:
                    continue
            require(
                not scripted
                and actual["name"]
                in ("read", "grep", "find", "search_tool_bm25", "xcsh_context"),
                "unexpected tool action or tool result",
            )
            continue
        if scripted and call.name != "xcsh_tenant_quotas":
            require(
                arguments
                == (
                    approved_arguments
                    if "mutationProposalId" in arguments
                    else replay_call_arguments(call, results[calls[0]["id"]])
                ),
                "scripted tool arguments differ",
            )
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
            create = details.get("createOutcome")
            if create:
                failed = create["outcome"] not in ("created", "duplicate")
            else:
                readback = details.get("mutationReadback") or {}
                failed = (
                    bool(result.get("isError"))
                    if arguments.get("creator") == "connected-account"
                    else not confirmed_absent_delete(result)
                    and not (
                        not result.get("isError")
                        and details.get("writeAttempted") is False
                        and text_content(result).startswith(RECONCILED_WRITE)
                    )
                    and (
                        details.get("writeAttempted") is False
                        or details.get("status", 0) not in range(200, 300)
                        or readback.get("outcome", "verified") != "verified"
                    )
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
    return extra_read


def mutation_receipt(turn: Turn, index: int) -> Json:
    """Summarize the model, exact wire sequence and cards checked in a passed turn."""
    return {
        "turn": index,
        "modelMutationCalls": 1,
        "modelVerificationGets": 0,
        "requests": [
            {"method": item.method, "status": item.status} for item in turn.exchanges
        ],
        "collapsedCard": True,
        "expandedCard": True,
    }


class ToolOutcomeMismatchError(AcceptanceError):
    """A tool result failed the conversation predicate."""

    def __init__(self) -> None:
        """Keep the receipt error generic."""
        super().__init__("tool result did not meet the expected contract")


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
        self.case = (
            catalog_case(name.removeprefix("xc-api-"), secrets.token_hex(4))
            if name.startswith("xc-api-")
            else CASES[name]
        )
        self.private = options.output / "private" / ("conversation-" + name)
        self.private.mkdir(mode=0o700)
        self.fixture = (
            CatalogFixture(self.private, options, self.case)
            if isinstance(self.case, CatalogCase)
            else ConversationFixture(self.private, options, self.case)
        )
        self.scripted = options.backend == "deterministic" and model is None
        self.check = "profile"
        self.provider_diagnostic: Json | None = None

    def execute(self) -> Json:
        """Return only allowlisted case results and retain scripted replay evidence."""
        terminal = None
        named_probe_turns = []
        receipt = dict(
            self.options.fingerprint,
            case=self.name,
            family=self.case.family,
            backend="litellm" if self.model else self.options.backend,
            model=self.model
            or ("litellm/anthropic" if self.scripted else "gpt-6.1-sol"),
            result="fail",
            turns=[],
            teardown=False,
        )
        try:
            profile, cwd, env, args = self.prepare_profile()
            self.check = "startup"
            terminal = Terminal(args, env, cwd, self.private, rows=60)
            wait_for_input(terminal)
            self.select_workspace(terminal)
            for index, turn in enumerate(self.case.turns, 1):
                self.check = "session-control"
                self.provider_diagnostic = None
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
                    terminal = Terminal(
                        [*args, f"--resume={resumed[0]}"], env, cwd, restart, rows=60
                    )
                    wait_for_input(terminal)
                    terminal.capture_selection("resumed-namespace", "example-old")
                elif turn.control:
                    self.control(terminal, turn.control)
                named_probe, approved = self.run_turn(
                    terminal, profile, cwd, turn, index
                )
                if named_probe:
                    named_probe_turns.append(index)
                if approved:
                    receipt.setdefault("approvedMutationTurns", []).append(index)
                check_certificate_completion(
                    terminal,
                    profile,
                    turn,
                    self.fixture.events.requests,
                    enabled=self.scripted and self.case.fault == "auto-cert-job",
                )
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
                if turn.strict_mutation:
                    receipt.setdefault("mutationTurns", []).append(
                        mutation_receipt(turn, index)
                    )
                receipt["turns"].append(index)
            self.check = "teardown"
            if isinstance(self.fixture, CatalogFixture):
                self.fixture.verify_replacement_preserved()
            if self.case.fault == "creator":
                require(
                    any(
                        request["method"] == "GET"
                        and request["path"] == WHO
                        and request["credentialMatches"]
                        and request["status"] == HTTPStatus.OK
                        for request in self.fixture.events.requests
                    ),
                    "creator fixture lacked verified connected-account identity",
                )
            self.fixture.verify_absence(
                recover=self.case.fault
                in (
                    "retained-delete",
                    "replace-lb",
                    "resume-replacement",
                    "write-mismatch",
                    *CRUD_CASES,
                )
            )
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
                f"{type(error).__name__}: {error.__cause__ or error}\n"
            )
            receipt.update(failureStage=self.check, failureType=type(error).__name__)
            if self.provider_diagnostic is not None:
                receipt["providerDiagnostic"] = self.provider_diagnostic
        finally:
            try:
                self.close_case(terminal, receipt)
            finally:
                if not self.scripted:
                    shutil.rmtree(self.private)
        if named_probe_turns:
            receipt["acceptedNamedProbeTurns"] = named_probe_turns
        return receipt

    def prepare_profile(
        self,
    ) -> tuple[pathlib.Path, pathlib.Path, dict[str, str], list[str]]:
        """Create the throwaway profile and bind its provider and tool scope."""
        profile, cwd, env, args = make_profile(
            self.private,
            self.fixture,
            self.options.executable,
            "deterministic" if self.model else self.options.backend,
            self.options.tls,
            self.options.token,
            scripted_family=self.scripted,
        )
        index = args.index("--tools")
        if isinstance(self.fixture, CatalogFixture):
            args[index + 1] = "xcsh_api,read,xcsh_context"
            if self.case.fault == "auto-cert-job":
                args[index + 1] += ",domain_challenge_pending"
        else:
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
        return profile, cwd, env, args

    def select_workspace(self, terminal: Terminal) -> None:
        """Select the fixture's workspace before sending the first prompt."""
        terminal.settle()
        if self.case.workspace:
            namespace = (
                self.case.namespace if isinstance(self.case, CatalogCase) else "default"
            )
            namespace_command(terminal, self.fixture, namespace)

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
                namespace_command(
                    terminal, self.fixture, "example-b", endpoint="context-b"
                ),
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
    ) -> tuple[bool, bool]:
        """Verify the turn and report its admitted named probe and review, if any."""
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

        def complete(prompt: str) -> bool:
            messages = current_messages(profile, prompt)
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
            if self.case.fault == "cancel":
                target = turn.exchanges[0]
                terminal.wait(
                    lambda: any(
                        event["method"] == target.method
                        and event["path"] == target.path
                        for event in self.fixture.events.requests[network_start:]
                    ),
                    "xc-api-request-dispatched",
                    seconds=30,
                )
            else:
                terminal.wait(
                    (cwd / "started.txt").exists,
                    "shell-command-started",
                    seconds=60,
                )
            terminal.send("\x03")
        terminal.wait(
            lambda: complete(turn.prompt),
            f"turn-{index}-completion",
            seconds=60 if self.scripted else 180,
        )
        terminal.settle()
        messages = current_messages(profile, turn.prompt)
        events = self.fixture.events.requests[network_start:]
        approved_arguments = None
        preview_probe = None
        if self.scripted:
            self.check = "mutation-review"
            review = self.prepare_approval(terminal, turn, messages, events, index)
            if review is not None:
                approval, approved_arguments, messages, preview_probe = review
                try:
                    terminal.send(approval + "\r")
                    terminal.wait(
                        lambda: complete(approval), f"turn-{index}-approval", seconds=60
                    )
                    terminal.settle()
                    messages.extend(current_messages(profile, approval))
                    events = self.fixture.events.requests[network_start:]
                finally:
                    self.fixture.approved_calls = None
                    self.fixture.prior_review_evidence = ""
        if not self.scripted:
            self.provider_diagnostic = describe_provider_turn(turn, messages, events)
        card = (
            turn.card
            if isinstance(turn.card, CardEvidence)
            else CardEvidence(
                turn.card, ("Before", "Write", "After") if self.case.disclosure else ()
            )
        )
        terminal.capture(
            f"turn-{index}", required=(card.outcome,) if card.outcome else ()
        )
        self.check = "tool-outcome"
        extra_read = None
        if turn.interrupt:
            require(
                messages[-1]["stopReason"] == "aborted",
                "interruption did not abort the turn",
            )
        else:
            require(
                messages[-1]["stopReason"] == "stop",
                "conversation did not finish normally",
            )
            try:
                extra_read = check_calls(
                    turn,
                    messages,
                    scripted=self.scripted,
                    events=events,
                    approved_arguments=approved_arguments,
                )
            except AcceptanceError as error:
                raise ToolOutcomeMismatchError from error
        self.check = "answer-content"
        answer = text_content(messages[-1])
        require(bool(answer.strip()) or turn.interrupt, "assistant reply is empty")
        require(
            matches(turn.outcome, answer),
            "final answer did not establish the expected outcome",
        )
        facts = [matches(self.fixture.pattern(fact), answer) for fact in turn.facts]
        if self.provider_diagnostic is not None:
            self.provider_diagnostic["answerFactsMatched"] = facts
        for position, fact in enumerate(turn.facts):
            require(facts[position], f"final answer omitted evidence: {fact}")
        self.check = "service-requests"
        check_exchanges(
            turn,
            messages,
            events,
            extra_read=extra_read,
            provider=not self.scripted,
            preview_probe=preview_probe,
        )
        self.check = "terminal-card"
        require(
            not card.outcome or card.outcome in terminal.screen.text(),
            "XC card missing from viewport",
        )
        if card.outcome and card.expanded:
            check_disclosure(terminal, card, index)
        self.check = "workspace-effects"
        check_workspace(cwd, before, turn, self.fixture.facts["file"])
        return extra_read is not None, approved_arguments is not None

    def prepare_approval(
        self,
        terminal: Terminal,
        turn: Turn,
        messages: list[Json],
        events: list[Json],
        index: int,
    ) -> tuple[str, Json, list[Json], int | None] | None:
        """Approve only the current exact proposal for the deterministic loopback fixture."""
        require(self.scripted, "only a deterministic case may simulate approval")
        proposals = [
            (message, message["details"]["mutationProposal"])
            for message in messages
            if message["role"] == "toolResult"
            and (message.get("details") or {}).get("mutationProposal")
        ]
        if not proposals:
            return None
        require(len(proposals) == 1, "expected one proposal from the preview turn")
        result, proposal = proposals[0]
        call_id = result["toolCallId"]
        calls = [
            part
            for message in messages
            if message["role"] == "assistant"
            for part in message["content"]
            if part["type"] == "toolCall"
        ]
        position = len(calls) - 1
        require(
            0 <= position < len(turn.calls) and calls[position]["id"] == call_id,
            "proposal did not stop the intended tool sequence",
        )
        expected = turn.calls[position]
        method = expected.arguments.get("method")
        write = next(
            (exchange for exchange in turn.exchanges if exchange.method == method), None
        )
        if write is not None:
            route, endpoint = write.path, write.endpoint
        else:
            quota = next(
                (
                    exchange
                    for exchange in turn.exchanges
                    if exchange.path == QUOTA_USAGE
                ),
                None,
            )
            require(
                method == "POST" and quota is not None,
                "unexpected proposal for a case without a planned write or quota check",
            )
            route, endpoint = expected.arguments["path"], quota.endpoint
        target, _, body = proposal["preview"].partition("\n")
        preview_method, _, url = target.partition(" ")
        target_url = urlsplit(url)
        approved_origin = f"{target_url.scheme}://{target_url.netloc}"
        preview_payload = None if body == "(no body)" else json.loads(body)
        require(
            expected.name == result["toolName"] == "xcsh_api"
            and not result.get("isError")
            and method in ("POST", "PUT", "DELETE", "PATCH")
            and method == preview_method
            and route == target_url.path
            and approved_origin == self.fixture.urls[endpoint]
            and preview_payload == preview_fixture_payload(expected.sent_payload)
            and result["details"]["writeAttempted"] is False,
            "proposal differs from the requested fixture change",
        )
        require(
            all(
                event.get("credentialMatches") and event["method"] in ("GET", "HEAD")
                for event in events
            ),
            "preview dispatched a write or used a different fixture credential",
        )
        proposal_id = proposal["id"]
        approval = proposal["approval"]
        require(
            re.fullmatch(r"[a-f0-9-]{36}", proposal_id) is not None
            and approval == f"Approve XC change {proposal_id}"
            and approval in terminal.screen.text(),
            "exact approval was not visible in the preview",
        )
        terminal.capture(f"turn-{index}-preview", required=(approval,))

        prefix = []
        for message in messages:
            if message["role"] == "toolResult" and message["toolCallId"] == call_id:
                continue
            if message["role"] == "assistant":
                prefix.append(
                    {
                        **message,
                        "content": [
                            part
                            for part in message["content"]
                            if part["type"] != "toolCall" or part["id"] != call_id
                        ],
                    }
                )
            else:
                prefix.append(message)
        self.fixture.prior_review_evidence = "\n".join(
            text_content(message)
            for message in prefix
            if message["role"] == "toolResult"
        )
        arguments = {"method": method, "mutationProposalId": proposal_id}
        self.fixture.approved_calls = (
            replace(expected, arguments=arguments),
            *turn.calls[position + 1 :],
        )
        probe = None
        if events:
            path = route
            if method == "POST":
                path = f"{route}/{expected.arguments['payload']['metadata']['name']}"
            last = events[-1]
            if (
                last["method"] == "GET"
                and last["path"] == path
                and last["status"]
                == (HTTPStatus.NOT_FOUND if method == "POST" else HTTPStatus.OK)
            ):
                probe = len(events) - 1
        return approval, arguments, prefix, probe


def preview_fixture_payload(value: object) -> object:
    """Project the fixture's known redacted header onto the preview. The wire must match the full payload."""
    if isinstance(value, dict):
        return {
            key: "[Redacted]"
            if key == "default_header"
            else preview_fixture_payload(item)
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [preview_fixture_payload(item) for item in value]
    return value


def check_disclosure(terminal: Terminal, card: CardEvidence, index: int) -> None:
    """Click the painted arrow and verify the same row can collapse again."""

    def collapsed_arrow() -> tuple[int, str]:
        lines = terminal.screen.text().splitlines()
        return next(
            (
                (i, line)
                for i, line in reversed(list(enumerate(lines)))
                if i and "Show details" in line and card.outcome in lines[i - 1]
            ),
            (-1, ""),
        )

    row, line = collapsed_arrow()
    require(row >= 0, "collapsed card arrow was not painted")
    column = len(line) - len(line.lstrip())
    position = f"{column + 1};{row + 1}"
    click = f"\x1b[<0;{position}M\x1b[<0;{position}m"
    terminal.send(click)
    terminal.wait(
        lambda: "Hide details" in terminal.screen.text().splitlines()[row],
        "expanded-anchored-card",
    )
    terminal.settle()
    remaining = set(card.expanded)
    scrolled = False
    for page in range(12):
        screen = terminal.screen.text()
        visible = tuple(
            evidence
            for evidence in card.expanded
            if evidence in remaining and evidence in screen
        )
        require(
            all(value not in screen for value in card.hidden),
            "expanded card exposed private evidence",
        )
        terminal.capture(
            f"turn-{index}-expanded-{page + 1}", required=visible, forbidden=card.hidden
        )
        remaining.difference_update(visible)
        if not remaining:
            break
        terminal.send("\x1b[6~")
        terminal.settle()
        scrolled = True
    require(not remaining, f"expanded card omitted {sorted(remaining)!r}")
    if scrolled:
        terminal.send("\x0f")
        terminal.wait(
            lambda: collapsed_arrow()[0] >= 0,
            "collapsed-after-scrolling",
        )
    else:
        terminal.send(click)
        terminal.wait(
            lambda: "Show details" in terminal.screen.text().splitlines()[row],
            "collapsed-anchored-card",
        )
    terminal.send("\x1b")
    terminal.settle()


def check_exchanges(
    turn: Turn,
    messages: list[Json],
    events: list[Json],
    *,
    extra_read: int | None = None,
    provider: bool = False,
    preview_probe: int | None = None,
) -> None:
    """Compare transport events and correlate all XC tool results to requests."""
    require(
        all(event.get("credentialMatches") for event in events),
        "request used the wrong context credential",
    )
    context_lookup = (
        implicit_namespace_probe(turn, messages, events)
        if provider and not turn.strict_mutation
        else None
    )
    transport = [
        (index, event)
        for index, event in enumerate(events)
        if (event["method"], event["path"]) != ("HEAD", "/api/web/namespaces")
    ]
    checked = [
        (index, event)
        for index, event in transport
        if index not in (extra_read, context_lookup)
    ]
    if preview_probe is not None and len(checked) == len(turn.exchanges) + 1:
        checked = [(index, event) for index, event in checked if index != preview_probe]
    observed = tuple(
        Exchange(e["method"], e["path"], e["status"] or 0, e["endpoint"])
        for _, e in checked
    )
    arguments = turn.calls[0].arguments if len(turn.calls) == 1 else {}
    if arguments.get("creator") == "connected-account":
        observed = tuple(request for request in observed if request.path != WHO)
    check_wire_sequence(arguments, observed, turn.exchanges)
    actual = [event for _, event in transport]
    for message in messages:
        if message["role"] == "toolResult" and message.get("toolName") == "xcsh_api":
            correlate_wire_result(message, arguments, actual, observed)
    sent = [e["payload"] for e in actual if "payload" in e]
    planned = [
        call.sent_payload for call in turn.calls if call.sent_payload is not None
    ]
    if isinstance(turn.card, CardEvidence) and all(
        request.method == "GET" for request in turn.exchanges
    ):
        planned = []
    if not any(key in arguments for key in ("traffic", "trace", "audit")):
        check_payload(planned, sent)


def check_wire_sequence(
    arguments: Json, observed: tuple[Exchange, ...], expected: tuple[Exchange, ...]
) -> None:
    """Compare ordered requests, allowing concurrency only within one request group."""
    discovery = arguments.get("paths") == ["*"]
    batch = "paths" in arguments
    if discovery:
        ordered = verify_discovery(arguments["params"]["namespace"], observed)
    elif batch:
        count = len(arguments["paths"])
        ordered = Counter(observed[:count]) == Counter(expected[:count]) and Counter(
            observed[count:]
        ) == Counter(expected[count:])
    elif "trace" in arguments:
        ordered = Counter(observed) == Counter(expected)
    elif "traffic" in arguments:
        ordered = observed[:1] == expected[:1] and Counter(observed[1:]) == Counter(
            expected[1:]
        )
    else:
        ordered = observed == expected
    require(ordered, f"transport differs: {observed!r}")


def check_rejected_review(
    message: Json, arguments: Json, observed: tuple[Exchange, ...]
) -> bool:
    """Recognize review rejections that leave no dispatched write to correlate."""
    if not message.get("isError") or message.get("details"):
        return False
    rejection = text_content(message).strip()
    method = arguments.get("method")
    if rejection == "The resource already exists.":
        require(method == "POST", "duplicate guard applied to the wrong method")
        status = HTTPStatus.OK
    elif rejection == "The resource does not exist.":
        require(
            method in ("PUT", "DELETE"), "absence guard applied to the wrong method"
        )
        status = HTTPStatus.NOT_FOUND
    elif rejection.startswith(UNVERIFIED_WRITE):
        status = HTTPStatus.OK
    elif "Use the dedicated certificate workflow for certificate repairs." in rejection:
        require(not observed, "generic certificate replacement reached the fixture")
        return True
    else:
        return False
    require(
        len(observed) == 1
        and observed[0].method == "GET"
        and observed[0].status == status,
        "blocked review lacked its named preflight or attempted a write",
    )
    return True


def correlate_wire_result(
    message: Json, arguments: Json, actual: list[Json], observed: tuple[Exchange, ...]
) -> None:
    """Require wire evidence appropriate to the tool result's operation."""
    batch = "paths" in arguments
    creator = arguments.get("creator") == "connected-account"
    discovery = arguments.get("paths") == ["*"]
    details = message.get("details") or {}
    if arguments.get("auth") == "scim" and arguments.get("method") == "PATCH":
        require(
            not actual
            and matches(
                r"SCIM requires a single read-only GET path",
                text_content(message),
            ),
            "SCIM write was not rejected before transport",
        )
        return
    if creator or check_rejected_review(message, arguments, observed):
        if creator:
            require(not message.get("isError"), "creator attribution failed")
        return
    if observed and all(request.status == 0 for request in observed):
        require(
            not details.get("status")
            and matches(
                r"cancel|abort|timeout|timed out|deadline",
                text_content(message),
            ),
            "locally interrupted request lacked cancellation or deadline evidence",
        )
        return
    if batch:
        if details.get("cacheHit"):
            require(not actual, "cached batch performed network requests")
        else:
            summaries = Counter(
                (item["path"], item["status"])
                for item in details.get("batchOutcomes", ())
            )
            require(
                summaries
                == Counter(
                    (request.path, request.status)
                    for request in observed
                    if discovery or request.path in arguments["paths"]
                ),
                "batch evidence differs from request path and status",
            )
        return
    if details.get("replacementId"):
        target = urlsplit(details["url"]).path
        relevant = [
            event
            for event in actual
            if event["path"] in (target, target.rsplit("/", 1)[0])
        ]
        ids = [event["requestId"] for event in relevant]
        require(
            ids and all(ids) and len(ids) == len(set(ids)),
            "replacement lacked distinct request IDs",
        )
        require(
            any(event["status"] == details.get("status") for event in relevant),
            "replacement status could not be tied to its request sequence",
        )
        if "replacementRequests" in details:
            expected = [
                (
                    event["method"],
                    event["path"],
                    event["status"],
                    event["requestId"],
                )
                for event in relevant
            ]
            recorded = [
                (
                    request["method"],
                    request["path"],
                    request.get("status"),
                    request["requestId"],
                )
                for request in details["replacementRequests"]
            ]
            require(
                expected == recorded,
                "replacement request evidence differs from the wire",
            )
        return
    if details.get("writeAttempted") is False:
        intended = urlsplit(details["url"]).path
        require(
            any(
                request["method"] == "GET"
                and (
                    request["path"] == intended
                    or (
                        details.get("method") == "POST"
                        and request["path"].rsplit("/", 1)[0] == intended
                    )
                )
                and request["status"] == details.get("status")
                for request in actual
            ),
            "skipped write could not be matched to its named GET",
        )
        return
    require(
        any(
            request["requestId"] == details.get("requestId")
            and request["status"] == details.get("status")
            for request in actual
            if request.get("requestId")
        ),
        "tool result could not be matched to its request and status",
    )


def verify_discovery(namespace: str, requests: tuple[Exchange, ...]) -> bool:
    """Check wildcard discovery against required resource families and its isolated scope."""
    prefix = f"/api/config/namespaces/{namespace}/"
    required = {
        prefix + name for name in ("healthchecks", "origin_pools", "http_loadbalancers")
    }
    paths = {request.path for request in requests}
    return (
        required <= paths
        and len(paths) == len(requests)
        and all(
            request.method == "GET"
            and request.status == HTTPStatus.OK
            and request.path.startswith(prefix)
            and "/" not in request.path.removeprefix(prefix)
            for request in requests
        )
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
    for name in selected or STOCK_CASES:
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
            "completeMatrix": set(selected or STOCK_CASES) == set(STOCK_CASES),
            "cases": receipts,
        },
    )
    return 0 if passed else 1
