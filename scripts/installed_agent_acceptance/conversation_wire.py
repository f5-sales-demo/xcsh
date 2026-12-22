"""Compare installed conversation results with the independently observed HTTP transport."""

from __future__ import annotations

from collections import Counter
from http import HTTPStatus
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

from .common import fail, require, text_content
from .conversation_cases import CardEvidence, Exchange
from .conversation_fixture import implicit_namespace_probe, matches
from .xc_api_prompts import WHO

if TYPE_CHECKING:
    from .common import Json
    from .conversation_cases import Turn


def check_exchanges(
    turn: Turn,
    messages: list[Json],
    events: list[Json],
    *,
    extra_read: int | None = None,
    provider: bool = False,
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
    observed = tuple(
        Exchange(e["method"], e["path"], e["status"] or 0, e["endpoint"])
        for index, e in transport
        if index not in (extra_read, context_lookup)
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
        call.arguments["payload"] for call in turn.calls if "payload" in call.arguments
    ]
    if isinstance(turn.card, CardEvidence) and all(
        request.method == "GET" for request in turn.exchanges
    ):
        planned = []
    if not any(key in arguments for key in ("traffic", "trace", "audit")):
        for index, payload in enumerate(planned):
            if (
                isinstance(payload, dict)
                and payload.get("continue") is True
                and arguments.get("path", "").endswith("/audit_logs/scroll")
            ):
                require(
                    isinstance(sent[index], dict)
                    and bool(sent[index].get("scroll_id")),
                    "audit continuation was not resolved privately",
                )
                planned[index] = {}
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
