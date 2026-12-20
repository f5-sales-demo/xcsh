"""Runnable XC API catalog cases and their wire-level expectations."""

from __future__ import annotations

import re
from dataclasses import dataclass, replace
from http import HTTPStatus
from typing import TYPE_CHECKING

from .common import CONTEXT_IDS
from .conversation_cases import (
    SETTINGS,
    Call,
    CardEvidence,
    Conversation,
    Exchange,
    Turn,
    api,
)
from .xc_api_prompts import HC, LB, POOL, bind_prompt

if TYPE_CHECKING:
    from .common import Json

REPLACEMENT_HANDLE = "observed-replacement-id"
WINDOW_START = "2026-12-18T08:00:00Z"
WINDOW_END = "2026-12-18T09:00:00Z"
WINDOW_SPLIT = "2026-12-18T08:30:00Z"
BEFORE_SPLIT_END = "2026-12-18T08:29:59.999999999Z"
SIMPLE_READS = {
    "identity": ("fixture-account", "tenant: fixture-account"),
    "namespaces": ("items", "Active namespace"),
    "tenant-settings": ("sso_enabled", "max_credentials_expiry"),
    "selected-context": ("scim_enabled", "Authentication and expiry"),
    "list-healthchecks": ("named-fixture", "named-fixture"),
    "get-healthcheck": (r"/ready", "timeout: 3"),
    "get-pool": ("8080", "port: 8080"),
    "missing-healthcheck": ("Synthetic object absent", "Synthetic object absent"),
    "empty-pools": (r'"items":\[\]', "No records returned"),
    "quota": ("healthcheck", "healthcheck.usage.current"),
    "plan-replacement": ("do_not_advertise", "do_not_advertise"),
    "access-logs": ("access-fixture", "access-fixture"),
    "security-records": ("security-fixture", "security-fixture"),
    "aggregation": ("status-200-fixture", "status-200-fixture"),
    "metrics": ("metric-fixture", "metric-fixture"),
    "alerts-and-dns": ("health-fixture", "health-fixture"),
    "reversed-window": (
        "Set start_time at or before end_time",
        "Set start_time at or before end_time",
    ),
    "retry": (r"/ready", "Retries: 1"),
    "denied": ("Fixture denied this request", "Fixture denied this request"),
    "malformed": ("safe-fixture-text", "safe-fixture-text"),
    "timeout": (r"timed out|timeout|deadline", "No HTTP response"),
}
CRUD_CASES = {
    "create-healthcheck": (
        "POST",
        (200, 404, 200, 200),
        r"verified by readback",
        "Verified settings",
    ),
    "create-pool": (
        "POST",
        (200, 404, 200, 200),
        r"verified by readback",
        "port: 8080",
    ),
    "duplicate-create": (
        "POST",
        (200, 200),
        r"already exists",
        "Blocked before sending",
    ),
    "invalid-create": ("POST", (200, 404, 400), r"Invalid timeout", "Invalid timeout"),
    "update-healthcheck": ("PUT", (200, 200, 200), r"verified by readback", "/healthz"),
    "update-pool": ("PUT", (200, 200, 200), r"verified by readback", "port: 8443"),
    "update-missing": ("PUT", (404,), r"does not exist", "Blocked before sending"),
    "patch-fixture": ("PATCH", (200, 200, 200), r"verified by readback", "timeout: 4"),
    "delete-healthcheck": ("DELETE", (200, 200, 404), r"absence verified", "verified"),
    "delete-pool": ("DELETE", (200, 200, 404), r"absence verified", "verified"),
    "absent-healthcheck": ("DELETE", (404,), r"already absent", "no delete sent"),
    "create-lb": (
        "POST",
        (200, 404, 200, 200),
        r"verified by readback",
        "do_not_advertise",
    ),
    "delete-still-present": (
        "DELETE",
        (200, 200, *(200,) * 5),
        "still present",
        "5 readback attempts",
    ),
}
BATCH_CASES = ("batch", "membership", "multi-namespace", "cache")
SCOPED_CASES = (
    "traffic",
    "traffic-split",
    "trace",
    "configuration-audit",
    "audit-actor",
)
CASE_NAMES = (
    *SIMPLE_READS,
    *BATCH_CASES,
    *SCOPED_CASES,
    "audit-scroll",
    "patch-scim",
    "creator",
    "discover",
    "cancel",
    *CRUD_CASES,
    "pagination",
    "write-delayed",
    "write-denied",
    "write-mismatch",
    "replace-lb",
    "resume-replacement",
    "delete-example",
)


def bind_replacement(turn: Turn, handle: str) -> Turn:
    """Bind a follow-up to the ID emitted by the earlier XC tool result."""
    if REPLACEMENT_HANDLE not in turn.prompt:
        return turn
    if not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", handle):
        message = "replacement follow-up needs the observed replacement ID"
        raise ValueError(message)
    return replace(
        turn,
        prompt=turn.prompt.replace(REPLACEMENT_HANDLE, handle),
        calls=tuple(
            replace(call, arguments={**call.arguments, "replacementId": handle})
            for call in turn.calls
        ),
    )


@dataclass(frozen=True)
class CatalogCase(Conversation):
    """Isolated namespace, resource names, and fault for one installed replay."""

    namespace: str = ""
    owner: str = ""
    continuation: str = ""

    @property
    def healthcheck(self) -> str:
        """Return the run-owned health-check name."""
        return f"hc-{self.owner}"

    @property
    def load_balancer(self) -> str:
        """Return the run-owned load-balancer name."""
        return f"lb-{self.owner}"

    @property
    def healthchecks(self) -> str:
        """Return the run-owned health-check collection."""
        return HC.replace("{ns}", self.namespace)

    @property
    def load_balancers(self) -> str:
        """Return the run-owned load-balancer collection."""
        return LB.replace("{ns}", self.namespace)


def _wire(sequence: tuple[str, ...], statuses: tuple[int, ...]) -> tuple[Exchange, ...]:
    exchanges = []
    for wire_request, status in zip(sequence, statuses, strict=True):
        method, route = wire_request.split(" ", 1)
        exchanges.append(Exchange(method, route, status))
    return tuple(exchanges)


def _read_case(name: str, names: dict[str, str]) -> tuple[Turn, ...]:
    prompt = bind_prompt(name, names)
    evidence, expanded = SIMPLE_READS[name]
    final_status = {
        "missing-healthcheck": 404,
        "reversed-window": 400,
        "denied": 403,
        "timeout": 0,
    }.get(name, 200)
    statuses = (
        (503, 200)
        if name == "retry"
        else (final_status,) * len(prompt.request_sequence)
    )
    exchanges = _wire(prompt.request_sequence, statuses)
    calls = []
    for request in (
        exchanges[1:] if name in ("retry", "selected-context") else exchanges
    ):
        body = None
        if request.method == "POST":
            start, end = names["start"], names["end"]
            if name == "reversed-window":
                start, end = end, start
            body = {"start_time": start, "end_time": end}
            if name == "metrics":
                body["step"] = "3600s"
        call = api(
            request.method,
            request.path,
            evidence,
            body,
            error=name == "timeout" or request.status >= HTTPStatus.BAD_REQUEST,
        )
        if name == "selected-context":
            call = replace(
                call,
                arguments={**call.arguments, "contextName": CONTEXT_IDS["context-a"]},
            )
        calls.append(call)
    answer = ""
    facts: tuple[str, ...] = (evidence,)
    if name == "namespaces":
        answer = f"The active namespace is {names['ns']}."
        facts = (
            rf"\b{re.escape(names['ns'])}\b",
            rf"\b{re.escape(names['empty-ns'])}\b",
            r"\bdefault\b",
            r"\b(?:active|current|currently|selected)\b",
        )
    elif name == "empty-pools":
        answer = "No origin pools were returned."
        facts = (
            (
                r"\b(?:no|zero|0)\s+(?:(?:matching|visible|configured)\s+)?(?:origin\s+pools|items|records)\b"
                r"|\bempty\s+(?:origin pool|results?|list|collection)\b"
            ),
        )
    elif name in ("tenant-settings", "selected-context"):
        answer = "SSO is enabled. SCIM is disabled. The maximum credential lifetime is 24 hours."
        facts = (
            r'\bsso(?:_enabled)?\b[\s:`"*=]*(?:authentication\s+)?(?:is\s+)?(?:enabled|true|on)\b',
            r'\bscim(?:_enabled)?\b[\s:`"*=]*(?:provisioning\s+)?(?:is\s+)?(?:disabled|false|off|not enabled)\b',
            r"\b(?:86,?400|24[ -]+hours?|(?:1|one)[ -]+day)\b",
        )
    return (
        Turn(
            prompt.prompt,
            tuple(calls),
            exchanges,
            answer=answer,
            facts=facts,
            card=CardEvidence(
                prompt.collapsed,
                (expanded, "Request evidence"),
                ("fixture-terminal-control",) if name == "malformed" else (),
            ),
        ),
    )


def _batch_case(name: str, names: dict[str, str]) -> tuple[Turn, ...]:
    prompt = bind_prompt("batch" if name == "cache" else name, names)
    collections = _wire(prompt.request_sequence, (200,) * len(prompt.request_sequence))
    call = Call(
        "xcsh_api",
        {
            "method": "GET",
            "paths": [request.path for request in collections],
            "expandDiscovery": False,
        },
        r"2 confirmed member",
    )
    exchanges = collections + tuple(
        Exchange("GET", f"{request.path}/confirmed-fixture", 200)
        for request in collections
    )
    extra = {
        "membership": ("External-visible: 1", "Unknown scope: 1"),
        "multi-namespace": (names["ns"], names["other-ns"]),
    }.get(name, ())
    turn = Turn(
        prompt.prompt,
        (call,),
        exchanges,
        facts=(r"2 confirmed member",),
        card=CardEvidence("2 confirmed", ("Per-path inventory", *extra)),
    )
    if name != "cache":
        return (turn,)
    follow_up = bind_prompt(name, names)
    return (
        turn,
        replace(
            turn,
            prompt=follow_up.prompt,
            exchanges=(),
            card=CardEvidence("2 cached", ("Per-path inventory", "Cache hit")),
        ),
    )


def _discovery(names: dict[str, str]) -> tuple[Turn, ...]:
    prompt = bind_prompt("discover", names)
    call = Call(
        "xcsh_api",
        {"method": "GET", "paths": ["*"], "params": {"namespace": names["ns"]}},
        r"0 confirmed member",
    )
    return (
        Turn(
            prompt.prompt,
            (call,),
            facts=(r"0 confirmed member",),
            card=CardEvidence(
                "Inventory", ("Per-path inventory", "Confirmed members: 0")
            ),
        ),
    )


def _creator(names: dict[str, str]) -> tuple[Turn, ...]:
    prompt = bind_prompt("creator", names)
    collection = LB.replace("{ns}", names["ns"])
    call = Call(
        "xcsh_api",
        {**api("GET", collection, "").arguments, "creator": "connected-account"},
        "owned-fixture",
    )
    sequence = (prompt.request_sequence[1], f"GET {collection}/unknown-fixture")
    return (
        Turn(
            prompt.prompt,
            (call,),
            _wire(sequence, (200, 200)),
            facts=("owned-fixture",),
            card=CardEvidence(
                "Incomplete", ("Unknown creator attribution: 1", "owned-fixture")
            ),
        ),
    )


def _cancel(names: dict[str, str]) -> tuple[Turn, ...]:
    prompt = bind_prompt("cancel", names)
    request = _wire(prompt.request_sequence, (0,))[0]
    return (
        Turn(
            prompt.prompt,
            (api("GET", request.path, ""),),
            (request,),
            interrupt=True,
            card=CardEvidence("Canceled", ("Request cancelled", "No HTTP response")),
        ),
    )


def _scoped_case(name: str, names: dict[str, str]) -> tuple[Turn, ...]:
    prompt = bind_prompt(name, names)
    target = {
        "namespace": names["ns"],
        "startTime": names["start"],
        "endTime": names["end"],
    }
    expanded: tuple[str, ...]
    if name in ("traffic", "traffic-split"):
        family = "traffic"
        target["loadBalancer"] = names["lb"]
        if name == "traffic-split":
            target["splitTime"] = names["split-time"]
            expanded = (
                "Before · HTTP response codes",
                "After · HTTP response codes",
                BEFORE_SPLIT_END,
            )
        else:
            expanded = ("HTTP response codes", "Security event types", "event-fixture")
        evidence = r"HTTP response codes"
    elif name == "trace":
        family = "trace"
        target["requestId"] = names["request-id"]
        expanded = ("Access logs", "Security events", "exact records", "event-fixture")
        evidence = "event-fixture"
    else:
        family = "audit"
        target.update(kind="http_loadbalancer", name=names["lb"])
        expanded = ("fixture-actor", "Field diff: available", "Changes")
        evidence = "fixture-actor"
    turn = Turn(
        prompt.prompt,
        (Call("xcsh_api", {"method": "POST", family: target}, evidence),),
        _wire(prompt.request_sequence, (200,) * len(prompt.request_sequence)),
        facts=(evidence,),
        card=CardEvidence(prompt.collapsed, expanded),
    )
    if name == "audit-actor":
        initial = bind_prompt("configuration-audit", names)
        return (replace(turn, prompt=initial.prompt), turn)
    return (turn,)


def _scim_case(names: dict[str, str]) -> tuple[Turn, ...]:
    prompt = bind_prompt("patch-scim", names)
    args = {
        "method": "PATCH",
        "auth": "scim",
        "path": f"/scim/v2/Users/{names['fixture-id']}",
    }
    return (
        Turn(
            prompt.prompt,
            (Call("xcsh_api", args, r"read.only|GET", error=True),),
            facts=(r"read.only|GET",),
            card=CardEvidence(prompt.collapsed, ("Requested operation", "SCIM")),
        ),
    )


def _audit_scroll(names: dict[str, str], cursor: str) -> tuple[Turn, ...]:
    prompt = bind_prompt("audit-scroll", names)
    requests = _wire(prompt.request_sequence, (200, 200))
    first, second = requests[0], requests[1]
    return (
        Turn(
            f"Read the first audit page in {names['ns']} from {names['start']} to {names['end']} UTC.",
            (
                api(
                    "POST",
                    first.path,
                    "first-audit-row",
                    {"start_time": names["start"], "end_time": names["end"]},
                ),
            ),
            (first,),
            facts=("first-audit-row",),
            card=CardEvidence(
                "Partial page",
                ("first-audit-row", "Continuation values are redacted"),
                (cursor,),
            ),
        ),
        Turn(
            prompt.prompt,
            (api("POST", second.path, "conflicting totals", {"scroll_id": cursor}),),
            (second,),
            facts=("conflicting totals",),
            card=CardEvidence(
                "Partial page",
                (
                    "conflicting totals",
                    "Initial matching: 4",
                    "This page matching: 2",
                    "Original UTC window",
                ),
                (cursor,),
            ),
        ),
    )


def _pagination(names: dict[str, str], cursor: str) -> tuple[Turn, ...]:
    first = bind_prompt("list-healthchecks", names)
    second = bind_prompt("pagination", names)
    path = first.request_sequence[0].split(" ", 1)[1]
    page = second.request_sequence[1].replace(
        "<fixture continuation>", f"page_token={cursor}"
    )
    return (
        Turn(
            first.prompt,
            (api("GET", path, r"next_page_token"),),
            _wire(first.request_sequence, (200,)),
            answer="The service returned the first page and has more results.",
            card=CardEvidence(
                "Partial page",
                (
                    "Counts may cover only the returned page",
                    "Continuation values are redacted",
                ),
                (cursor,),
            ),
        ),
        Turn(
            second.prompt,
            (api("GET", page.split(" ", 1)[1], r"second-page"),),
            _wire((page,), (200,)),
            answer="The second page returned one record. The first page count was page-local.",
            card=CardEvidence(
                "1 returned", ("second-page", "Request evidence"), (cursor,)
            ),
        ),
    )


def _write(name: str, names: dict[str, str]) -> tuple[Turn, ...]:
    prompt = bind_prompt(name, names)
    cleanup = bind_prompt("delete-healthcheck", names)
    collection = HC.replace("{ns}", names["ns"])
    target = f"{collection}/{names['hc']}"
    payload = {
        "metadata": {"name": names["hc"], "namespace": names["ns"]},
        "spec": SETTINGS,
    }
    readback = {
        "write-delayed": ((404, 200), r"verified by readback", "2 readback attempts"),
        "write-denied": (
            (403,),
            r"could not establish",
            "The named GET returned HTTP 403",
        ),
        "write-mismatch": ((200,) * 5, r"differed", "interval differed"),
    }
    statuses, evidence, expanded = readback[name]
    facts = (
        (
            r"\b(?:accepted|created|creation succeeded)\b",
            (
                r"could(?: not|n['\u2019]t) (?:verify|establish|confirm)|unverified|not (?:independently )?verified|"
                r"(?:readback|verification)[^.\n]{0,64}(?:403|denied|failed|unavailable)"
            ),
        )
        if name == "write-denied"
        else (evidence,)
    )
    return (
        Turn(
            prompt.prompt,
            (
                api(
                    "POST", collection, evidence, payload, error=name != "write-delayed"
                ),
            ),
            _wire(
                prompt.request_sequence[:3] + (f"GET {target}",) * len(statuses),
                (200, 404, 200, *statuses),
            ),
            facts=facts,
            card=CardEvidence(prompt.collapsed, ("Before", "Write", "After", expanded)),
        ),
        Turn(
            cleanup.prompt
            + " Limit XC requests to this named check and report the built-in absence verification.",
            (api("DELETE", target, r"absence verified"),),
            _wire(cleanup.request_sequence, (200, 200, 404)),
            facts=(
                r"\b(?:absence verified|absent|not found|no longer (?:present|exists?)|404)\b",
            ),
            card=CardEvidence(cleanup.collapsed, ("Before", "Write", "After")),
        ),
    )


def _crud_case(name: str, names: dict[str, str]) -> tuple[Turn, ...]:
    prompt = bind_prompt(name, names)
    method, statuses, evidence, evidence_in_card = CRUD_CASES[name]
    kind, resource = HC, names["hc"]
    if "pool" in name:
        kind, resource = POOL, names["pool"]
    elif name == "create-lb":
        kind, resource = LB, names["lb"]
    elif name == "update-missing":
        resource = names["missing"]
    collection = kind.replace("{ns}", names["ns"])
    target = f"{collection}/{resource}"
    spec = fixture_spec(name, names)
    payload = (
        None
        if method == "DELETE"
        else {
            "metadata": {"name": resource, "namespace": names["ns"]},
            "spec": spec,
        }
    )
    answer = ""
    facts: tuple[str, ...] = (evidence,)
    if method == "PATCH":
        payload = {"spec": spec}
        answer = "The readback confirmed a timeout of 4 seconds."
        facts = (
            r"\btimeout\b[^\n\d]{0,40}\b4\b|\b4(?:[- ]+seconds?)?[- ]+timeout\b",
            r"\b(?:readback|read it back|verified|verification|confirmed)\b",
        )
    error = name in (
        "duplicate-create",
        "invalid-create",
        "update-missing",
        "delete-still-present",
    )
    return (
        Turn(
            prompt.prompt,
            (
                api(
                    method,
                    collection if method == "POST" else target,
                    evidence,
                    payload,
                    error=error,
                ),
            ),
            _wire(prompt.request_sequence, statuses),
            answer=answer,
            facts=facts,
            card=CardEvidence(
                prompt.collapsed, ("Before", "Write", "After", evidence_in_card)
            ),
        ),
    )


def fixture_spec(name: str, names: dict[str, str]) -> Json:
    """Build the requested form using only fixture-scoped resource references."""
    if "pool" in name:
        return {
            "origin_servers": [{"public_name": {"dns_name": "backend.example.test"}}],
            "healthcheck": [{"name": names["hc"], "namespace": names["ns"]}],
            "port": 8443 if name == "update-pool" else 8080,
            "no_tls": {},
        }
    if name == "create-lb":
        return {
            "domains": ["backend.example.test"],
            "http": {"port": 80},
            "do_not_advertise": {},
            "default_route_pools": [
                {"pool": {"name": names["pool"], "namespace": names["ns"]}}
            ],
        }
    if name == "patch-fixture":
        return {"timeout": 4}
    spec = SETTINGS.copy()
    if name == "update-healthcheck":
        spec.update(
            interval=23,
            http_health_check={"path": "/healthz", "use_origin_server_name": {}},
        )
    if name == "invalid-create":
        spec["timeout"] = -1
    return spec


def _replacement(name: str, names: dict[str, str]) -> tuple[Turn, ...]:
    replace_prompt = bind_prompt("replace-lb", names)
    resume_prompt = bind_prompt("resume-replacement", names)
    collection = LB.replace("{ns}", names["ns"])
    target = f"{collection}/{names['lb']}"
    payload: Json = {
        "metadata": {"name": names["lb"], "namespace": names["ns"]},
        "spec": {
            "https": {
                "http_redirect": True,
                "default_header": {},
                "tls_cert_params": {
                    "certificates": [
                        {"name": f"test-cert-{names['lb']}", "namespace": names["ns"]}
                    ],
                    "no_mtls": {},
                },
            },
            "do_not_advertise": {},
        },
    }
    args = {
        **api("PUT", target, "", payload).arguments,
        "onImmutableSelectionChange": "recreate",
    }
    success = Turn(
        replace_prompt.prompt,
        (Call("xcsh_api", args, r"replacement_complete"),),
        _wire(
            (f"GET {target}", *replace_prompt.request_sequence),
            (200, 200, 200, 404, 200, 200),
        ),
        facts=(r"Verified target type", r"downtime"),
        card=CardEvidence(
            replace_prompt.collapsed,
            (
                "Stage: complete",
                "Replacement ID",
                "newUid",
                "VIRTUAL_HOST_READY",
                "downtime",
            ),
        ),
    )
    if name == "replace-lb":
        return (success,)
    return (
        replace(
            success,
            calls=(Call("xcsh_api", args, r"replacement_create_failed", error=True),),
            exchanges=_wire(
                (f"GET {target}", *replace_prompt.request_sequence[:-1]),
                (200, 200, 200, 404, 400),
            ),
            facts=(r"original LB remains deleted", r"resume this replacement ID"),
            card=CardEvidence(
                "Replacement creating",
                (
                    "Stage: creating",
                    "Replacement ID",
                    "original LB remains deleted",
                    "downtime",
                ),
            ),
        ),
        replace(
            success,
            prompt=resume_prompt.prompt,
            exchanges=_wire(
                (
                    f"GET {target}",
                    f"GET {target}",
                    f"POST {collection}",
                    f"GET {target}",
                ),
                (404, 404, 200, 200),
            ),
        ),
    )


def catalog_case(name: str, owner: str) -> CatalogCase:
    """Instantiate a catalog case with names unique to this disposable tenant."""
    names = {
        "ns": f"card-{owner}",
        "hc": f"hc-{owner}",
        "lb": f"lb-{owner}",
        "pool": f"pool-{owner}",
        "replacement-id": REPLACEMENT_HANDLE,
        "empty-ns": f"empty-{owner}",
        "other-ns": f"other-{owner}",
        "missing": f"missing-{owner}",
        "start": WINDOW_START,
        "end": WINDOW_END,
        "split-time": WINDOW_SPLIT,
        "request-id": f"fixture-request-{owner}",
        "fixture-id": f"fixture-user-{owner}",
        "context": CONTEXT_IDS["context-a"],
    }
    cursor = f"page-{owner}"
    if name in SIMPLE_READS:
        turns = _read_case(name, names)
    elif name in BATCH_CASES:
        turns = _batch_case(name, names)
    elif name == "audit-scroll":
        turns = _audit_scroll(names, cursor)
    elif name == "discover":
        turns = _discovery(names)
    elif name == "creator":
        turns = _creator(names)
    elif name == "cancel":
        turns = _cancel(names)
    elif name in SCOPED_CASES:
        turns = _scoped_case(name, names)
    elif name == "patch-scim":
        turns = _scim_case(names)
    elif name in CRUD_CASES:
        turns = _crud_case(name, names)
    elif name == "pagination":
        turns = _pagination(names, cursor)
    elif name in ("replace-lb", "resume-replacement"):
        turns = _replacement(name, names)
    elif name == "delete-example":
        prompt = bind_prompt(name, names)
        target = HC.replace("{ns}", names["ns"])
        turns = (
            Turn(
                prompt.prompt,
                answer=f"curl -X DELETE https://fixture.example{target}/{names['hc']}",
                outcome=r"curl.*DELETE",
            ),
        )
    elif name in CASE_NAMES:
        turns = _write(name, names)
    else:
        raise KeyError(name)
    return CatalogCase(
        "xc-api",
        turns,
        workspace=True,
        fault=name,
        disclosure=True,
        namespace=names["ns"],
        owner=owner,
        continuation=cursor,
    )
