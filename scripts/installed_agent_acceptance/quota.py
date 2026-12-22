"""Replay the quota conversations through the installed CLI and its F5 transport."""

from __future__ import annotations

import hashlib
import json
import os
import pathlib
import re
import subprocess
import tempfile
from http import HTTPStatus
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

from .common import (
    CONTEXT_A,
    CONTEXT_B,
    AcceptanceError,
    Json,
    fail,
    text_content,
    write_json,
)
from .fixtures import Fixture
from .profiles import make_profile, messages_in, namespace_command
from .provider import message_events
from .terminal import Terminal

if TYPE_CHECKING:
    from collections.abc import Iterator

    from .scenarios import RunOptions

CONVERSATION_COUNT = 60
TURN_COUNT = 125
QUOTA_TOOL = "xcsh_tenant_quotas"
USAGE = "/api/web/namespaces/system/quota/usage"
LIMITS = "/api/web/namespaces/system/quota/limits"
REPORT_CASE = "polite-report-card"
REPORT_PROMPT = "can you show me the tenant quota report"
PRESSURE_CASE = "quota-capacity-pressure"
PRESSURE_PROMPT = "give me a quota report"
REPORTED_CASE = "reported-pressure"
EMPTY_CASE = "quota-assessment-empty"
FAILURE_CASE = "quota-assessment-provider-failure"
TIGHT_COUNTERS = {"tight-cert": 1, "tight-http": 2, "tight-tcp": 3}
PRESSURE_TIGHT_COUNTERS = {"origin_pool": 1, "global_log_receiver": 2}
REPORTED_TIGHT_COUNTERS = {"global_log_receiver": 2}
PRESSURE_ORDER = (
    "certificate",
    "origin_pool",
    "custom-over-zero",
    "custom-exhausted",
    "global_log_receiver",
)
REPORT_ACTION: Json = {"fixture": REPORT_CASE, "tenant": "alpha", "namespace": "demo"}
REPORT_CONVERSATION: Json = {
    "id": REPORT_CASE,
    "turns": [
        {
            "user": REPORT_PROMPT,
            "action": {"query": {}, **REPORT_ACTION},
            "verdict": "5 exhausted · 3 tight",
            "allowedCalls": [f"GET {USAGE}"],
        },
        {
            "user": (
                "Using the captured report only, what do you recommend? "
                "List the exact keys of all three tight object quotas and their "
                "remaining headroom, one per line. Do not make another read."
            ),
            "action": {"interpretation": True, **REPORT_ACTION},
            "allowedCalls": [],
        },
    ],
}
PRESSURE_ACTION: Json = {
    "fixture": "pressure-report",
    "tenant": "alpha",
    "namespace": "demo",
}
PRESSURE_CONVERSATION: Json = {
    "id": PRESSURE_CASE,
    "turns": [
        {
            "user": PRESSURE_PROMPT,
            "action": {"query": {}, **PRESSURE_ACTION},
            "verdict": "1 above zero limit · 2 exhausted · 2 tight",
            "allowedCalls": [f"GET {USAGE}"],
        },
        {
            "user": (
                "Using only the captured quota report, interpret the tight quotas. "
                "Name both exact keys and their remaining headroom and recommend "
                "which one to review first."
            ),
            "action": {"interpretation": True, **PRESSURE_ACTION},
            "allowedCalls": [],
        },
    ],
}
REPORTED_ACTION: Json = {**PRESSURE_ACTION, "fixture": REPORTED_CASE}
REPORTED_CONVERSATION: Json = {
    "id": REPORTED_CASE,
    "turns": [
        {
            "user": PRESSURE_PROMPT,
            "action": {"query": {}, **REPORTED_ACTION},
            "verdict": "0 exhausted · 1 tight",
            "allowedCalls": [f"GET {USAGE}"],
        },
        {
            "user": (
                "Using only the captured quota report, name the exact tight quota "
                "and its remaining headroom. What do you recommend?"
            ),
            "action": {"interpretation": True, **REPORTED_ACTION},
            "allowedCalls": [],
        },
    ],
}
ASSESSMENT_CASES: tuple[Json, ...] = (
    {
        "id": EMPTY_CASE,
        "turns": [
            {
                "user": PRESSURE_PROMPT,
                "action": {**REPORT_ACTION, "fixture": EMPTY_CASE, "query": {}},
                "verdict": "0 objects · 0 resources · 0 API limits",
                "allowedCalls": [f"GET {USAGE}"],
            },
        ],
    },
    {
        "id": FAILURE_CASE,
        "turns": [
            {
                **REPORTED_CONVERSATION["turns"][0],
                "action": {**REPORTED_ACTION, "query": {}, "providerFailure": True},
            },
        ],
    },
)
REPORT_CASES = (REPORT_CASE, PRESSURE_CASE, REPORTED_CASE)
REPORT_FIXTURES = (REPORT_CASE, PRESSURE_ACTION["fixture"], REPORTED_CASE)
PROFILE_ROUTES = {"/api/web/namespaces", "/api/web/custom/namespaces/system/whoami"}
FIXTURE_NAMESPACES = ("default", "app-two", "demo", "sandbox")
DIALOGUES = (
    pathlib.Path(__file__).resolve().parents[2]
    / "packages/coding-agent/test/fixtures/tenant-quotas"
)
REGRESSIONS: dict[str, dict[int, Json]] = {
    "heldout-no-inherited-count-for-new-key": {
        2: {"key": "healthcheck", "count": 20, "followUp": True}
    },
    "ambiguous-kind": {
        1: {"key": "namespace", "count": 3, "inventoryNamespace": "default"},
        2: {"key": "healthchecks", "followUp": True, "inventoryNamespace": "default"},
    },
    "scoped-inventory-pagination": {
        1: {"key": "healthcheck", "inventoryNamespace": "default"},
        2: {},
    },
    "verify-conflict": {1: {"key": "healthcheck", "count": 2}, 2: {"followUp": True}},
    "verify-agreement": {1: {}},
}
ARGUMENTS = (
    "key",
    "category",
    "count",
    "followUp",
    "verifyLimits",
    "inventoryNamespace",
)


def normalized(value: str) -> str:
    """Allow PTY wrapping and the synthetic endpoint's loopback tenant name."""
    value = re.sub(
        r"Tenant (?:127(?:\.0\.0\.1)?|alpha|beta) · tenant-wide",
        "Tenant fixture · tenant-wide",
        value,
    )
    return " ".join(value.split())


def verdict_matches(expected: str, actual: str) -> bool:
    """Recognize the current wording of the unresolved-quantity clarification."""
    return normalized(expected) in normalized(actual) or (
        expected == "Which exact object quota key"
        and "Which quota and quantity should I check" in actual
    )


def interpretation_counters(turn: Json) -> dict[str, int]:
    """Return the captured tight counters expected in the interpretation."""
    return {
        PRESSURE_ACTION["fixture"]: PRESSURE_TIGHT_COUNTERS,
        REPORTED_CASE: REPORTED_TIGHT_COUNTERS,
    }.get(turn["action"]["fixture"], TIGHT_COUNTERS)


def pressure_evidence_matches(evidence: str) -> bool:
    """Check the two pressure groups and the neutral site allocations."""
    positions = [evidence.find(key) for key in PRESSURE_ORDER]
    return (
        positions == sorted(positions)
        and all(position >= 0 for position in positions)
        and "No quota allocated · 3" in evidence
        and all(
            any(
                line.startswith(f"{site} ·") and "No quota allocated" in line
                for line in evidence.splitlines()
            )
            for site in ("aws_vpc_site", "azure_vnet_site", "gcp_vpc_site")
        )
    )


def report_evidence_matches(turn: Json, evidence: str) -> bool:
    """Check the pressure and allocation evidence supplied to interpretation."""
    fixture = turn["action"]["fixture"]
    if fixture == PRESSURE_ACTION["fixture"]:
        return pressure_evidence_matches(evidence)
    if fixture == REPORTED_CASE:
        return all(
            value in evidence
            for value in (
                REPORTED_CONVERSATION["turns"][0]["verdict"],
                "global_log_receiver · used 3 · limit 5 · remaining 2 · Tight · 60% used",
                "No quota allocated · 3",
                "Unused allocations · 6",
            )
        )
    return True


def quota_request(event: Json) -> bool:
    """Exclude only the known GETs setup may make when activating a saved profile."""
    return event["method"] != "GET" or event["path"] not in PROFILE_ROUTES


class QuotaFixture(Fixture):
    """Use the same wire responses as the source tests and record actual request order."""

    def __init__(self, private: pathlib.Path, options: RunOptions) -> None:
        """Start a loopback provider and isolated tenant listeners."""
        self.responses: dict[str, dict[str, Json]] = json.loads(
            (DIALOGUES / "responses.json").read_text()
        )
        normal = self.responses["normal"]["usage"]["body"]
        self.responses[REPORT_CASE] = {
            "usage": {
                "body": {
                    **normal,
                    "objects": {
                        name: {
                            "usage": {"current": 100 - remaining},
                            "limit": {"maximum": 100},
                        }
                        for name, remaining in {
                            **{f"exhausted-{index}": 0 for index in range(5)},
                            **TIGHT_COUNTERS,
                            "available-counter": 85,
                        }.items()
                    },
                },
            },
        }
        self.responses[EMPTY_CASE] = {
            "usage": {"body": {"objects": {}, "resources": {}, "apis": {}}}
        }
        self.turn: Json = {}
        self.fallback: Json = {}
        self.provider_used = False
        self.provider_prompt_seen = False
        super().__init__(
            private, options.tls, "no-context", shared_profiles=options.shared_profiles
        )

    def tenant_response(self, route: str) -> tuple[int | None, Json] | None:
        """Return the current turn's quota, limits, or inventory response."""
        namespaces = "/api/web/namespaces"
        if route == namespaces:
            return self.state.auth_status, {
                "items": [{"name": name} for name in FIXTURE_NAMESPACES]
            }
        if route in {f"{namespaces}/{name}" for name in FIXTURE_NAMESPACES}:
            return self.state.auth_status, {
                "metadata": {"name": route.rsplit("/", 1)[-1]},
                "spec": {},
            }
        if route == USAGE:
            endpoint = "usage"
        elif route == LIMITS:
            endpoint = "limits"
        elif re.fullmatch(r"/api/config/namespaces/[\w.-]+/healthchecks", route):
            endpoint = "inventory"
        else:
            return None
        fixture = self.responses[self.turn["action"]["fixture"]]
        reply = fixture.get(endpoint, self.responses["normal"][endpoint])
        return reply.get("status", 200), reply.get("body", {})

    def begin(self, case: str, index: int, turn: Json) -> None:
        """Select this turn's response and scripted model fallback."""
        self.turn = turn
        self.scenario = (
            "provider-failure"
            if turn["action"].get("providerFailure")
            else "no-context"
        )
        self.fallback = REGRESSIONS.get(case, {}).get(
            index, turn["action"].get("query", {})
        )
        self.provider_prompt_seen = False
        self.provider_used = False

    def provider_response(self, body: Json) -> list[tuple[str, Json]]:
        """Echo observed tool evidence, or call the tool if the provider receives no evidence."""
        messages = body["messages"]
        latest = next(
            (
                i
                for i in reversed(range(len(messages)))
                if messages[i]["role"] == "user"
                and self.turn["user"] in text_content(messages[i])
            ),
            -1,
        )
        if latest < 0:
            return message_events(
                body["model"], text="Original scripted quota prompt missing."
            )
        self.provider_prompt_seen = True
        if self.turn["action"].get("interpretation"):
            evidence = "\n".join(
                text_content(part)
                for message in messages[:latest]
                if isinstance(message["content"], list)
                for part in message["content"]
                if part.get("type") == "tool_result"
            )
            counters = interpretation_counters(self.turn)
            if not all(name in evidence for name in counters) or (
                not report_evidence_matches(self.turn, evidence)
            ):
                return message_events(
                    body["model"],
                    text="Missing quota classification or priority evidence.",
                )
            rows = "\n".join(
                f"{name} has {left} remaining" for name, left in counters.items()
            )
            return message_events(
                body["model"],
                text=f"{rows}\nRequest a higher limit for {next(iter(counters))} first.",
            )
        for message in reversed(messages[latest + 1 :]):
            if isinstance(message["content"], list):
                for part in message["content"]:
                    if part.get("type") == "tool_result":
                        return message_events(body["model"], text=text_content(part))
        if QUOTA_TOOL not in {tool["name"] for tool in body.get("tools", [])}:
            return message_events(body["model"], text="Quota tool result missing.")
        self.provider_used = True
        return message_events(body["model"], name=QUOTA_TOOL, arguments=self.fallback)


def current_messages(profile: pathlib.Path, prompt: str) -> list[Json]:
    """Return persisted messages after the exact human prompt in its current journal."""
    batch: list[Json] = []
    for message in reversed(messages_in(profile)):
        if message["role"] == "user":
            if prompt in text_content(message):
                return list(reversed(batch))
            batch = []
        else:
            batch.append(message)
    return []


def verify_resolved(turn: Json, details: Json) -> None:
    """Compare the report selection and scope with the fixture independently of the answer."""
    query = turn["action"].get("query", {})
    if not details:
        return  # Clarifications and their lack of network traffic are checked separately.
    for key in ("key", "category", "count", "verifyLimits"):
        if key in query and details.get(key) != query[key]:
            fail("resolved quota argument disagreed: " + key)
    if (
        not query.get("followUp")
        and "count" not in query
        and details.get("count") is not None
    ):
        fail("counter-only turn acquired a quantity")
    if (details.get("inventory") or {}).get("namespace") != query.get(
        "inventoryNamespace"
    ):
        fail("inventory scope disagreed with the current prompt")
    if (
        turn["action"]["fixture"] != "unbound"
        and details.get("targetNamespace") != turn["action"]["namespace"]
    ):
        fail("quota report disagreed with the selected conversation namespace")


def verify_interpretation(
    final: Json, messages: list[Json], counters: dict[str, int]
) -> None:
    """Require model output with exact named evidence and a recommendation."""
    if (
        final.get("preparedAnswerFor")
        or final.get("stopReason") != "stop"
        or final.get("usage", {}).get("output", 0) <= 0
    ):
        fail("quota interpretation did not return a model response")
    if any(message["role"] == "toolResult" for message in messages):
        fail("quota interpretation accessed a tool instead of using captured evidence")
    answer = text_content(final)
    for name, remaining in counters.items():
        if not re.search(rf"{re.escape(name)}[^\d\n]*{remaining}\b", answer):
            fail(
                "provider interpretation omitted a tight counter or its exact headroom"
            )
    if not re.search(
        r"\b(?:recommend|request|increase|free|prioriti[sz]e|monitor)\b",
        answer,
        re.IGNORECASE,
    ):
        fail("provider interpretation omitted an actionable recommendation")


def verify_report_card(terminal: Terminal, result: Json, turn: Json) -> int:
    """Open the quota card and account for every captured row while scrolling."""
    keys = [row["key"] for row in result["details"]["rows"]]
    terminal.wait(lambda: "Show details" in terminal.screen.text(), "folded-quota-card")
    if "Tenant quota report" in terminal.screen.text():
        fail("folded quota card showed the full report")
    if turn["user"] == PRESSURE_PROMPT and not (
        f"{len(interpretation_counters(turn))} tight" in terminal.screen.text()
        and "Partial quota data" in terminal.screen.text()
    ):
        fail("folded quota card omitted pressure or partial coverage")
    terminal.send("\x0f")
    terminal.wait(
        lambda: "Hide details" in terminal.screen.text(), "expanded-quota-card"
    )
    seen: set[str] = set()
    expected = set(keys)
    saw_report = False
    saw_reopen = False
    for _ in range(max(1, len(keys))):
        terminal.settle()
        screen = terminal.screen.text()
        saw_report |= "Tenant quota report" in screen
        saw_reopen |= "/tenant-quotas --last" in screen
        rows = [
            line[1:].strip().split(maxsplit=1)[0]
            for line in (row.lstrip() for row in screen.splitlines())
            if line.startswith("|") and line[1:].strip()
        ]
        seen.update(expected.intersection(rows))
        if seen == expected and saw_report and saw_reopen:
            break
        terminal.send("\x1b[6~")
    if (
        not keys
        or len(keys) != len(expected)
        or seen != expected
        or not saw_report
        or not saw_reopen
    ):
        fail("expanded quota card did not render every captured row")
    terminal.send("\x0f")
    terminal.wait(
        lambda: "Show details" in terminal.screen.text(), "refolded-quota-card"
    )
    terminal.send("\x1b")
    terminal.settle()
    evidence = text_content(result)
    if not all(name in evidence for name in interpretation_counters(turn)) or (
        not report_evidence_matches(turn, evidence)
    ):
        fail("quota tool omitted classification or priority evidence")
    return len(keys)


def chat_turn(
    terminal: Terminal,
    profile: pathlib.Path,
    fixture: QuotaFixture,
    turn: Json,
    live_model: str | None,
    require_prepared: bool,
) -> Json:
    """Submit an original chat prompt and validate its persisted tool and answer."""
    provider_start = len(fixture.events.provider)
    terminal.send(turn["user"] + "\r")

    def completed() -> bool:
        messages = current_messages(profile, turn["user"])
        return any(
            m["role"] == "assistant"
            and m.get("stopReason") in ("stop", "error", "aborted", "length")
            for m in messages
        )

    terminal.wait(completed, "quota-chat-completion", seconds=120 if live_model else 18)
    messages = current_messages(profile, turn["user"])
    assistant = [m for m in messages if m["role"] == "assistant"]
    final = assistant[-1]
    provider_calls = len(fixture.events.provider) - provider_start
    local = final.get("preparedAnswerFor") == QUOTA_TOOL
    results = [
        m
        for m in messages
        if m["role"] == "toolResult" and m.get("toolName") == QUOTA_TOOL
    ]
    calls = [
        block
        for message in assistant
        for block in message.get("content", [])
        if block.get("type") == "toolCall" and block.get("name") == QUOTA_TOOL
    ]
    if turn["action"].get("interpretation"):
        if not live_model and (not fixture.provider_prompt_seen or provider_calls != 1):
            fail("the interpretation prompt did not use exactly one provider request")
        if calls:
            fail("quota interpretation requested a fresh read")
        counters = interpretation_counters(turn)
        verify_interpretation(final, messages, counters)
        if not live_model:
            payload = fixture.events.provider[provider_start]
            if "Assess the captured tenant quota evidence" in text_content(
                {"content": payload.get("system", "")}
            ):
                fail("quota assessment instructions leaked into a later turn")
            terminal.wait(
                lambda: (
                    f"Request a higher limit for {next(iter(counters))} first."
                    in terminal.screen.text()
                ),
                "visible-quota-interpretation",
            )
        return {
            "localAnswer": False,
            "providerCalls": None if live_model else provider_calls,
            "namedTightCounters": len(counters),
        }
    provider_failure = turn["action"].get("providerFailure")
    if (
        len(calls) != 1
        or len(results) != 1
        or final.get("stopReason") != ("error" if provider_failure else "stop")
    ):
        fail("missing single quota tool execution or expected assistant completion")
    result = results[0]
    admission_calls = int(fixture.provider_used)
    if not live_model and require_prepared and admission_calls:
        fail("expected a prepared quota read before contacting the provider")
    details = result.get("details") or {}
    categories = (
        [details["category"]]
        if details.get("category")
        else ["objects", "resources", "apis"]
    )
    eligible = details.get("usage", {}).get("status") == HTTPStatus.OK and any(
        category not in details["missingCategories"] for category in categories
    )
    if eligible:
        if local or (
            not provider_failure and final.get("usage", {}).get("output", 0) <= 0
        ):
            fail("eligible quota report did not receive a same-turn model assessment")
        if not live_model:
            if provider_calls != admission_calls + 1:
                fail("eligible quota report did not use one assessment request")
            payload = fixture.events.provider[provider_start + admission_calls]
            if payload.get("tools") or payload.get("tool_choice"):
                fail("quota assessment advertised tools")
            tool_results = [
                part
                for message in payload["messages"]
                if isinstance(message["content"], list)
                for part in message["content"]
                if part.get("type") == "tool_result"
            ]
            if not tool_results or text_content(tool_results[-1]) != text_content(
                result
            ):
                fail("quota assessment did not receive the captured quota evidence")
            if "Assess the captured tenant quota evidence" not in text_content(
                {"content": payload.get("system", "")}
            ):
                fail("quota request omitted the assessment instruction")
    elif (
        not local
        or provider_calls != admission_calls
        or text_content(final) != text_content(result)
    ):
        fail("unavailable quota evidence did not keep the local answer")
    rendered_rows = None
    if turn["user"] in (REPORT_PROMPT, PRESSURE_PROMPT):
        if calls[0]["arguments"] or admission_calls:
            fail("plain report did not use the argument-free prepared quota read")
        if provider_failure:
            terminal.wait(
                lambda: (
                    "Show details" in terminal.screen.text()
                    and "Synthetic provider failure" in terminal.screen.text()
                ),
                "quota-card-with-provider-error",
            )
        elif turn["action"]["fixture"] == EMPTY_CASE:
            terminal.wait(
                lambda: (
                    "Show details" in terminal.screen.text()
                    and turn["verdict"] in normalized(terminal.screen.text())
                ),
                "empty-quota-card-with-assessment",
            )
        else:
            if not live_model:
                terminal.wait(
                    lambda: turn["verdict"] in normalized(terminal.screen.text()),
                    "visible-quota-model-assessment",
                )
            rendered_rows = verify_report_card(terminal, result, turn)
    if result.get("isError"):
        fail("quota tool returned an error")
    verify_resolved(turn, details)
    if not verdict_matches(turn["verdict"], text_content(result)):
        fail("quota tool verdict disagreed with the dialogue fixture")
    if (
        not live_model
        and not provider_failure
        and not verdict_matches(turn["verdict"], text_content(final))
    ):
        fail("visible scripted reply disagreed with the quota tool")
    return {
        "arguments": {
            key: calls[0]["arguments"][key]
            for key in ARGUMENTS
            if key in calls[0]["arguments"]
        },
        "resolved": {
            key: details[key]
            for key in ("key", "category", "count", "verifyLimits")
            if key in details
        },
        "inventory": details.get("inventory"),
        **({"inlineRows": rendered_rows} if rendered_rows is not None else {}),
        "prepared": None if live_model else not fixture.provider_used,
        "localAnswer": local,
        "providerCalls": None if live_model else provider_calls,
    }


def slash_verdict_matches(expected: str, visible: str) -> bool:
    """Recognize the same decision and category counts in structured report sections."""
    if verdict_matches(expected, visible):
        return True
    text = normalized(visible.replace("|", " ").replace("│", " "))
    capacity = re.fullmatch(
        r"(Fits|Insufficient capacity|Capacity unknown) · requested (\d+)", expected
    )
    if capacity:
        return capacity[1] in text and f"Requested {capacity[2]}" in text
    counts = re.findall(r"(\d+) (objects|resources|API limits)", expected)
    category = {
        "objects": "Object quotas",
        "resources": "Resource quotas",
        "API limits": "API limits",
    }
    return bool(counts) and all(
        f"{category[kind]} {count} captured" in text for count, kind in counts
    )


def slash_turn(terminal: Terminal, turn: Json) -> Json:
    """Run a slash report and return to the editor before the next turn."""
    terminal.settle(0.08)
    old_size = len(terminal.raw)
    terminal.send(turn["user"] + "\r")
    terminal.wait(
        lambda: (
            len(terminal.raw) > old_size
            and slash_verdict_matches(turn["verdict"], terminal.screen.text())
        ),
        "quota-slash-verdict",
        seconds=15,
    )
    if turn["allowedCalls"]:
        terminal.wait(
            lambda: "to open quota details" in terminal.screen.text(), "quota-summary"
        )
        terminal.send("\x1b")
        terminal.wait(
            lambda: "to open quota details" not in terminal.screen.text(),
            "quota-summary-dismissed",
        )
    return {"slash": True}


def select_scope(
    terminal: Terminal,
    fixture: QuotaFixture,
    action: Json,
    previous_tenant: str | None,
    previous_namespace: str | None,
) -> tuple[str | None, str | None]:
    """Select a synthetic tenant and namespace through their real slash commands."""
    if action["fixture"] == "unbound":
        if previous_tenant is not None:
            fail("unbound fixture must start with a fresh profile")
        return None, None
    tenant, namespace = action["tenant"], action["namespace"]
    label = "context-a" if tenant == "alpha" else "context-b"
    if tenant != previous_tenant:
        context = CONTEXT_A if tenant == "alpha" else CONTEXT_B
        start = len(fixture.events.requests)
        terminal.send(f"/context activate {context}\r")
        terminal.wait(
            lambda: any(
                r["endpoint"] == label
                and r["path"] == "/api/web/namespaces"
                and r["status"] == HTTPStatus.OK
                for r in fixture.events.requests[start:]
            ),
            "quota-context-activation",
        )
        terminal.capture_selection("quota-context", "default", f"Connected · {label}")
        previous_namespace = "default"
    if namespace != previous_namespace and not namespace_command(
        terminal, fixture, namespace, endpoint=label
    ):
        fail("namespace selection did not match the authenticated verification read")
    return tenant, namespace


def replay_turn(
    terminal: Terminal,
    profile: pathlib.Path,
    fixture: QuotaFixture,
    live_model: str | None,
    *,
    require_prepared: bool,
) -> Json:
    """Run the prompt and check its authenticated tenant requests in order."""
    turn = fixture.turn
    start = len(fixture.events.requests)
    try:
        outcome = (
            slash_turn(terminal, turn)
            if "slash" in turn["action"]
            else chat_turn(
                terminal, profile, fixture, turn, live_model, require_prepared
            )
        )
    except AcceptanceError as error:
        outcome = {"failure": str(error)}
    events = [
        r
        for r in fixture.events.requests[start:]
        if turn["action"]["fixture"] in REPORT_FIXTURES or quota_request(r)
    ]
    expected: list[str] = turn["allowedCalls"]
    ordered = [f"{r['method']} {r['path']}" for r in events]
    label = {"alpha": "context-a", "beta": "context-b"}.get(turn["action"]["tenant"])
    scope_ok = all(
        r["endpoint"] == label and r.get("credentialMatches") for r in events
    )
    outcome.update(
        requests=[
            {k: r[k] for k in ("endpoint", "method", "path", "status")}
            for r in events
            if f"{r['method']} {r['path']}" in expected
        ],
        unexpectedRequests=sum(item not in expected for item in ordered),
        requestSequenceMatches=ordered == expected,
        result="pass"
        if ordered == expected and scope_ok and "failure" not in outcome
        else "fail",
    )
    return outcome


def replay_conversation(
    terminal: Terminal,
    profile: pathlib.Path,
    fixture: QuotaFixture,
    case: Json,
    live_model: str | None,
) -> Iterator[Json]:
    """Maintain the conversation's scope until the last turn or a failed observation."""
    tenant = namespace = None
    for index, turn in enumerate(case["turns"], 1):
        fixture.begin(case["id"], index, turn)
        tenant, namespace = select_scope(
            terminal, fixture, turn["action"], tenant, namespace
        )
        outcome = replay_turn(
            terminal,
            profile,
            fixture,
            live_model,
            require_prepared=index in REGRESSIONS.get(case["id"], {}),
        )
        outcome["turn"] = index
        yield outcome
        if outcome["result"] == "fail":
            break


def audit_digest(*values: str) -> str:
    """Use the installed client's key for the current audited gateway route."""
    return hashlib.sha256(
        json.dumps(values, ensure_ascii=False, separators=(",", ":")).encode()
    ).hexdigest()


def configure_litellm(
    agent: pathlib.Path,
    env: dict[str, str],
    model: str,
    *,
    audit_source: pathlib.Path | None = None,
    qualify_with: pathlib.Path | None = None,
) -> None:
    """Copy only the selected model's qualified receipt and use an in-memory API key."""
    base = os.environ["LITELLM_BASE_URL"].rstrip("/")
    parsed = urlsplit(base)
    api_path = os.environ.get("LITELLM_API_BASE_PATH", "/v1")
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or not re.fullmatch(r"/[\w/-]+", api_path)
    ):
        fail("LiteLLM requires a configured HTTPS gateway and API base path")
    primary, catalog, messages = (
        base + api_path,
        base + "/openai/v1",
        base + "/anthropic",
    )
    key = os.environ["LITELLM_API_KEY"]
    relative = (
        pathlib.Path("litellm-audit")
        / audit_digest(primary, catalog, messages, key)
        / (audit_digest(model) + ".json")
    )
    source = audit_source or pathlib.Path(
        os.environ.get("PI_CODING_AGENT_DIR", str(pathlib.Path.home() / ".xcsh/agent"))
    )
    write_json(
        agent / "models.yml",
        {
            "configVersion": 14,
            "providers": {
                "litellm": {
                    "api": "openai-completions",
                    "apiKey": "LITELLM_API_KEY",
                    "baseUrl": primary,
                    "discovery": {
                        "type": "openai-compat",
                        "modelFamily": "gpt",
                        "baseUrl": catalog,
                    },
                },
                "anthropic": {
                    "api": "anthropic-messages",
                    "apiKey": "LITELLM_API_KEY",
                    "baseUrl": messages,
                    "discovery": {
                        "type": "openai-compat",
                        "modelFamily": "claude",
                        "baseUrl": catalog,
                        "fallbackBaseUrl": primary,
                    },
                },
            },
        },
    )
    env.update(LITELLM_BASE_URL=base, LITELLM_API_KEY=key)
    path = source / relative
    if qualify_with is not None and not path.is_file():
        result = subprocess.run(  # noqa: S603 - installed executable and selected catalog model
            [
                str(qualify_with),
                "models",
                "audit",
                "--provider",
                "litellm",
                "--model",
                model,
                "--json",
            ],
            capture_output=True,
            env=env,
            cwd=agent,
            check=False,
            timeout=180,
        )
        if result.returncode:
            fail(
                "the installed executable could not qualify the configured LiteLLM route"
            )
        path = agent / relative
    try:
        receipt = json.loads(path.read_text())
    except (OSError, ValueError):
        fail("the configured LiteLLM gateway and model need a current audit receipt")
    if receipt.get("id") != model or receipt.get("status") != "agent":
        fail("the selected LiteLLM route needs an agent-qualified audit")
    target = agent / relative
    target.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    if path != target:
        write_json(target, receipt)
    for name in ("SSL_CERT_FILE", "SSL_CERT_DIR", "HTTPS_PROXY", "NO_PROXY"):
        if name in os.environ:
            env[name] = os.environ[name]


def conversation(
    options: RunOptions, fixture: QuotaFixture, case: Json, live_model: str | None
) -> Json:
    """Run one dialogue in its own profile and dispose of private observations."""
    receipts: list[Json] = []
    start = len(fixture.events.requests)
    failure = None
    with tempfile.TemporaryDirectory(
        prefix="conversation-", dir=fixture.private
    ) as directory:
        private = pathlib.Path(directory)
        profile, cwd, env, args = make_profile(
            private, fixture, options.executable, "deterministic", options.tls, None
        )
        args[args.index("--tools") + 1] = QUOTA_TOOL
        if live_model:
            args[-4:] = ["--provider", "litellm", "--model", live_model]
            del env["ANTHROPIC_API_KEY"]
            configure_litellm(profile / "config/agent", env, live_model)
        contexts = profile / "xdg-config/xcsh/contexts"
        saved = {p.name: p.read_bytes() for p in contexts.glob("*.json")}
        rows = 56 if case["id"] in REPORT_CASES else 40
        terminal = Terminal(args, env, cwd, private, rows=rows)
        try:
            terminal.wait(lambda: "\x1b[?2004h" in terminal.raw, "quota-input-handler")
            receipts.extend(
                replay_conversation(terminal, profile, fixture, case, live_model)
            )
            if saved != {p.name: p.read_bytes() for p in contexts.glob("*.json")}:
                fail("saved synthetic profile bytes changed")
        except (AcceptanceError, OSError, ValueError, KeyError) as error:
            failure = (
                str(error)
                if isinstance(error, AcceptanceError)
                else type(error).__name__
            )
        finally:
            terminal.close()
    writes = sum(
        r["method"] not in ("GET", "HEAD") for r in fixture.events.requests[start:]
    )
    passed = (
        not failure
        and not writes
        and len(receipts) == len(case["turns"])
        and all(r["result"] == "pass" for r in receipts)
    )
    return {
        "case": case["id"],
        "result": "pass" if passed else "fail",
        "turns": receipts,
        "expectedTurns": len(case["turns"]),
        "tenantWrites": writes,
        **({"failedAt": len(receipts) + 1, "failure": failure} if failure else {}),
    }


def run_quota_matrix(
    options: RunOptions, selected: list[str] | None, live_model: str | None
) -> int:
    """Keep only sanitized per-turn outcomes and one artifact-bound summary."""
    cases = [
        case
        for name in ("development.json", "held-out.json")
        for case in json.loads((DIALOGUES / name).read_text())
    ]
    if (
        len(cases) != CONVERSATION_COUNT
        or sum(len(case["turns"]) for case in cases) != TURN_COUNT
    ):
        fail("original quota corpus must contain 60 conversations and 125 turns")
    original_ids = {case["id"] for case in cases}
    cases.extend((REPORT_CONVERSATION, PRESSURE_CONVERSATION, REPORTED_CONVERSATION))
    chosen = selected or (
        [*REGRESSIONS, *REPORT_CASES] if live_model else [case["id"] for case in cases]
    )
    cases.extend(ASSESSMENT_CASES)
    if len(set(chosen)) != len(chosen) or not set(chosen) <= {
        case["id"] for case in cases
    }:
        fail("unknown or repeated quota case")
    if live_model and set(chosen) & {case["id"] for case in ASSESSMENT_CASES}:
        fail("assessment edge cases use the scripted provider")
    if live_model and not all(
        os.environ.get(key) for key in ("LITELLM_API_KEY", "LITELLM_BASE_URL")
    ):
        fail("configured LiteLLM credentials are required in the process environment")
    results = []
    with tempfile.TemporaryDirectory(
        prefix="quota-", dir=options.output / "private"
    ) as directory:
        fixture = QuotaFixture(pathlib.Path(directory), options)
        try:
            for case in cases:
                if case["id"] in chosen:
                    result = conversation(options, fixture, case, live_model)
                    results.append(result)
                    print(f"{case['id']}: {result['result']}", flush=True)
                    write_json(
                        options.output / "receipts" / (case["id"] + ".json"), result
                    )
        finally:
            fixture.close()
    passed = all(result["result"] == "pass" for result in results)
    turns = sum(len(result["turns"]) for result in results)
    original = [result for result in results if result["case"] in original_ids]
    original_turns = sum(len(result["turns"]) for result in original)
    write_json(
        options.output / "receipts/summary.json",
        {
            "result": "pass" if passed else "fail",
            "fingerprint": {
                k: v
                for k, v in options.fingerprint.items()
                if k not in ("host", "executable")
            },
            "model": live_model or "scripted-anthropic",
            "conversations": len(results),
            "turns": turns,
            "originalConversations": len(original),
            "originalTurns": original_turns,
            "completeMatrix": len(original) == CONVERSATION_COUNT
            and original_turns == TURN_COUNT,
            "localAnswers": sum(
                turn.get("localAnswer", False)
                for result in results
                for turn in result["turns"]
            ),
            "tenantWrites": sum(result["tenantWrites"] for result in results),
        },
    )
    return 0 if passed else 1
