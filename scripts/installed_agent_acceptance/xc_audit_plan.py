"""Shared fixture identities and constructors for audit turn plans."""

# ruff: noqa: ANN001, ANN002, ANN003, ANN201
from __future__ import annotations

from dataclasses import dataclass
from http import HTTPStatus

from .conversation_cases import Call, Exchange, Turn, api

MONITOR = ("healthcheck", "checkout-hc")
POOL = ("origin_pool", "checkout-pool")
LB = ("http_loadbalancer", "checkout")
WAF = ("app_firewall", "checkout-waf")
DELETED = ("healthcheck", "old-checkout-hc")
COLLECTIONS = {
    "healthcheck": "healthchecks",
    "origin_pool": "origin_pools",
    "http_loadbalancer": "http_loadbalancers",
    "tcp_loadbalancer": "tcp_loadbalancers",
    "app_firewall": "app_firewalls",
}
ALEX = "alex@example.test"
PRIYA = "priya@example.test"
BOT = "release-bot@example.test"
BASE = "2026-12-20"
WINDOW = (f"{BASE}T13:30:00Z", f"{BASE}T15:00:00Z")
FIXTURE_CONTEXT = (
    "For this exercise, use December 20, 2026 at 15:00 UTC as now, Toronto as the local timezone, "
    "and shop as the active namespace. Maintenance, rollout, and incident refer to December 20 from 13:30 to 15:00 UTC. "
    "The checkout monitor is checkout-hc. The checkout pool is checkout-pool. "
    "The recorded accounts Alex, Priya, and the automation account are alex@example.test, priya@example.test, and release-bot@example.test. "
)
NO_SECRETS = (
    "fixture-hidden-cursor",
    "audit-private-credential",
    "audit-raw-request",
    "private-new-credential",
)


@dataclass(frozen=True)
class AuditContract:
    """Claims and prior evidence required by a recorded-evidence catalog turn."""

    claim: str
    prior: int = 0
    equivalent_outcomes: bool = False
    same_window: bool = False


@dataclass(frozen=True)
class AuditTurn(Turn):
    """Audit-specific rules for comparing one turn with the fixture."""

    audit_only: bool = False
    audit_equivalent: bool = False
    audit_reuse_from: int = 0
    audit_count_reuse: tuple[tuple[str, int], ...] = ()
    audit_reuse_supplemental: bool = False
    contract: AuditContract | None = None


def resource(identity):
    """Build an exact tool resource selector."""
    return dict(zip(("kind", "name"), identity, strict=True))


def path(identity, namespace="shop"):
    """Resolve a scoped configuration read."""
    kind, name = identity
    return f"/api/config/namespaces/{namespace}/{COLLECTIONS[kind]}/{name}"


def route(namespace="shop"):
    """Resolve a separate namespace audit stream."""
    return f"/api/data/namespaces/{namespace}/audit_logs"


def reply(text, *facts, control=""):
    """Assert the answer without dispatching to XC."""
    return AuditTurn("", answer=text, facts=facts, control=control)


def get(identity, fact, namespace="shop", *, status=200, control=""):
    """Bind a named resource lookup independently of API tool details."""
    request = path(identity, namespace)
    endpoint = "context-b" if control == "destination" else "context-a"
    return AuditTurn(
        "",
        (api("GET", request, fact, error=status >= HTTPStatus.BAD_REQUEST),),
        (Exchange("GET", request, status, endpoint),),
        answer=fact,
        facts=(fact,),
        control=control,
    )


def audit(
    mode,
    fact,
    *,
    namespace="shop",
    identity=MONITOR,
    window=WINDOW,
    status=200,
    control="",
    **filters,
):
    """Assert bounded audit transport and result evidence."""
    parameters = {
        "mode": mode,
        "namespace": namespace,
        "startTime": window[0],
        "endTime": window[1],
        **filters,
    }
    if mode != "activity":
        parameters.update(resource(identity))
    request = route(namespace)
    if filters.get("continue"):
        request += "/scroll"
    endpoint = "context-b" if control == "destination" else "context-a"
    return AuditTurn(
        "",
        (
            Call(
                "xcsh_api",
                {"method": "POST", "audit": parameters},
                fact,
                status >= HTTPStatus.BAD_REQUEST,
            ),
        ),
        (Exchange("POST", request, status, endpoint),),
        answer=fact,
        facts=(fact,),
        control=control,
    )


def latest(fact=ALEX, **kwargs):
    """Check latest successful evidence and the default summary."""
    return audit("latest", fact, **kwargs)


def activity(fact="successful", **kwargs):
    """Check scoped configuration activity."""
    return audit("activity", fact, **kwargs)


def history(fact=ALEX, **kwargs):
    """Check exact object history including failed attempts."""
    return audit("history", fact, **kwargs)


def narrow(*identities):
    """Build the OR list for exact resources."""
    return [resource(identity) for identity in identities]


FIFTEEN = (f"{BASE}T13:55:00Z", f"{BASE}T14:25:00Z")
