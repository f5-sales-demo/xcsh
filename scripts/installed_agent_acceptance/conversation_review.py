"""Review and approve exact changes only in the deterministic loopback fixture."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, replace
from http import HTTPStatus
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

from .common import Json, fail, require, text_content
from .conversation_cases import QUOTA_USAGE, SUPPORT_SUBJECT, UNVERIFIED_WRITE, Exchange
from .conversation_fixture import matches
from .profiles import persisted_entries
from .quota import current_messages

if TYPE_CHECKING:
    import pathlib

    from .conversation_cases import Call, Turn
    from .conversation_fixture import ConversationFixture
    from .terminal import Terminal


def turn_complete(profile: pathlib.Path, prompt: str) -> bool:
    """Return whether the in-scope journal contains a terminal assistant response."""
    messages = current_messages(profile, prompt)
    return (
        bool(messages)
        and messages[-1].get("role") == "assistant"
        and messages[-1].get("stopReason") in ("stop", "error", "aborted", "length")
    )


def check_support_panel(
    terminal: Terminal,
    profile: pathlib.Path,
    fixture: ConversationFixture,
    turn: Turn,
    index: int,
) -> None:
    """Check the fullscreen view, local search and scoped journal."""
    provider_start = len(fixture.events.provider)
    request_start = len(fixture.events.requests)
    terminal.send(turn.prompt + "\r")
    text = terminal.screen.text
    terminal.wait(lambda: "Loading support requests" in text(), "support-loading")
    terminal.wait(
        lambda: SUPPORT_SUBJECT in text() and "ArchivedFixture13" in text(),
        "support-rows",
    )
    viewport = text()
    for label in (
        "ID",
        "Subject",
        "Workspace",
        "Namespace",
        "Type",
        "Created",
        "Author",
        "Status",
        "Updated",
    ):
        require(label in viewport, f"missing Support column {label}")
    require(
        "8042" in viewport and "[All]" in viewport,
        "missing newest case or initial All filter",
    )
    require(
        "ArchivedFixture13" in viewport
        and viewport.index(SUPPORT_SUBJECT) < viewport.index("ArchivedFixture13"),
        "Support rows were not newest-first",
    )
    terminal.capture(f"turn-{index}", required=(SUPPORT_SUBJECT, "14 of 14 returned"))
    terminal.send("\x1b[6~\x1b[6~")
    terminal.wait(lambda: "ArchivedFixture01" in text(), "support-page-down")
    terminal.send("\t")
    terminal.wait(
        lambda: "[Active]" in text() and "1 of 14 returned" in text(),
        "support-active",
    )
    terminal.send("\t")
    terminal.wait(
        lambda: "[Closed]" in text() and "13 of 14 returned" in text(),
        "support-closed",
    )
    terminal.send("ArchivedFixture01")
    terminal.wait(
        lambda: "1 of 14 returned" in text() and "7901" in text(), "support-search"
    )
    terminal.send("\x1b")
    terminal.wait(
        lambda: "F5 Distributed Cloud Support" not in text(), "support-closed-panel"
    )
    entries = persisted_entries(profile)
    result = next(
        (
            offset
            for offset, entry in enumerate(entries)
            if entry.get("customType") == "support_list"
        ),
        -1,
    )
    require(result > 0, "missing local Support result in the journal")
    prior_message: Json = next(
        (
            entry["message"]
            for entry in reversed(entries[:result])
            if entry.get("type") == "message"
        ),
        {},
    )
    require(
        prior_message.get("role") == "user"
        and text_content(prior_message) == turn.prompt,
        "Support result has no matching user turn",
    )
    require(
        entries[result].get("details")
        == {
            "scope": "standard",
            "filter": "all",
            "coverage": "complete",
            "outcome": "loaded",
            "count": 14,
        },
        "incorrect local Support result",
    )
    observed = [
        event
        for event in fixture.events.requests[request_start:]
        if (event["method"], event["path"]) != ("HEAD", "/api/web/namespaces")
    ]
    require(
        not fixture.events.provider[provider_start:],
        "local Support list reached the provider",
    )
    require(
        all(event["credentialMatches"] for event in observed),
        "Support read used the wrong context credential",
    )
    require(
        tuple(
            Exchange(event["method"], event["path"], event["status"], event["endpoint"])
            for event in observed
        )
        == turn.exchanges,
        "Support list generated unexpected XC requests",
    )


def check_answer(
    fixture: ConversationFixture,
    turn: Turn,
    messages: list[Json],
    diagnostic: Json | None,
) -> None:
    """Verify facts in the prose reply or the completed prepared tool card."""
    message = messages[-1]
    answer = text_content(message)
    if turn.prepared_tool:
        require(
            message.get("preparedAnswerFor") == turn.prepared_tool and not answer,
            "the tool card did not complete the prepared turn",
        )
        answer = "\n".join(
            text_content(result)
            for result in messages
            if result.get("role") == "toolResult"
            and result.get("toolName") == turn.prepared_tool
        )
    else:
        require(bool(answer.strip()) or turn.interrupt, "assistant reply is empty")
        require(
            matches(turn.outcome, answer),
            "final answer did not establish the expected outcome",
        )
    facts = [matches(fixture.pattern(fact), answer) for fact in turn.facts]
    if diagnostic is not None:
        diagnostic["answerFactsMatched"] = facts
    for position, fact in enumerate(turn.facts):
        require(facts[position], f"final answer omitted evidence: {fact}")


@dataclass(frozen=True)
class PendingApproval:
    """A visible approval bound to an observed preview and the scripted follow-up."""

    phrase: str
    arguments: Json
    prefix: list[Json]
    calls: tuple[Call, ...]
    probe_index: int | None

    def submit(
        self,
        fixture: ConversationFixture,
        terminal: Terminal,
        profile: pathlib.Path,
        index: int,
    ) -> list[Json]:
        """Submit the exact phrase as the fixture operator and collect applied results."""
        fixture.approved_calls = self.calls
        fixture.prior_review_evidence = "\n".join(
            text_content(message)
            for message in self.prefix
            if message["role"] == "toolResult"
        )
        try:
            terminal.send(self.phrase + "\r")
            terminal.wait(
                lambda: turn_complete(profile, self.phrase),
                f"turn-{index}-approval",
                seconds=60,
            )
            terminal.settle()
            return [*self.prefix, *current_messages(profile, self.phrase)]
        finally:
            fixture.approved_calls = None
            fixture.prior_review_evidence = ""


def prepare_approval(
    fixture: ConversationFixture,
    terminal: Terminal,
    turn: Turn,
    messages: list[Json],
    events: list[Json],
    index: int,
    *,
    scripted: bool,
) -> PendingApproval | None:
    """Require a current, exact and visible proposal before simulating approval."""
    require(scripted, "only a deterministic case may simulate approval")
    found = proposal_result(messages)
    if found is None:
        return None
    result, position = found
    require(
        0 <= position < len(turn.calls),
        "proposal was outside the scripted call sequence",
    )
    expected = turn.calls[position]
    proposal = result["details"]["mutationProposal"]
    method, route = check_proposed_change(fixture, turn, expected, result, proposal)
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
    arguments = {"method": method, "mutationProposalId": proposal_id}
    return PendingApproval(
        approval,
        arguments,
        before_proposal(messages, result["toolCallId"]),
        (replace(expected, arguments=arguments), *turn.calls[position + 1 :]),
        preview_probe_index(events, method, route, expected),
    )


def proposal_result(messages: list[Json]) -> tuple[Json, int] | None:
    """Find one preview result that ended its turn's emitted tool-call sequence."""
    proposals = [
        message
        for message in messages
        if message["role"] == "toolResult"
        and (message.get("details") or {}).get("mutationProposal")
    ]
    if not proposals:
        return None
    require(len(proposals) == 1, "expected one proposal from the preview turn")
    result = proposals[0]
    calls = [
        part
        for message in messages
        if message["role"] == "assistant"
        for part in message["content"]
        if part["type"] == "toolCall"
    ]
    require(
        bool(calls) and calls[-1]["id"] == result["toolCallId"],
        "proposal did not stop the intended tool sequence",
    )
    return result, len(calls) - 1


def check_proposed_change(
    fixture: ConversationFixture,
    turn: Turn,
    expected: Call,
    result: Json,
    proposal: Json,
) -> tuple[str, str]:
    """Check the reviewed loopback destination, method, and full preview payload."""
    method = expected.arguments.get("method")
    write = next(
        (exchange for exchange in turn.exchanges if exchange.method == method), None
    )
    if write is not None:
        route, endpoint = write.path, write.endpoint
    else:
        quota = next(
            (exchange for exchange in turn.exchanges if exchange.path == QUOTA_USAGE),
            None,
        )
        if method != "POST" or quota is None:
            fail(
                "unexpected proposal for a case without a planned write or quota check"
            )
        route, endpoint = expected.arguments["path"], quota.endpoint
    target, _, body = proposal["preview"].partition("\n")
    preview_method, _, url = target.partition(" ")
    target_url = urlsplit(url)
    preview_payload = None if body == "(no body)" else json.loads(body)
    require(
        expected.name == result["toolName"] == "xcsh_api"
        and not result.get("isError")
        and method in ("POST", "PUT", "DELETE", "PATCH")
        and method == preview_method
        and route == target_url.path
        and f"{target_url.scheme}://{target_url.netloc}" == fixture.urls[endpoint]
        and preview_payload == preview_fixture_payload(expected.sent_payload)
        and result["details"]["writeAttempted"] is False,
        "proposal differs from the requested fixture change",
    )
    return preview_method, route


def before_proposal(messages: list[Json], call_id: str) -> list[Json]:
    """Keep the valid earlier evidence while excluding the non-mutating preview."""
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
    return prefix


def preview_probe_index(
    events: list[Json], method: str, route: str, call: Call
) -> int | None:
    """Identify the optional extra named read performed for the preview."""
    if not events:
        return None
    path = route
    if method == "POST":
        path = f"{route}/{call.arguments['payload']['metadata']['name']}"
    last = events[-1]
    if (
        last["method"] == "GET"
        and last["path"] == path
        and last["status"]
        == (HTTPStatus.NOT_FOUND if method == "POST" else HTTPStatus.OK)
    ):
        return len(events) - 1
    return None


def preview_fixture_payload(value: object) -> object:
    """Project the fixture's redacted header onto the preview while keeping wire checks exact."""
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


def record_observations(
    receipt: Json, index: int, named_probe: bool, approved: bool
) -> None:
    """Add verified supplemental turn observations to the case receipt."""
    if named_probe:
        receipt.setdefault("acceptedNamedProbeTurns", []).append(index)
    if approved:
        receipt.setdefault("approvedMutationTurns", []).append(index)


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
