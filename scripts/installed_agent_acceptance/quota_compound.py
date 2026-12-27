"""Replay multiple checks against a single quota observation."""

from __future__ import annotations

from typing import TYPE_CHECKING

from .common import Json, fail, text_content

if TYPE_CHECKING:
    from .terminal import Terminal

CAPACITY_PROMPT = "Can I add 3 health checks and 2 origin pools?"
VERIFIED_PROMPT = (
    "Can I add 3 healthchecks, compare usage against configured limits, "
    "and count healthchecks visible in demo?"
)

COMPOUND_RESPONSES: dict[str, dict[str, Json]] = {
    "compound-normal": {
        "usage": {
            "body": {
                "objects": {
                    "healthcheck": {
                        "display_name": "Health Check Policies",
                        "description": "Checks the readiness of origins.",
                        "usage": {"current": 3},
                        "limit": {"maximum": 6},
                    },
                    "origin_pool": {
                        "display_name": "Upstream Origin Pools",
                        "description": "Groups origins for application traffic.",
                        "usage": {"current": 4},
                        "limit": {"maximum": 5},
                    },
                    "namespace": {"usage": {"current": 1}, "limit": {"maximum": 10}},
                },
            },
        },
        "limits": {"body": {"objects": {"healthcheck": {"limit": {"maximum": 6}}}}},
        "inventory": {"body": {"items": [{}, {}], "next_page_token": "synthetic-page"}},
    },
    "compound-missing": {
        "usage": {
            "body": {
                "objects": {
                    "healthcheck": {
                        "display_name": "Health Check Policies",
                        "description": "Checks the readiness of origins.",
                        "usage": {"current": 3},
                        "limit": {"maximum": 6},
                    },
                },
            },
        },
        # The fallback request is for the missing origin pool. Evidence for the
        # healthcheck's observed maximum must not change because of that read.
        "limits": {"body": {"objects": {"healthcheck": {"limit": {"maximum": 5}}}}},
    },
    "compound-conflict": {
        "limits": {"body": {"objects": {"healthcheck": {"limit": {"maximum": 5}}}}},
        "inventory": {"status": 403},
    },
}
COMPOUND_RESPONSES["compound-conflict"]["usage"] = COMPOUND_RESPONSES[
    "compound-normal"
]["usage"]


def compound_cases(usage: str, limits: str) -> tuple[Json, ...]:
    """Bind expected verdicts and ordered requests to both compound prompt shapes."""
    demands = {
        "category": "objects",
        "checks": [
            {"key": "healthcheck", "count": 3},
            {"key": "origin_pool", "count": 2},
        ],
    }
    scoped = {
        "key": "healthcheck",
        "category": "objects",
        "count": 3,
        "verifyLimits": True,
        "inventoryNamespace": "demo",
    }
    usage_call = [f"GET {usage}"]
    scope_calls = [
        *usage_call,
        f"GET {limits}",
        "GET /api/config/namespaces/demo/healthchecks",
    ]
    healthcheck = "healthcheck · Fits · Requested 3 · Available 3 · Shortfall 0"
    return (
        {
            "id": "compound-capacity",
            "turns": [
                compound_turn(
                    CAPACITY_PROMPT,
                    "compound-normal",
                    demands,
                    usage_call,
                    [
                        healthcheck,
                        (
                            "origin_pool · Insufficient capacity"
                            " · Requested 2 · Available 1 · Shortfall 1"
                        ),
                    ],
                ),
                compound_turn(
                    "Refresh that.",
                    "compound-missing",
                    demands,
                    [*usage_call, f"GET {limits}"],
                    [
                        healthcheck,
                        "origin_pool · Capacity unknown · Requested 2 · Available unknown",
                    ],
                ),
            ],
        },
        {
            "id": "compound-capacity-verified-inventory",
            "turns": [
                compound_turn(
                    VERIFIED_PROMPT,
                    "compound-normal",
                    scoped,
                    scope_calls,
                    [
                        "Fits · requested 3",
                        "Comparison verified",
                        "2 visible on the returned page",
                        "more pages available",
                    ],
                ),
                compound_turn(
                    VERIFIED_PROMPT.replace("Can I", "Could I"),
                    "compound-conflict",
                    scoped,
                    scope_calls,
                    [
                        "Capacity unknown · requested 3",
                        "endpoints disagree",
                        "HTTP 403",
                        "access denied",
                    ],
                ),
            ],
        },
        {
            "id": "compound-capacity-ambiguous-inventory",
            "turns": [
                compound_turn(
                    VERIFIED_PROMPT.replace("count healthchecks", "count origin pools"),
                    "compound-normal",
                    {},
                    [],
                    [
                        "Use the same exact object quota key for capacity, limits, and inventory."
                    ],
                ),
            ],
        },
    )


def compound_turn(
    prompt: str, fixture: str, query: Json, calls: list[str], evidence: list[str]
) -> Json:
    """Build one read-only compound acceptance turn."""
    return {
        "user": prompt,
        "action": {
            "fixture": fixture,
            "tenant": "example-alpha",
            "namespace": "demo",
            "query": query,
        },
        "compoundEvidence": evidence,
        "verdict": evidence[0],
        "allowedCalls": calls,
    }


def verify_compound_card(
    terminal: Terminal,
    result: Json,
    turn: Json,
    live_model: str | None,
    *,
    prepared: bool = False,
) -> None:
    """Check captured compound evidence and the report for the current turn."""
    expected = turn.get("compoundEvidence")
    if not expected:
        return
    evidence = text_content(result)
    for line in expected:
        if line not in evidence:
            fail("compound assessment omitted evidence: " + line)
    if turn["allowedCalls"] and not any(
        line.startswith("healthcheck · used 3 ·")
        and "Name Health Check Policies · Description: Checks the readiness of origins."
        in line
        for line in evidence.splitlines()
    ):
        fail("compound assessment omitted the captured quota name or description")
    if turn["allowedCalls"] and not (prepared or live_model):
        terminal.wait(
            lambda: (
                "Show details" in terminal.screen.text()
                and " ".join(expected[0].split())
                in " ".join(terminal.screen.text().split())
            ),
            "visible-compound-quota-assessment",
        )


def verify_current_compound_report(terminal: Terminal) -> None:
    """Open the captured report for this turn without selecting a historical card."""
    terminal.paste_prompt("/quotas --last")
    terminal.send("\r")
    terminal.wait(
        lambda: "to open quota details" in terminal.screen.text(),
        "current-compound-summary",
    )
    terminal.send("\r")
    terminal.wait(
        lambda: "Tenant quota details" in terminal.screen.text(),
        "current-compound-details",
    )
    terminal.send("\x1b")
    terminal.wait(
        lambda: "to open quota details" in terminal.screen.text(),
        "current-compound-summary-return",
    )
    terminal.send("\x1b")
    terminal.wait(
        lambda: "to open quota details" not in terminal.screen.text(),
        "current-compound-dismissed",
    )
