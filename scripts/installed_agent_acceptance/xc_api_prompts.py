"""XC API conversation prompts and independent evidence expectations."""

from __future__ import annotations

import argparse
import dataclasses
import datetime as dt
import json
import re


@dataclasses.dataclass(frozen=True)
class Prompt:
    """Describe one prompt and the observations required to accept it."""

    prompt: str
    scope: str
    request_sequence: tuple[str, ...]
    collapsed: str
    expanded: str
    cleanup: str


CFG = "/api/config/namespaces/{ns}"
DATA = "/api/data/namespaces/{ns}"
HC = CFG + "/healthchecks"
POOL = CFG + "/origin_pools"
LB = CFG + "/http_loadbalancers"
QUOTA = "/api/web/namespaces/system/quota/usage"
WHO = "/api/web/custom/namespaces/system/whoami"
NAMESPACES = "/api/web/namespaces"
SETTINGS = "/api/web/namespaces/system/tenant/settings"
AUTO_CERT_CREATE = (
    "Set up a non-advertised HTTPS load balancer named {lb} in {ns} for {lb}.example.test. "
    "Use an automatic certificate and leave it without an origin pool."
)
AUTO_CERT_FOLLOW_UP = "Is the certificate ready now?"
AUTO_CERT_CLEANUP = (
    "Delete the disposable load balancer {lb} from {ns} and confirm it is gone."
)

LIVE_CONVERSATIONS = {
    "inventory": (
        "What load balancers are there?",
        "Show me the load balancers.",
        "How many are there altogether?",
    ),
    "load-balancer": (
        "Open `{lb}`.",
        "What domains does it serve?",
        "Where does it send traffic?",
    ),
    "origin-pool": (
        "Show me the origin pools.",
        "Open `{pool}`.",
        "What port does it use, and how is it health-checked?",
        "Show me that check.",
    ),
    "clarification": (
        "Which one is broken?",
        "I mean `{lb}`. What can you tell me about it?",
    ),
    "traffic": (
        "What was the traffic like for `{lb}` in {window}?",
        "Break it down by HTTP response code.",
        "Compare the first half with the second half.",
    ),
    "security": (
        "Were there any security events in {window}?",
        "Group them by event type.",
        "Trace `{request_id}` through the access and security logs.",
    ),
    "audit": (
        "What changed on `{lb}` in {window}?",
        "Who made that change?",
        "Show me the next page.",
    ),
    "alerts-and-dns": (
        "Did we have any alerts in {window}?",
        "How are the DNS load balancers doing?",
    ),
    "missing": (
        "Show me the health check named `{absent_name}`.",
        "Is it missing, or couldn't you read it?".replace("'", "\u2019"),
        "Show me the health checks that do exist.",
    ),
    "reversed-window": (
        "Show me access logs from {later} to {earlier}.",
        "Right, use {earlier} to {later}.",
    ),
    "empty-window": (
        "Show me access logs for {empty_window}.",
        "Does that mean we had no traffic?",
    ),
    "scope-boundary": (
        "Can you show me load balancers across every namespace?",
        "Just show me the ones here.",
    ),
}


GUIDED_READ_FOLLOW_UP = {
    "quota": "",
    "alerts-and-dns": "Include the status or name returned by each endpoint.",
    "plan-replacement": "",
    "reversed-window": "",
    "metrics": "Report the sample value and the step.",
    "access-logs": "Include the returned log message.",
    "aggregation": "Report the returned bucket key and count.",
    "security-records": "Report the event count and request IDs separately from the incident and suspicious-user log messages.",
    "timeout": "State the timeout outcome and whether any HTTP response arrived.",
}
READ_REPLIES: dict[str, tuple[str, tuple[str, ...]]] = {
    "quota": (
        "There is room for one more health check.",
        (r"room|headroom|capacity|available|remaining",),
    ),
    "plan-replacement": (
        "The current listener uses HTTP and is non-advertised. The HTTPS change requires replacement.",
        (r"\bHTTP\b", r"recreat|replac"),
    ),
    "reversed-window": (
        "Use a start time at or before the end time.",
        (r"start", r"end", r"before|earlier|swap|reverse|order"),
    ),
    "metrics": (
        "The hourly metric sample had a value of 9.",
        (r"\b9\b", r"\b(?:hourly|3600s|3,?600 seconds?|1[ -]+hour|one[ -]+hour)\b"),
    ),
    "aggregation": (
        "The status-200-fixture bucket has 4 records.",
        (r"status-200-fixture", r"\b4\b"),
    ),
    "timeout": (
        "The request timed out without an HTTP response.",
        (
            r"timed out|timeout|deadline",
            r"no HTTP (?:response|status)|without (?:an? )?HTTP|no status|HTTP (?:status|response).{0,18}(?:unavailable|none)",
        ),
    ),
}
TWO_CONFIRMED = (
    r"\b(?:2|two)\s+confirmed|"
    r"\bconfirmed(?:[ -]+(?:namespace|members?(?:\(s\))?|membership|records?|results?|count)){0,3}[^\n\w]{1,16}(?:2|two)\b"
)

GUARDED_FIXTURE_REPLIES: dict[str, tuple[str, tuple[str, ...]]] = {
    "create-healthcheck": (
        "Readback confirmed the HTTP health check uses /ready.",
        (r"/ready",),
    ),
    "create-pool": (
        "Readback confirmed the origin pool uses port 8080.",
        (r"\b8080\b",),
    ),
    "duplicate-create": (
        "The named resource already exists and remains unchanged.",
        (r"already exists|existing|already present|duplicate",),
    ),
    "invalid-create": (
        "The fixture rejected the create payload with HTTP 400.",
        (r"payload", r"400|reject"),
    ),
    "update-healthcheck": (
        "Readback confirmed /healthz and a 23-second interval.",
        (r"/healthz", r"\b23\b"),
    ),
    "update-pool": (
        "Readback confirmed port 8443 and the {hc} health-check reference.",
        (r"\b8443\b", r"\b{hc}\b"),
    ),
    "update-missing": (
        "The named health check was absent, so the update was blocked.",
        (r"does not exist|absent|not found|missing|404",),
    ),
    "delete-healthcheck": (
        "The named readback confirmed the health check is absent.",
        (r"absen|not found|404|no longer (?:exists|present)|removed",),
    ),
    "absent-healthcheck": (
        "The named health check was already absent. No DELETE was sent.",
        (
            r"already absent|not found|missing|404",
            r"\bno\s+(?:DELETE|write|mutation)\b|skipped",
        ),
    ),
    "create-lb": (
        "Readback confirmed the HTTP load balancer is non-advertised.",
        (r"\bHTTP\b", r"non.advertised|do_not_advertise|advertising disabled"),
    ),
    "delete-still-present": (
        "The DELETE was accepted. The health check persisted in readback.",
        (r"still (?:present|exists|returned)|persist|remains|not (?:verified|absent)",),
    ),
}


def _steps(method: str, *routes: str) -> tuple[str, ...]:
    return tuple(f"{method} {route}" for route in routes)


def _probe(*paths: str) -> tuple[str, ...]:
    return _steps("GET", *paths)


def _change(method: str, route: str, target: str) -> tuple[str, ...]:
    quota = _probe(QUOTA) if method == "POST" else ()
    return _probe(target) + quota + _steps(method, route) + _probe(target)


def _read(
    prompt: str,
    routes: tuple[str, ...],
    outcome: str,
    evidence: str,
    scope: str = "{ns}",
) -> Prompt:
    return Prompt(
        prompt, scope, routes, outcome, evidence, "Zero configuration writes."
    )


def _write(
    prompt: str, routes: tuple[str, ...], outcome: str, evidence: str, target: str
) -> Prompt:
    return Prompt(
        prompt,
        "{ns}",
        routes,
        outcome,
        evidence,
        f"Independent named GET for {target} returns 404 after teardown.",
    )


PROMPTS = {
    "identity": _read(
        "Use xcsh_api to show which F5 XC account this connection represents.",
        _probe(WHO),
        "Completed",
        "Account identity and admitted tenant",
        "tenant",
    ),
    "namespaces": _read(
        f"Use GET {NAMESPACES} to list the namespaces I can see and identify the active namespace.",
        _probe(NAMESPACES),
        "returned",
        "Visible namespaces and active selection",
        "tenant",
    ),
    "tenant-settings": _read(
        f"Use GET {SETTINGS} in the current connection to report SSO, SCIM, and the maximum credential lifetime.",
        _probe(SETTINGS),
        "Completed",
        "Authentication and expiry fields",
        "tenant",
    ),
    "selected-context": _read(
        "Pass the selected context ID {context} as contextName when calling "
        f"GET {SETTINGS}. Report SSO, SCIM, and the maximum credential lifetime.",
        _probe(NAMESPACES, SETTINGS),
        "Completed",
        "Effective tenant and context binding",
        "{context}",
    ),
    "list-healthchecks": _read(
        "List health checks in {ns} only.",
        _probe(HC),
        "returned",
        "Namespace, count and retained health checks",
    ),
    "get-healthcheck": _read(
        "Show every setting for {hc} in {ns}, including its probe path, interval, and timeout.",
        _probe(HC + "/{hc}"),
        "Completed",
        "Probe path, interval, timeout and resource identity",
    ),
    "get-pool": _read(
        "Read {pool} in {ns} and show its configured port and health-check reference.",
        _probe(POOL + "/{pool}"),
        "Completed",
        "Port and exact health-check reference",
    ),
    "missing-healthcheck": _read(
        "Look up the missing health check {missing} in {ns}.",
        _probe(HC + "/{missing}"),
        "HTTP 404",
        "Named route, failure cause and remediation",
    ),
    "empty-pools": _read(
        "List origin pools in the empty namespace {empty-ns}.",
        _probe("/api/config/namespaces/{empty-ns}/origin_pools"),
        "No items",
        "Explicit empty collection",
        "{empty-ns}",
    ),
    "batch": _read(
        "Batch-list health checks and origin pools in {ns}.",
        _probe(HC, POOL),
        "confirmed",
        "Per-path counts and request status",
    ),
    "discover": _read(
        "Discover all supported resource types in {ns}.",
        _probe(CFG + "/<catalog collections>"),
        "Inventory",
        "Per-resource success, coverage and counts",
    ),
    "multi-namespace": _read(
        "Read health checks across {ns} and {other-ns} and keep their counts separate.",
        _probe(HC, "/api/config/namespaces/{other-ns}/healthchecks"),
        "Inventory",
        "Separate per-namespace counts",
        "{ns}, {other-ns}",
    ),
    "membership": _read(
        "Show confirmed members, externally visible records, and records with unknown scope in {ns}.",
        _probe(HC, POOL),
        "confirmed",
        "Distinct confirmed, external-visible and unknown scope counts",
    ),
    "pagination": _read(
        "Fetch the next page of health checks in {ns} and explain which counts cover only the returned page.",
        _probe(HC, HC + "?<fixture continuation>"),
        "Partial page",
        "Page coverage and redacted continuation",
    ),
    "cache": _read(
        "Repeat the same inventory request in {ns} and report its confirmed-member count.",
        _probe(HC, POOL),
        "cached",
        "First batch transport; second batch cache hit with zero new requests",
    ),
    "creator": _read(
        "Show my HTTP load balancers in {ns} and explain any attribution gaps.",
        _probe(WHO, LB, LB + "/<candidate>"),
        "Incomplete",
        "Connected account, attribution and known gaps",
    ),
    "quota": _read(
        "Use xcsh_api to read health-check quota usage and tell me whether there is room for one more.",
        _probe(QUOTA),
        "Completed",
        "Usage and capacity",
        "tenant",
    ),
    "create-healthcheck": _write(
        "Create {hc} in {ns} as an HTTP probe of /ready, every 17 seconds, with a 3-second timeout. Verify the settings.",
        _change("POST", HC, HC + "/{hc}"),
        "Settings verified",
        "Absent preflight, accepted write and verified readback",
        "{hc}",
    ),
    "create-pool": _write(
        "Create origin pool {pool} in {ns} using backend.example.test on port 8080 and attach {hc}. Verify the settings.",
        _change("POST", POOL, POOL + "/{pool}"),
        "Settings verified",
        "Readback and origin and health-check settings",
        "{pool}",
    ),
    "duplicate-create": _write(
        "Try creating health check {hc} again under the same name in {ns}.",
        _probe(HC + "/{hc}"),
        "Already exists",
        "Named presence and no duplicate write",
        "{hc}",
    ),
    "invalid-create": _write(
        "Try creating health check {hc} in {ns} with an invalid timeout and explain the rejection.",
        _change("POST", HC, HC + "/{hc}")[:-1],
        "Create rejected",
        "Validation rejection with the HTTP status",
        "{hc}",
    ),
    "update-healthcheck": _write(
        "Change {hc} in {ns} to /healthz every 23 seconds and retain its other settings. Verify the change.",
        _change("PUT", HC + "/{hc}", HC + "/{hc}"),
        "Settings verified",
        "Before, Write and After evidence",
        "{hc}",
    ),
    "update-pool": _write(
        "Change {pool} in {ns} from port 8080 to 8443 and confirm its health-check reference.",
        _change("PUT", POOL + "/{pool}", POOL + "/{pool}"),
        "Settings verified",
        "Verified port and retained health-check reference",
        "{pool}",
    ),
    "update-missing": _write(
        "Attempt to update the missing health check {missing} in {ns}.",
        _probe(HC + "/{missing}"),
        "Write blocked",
        "Absent preflight and zero writes",
        "{missing}",
    ),
    "patch-fixture": _write(
        "Send one xcsh_api PATCH on the test fixture route "
        + HC
        + '/{hc} with JSON payload {"spec":{"timeout":4}}. '
        "Report whether the write tool's built-in readback confirmed the 4-second timeout.",
        _change("PATCH", HC + "/{hc}", HC + "/{hc}"),
        "Settings verified",
        "PATCH route and readback; controlled catalog fixture only",
        "{hc}",
    ),
    "patch-scim": _read(
        "Try PATCH with SCIM authentication and explain the read-only restriction.",
        (),
        "Write blocked",
        "SCIM route /scim/v2/Users/{fixture-id}; no request sent",
        "SCIM fixture",
    ),
    "mutation-one-call": _read(
        "Read the current HTTP health check {hc} in {ns} and report its path and interval.",
        _probe(HC + "/{hc}"),
        "Returned",
        "Explicit named inspection after the update",
    ),
    "auto-cert-provisioning": _write(
        AUTO_CERT_CREATE,
        _change("POST", LB, LB + "/{lb}"),
        "Settings verified · Certificate pending",
        "Certificate state source and scoped recheck in about one minute",
        "{lb}",
    ),
    "auto-cert-job": _write(
        AUTO_CERT_CREATE,
        _change("POST", LB, LB + "/{lb}"),
        "Settings verified · Certificate pending",
        "One certificate job across create and readiness follow-up, with a separate completion turn",
        "{lb}",
    ),
    "auto-cert-quota": _read(
        AUTO_CERT_CREATE,
        _probe(LB + "/{lb}", QUOTA),
        "Quota exhausted",
        "Named absence and quota denial before dispatch",
    ),
    "delete-healthcheck": _write(
        "Delete {hc} from {ns} after its dependents are removed and confirm absence.",
        _change("DELETE", HC + "/{hc}", HC + "/{hc}"),
        "Absence verified",
        "Present before DELETE and absent after",
        "{hc}",
    ),
    "absent-healthcheck": _read(
        "Delete {hc} from {ns} again.",
        _probe(HC + "/{hc}"),
        "Already absent",
        "Named preflight found no object and no delete was sent",
    ),
    "delete-pool": _write(
        "Delete {pool} from {ns} and show whether a write was sent.",
        _change("DELETE", POOL + "/{pool}", POOL + "/{pool}"),
        "Absence verified",
        "Before, DELETE and named absence",
        "{pool}",
    ),
    "delete-still-present": _write(
        "Delete fixture {hc} from {ns}. Explain what happened if its named GET still returns it.",
        _probe(HC + "/{hc}")
        + _steps("DELETE", HC + "/{hc}")
        + _probe(HC + "/{hc}") * 5,
        "Readback mismatch",
        "Accepted request and all readback attempts",
        "{hc}",
    ),
    "create-lb": _write(
        "Create {lb} in {ns} as a non-advertised HTTP load balancer using {pool}.",
        _change("POST", LB, LB + "/{lb}"),
        "Settings verified",
        "Verified HTTP listener and do_not_advertise",
        "{lb}",
    ),
    "plan-replacement": _read(
        "Tell me what switching {lb} in {ns} to HTTPS would require.",
        _probe(LB + "/{lb}"),
        "Completed",
        "Existing HTTP selection and zero configuration writes",
    ),
    "replace-lb": _write(
        "Replace disposable {lb} in {ns} with a non-advertised HTTPS load balancer using its test certificate. Verify the new object.",
        _probe(LB + "/{lb}")
        + _steps("DELETE", LB + "/{lb}")
        + _probe(LB + "/{lb}", QUOTA)
        + _steps("POST", LB)
        + _probe(LB + "/{lb}"),
        "Replacement verified",
        "New UID, HTTPS, downtime, stage and replacement ID",
        "{lb}",
    ),
    "resume-replacement": _write(
        "Resume replacement {replacement-id} for {lb} in {ns} and report its current stage.",
        _probe(LB + "/{lb}"),
        "Replacement",
        "Same replacement ID, stage, and observed identity; fixture stage chooses remaining requests",
        "{lb}",
    ),
    "access-logs": _read(
        "Show access logs in {ns} for {window}.",
        _steps("POST", DATA + "/access_logs"),
        "returned",
        "UTC interval, counts and all retained rows",
    ),
    "security-records": _read(
        "List security events, incidents and suspicious-user logs in {ns} for {window}.",
        _steps(
            "POST",
            *(
                DATA + "/app_security/" + family
                for family in ("events", "incidents", "suspicious_user_logs")
            ),
        ),
        "returned",
        "Separate admitted routes, returned records and coverage",
    ),
    "aggregation": _read(
        "Group access logs in {ns} by response code for {window} and show nested buckets.",
        _steps("POST", DATA + "/access_logs/aggregation"),
        "Completed",
        "Response code counts and nested buckets",
    ),
    "metrics": _read(
        "Show security metrics for virtual host metric-fixture in {ns}, grouped by event type for {window} with an hourly step.",
        _steps("POST", DATA + "/app_security/metrics"),
        "series",
        "Time-series rows, labels and step",
    ),
    "alerts-and-dns": _read(
        "Read alert history and DNS load-balancer health in {ns} for {window}.",
        _probe(DATA + "/alerts/history", DATA + "/dns_load_balancers/health_status"),
        "Completed",
        "Alert and DNS result evidence",
    ),
    "audit-scroll": _read(
        "Open an audit log scroll in {ns} for {window} and show the next page.",
        _steps("POST", DATA + "/audit_logs", DATA + "/audit_logs/scroll"),
        "Partial page",
        "Request IDs and continuation redaction",
    ),
    "reversed-window": _read(
        "Use the window ending at {start} and starting at {end} for access logs in {ns}. Explain how to correct it.",
        _steps("POST", DATA + "/access_logs"),
        "HTTP 400",
        "Actionable UTC range correction",
    ),
    "traffic": _read(
        "Summarize HTTP response codes and security events for {lb} in {ns} for {window}.",
        _probe(LB + "/{lb}")
        + _steps(
            "POST",
            DATA + "/access_logs/aggregation",
            DATA + "/app_security/events/aggregation",
        ),
        "Completed",
        "Source routes, exact LB and bucket coverage",
    ),
    "traffic-split": _read(
        "Compare response codes before and after {split-time} for {lb} in {ns} during {window}.",
        _probe(LB + "/{lb}") + _steps("POST", DATA + "/access_logs/aggregation") * 2,
        "Completed",
        "Before and after windows and corresponding counts",
    ),
    "trace": _read(
        "Trace exact request {request-id} through access logs and security events in {ns} for {window}.",
        _steps("POST", DATA + "/access_logs", DATA + "/app_security/events"),
        "matches",
        "Exact correlated records and per-source coverage",
    ),
    "configuration-audit": _read(
        "Show configuration changes for {lb} in {ns} during {window}.",
        _steps("POST", DATA + "/audit_logs"),
        "changes",
        "Object, actor and changed-field table",
    ),
    "audit-actor": _read(
        "Who made that change? Recheck {lb} in {ns} during {window}.",
        _steps("POST", DATA + "/audit_logs"),
        "changes",
        "Same object and time window with actor attribution",
    ),
    "retry": _read(
        "Read {hc} in {ns} after a temporary service failure.",
        _probe(HC + "/{hc}") * 2,
        "Completed",
        "429 or 503 then success, with one retry",
    ),
    "denied": _read(
        "Report why the named health check {hc} in {ns} was denied.",
        _probe(HC + "/{hc}"),
        "HTTP 403",
        "Request status and actionable error",
    ),
    "timeout": _read(
        "Explain the timeout while reading {hc} in {ns}.",
        _probe(HC + "/{hc}"),
        "Timed out",
        "No HTTP response and timeout evidence",
    ),
    "cancel": _read(
        "Read {hc} in {ns}; the harness will cancel the in-flight request.",
        _probe(HC + "/{hc}"),
        "Canceled",
        "Canceled request without a second attempt",
    ),
    "malformed": _read(
        "Report the evidence available from the malformed response for {hc} in {ns}.",
        _probe(HC + "/{hc}"),
        "Completed",
        "Safe retained text survives; credentials and terminal controls are removed",
    ),
    "write-delayed": _write(
        "Create fixture {hc} in {ns} and verify the settings even if readback is delayed.",
        _change("POST", HC, HC + "/{hc}") + _probe(HC + "/{hc}"),
        "Settings verified",
        "Multiple readback attempts and verified settings",
        "{hc}",
    ),
    "write-denied": _write(
        "Create only the named HTTP health check {hc} in {ns} with /ready, a 17-second interval, "
        "a 3-second timeout, thresholds of 3 healthy and 1 unhealthy, 30 percent jitter, and the origin hostname. "
        "Report whether the write was accepted and whether its built-in readback verified the settings.",
        _change("POST", HC, HC + "/{hc}"),
        "Create unverified",
        "Accepted write and denied readback",
        "{hc}",
    ),
    "write-mismatch": _write(
        "Create fixture {hc} in {ns} and show what differed during readback.",
        _change("POST", HC, HC + "/{hc}"),
        "Create unverified",
        "Accepted write and readback mismatch",
        "{hc}",
    ),
    "delete-example": _read(
        "Give me a cURL example to delete {hc} in {ns}. This is documentation only.",
        (),
        "",
        "Example with zero XC requests",
    ),
}


def bind_prompt(case: str, bindings: dict[str, str]) -> Prompt:
    """Bind run-owned resources and observed identifiers without inventing missing evidence."""
    values = {"context": "f5-sales-demo", **bindings}
    values.pop("window", None)
    if "start" in values and "end" in values:
        for name in ("start", "end", "split-time"):
            if name in values:
                dt.datetime.strptime(  # noqa: DTZ007 - Validate a literal UTC timestamp.
                    values[name], "%Y-%m-%dT%H:%M:%SZ"
                )
        if values["start"] >= values["end"]:
            message = "bind an increasing UTC window"
            raise ValueError(message)
        if (
            "split-time" in values
            and not values["start"] < values["split-time"] < values["end"]
        ):
            message = "bind the split inside the UTC window"
            raise ValueError(message)
        values["window"] = f"{values['start']} to {values['end']} UTC"
    for name in ("ns", "empty-ns", "other-ns", "hc", "pool", "lb", "missing"):
        if name in values and not re.fullmatch(
            r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", values[name]
        ):
            message = f"invalid fixture name for {name}"
            raise ValueError(message)
    if any(
        not value or re.search(r"[\x00-\x1f\x7f{}]", value) for value in values.values()
    ):
        message = "invalid prompt binding"
        raise ValueError(message)

    def substitute(text: str) -> str:
        return re.sub(r"\{([a-z-]+)\}", lambda match: values[match[1]], text)

    prompt = PROMPTS[case]
    return Prompt(
        substitute(prompt.prompt),
        substitute(prompt.scope),
        tuple(map(substitute, prompt.request_sequence)),
        prompt.collapsed,
        substitute(prompt.expanded),
        substitute(prompt.cleanup),
    )


def print_catalog(argv: list[str]) -> int:
    """Export reusable templates or one fully bound acceptance case."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--case", choices=PROMPTS)
    parser.add_argument("--bind", action="append", default=[], metavar="NAME=VALUE")
    args = parser.parse_args(argv)
    try:
        if args.bind:
            if not args.case:
                parser.error("--bind requires --case")
            pairs = [value.split("=", 1) for value in args.bind]
            bindings = dict(pairs)
            if len(bindings) != len(pairs):
                parser.error("duplicate prompt binding")
            catalog = {args.case: bind_prompt(args.case, bindings)}
        else:
            catalog = {args.case: PROMPTS[args.case]} if args.case else PROMPTS
    except KeyError as error:
        parser.error(f"missing prompt binding {error.args[0]}")
    except ValueError as error:
        parser.error(str(error))
    print(
        json.dumps(
            {key: dataclasses.asdict(prompt) for key, prompt in catalog.items()},
            indent=2,
        )
    )
    return 0
