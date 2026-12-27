"""Verify the provider continuation of a captured tenant quota observation."""

from __future__ import annotations

import re
from http import HTTPStatus

from .common import Json, fail, text_content

QUOTA_TOOL = "xcsh_quotas"
ASSESSMENT_INSTRUCTION = "Assess the captured tenant quota evidence"
EMPTY_CASE = "quota-assessment-empty"
FAILURE_CASE = "quota-assessment-provider-failure"


def assessment_cases(report_turn: Json) -> tuple[Json, ...]:
    """Use the plain report prompt for the empty result and failing provider."""
    action = report_turn["action"]
    return (
        {
            "id": EMPTY_CASE,
            "turns": [
                {
                    **report_turn,
                    "action": {**action, "fixture": EMPTY_CASE},
                    "verdict": "0 objects · 0 resources · 0 API limits",
                },
            ],
        },
        {
            "id": FAILURE_CASE,
            "turns": [
                {**report_turn, "action": {**action, "providerFailure": True}},
            ],
        },
    )


def has_assessment_instruction(payload: Json) -> bool:
    """Match the request-scoped system instruction in an Anthropic payload."""
    return ASSESSMENT_INSTRUCTION in text_content(
        {"content": payload.get("system", "")}
    )


def verify_assessment_request(payload: Json, result: Json) -> None:
    """Check the provider saw the captured observation without tools."""
    if payload.get("tools") or payload.get("tool_choice"):
        fail("quota assessment advertised tools")
    tool_results = [
        part
        for message in payload["messages"]
        if isinstance(message["content"], list)
        for part in message["content"]
        if part.get("type") == "tool_result"
    ]
    if not tool_results or text_content(tool_results[-1]) != text_content(result):
        fail("quota assessment did not receive the captured quota evidence")
    instruction = text_content({"content": payload.get("system", "")})
    if not has_assessment_instruction(payload) or (
        "Use the captured short name alongside the exact quota key" not in instruction
    ):
        fail("quota request omitted the assessment or counter naming instruction")


def uses_prepared_compound_card(version: str) -> bool:
    """Native quota dispatch first shipped in the v30.1 line."""
    match = re.fullmatch(r"xcsh/(\d+)\.(\d+)\.\d+(?:[-+].+)?", version)
    return bool(match and (int(match[1]), int(match[2])) >= (30, 1))


def verify_prepared_compound_completion(
    final: Json, provider_calls: int | None
) -> None:
    """Require the native card provider boundary and its empty completion marker."""
    if (
        final.get("preparedAnswerFor") != QUOTA_TOOL
        or final.get("stopReason") != "stop"
        or text_content(final)
        or provider_calls not in (None, 0)
    ):
        fail("prepared compound quota card did not complete locally")


def verify_quota_completion(
    result: Json,
    final: Json,
    requests: list[Json] | None,
    provider_admitted: bool,
    *,
    provider_failure: bool,
    prepared_compound: bool = False,
) -> None:
    """Check the expected completion for the selected report route."""
    if prepared_compound:
        verify_prepared_compound_completion(
            final, None if requests is None else len(requests)
        )
        return
    admission_calls = int(provider_admitted)
    details = result.get("details") or {}
    categories = (
        [details["category"]]
        if details.get("category")
        else ["objects", "resources", "apis"]
    )
    eligible = details.get("usage", {}).get("status") == HTTPStatus.OK and any(
        category not in details["missingCategories"] for category in categories
    )
    local = final.get("preparedAnswerFor") == QUOTA_TOOL
    if eligible:
        if local or (
            not provider_failure and final.get("usage", {}).get("output", 0) <= 0
        ):
            fail("eligible quota report did not receive a same-turn model assessment")
        if requests is not None:
            if len(requests) != admission_calls + 1:
                fail("eligible quota report did not use one assessment request")
            verify_assessment_request(requests[-1], result)
    elif (
        not local
        or (requests is not None and len(requests) != admission_calls)
        or text_content(final) != text_content(result)
    ):
        fail("unavailable quota evidence did not keep the local answer")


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
        counter = re.escape(name)
        direct_value = rf"{counter}[^\d\n]*\b{remaining}\b"
        labeled_value = (
            rf"{counter}[^\n]*\b{remaining}\b"
            r"(?:\s+(?:slots|objects))?\s+(?:remaining|left|available)\b"
        )
        if not re.search(direct_value, answer) and not re.search(labeled_value, answer):
            fail(
                "provider interpretation omitted a tight counter or its exact headroom"
            )
    if not re.search(
        r"\b(?:recommend|request|increase|free|prioriti[sz]e|monitor)\b",
        answer,
        re.IGNORECASE,
    ):
        fail("provider interpretation omitted an actionable recommendation")
