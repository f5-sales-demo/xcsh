"""Sanitize provider-backed conversation evidence before discarding raw captures."""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .common import Json
    from .conversation_cases import Turn

METHODS = {"HEAD", "GET", "POST", "PUT", "PATCH", "DELETE"}
TOOLS = {
    "xcsh_api",
    "xcsh_context",
    "read",
    "grep",
    "find",
    "search_tool_bm25",
    "xcsh_tenant_quotas",
}
HTTP_STATUSES = range(100, 600)
OUTCOMES = {"present", "absent", "verified", "mismatch", "unavailable"}


def label(value: object, allowed: set[str], fallback: str = "other") -> str:
    """Allow only fixed vocabulary in a receipt."""
    return value if isinstance(value, str) and value in allowed else fallback


def status(value: object) -> int | None:
    """Record an HTTP status or an interrupted request."""
    if isinstance(value, int) and not isinstance(value, bool):
        return value if value == 0 or value in HTTP_STATUSES else None
    return None


def response(details: Json, field: str) -> Json | None:
    """Retain a verification outcome without its reason or returned data."""
    result = details.get(field)
    if not isinstance(result, dict):
        return None
    return {
        "outcome": label(result.get("outcome"), OUTCOMES),
        "httpStatus": status(result.get("status")),
    }


def route_label(path: str, expected: dict[str, int], extra: dict[str, int]) -> str:
    """Identify exact route matches while keeping paths and query values private."""
    if path in expected:
        return f"expected-{expected[path]}"
    if path == "/api/web/namespaces":
        return "namespace-discovery"
    return f"extra-{extra.setdefault(path, len(extra) + 1)}"


def describe_provider_turn(
    turn: Turn, messages: list[Json], events: list[Json]
) -> Json:
    """Match tool results to numbered HTTP requests without emitting identifiers."""
    expected = {
        path: index
        for index, path in enumerate(
            dict.fromkeys(item.path for item in turn.exchanges), 1
        )
    }
    extra: dict[str, int] = {}
    results = {
        message.get("toolCallId"): message
        for message in messages
        if message.get("role") == "toolResult"
    }
    calls = [
        entry
        for message in messages
        if message.get("role") == "assistant"
        for entry in message.get("content", ())
        if entry.get("type") == "toolCall"
    ]
    return {
        "expectedTools": [label(call.name, TOOLS) for call in turn.calls],
        "observedTools": [label(call.get("name"), TOOLS) for call in calls],
        "expectedRequests": [
            {
                "method": label(item.method, METHODS),
                "route": route_label(item.path, expected, extra),
                "httpStatus": status(item.status),
            }
            for item in turn.exchanges
        ],
        "wire": [
            {
                "method": label(event.get("method"), METHODS),
                "route": route_label(event["path"], expected, extra),
                "httpStatus": status(event.get("status")),
                "credentialMatches": bool(event.get("credentialMatches")),
            }
            for event in events
        ],
        "apiCalls": [
            describe_api_call(call, results.get(call.get("id"), {}), events)
            for call in calls
            if call.get("name") == "xcsh_api"
        ],
    }


def describe_api_call(call: Json, result: Json, events: list[Json]) -> Json:
    """Associate the primary result with the exact recorded request ID."""
    arguments = call.get("arguments") or {}
    details = result.get("details") or {}
    request_id = details.get("requestId")
    return {
        "method": label(arguments.get("method"), METHODS),
        "error": bool(result.get("isError")),
        "httpStatus": status(details.get("status")),
        "writeAttempted": details.get("writeAttempted") is True
        if "writeAttempted" in details
        else None,
        "preflight": response(details, "mutationPreflight"),
        "readback": response(details, "mutationReadback"),
        "wireIndices": [
            index
            for index, event in enumerate(events, 1)
            if request_id and event.get("requestId") == request_id
        ],
    }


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
