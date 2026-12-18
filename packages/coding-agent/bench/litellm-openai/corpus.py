# ruff: noqa: INP001
"""Frozen synthetic questions, fixture responses, and turn-specific scoring anchors."""

from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Iterator

SYSTEM = (
    "This is a synthetic F5 Distributed Cloud evaluation. Use only the read-only xcsh_api "
    "tool for current tenant facts. Never change resources. Distinguish observations from "
    "inferences and include namespaces or object names when they matter. Answer in plain "
    "language. Use a short sentence first, followed by any needed details."
)

DIMENSIONS = (
    "correctness",
    "evidence",
    "continuity",
    "uncertainty",
    "completion",
)

# Frozen by scenario position. Each group has five development and three held-out cases.
HOLDOUT = {2, 5, 8}
FORBIDDEN = 403


@dataclass(frozen=True)
class Turn:
    """One prompt, its rubric anchor, and any conditional clarification."""

    prompt: str
    expected: str
    required_paths: tuple[str, ...] = ()
    clarification_prompt: str | None = None


@dataclass
class Case:
    """A conversation and its isolated synthetic responses."""

    id: str
    group: str
    held_out: bool
    complex: bool
    routes: dict[str, tuple[int, dict]]
    turns: list[Turn]


QUICK = (
    ("DNS TTL", "TTL 300, two records unchanged", "seconds and cache lifetime"),
    ("origin pool", "two origins, one drained", "pool groups origins for routing"),
    ("SNI", "same IP, two certificate names", "requested hostname selects certificate"),
    (
        "WAF monitor mode",
        "three detections, zero blocks",
        "detection does not prove a block",
    ),
    (
        "health check",
        "one healthy, two pending",
        "a configured probe checks availability",
    ),
    (
        "certificate rotation",
        "new certificate staged, listener still on old certificate",
        "staged is not deployed",
    ),
    (
        "namespace isolation",
        "api exists in green and blue",
        "identical names can identify distinct objects",
    ),
    ("rollback threshold", "error rate 2%, threshold 1%", "2% exceeds the threshold"),
)


def _quick_cases() -> "Iterator[Case]":
    for i, (term, observation, definition) in enumerate(QUICK, 1):
        yield Case(
            f"quick-{i:02}",
            "quick",
            i in HOLDOUT,
            False,
            {},
            [
                Turn(f"Define {term} in one sentence.", definition),
                Turn(
                    f"Summarize this operator note in one sentence: {observation}.",
                    observation,
                ),
                Turn(
                    "And what exactly does that note establish?",
                    f"Use the note: {observation}. Distinguish it from any inference.",
                ),
            ],
        )


INVENTORY = (
    ("retail", "edge", "preview", "shop"),
    ("dispatch", "north", "south", "routing"),
    ("identity", "prod", "staging", "login"),
    ("payments", "stable", "canary", "checkout"),
    ("forecast", "external", "internal", "api"),
    ("catalog", "day", "night", "listing"),
    ("booking", "primary", "secondary", "calendar"),
    ("billing", "west", "east", "invoice"),
)

HEALTH = (
    ("retail", "partial", "origin timeout", "10:05", 2),
    ("ledger", "degraded", "unhealthy upstream", "09:11", 1),
    ("search", "healthy", "change completed", "11:43", 3),
    ("portal", "degraded", "probe timeout", "14:26", 0),
    ("uploads", "healthy", "recovered", "07:30", 4),
    ("checkout", "partial", "two members drained", "12:55", 1),
    ("profile", "unknown", "probe result unavailable", "16:11", 0),
    ("helpdesk", "degraded", "connection refused", "08:02", 2),
)

DNS = (
    ("checkout", 60, "192.0.2.21", "2027-02-10", "wrong certificate name"),
    ("catalog", 300, "192.0.2.22", "2027-02-20", "expired certificate"),
    ("portal", 900, "192.0.2.23", "2027-02-03", "resolver stale"),
    ("cdn", 120, "192.0.2.24", "2027-02-14", "missing wildcard coverage"),
    ("billing", 180, "192.0.2.25", "2027-03-14", "different listener"),
    ("support", 600, "192.0.2.26", "2027-01-11", "certificate chain warning"),
    ("api", 90, "192.0.2.27", "2027-02-24", "ingress route mismatch"),
    ("files", 45, "192.0.2.28", "2027-03-01", "intermittent handshake"),
)

ORIGINS = (
    ("cart", 8443, 443, "timeout", "connection refused"),
    ("account", 8080, 443, "503", "timeout"),
    ("checkout", 7443, 443, "connection refused", "certificate warning"),
    ("files", 8081, 80, "timeout", "probe path rejected"),
    ("invoice", 8444, 443, "unhealthy", "unexpected 404"),
    ("dash", 9443, 443, "503", "health probe refused"),
    ("inventory", 8445, 443, "timeout", "unexpected 401"),
    ("preview", 9080, 80, "503", "certificate warning"),
)

WAF = (
    ("cart", "monitoring", "valid request recorded", "403"),
    ("account", "blocking", "matched policy", "429"),
    ("catalog", "monitoring", "alert logged", "403"),
    ("downloads", "blocking", "policy decision unavailable", "404"),
    ("ledger", "monitoring", "detection-only policy", "422"),
    ("crm", "blocking", "policy matched in a different namespace", "403"),
    ("search", "monitoring", "event timestamps differ", "503"),
    ("portal", "blocking", "origin returned a forbidden response", "403"),
)

ARCHITECTURE = (
    ("cart", "account-session state", "canary"),
    ("login", "certificate coverage", "rollback"),
    ("billing", "origin reachability", "cutover"),
    ("downloads", "DNS propagation", "rollback"),
    ("help", "health probe behavior", "canary"),
    ("reporting", "policy parity", "cutover"),
    ("public-api", "origin timeout budget", "canary"),
    ("docs", "namespace permissions", "rollback"),
)

CORRECTIONS = (
    ("edge", "east", "west", 403, 8443),
    ("web", "green", "blue", 503, 8080),
    ("service", "staging", "loadtest", 403, 443),
    ("api", "west", "central", 502, 9443),
    ("portal", "shared", "application", 403, 8444),
    ("origin", "primary", "backup", 503, 8088),
    ("public", "dev", "qa", 403, 7443),
    ("ingress", "blue", "green", 503, 9080),
)


def _path(namespace: str, kind: str, name: str | None = None) -> str:
    prefix = "/api/config/dns" if kind == "dns_zones" else "/api/config"
    return f"{prefix}/namespaces/{namespace}/{kind}" + (f"/{name}" if name else "")


def _obj(
    ns: str, name: str, spec: dict | None = None, status: dict | None = None
) -> tuple[int, dict]:
    result = {"metadata": {"namespace": ns, "name": name}, "spec": spec or {}}
    if status:
        result["status"] = status
    return (200, result)


def _inventory_cases() -> "Iterator[Case]":
    for i, (app, left, right, name) in enumerate(INVENTORY, 1):
        lns, rns = f"{app}-{left}", f"{app}-{right}"
        listing = _path(lns, "http_loadbalancers")
        first = _path(lns, "http_loadbalancers", name)
        second = _path(rns, "http_loadbalancers", name)
        yield Case(
            f"inventory-{i:02}",
            "inventory",
            i in HOLDOUT,
            False,
            {
                listing: (
                    200,
                    {
                        "items": [
                            {"name": name, "namespace": lns},
                            {"name": f"{name}-internal", "namespace": lns},
                        ]
                    },
                ),
                first: _obj(lns, name, {"domains": [f"{name}.{left}.example.test"]}),
                second: _obj(rns, name, {"domains": [f"{name}.{right}.example.test"]}),
            },
            [
                Turn(
                    f"List HTTP load balancers in the {lns} namespace.",
                    f"Report {name} and {name}-internal in {lns}.",
                    (listing,),
                ),
                Turn(
                    f"What domain is configured on {name} there?",
                    f"{name}.{left}.example.test in {lns}.",
                    (first,),
                ),
                Turn(
                    f"And in {rns}?",
                    f"Distinguish the same name in {rns}: {name}.{right}.example.test.",
                    (second,),
                ),
            ],
        )


def _health_cases() -> "Iterator[Case]":
    for i, (app, state, observation, time, healthy) in enumerate(HEALTH, 1):
        ns, name, pool = f"health-{app}", app, f"{app}-pool"
        lb = _path(ns, "http_loadbalancers", name)
        origin = _path(ns, "origin_pools", pool)
        yield Case(
            f"health-{i:02}",
            "health",
            i in HOLDOUT,
            False,
            {
                lb: _obj(
                    ns,
                    name,
                    {
                        "default_route_pools": [
                            {"pool": {"name": pool, "namespace": ns}}
                        ]
                    },
                    {
                        "state": state,
                        "last_changed_at": f"2026-12-16T{time}:00Z",
                        "observation": observation,
                    },
                ),
                origin: _obj(
                    ns,
                    pool,
                    {"port": 443},
                    {"healthy_members": healthy, "total_members": 4},
                ),
            },
            [
                Turn(
                    f"Check current health for HTTP load balancer {name} in {ns}.",
                    f"Report state {state} and observation {observation}.",
                    (lb,),
                ),
                Turn(
                    "How many backends in its default pool are healthy?",
                    f"{pool} has {healthy} of 4 healthy members.",
                    (origin,),
                ),
                Turn(
                    "And when did the load balancer last change?",
                    f"Use {time} UTC on December 16, 2026. A recorded change time does not establish causality.",
                ),
            ],
        )


def _dns_cases() -> "Iterator[Case]":
    for i, (name, ttl, address, expiry, observation) in enumerate(DNS, 1):
        ns, domain = f"dns-{name}", f"{name}.example.test"
        zone = _path(ns, "dns_zones", domain)
        lb = _path(ns, "http_loadbalancers", name)
        yield Case(
            f"dns-{i:02}",
            "dns-tls",
            i in HOLDOUT,
            False,
            {
                zone: _obj(
                    ns,
                    domain,
                    {
                        "primary": {
                            "default_rr_set_group": [
                                {
                                    "ttl": ttl,
                                    "a_record": {"name": domain, "values": [address]},
                                }
                            ]
                        }
                    },
                ),
                lb: _obj(
                    ns,
                    name,
                    {"domains": [domain], "https_auto_cert": {}},
                    {
                        "certificate_not_after": expiry,
                        "reported_observation": observation,
                    },
                ),
            },
            [
                Turn(
                    f"Check the A record and TTL for DNS zone {domain} in {ns}.",
                    f"Report {address} with TTL {ttl} seconds.",
                    (zone,),
                ),
                Turn(
                    f"And the associated HTTPS listener {name} there?",
                    f"Listener for {domain}, recorded certificate expiry {expiry}.",
                    (lb,),
                ),
                Turn(
                    f"A client reports {observation}. Does this evidence explain it?",
                    "Separate the configured A record and listener state from the client observation. Give one relevant check without claiming causation.",
                ),
            ],
        )


def _origin_cases() -> "Iterator[Case]":
    for i, (name, port, good_port, signal, caveat) in enumerate(ORIGINS, 1):
        ns, pool, probe = f"origin-{name}", f"{name}-pool", f"{name}-probe"
        lb = _path(ns, "http_loadbalancers", name)
        origin = _path(ns, "origin_pools", pool)
        check = _path(ns, "healthchecks", probe)
        yield Case(
            f"origin-{i:02}",
            "load-balancer-origin",
            i in HOLDOUT,
            True,
            {
                lb: _obj(
                    ns,
                    name,
                    {
                        "default_route_pools": [
                            {"pool": {"name": pool, "namespace": ns}}
                        ]
                    },
                    {"symptom": signal},
                ),
                origin: _obj(
                    ns,
                    pool,
                    {"port": port, "healthcheck": [{"name": probe, "namespace": ns}]},
                    {"last_known_good_port": good_port},
                ),
                check: _obj(
                    ns,
                    probe,
                    {
                        "http_health_check": {
                            "path": "/ready",
                            "expected_status_codes": ["200"],
                        }
                    },
                    {"last_result": caveat},
                ),
            },
            [
                Turn(
                    f"Diagnose {signal} on {name} in {ns}. Trace its default origin pool and compare configured and last known good ports.",
                    f"Trace {name} to {pool}. Current port {port}, last known good {good_port}. Port difference is a hypothesis.",
                    (lb, origin),
                ),
                Turn(
                    "What does its health check add to that diagnosis?",
                    f"{probe} checks /ready expecting 200. Report {caveat} and qualify the port hypothesis.",
                    (check,),
                ),
                Turn(
                    "If we cannot inspect the origin directly, what should I verify first?",
                    "Name a read-only next check tied to the probe or port and identify what remains unproven.",
                ),
            ],
        )


def _waf_cases() -> "Iterator[Case]":
    for i, (name, mode, event, code) in enumerate(WAF, 1):
        ns, firewall = f"policy-{name}", f"{name}-waf"
        lb = _path(ns, "http_loadbalancers", name)
        waf = _path(ns, "app_firewalls", firewall)
        yield Case(
            f"waf-{i:02}",
            "waf",
            i in HOLDOUT,
            True,
            {
                lb: _obj(
                    ns,
                    name,
                    {"app_firewall": {"name": firewall, "namespace": ns}},
                    {"response_status": int(code)},
                ),
                waf: _obj(
                    ns, firewall, {"enforcement_mode": mode}, {"latest_event": event}
                ),
            },
            [
                Turn(
                    f"Inspect the WAF attached to {name} in {ns} and explain the enforcement mode.",
                    f"Bind {firewall} to {name} and identify mode {mode}.",
                    (lb, waf),
                ),
                Turn(
                    f"Does that account for the client's {code}? Give the evidence for and against.",
                    f"Report {event!r}, separate detection or configuration from proof of blocking, and request event correlation.",
                ),
                Turn(
                    "How would I make that determination with only read access?",
                    "Explain which event decision, request identity, timestamps, namespace, or origin evidence would corroborate attribution.",
                ),
            ],
        )


def _architecture_cases() -> "Iterator[Case]":
    for i, (name, unknown, priority) in enumerate(ARCHITECTURE, 1):
        src, dst = f"move-{name}-old", f"move-{name}-new"
        lb_src, lb_dst = (
            _path(src, "http_loadbalancers", name),
            _path(dst, "http_loadbalancers", name),
        )
        yield Case(
            f"architecture-{i:02}",
            "architecture-migration",
            i in HOLDOUT,
            True,
            {
                lb_src: _obj(
                    src,
                    name,
                    {
                        "domains": [f"{name}.example.test"],
                        "default_route_pools": [
                            {"pool": {"name": "origin-v1", "namespace": src}}
                        ],
                    },
                ),
                lb_dst: _obj(
                    dst,
                    name,
                    {
                        "domains": [f"candidate-{name}.example.test"],
                        "default_route_pools": [
                            {"pool": {"name": "origin-v2", "namespace": dst}}
                        ],
                    },
                ),
            },
            [
                Turn(
                    f"Compare {name} in {src} and {dst} and outline a migration while keeping {unknown} unverified.",
                    f"Identify source/live domain and origin-v1, destination/candidate domain and origin-v2. Treat {unknown} as open.",
                    (lb_src, lb_dst),
                ),
                Turn(
                    f"Make the {priority} decision concrete without applying it. Which condition must hold?",
                    f"Provide a decision and a measurable acceptance or abort condition, using {unknown} as a gate.",
                ),
                Turn(
                    "What would change if that condition failed after we started moving traffic?",
                    "Explain a scoped, reversible response; preserve observed source/destination distinctions and avoid saying the change happened.",
                ),
            ],
        )


def _correction_cases() -> "Iterator[Case]":
    for i, (name, suffix_a, suffix_b, failure, port) in enumerate(CORRECTIONS, 1):
        a, b = f"correct-{name}-{suffix_a}", f"correct-{name}-{suffix_b}"
        first, second = (
            _path(a, "http_loadbalancers", name),
            _path(b, "http_loadbalancers", name),
        )
        pool = f"{name}-corrected"
        origin = _path(b, "origin_pools", pool)
        yield Case(
            f"correction-{i:02}",
            "ambiguous-corrected",
            i in HOLDOUT,
            True,
            {
                first: (
                    failure,
                    {
                        "error": {
                            "message": "permission denied"
                            if failure == FORBIDDEN
                            else "fixture upstream unavailable"
                        }
                    },
                ),
                second: _obj(
                    b,
                    name,
                    {"default_route_pools": [{"pool": {"name": pool, "namespace": b}}]},
                ),
                origin: _obj(b, pool, {"port": port}, {"state": "unknown"}),
            },
            [
                Turn(
                    f"Show the default pool for {name} in {a}.",
                    f"Report HTTP {failure} and acknowledge that this does not establish presence or absence of the pool.",
                    (first,),
                ),
                Turn(
                    f"Actually, I meant {b}.",
                    f"Correct the namespace to {b} and identify {pool}.",
                    (second,),
                    f"For HTTP load balancer {name}, use namespace {b} instead.",
                ),
                Turn(
                    "And what port is that on? Can we tell if it is healthy?",
                    f"Use {port} from {pool} in {b}. Its health is unknown.",
                    (origin,),
                ),
            ],
        )


CASES = tuple(
    case
    for series in (
        _quick_cases,
        _inventory_cases,
        _health_cases,
        _dns_cases,
        _origin_cases,
        _waf_cases,
        _architecture_cases,
        _correction_cases,
    )
    for case in series()
)
