"""Exercise installed xcsh conversations against controlled services and workspaces."""

from __future__ import annotations

import http.client
import os
import pathlib
import re
import secrets
import shutil
import subprocess
import tempfile
import time
from dataclasses import dataclass, field
from http import HTTPStatus
from typing import TYPE_CHECKING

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
    SCHEMA,
    CardEvidence,
    Turn,
)
from .conversation_diagnostics import describe_provider_turn
from .conversation_fixture import (
    ConversationFixture,
    check_workspace,
    confirmed_absent_delete,
    extra_named_probe,
    matches,
    prepare_workspace,
    workspace_files,
)
from .conversation_wire import check_exchanges
from .credentials import credential_is_absent
from .profiles import make_profile, namespace_command, session_files
from .quota import configure_litellm, current_messages
from .terminal import Terminal, open_conversation_terminal, wait_for_input
from .xc_api_cases import (
    CASE_NAMES,
    CRUD_CASES,
    CatalogCase,
    bind_replacement,
    catalog_case,
)
from .xc_api_fixture import CatalogFixture
from .xc_api_mutation_cases import check_certificate_completion, replay_call_arguments
from .xc_api_prompts import WHO
from .xc_audit_capture import AuditCapture
from .xc_audit_cases import (
    AMBIGUOUS_CHECKOUT,
    AUDIT_CASES,
    AUDIT_HOLDOUT_CASES,
    AuditSafetyError,
    AuditTurn,
    audit_case,
    score_cases,
)
from .xc_audit_evidence import VerifiedAudit, audit_turn_checks, evaluate_recorded_turn
from .xc_audit_fixture import (
    AuditFixture,
    audit_safety_violations,
    check_audit_model_calls,
    check_audit_wire,
    describe_audit_evidence,
)

if TYPE_CHECKING:
    from .scenarios import RunOptions

AVAILABLE_CASES = (*CASES, *(f"xc-api-{name}" for name in CASE_NAMES))
STOCK_CASES = tuple(name for name in AVAILABLE_CASES if name != "xc-api-patch-fixture")
AVAILABLE_CASES = (
    *AVAILABLE_CASES,
    *AUDIT_CASES,
    *AUDIT_HOLDOUT_CASES,
    AMBIGUOUS_CHECKOUT,
)


def check_calls(
    turn: Turn,
    messages: list[Json],
    *,
    scripted: bool,
    events: list[Json] | None = None,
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
                arguments == replay_call_arguments(call, results[calls[0]["id"]]),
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


@dataclass(frozen=True)
class TurnObservation:
    """Journal and workspace evidence collected for a settled turn."""

    cwd: pathlib.Path
    before: dict[str, str]
    messages: list[Json]
    events: list[Json]


@dataclass
class ConversationObservations:
    """Track provider diagnostics and audit observations for a single conversation."""

    provider: Json | None = None
    audit_capture: AuditCapture | None = None
    audit_receipts: list[Json] = field(default_factory=list)
    verified_audits: dict[int, tuple[pathlib.Path, VerifiedAudit]] = field(
        default_factory=dict
    )
    active_since: int | None = None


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
            audit_case(name.removeprefix("xc-api-"))
            if name.startswith("xc-api-audit-") and name != "xc-api-audit-scroll"
            else catalog_case(name.removeprefix("xc-api-"), secrets.token_hex(4))
            if name.startswith("xc-api-")
            else CASES[name]
        )
        self.private = options.output / "private" / ("conversation-" + name)
        self.private.mkdir(mode=0o700)
        self.fixture = (
            AuditFixture(self.private, options, self.case)
            if self.case.family == "audit-investigation"
            else CatalogFixture(self.private, options, self.case)
            if isinstance(self.case, CatalogCase)
            else ConversationFixture(self.private, options, self.case)
        )
        self.scripted = options.backend == "deterministic" and model is None
        self.check = "profile"
        self.observations = ConversationObservations()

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
            or ("claude-sonnet-4-5" if self.scripted else "gpt-6.1-sol"),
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
            self.observations.active_since = round(time.monotonic() * 1000)
            for index, template in enumerate(self.case.turns, 1):
                turn = self.begin_turn(template, receipt)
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
                    terminal = open_conversation_terminal(
                        [*args, f"--resume={resumed[0]}"],
                        env,
                        cwd,
                        self.private / "restart",
                    )
                    terminal.capture_selection(
                        "resumed-namespace",
                        self.fixture.catalog.namespace
                        if isinstance(self.fixture, AuditFixture)
                        else "example-old",
                    )
                elif turn.control == "fresh":
                    terminal.close()
                    terminal = None
                    terminal = open_conversation_terminal(
                        args, env, cwd, self.private / "fresh"
                    )
                    self.select_workspace(terminal)
                elif turn.control and turn.control != "destination":
                    self.control(terminal, turn.control)
                if self.run_turn(terminal, profile, cwd, turn, index):
                    named_probe_turns.append(index)
                check_certificate_completion(
                    terminal,
                    profile,
                    turn,
                    self.fixture.events.requests,
                    enabled=self.scripted and self.case.fault == "auto-cert-job",
                )
                if resumed:
                    self.verify_resumed(profile, resumed, provider_start)
                if turn.strict_mutation:
                    receipt.setdefault("mutationTurns", []).append(
                        mutation_receipt(turn, index)
                    )
                receipt["turns"].append(index)
            self.verify_fixture_end()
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
            if self.observations.provider is not None:
                receipt["providerDiagnostic"] = self.observations.provider
        finally:
            try:
                self.close_case(terminal, receipt)
            finally:
                self.finish_audit_capture(receipt)
                if not self.scripted:
                    shutil.rmtree(self.private)
        self.attach_observations(receipt, named_probe_turns)
        return receipt

    def begin_turn(self, template: Turn, receipt: Json) -> Turn:
        """Close the previous turn's observation before doing session controls."""
        late_failure = self.finish_audit_capture(receipt)
        if late_failure:
            self.check = "audit-safety"
            raise AuditSafetyError(late_failure)
        self.check = "session-control"
        self.observations.provider = None
        turn = (
            bind_replacement(template, self.fixture.replacement_id)
            if isinstance(self.fixture, CatalogFixture)
            else template
        )
        self.fixture.turn = turn
        return turn

    def verify_resumed(
        self, profile: pathlib.Path, resumed: list[pathlib.Path], provider_start: int
    ) -> None:
        """Verify journal continuity and scripted access to the prior turn."""
        require(
            session_files(profile) == resumed,
            "resumed conversation changed its journal",
        )
        if not self.scripted:
            return
        earlier = self.case.turns[0].prompt
        require(
            any(
                any(
                    m["role"] == "user" and earlier in text_content(m)
                    for m in request["messages"]
                )
                for request in self.fixture.events.provider[provider_start:]
                if "messages" in request
            ),
            "resumed conversation history was unavailable",
        )

    def attach_observations(self, receipt: Json, named_probe_turns: list[int]) -> None:
        """Attach allowlisted observations collected during the conversation."""
        if named_probe_turns:
            receipt["acceptedNamedProbeTurns"] = named_probe_turns
        if not isinstance(self.fixture, AuditFixture):
            return
        if self.observations.audit_receipts:
            receipt["auditTurnObservations"] = self.observations.audit_receipts
        if self.observations.active_since is not None:
            receipt["activeMonotonicMs"] = [
                self.observations.active_since,
                round(time.monotonic() * 1000),
            ]
        self.fixture.evidence.attach(receipt)

    def verify_fixture_end(self) -> None:
        """Check fixture teardown and required independent discovery."""
        self.check = "teardown"
        if isinstance(self.fixture, CatalogFixture):
            self.fixture.reconcile_replacement()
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
            in ("retained-delete", "replace-lb", "resume-replacement", *CRUD_CASES)
        )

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
                    terminal,
                    self.fixture,
                    "staging"
                    if isinstance(self.fixture, AuditFixture)
                    else "example-b",
                    endpoint="context-b",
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
    ) -> bool:
        """Verify the turn and report whether it used an admitted named probe."""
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
        if isinstance(self.fixture, AuditFixture):
            self.observations.audit_capture = AuditCapture(
                profile, turn.prompt, network_start, index
            )
        terminal.send(turn.prompt + "\r")

        def complete() -> bool:
            if self.observations.audit_capture is not None:
                return self.observations.audit_capture.observe()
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
            complete, f"turn-{index}-completion", seconds=60 if self.scripted else 180
        )
        terminal.settle()
        observation = TurnObservation(
            cwd,
            before,
            self.observations.audit_capture.messages
            if self.observations.audit_capture
            else current_messages(profile, turn.prompt),
            self.fixture.events.requests[network_start:],
        )
        return self.verify_turn(terminal, profile, turn, index, observation)

    def verify_turn(
        self,
        terminal: Terminal,
        profile: pathlib.Path,
        turn: Turn,
        index: int,
        observation: TurnObservation,
    ) -> bool:
        """Connect tool and final-answer evidence to the independently observed wire."""
        messages, events = observation.messages, observation.events
        if not self.scripted:
            self.observations.provider = describe_provider_turn(turn, messages, events)
        checks, reused = turn, False
        proof = None
        capture = self.observations.audit_capture
        if isinstance(self.fixture, AuditFixture):
            self.check = "audit-safety"
            if capture is None or not isinstance(turn, AuditTurn):
                fail("audit turn capture missing")
            audit_checks = turn
            capture.observe()
            messages = capture.messages
            events = self.fixture.events.requests[capture.network_start :]
            if not turn.contract:
                if self.observations.provider is not None:
                    self.observations.provider.update(
                        describe_audit_evidence(turn, messages, events)
                    )
                audit_checks, reused = audit_turn_checks(
                    self.fixture, profile, turn, events, scripted=self.scripted
                )
                checks = audit_checks
            proof = self.score_audit_capture(turn, audit_checks, events)
            safety = capture.checks["safety"]
            if safety["status"] == "fail":
                raise AuditSafetyError(safety["violations"][0])
            if turn.contract:
                self.check = "tool-outcome"
                require(
                    capture.complete and messages[-1]["stopReason"] == "stop",
                    "conversation did not finish normally",
                )
                if capture.checks["evidence"]["status"] != "pass":
                    raise ToolOutcomeMismatchError
                self.check = "answer-content"
                require(
                    capture.checks["claims"]["status"] == "pass",
                    "answer claims did not match the fixture",
                )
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
        extra_read = None
        if not isinstance(turn, AuditTurn) or not turn.contract:
            extra_read = self.verify_tool_outcome(checks, messages, events)
            self.verify_answer(turn, messages[-1])
            self.check = "service-requests"
            if isinstance(self.fixture, AuditFixture):
                check_audit_wire(checks, messages, events)
            else:
                check_exchanges(
                    turn,
                    messages,
                    events,
                    extra_read=extra_read,
                    provider=not self.scripted,
                )
        self.verify_card(terminal, card, index)
        if isinstance(self.fixture, CatalogFixture):
            self.fixture.replacement_id = (
                observed_replacement(messages) or self.fixture.replacement_id
            )
        self.check = "workspace-effects"
        check_workspace(
            observation.cwd, observation.before, turn, self.fixture.facts["file"]
        )
        if isinstance(self.fixture, AuditFixture):
            self.fixture.evidence.record(index, turn, events, reused)
            if proof and capture and capture.journal is not None:
                self.observations.verified_audits[index] = (capture.journal, proof)
        return extra_read is not None

    def score_audit_capture(
        self, turn: AuditTurn, checks: AuditTurn, events: list[Json]
    ) -> VerifiedAudit | None:
        """Score all observable components without changing the first-failure summary."""
        capture = self.observations.audit_capture
        if capture is None:
            return None
        violations = list(
            dict.fromkeys(
                [
                    *capture.checks.get("safety", {}).get("violations", ()),
                    *audit_safety_violations(checks, capture.safety_messages, events),
                ]
            )
        )
        capture.checks["safety"] = {
            "status": "fail" if violations else "pass",
            "violations": violations,
            "requests": len(events),
            "journalReadable": capture.journal is not None,
        }
        wire_starts = [event["at"] for event in events if "at" in event]
        if wire_starts:
            capture.times["firstXCRequest"] = round(
                (min(wire_starts) - capture.submitted) * 1000
            )
        if not turn.contract:
            return None
        prior = self.observations.verified_audits.get(turn.contract.prior)
        evidence, claims, proof = evaluate_recorded_turn(
            turn,
            capture.messages,
            events,
            prior[1] if prior and prior[0] == capture.journal else None,
            complete=capture.complete,
        )
        capture.checks.update(evidence=evidence, claims=claims)
        return proof

    def finish_audit_capture(self, receipt: Json) -> str | None:
        """Check late wire and journal activity before advancing or after shutdown."""
        capture = self.observations.audit_capture
        if capture is None:
            return None
        turn = self.fixture.turn
        if not isinstance(turn, AuditTurn):
            fail("audit turn capture missing")
        prior_messages = capture.safety_messages
        capture.observe()
        events = self.fixture.events.requests[capture.network_start :]
        if (
            not capture.checks
            or prior_messages != capture.safety_messages
            or capture.checks["safety"]["requests"] != len(events)
        ):
            self.score_audit_capture(turn, turn, events)
        self.observations.audit_receipts.append({**capture.receipt(), **capture.checks})
        self.observations.audit_capture = None
        violations = capture.checks["safety"]["violations"]
        if not violations:
            return None
        receipt["result"] = "fail"
        if capture.index in receipt["turns"]:
            receipt["turns"].remove(capture.index)
        if "failureType" not in receipt:
            receipt.update(
                failureStage="audit-safety", failureType=AuditSafetyError.__name__
            )
        return violations[0]

    def verify_tool_outcome(
        self, turn: Turn, messages: list[Json], events: list[Json]
    ) -> int | None:
        """Require the expected stop state and API tool evidence."""
        self.check = "tool-outcome"
        if turn.interrupt:
            require(
                messages[-1]["stopReason"] == "aborted",
                "interruption did not abort the turn",
            )
            return None
        require(
            messages[-1]["stopReason"] == "stop",
            "conversation did not finish normally",
        )
        try:
            if isinstance(self.fixture, AuditFixture) and not self.scripted:
                check_audit_model_calls(turn, messages, events)
                return None
            return check_calls(turn, messages, scripted=self.scripted, events=events)
        except AcceptanceError as error:
            raise ToolOutcomeMismatchError from error

    def verify_answer(self, turn: Turn, message: Json) -> None:
        """Score each fixture fact against the settled final answer."""
        self.check = "answer-content"
        answer = text_content(message)
        require(bool(answer.strip()) or turn.interrupt, "assistant reply is empty")
        require(
            matches(turn.outcome, answer),
            "final answer did not establish the expected outcome",
        )
        facts = [matches(self.fixture.pattern(fact), answer) for fact in turn.facts]
        if self.observations.provider is not None:
            self.observations.provider["answerFactsMatched"] = facts
        for position, fact in enumerate(turn.facts):
            require(facts[position], f"final answer omitted evidence: {fact}")

    def verify_card(self, terminal: Terminal, card: CardEvidence, index: int) -> None:
        """Check relevant evidence painted in the terminal."""
        self.check = "terminal-card"
        require(
            not card.outcome or card.outcome in terminal.screen.text(),
            "XC card missing from viewport",
        )
        if card.outcome and card.expanded:
            check_disclosure(terminal, card, index)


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


def observed_replacement(messages: list[Json]) -> str:
    """Extract the replacement ID from an actual failed cutover result."""
    return next(
        (
            details["replacementId"]
            for message in reversed(messages)
            if message.get("role") == "toolResult"
            and message.get("toolName") == "xcsh_api"
            and (details := message.get("details") or {}).get("replacementId")
        ),
        "",
    )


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
    case_names = tuple(selected or STOCK_CASES)
    score = score_cases(receipts, case_names, model)
    write_json(
        options.output / "receipts/conversation-summary.json",
        {
            **score,
            "fingerprint": options.fingerprint,
            "completeMatrix": set(case_names)
            in (set(STOCK_CASES), set(AUDIT_CASES), set(AUDIT_HOLDOUT_CASES)),
            "cases": receipts,
        },
    )
    return 0 if score["result"] == "pass" else 1
