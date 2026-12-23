"""Run read-only Herdr audit acceptance using independently observed XC records."""

# The live service and terminal runner exchange dynamic JSON.
# ruff: noqa: ANN001, ANN003, ANN201, PLR2004
from __future__ import annotations

import contextlib
import json
import re
import tempfile
from datetime import UTC, datetime, timedelta
from pathlib import Path

from .common import AcceptanceError, require, write_json
from .xc_api_live import parse_arguments, run_case
from .xc_api_live_lab import (
    AuditActor,
    AuditAttributionTurn,
    AuditRecordCounts,
    AuditRecordsTurn,
    CompoundAudit,
    CompoundAuditTurn,
    Expected,
    Lab,
    Turn,
    audit_field,
    command,
    exact,
    json_rows,
    require_live,
    utc,
)

KINDS = {
    "healthcheck": "healthchecks",
    "origin_pool": "origin_pools",
    "http_loadbalancer": "http_loadbalancers",
    "app_firewall": "app_firewalls",
}
AUDIT_CASES = (
    "pronoun",
    "field",
    "same-actor",
    "related-administrator",
    "compound",
    "aggregation",
    "continuation",
    "empty",
)
WRITE = re.compile(r"(?:^|\.)(create|replace|update|patch|delete)$", re.IGNORECASE)
SAFE_FIELD = re.compile(r'^[+-]\s*"([a-zA-Z0-9_.-]+)"\s*:\s*(.+)')
PRIVATE_FIELD = re.compile(
    r"token|password|credential|secret|certificate|key|cookie|authorization|header|body|value",
    re.IGNORECASE,
)


def kind(row):
    """Read the concrete object type from the log's qualified identity."""
    return (
        str(audit_field(row, "object_type") or "")
        .removesuffix(".Object")
        .split(".")[-1]
    )


def actor(row):
    """Return the recorded actor label if present."""
    return audit_field(row, "user")


def status(row):
    """Restrict attribution to successful HTTP writes."""
    value = str(audit_field(row, "rsp_code") or "")
    return int(value) if value.isdigit() else 0


def write(row):
    """Classify configuration writes independently of the request HTTP verb."""
    return bool(
        WRITE.search(
            str(audit_field(row, "rpc") or audit_field(row, "oper_name") or "")
        )
    )


def safe_diff(row):
    """Pick one independently observed scalar changed field suitable for a receipt."""
    for line in str(audit_field(row, "oper_diff") or "").splitlines():
        match = SAFE_FIELD.match(line)
        if not match or PRIVATE_FIELD.search(match[1]):
            continue
        with contextlib.suppress(ValueError):
            scalar = json.loads(match[2].removesuffix(","))
            if isinstance(scalar, (str, bool, int, float)) or scalar is None:
                return match[1]
    return None


def query(lab, window, **options):
    """Read one bounded page and stop acceptance for a throttled namespace."""
    document, request = lab.post("audit_logs", window=window, **options)
    require_live(request.status != 429, "tenant throttled the audit preflight")
    require_live(request.status == 200, "independent audit row query unavailable")
    return list(json_rows(document.get("logs", []))), document, request


def last_anchor(lab, now, explicit_window):
    """Find a safe attributable named object and a short complete query window."""
    historical = None
    windows = (
        [explicit_window]
        if explicit_window
        else [
            {
                "start_time": utc(now - timedelta(days=older)),
                "end_time": utc(now - timedelta(days=newer)),
            }
            for older, newer in ((7, 0), (14, 7), (21, 14), (29, 21))
        ]
    )
    for window in windows:
        rows, _, _ = query(lab, window, limit=300, sort="DESCENDING")
        candidates = [
            row
            for row in rows
            if actor(row)
            and 200 <= status(row) < 300
            and write(row)
            and kind(row) in KINDS
            and safe_diff(row)
        ]
        for row in candidates[:8]:
            evidence = anchor_evidence(lab, row, window)
            if not evidence:
                continue
            anchor, nearby, expected, current_status, current = evidence
            if current:
                return anchor, nearby, expected, current
            if current_status == 404 and historical is None:
                historical = anchor, nearby, expected, None
    if historical:
        return historical
    message = "no attributable known object and complete historical window"
    raise AcceptanceError(message)


def anchor_evidence(lab, row, window):
    """Read an independently bounded set of writes and verify current object identity."""
    when = datetime.fromisoformat(audit_field(row, "time"))
    name = audit_field(row, "object_name")
    if not isinstance(name, str) or not re.fullmatch(r"[a-z0-9-]+", name):
        return None
    start = max(window["start_time"], utc(when - timedelta(minutes=10)))
    end = min(window["end_time"], utc(when + timedelta(seconds=11)))
    scope = {"start_time": start, "end_time": end}
    nearby, data, expected = query(lab, scope, limit=300, sort="DESCENDING")
    if len(nearby) != int(data.get("total_hits", -1)):
        return None
    target = [
        item
        for item in nearby
        if kind(item) == kind(row)
        and audit_field(item, "object_name") == name
        and actor(item)
        and write(item)
        and 200 <= status(item) < 300
    ]
    if not target or not safe_diff(target[0]):
        return None
    resource = lab.config + KINDS[kind(row)] + "/" + name
    named, get = lab.get(resource)
    current = (
        get
        if get.status == 200 and named.get("metadata", {}).get("name") == name
        else None
    )
    return target[0], nearby, expected, get.status, current


def context_window(expected):
    """Render the independently verified scope and time to the natural prompts."""
    return f"{expected.filters['start_time']} to {expected.filters['end_time']} UTC"


def compound_evidence(namespace, anchor, rows, expected):
    """Compute the matching event set from the independently verified window."""
    resource = kind(anchor), audit_field(anchor, "object_name")
    account = actor(anchor)
    start, end = (expected.filters[key] for key in ("start_time", "end_time"))
    bounds = datetime.fromisoformat(start), datetime.fromisoformat(end)
    events = []
    for row in rows:
        if (
            audit_field(row, "object_namespace") != namespace
            or (kind(row), audit_field(row, "object_name")) != resource
            or actor(row) != account
            or not write(row)
            or not 200 <= status(row) < 300
        ):
            continue
        with contextlib.suppress(ValueError, TypeError):
            when = datetime.fromisoformat(audit_field(row, "time"))
            if bounds[0] <= when < bounds[1]:
                operation = str(
                    audit_field(row, "rpc") or audit_field(row, "oper_name")
                ).rsplit(".", 1)[-1]
                events.append(
                    (
                        AuditActor.from_row(row).reference,
                        audit_field(row, "time"),
                        operation,
                        str(status(row)),
                    )
                )
    require_live(
        0 < len(events) <= 25,
        "compound audit events do not fit a complete installed result",
    )
    return CompoundAudit(
        namespace, account, *resource, start, end, tuple(events), len(rows)
    )


def related_actor(lab, anchor, rows):
    """Confirm a direct named relationship using a fresh current configuration read."""
    own = actor(anchor)
    anchor_name = audit_field(anchor, "object_name")
    identities = {
        (kind(row), audit_field(row, "object_name")): row
        for row in rows
        if actor(row) and actor(row) != own and 200 <= status(row) < 300 and write(row)
    }
    probe = {(kind(anchor), anchor_name): anchor, **identities}
    for (resource_kind, name), row in list(probe.items())[:6]:
        if (
            resource_kind not in ("origin_pool", "http_loadbalancer")
            or not isinstance(name, str)
            or not re.fullmatch(r"[a-z0-9-]+", name)
        ):
            continue
        config, receipt = lab.get(lab.config + KINDS[resource_kind] + "/" + name)
        if receipt.status != 200:
            continue
        spec = config.get("spec", {})
        refs = (
            [("healthcheck", reference) for reference in spec.get("healthcheck", [])]
            if resource_kind == "origin_pool"
            else [
                ("origin_pool", entry.get("pool", {}))
                for entry in spec.get("default_route_pools", [])
            ]
            + [("app_firewall", spec.get("app_firewall", {}))]
        )
        for target_kind, target in refs:
            if not isinstance(target, dict) or target.get("namespace") != lab.ns:
                continue
            key = target_kind, target.get("name")
            if (resource_kind, name) == (
                kind(anchor),
                anchor_name,
            ) and key in identities:
                return identities[key]
            if key == (kind(anchor), anchor_name) and actor(row) != own:
                return row
    return None


def build_cases(lab, now, explicit_window=None):
    """Use one authorized namespace and independent observations for each live case."""
    cases: dict[str, tuple[tuple[str, ...], tuple[Turn, ...]]] = {}
    blocked: dict[str, str] = {}
    try:
        anchor, rows, expected, get = last_anchor(lab, now, explicit_window)
        anchor_name = audit_field(anchor, "object_name")
        account = AuditActor.from_row(anchor)
        observed_field = safe_diff(anchor)
        time_window = context_window(expected)
        scope = lab.ns
        target = f"the {kind(anchor).replace('_', ' ')} {anchor_name} in {scope}"
        same_actor = next(
            (
                row
                for row in rows
                if row is not anchor
                and actor(row) == actor(anchor)
                and write(row)
                and 200 <= status(row) < 300
                and audit_field(row, "object_name") != anchor_name
            ),
            None,
        )
        other = related_actor(lab, anchor, rows)
        cases["pronoun"] = (
            (
                f"Show {target}. For the next question use only the historical interval {time_window}."
                if get
                else f"Show recorded changes for {target} during the historical interval {time_window}. The object may no longer exist.",
                "Who last changed it successfully? Include any nearby records by that account and linked resources. Keep the recorded account label intact.",
            ),
            (
                Turn((exact(anchor_name),), (get or expected,), scope=scope),
                AuditAttributionTurn(
                    (), (expected,), scope=scope, audit_actors=(account,)
                ),
            ),
        )
        cases["field"] = (
            (
                f"Who last changed the {observed_field} setting on {target} during {time_window}? Give the exact field name and recorded account label.",
            ),
            (
                AuditAttributionTurn(
                    (exact(observed_field),),
                    (expected,),
                    scope=scope,
                    audit_actors=(account,),
                ),
            ),
        )
        if same_actor:
            cases["same-actor"] = (
                (
                    f"Who last successfully changed {target} during {time_window}? Include the other configuration changes by the same account within 15 minutes of the last write. Include the recorded account label.",
                ),
                (
                    AuditAttributionTurn(
                        (exact(audit_field(same_actor, "object_name")),),
                        (expected,),
                        scope=scope,
                        audit_actors=(
                            account,
                            AuditActor.from_row(same_actor, "sameActor"),
                        ),
                    ),
                ),
            )
        else:
            blocked["same-actor"] = (
                "no independently observed nearby activity by the same account"
            )
        if other:
            cases["related-administrator"] = (
                (
                    f"Who last successfully changed {target} during {time_window}, and what did another account change on a linked resource around then? Include both recorded account labels.",
                ),
                (
                    AuditAttributionTurn(
                        (exact(audit_field(other, "object_name")),),
                        (expected,),
                        scope=scope,
                        audit_actors=(
                            account,
                            AuditActor.from_row(other, "otherActors"),
                        ),
                    ),
                ),
            )
        else:
            blocked["related-administrator"] = (
                "no other independently observed administrator on a verified related resource"
            )
        cases["compound"] = (
            (
                f"Show successful writes by {actor(anchor)} to {target} during {time_window}. Apply actor, resource, outcome and time together. Include the start, exclude the end, and include the recorded account label.",
            ),
            (
                CompoundAuditTurn(
                    (exact(anchor_name), r"success|200|201|204"),
                    (expected,),
                    scope=scope,
                    audit_actors=(account,),
                    compound_audit=compound_evidence(scope, anchor, rows, expected),
                ),
            ),
        )
    except (AcceptanceError, ValueError, TypeError, KeyError):
        for name in (
            "pronoun",
            "field",
            "same-actor",
            "related-administrator",
            "compound",
        ):
            if name not in cases:
                blocked.setdefault(
                    name, "no independently verified prerequisite in the authorized lab"
                )
    add_counting_cases(lab, now, explicit_window, cases, blocked)
    try:
        window = {
            "start_time": utc(now - timedelta(minutes=12)),
            "end_time": utc(now - timedelta(minutes=2)),
        }
        _, body, expected = query(lab, window, limit=1)
        require_live(str(body.get("total_hits")) == "0", "no verified empty interval")
        cases["empty"] = (
            (
                f"Did any configuration writes occur in {lab.ns} during {context_window(expected)}? Give scoped evidence and coverage.",
            ),
            (
                Turn(
                    (
                        r"no (matching |recorded |configuration )*(activity|changes|writes)|\bzero\b|\b0\b",
                    ),
                    (expected,),
                    scope=lab.ns,
                ),
            ),
        )
    except AcceptanceError:
        blocked["empty"] = "no independently verified empty window"
    return cases, blocked


def add_counting_cases(lab, now, explicit_window, cases, blocked):
    """Verify aggregation and continuation without requiring a named attribution anchor."""
    try:
        scope = lab.ns
        sample_window = explicit_window or {
            "start_time": utc(now - timedelta(days=29)),
            "end_time": utc(now),
        }
        rows, _, expected = query(lab, sample_window, limit=4, sort="DESCENDING")
        time_window = context_window(expected)
        aggregation, group = lab.post(
            "audit_logs/aggregation",
            window={
                "start_time": expected.filters["start_time"],
                "end_time": expected.filters["end_time"],
            },
            field="USER",
        )
        if group.status == 200 and str(aggregation.get("total_hits", "")).isdigit():
            counts = AuditRecordCounts.from_response(aggregation, "qa")
            cases["aggregation"] = (
                (
                    f"Count audit log records by recorded USER in {scope} during {time_window}. Show every returned bucket with its recorded account label and count in a compact table. Include the total and report whether bucket coverage is complete or partial.",
                ),
                (
                    AuditRecordsTurn(
                        (exact(counts.total),),
                        (group,),
                        scope=scope,
                        audit_records=counts,
                    ),
                ),
            )
        else:
            blocked["aggregation"] = "independent USER aggregation unavailable"
        if len(rows) > 3:
            first = Expected(
                "POST", expected.path, 200, {**expected.filters, "limit": 1}
            )
            scroll = Expected("POST", expected.path + "/scroll", 200)
            cases["continuation"] = (
                (
                    f"Start a paginated configuration audit timeline in {scope} for {time_window}. Use one-row pages and retain the original scope.",
                    "Continue the same timeline beyond the initial scan. Report coverage and discrepancies.",
                ),
                (
                    Turn((r"partial|incomplete|more|continu",), (first,), scope=scope),
                    Turn(
                        (r"coverage|partial|continued|conflict",),
                        (scroll,),
                        scope=scope,
                    ),
                ),
            )
        else:
            blocked["continuation"] = (
                "the independently verified interval has at most three records"
            )
    except (AcceptanceError, ValueError, TypeError, KeyError):
        blocked.setdefault("aggregation", "independent USER aggregation unavailable")
        blocked.setdefault("continuation", "no independent continuation data")


def main(argv):
    """Verify the exact candidate, then write only sanitized per-case evidence."""
    args = parse_arguments(argv, cases=AUDIT_CASES)
    selected = set(args.case or AUDIT_CASES)
    receipt = {
        "owner": "xcsh issue 6264",
        "sourceCommit": args.commit,
        "tenant": args.tenant,
        "namespace": args.namespace,
        "model": args.model,
        "cases": {},
    }
    try:
        if not args.preflight:
            identity = json.loads(command(args.executable, "--prototype-identity"))
            require(
                identity.get("base_commit") == args.commit
                and identity.get("dirty") is False,
                "installed prototype does not match the clean candidate source",
            )
            args.build = receipt["build"] = identity["build_id"]
        lab = Lab(args)
        receipt["verifiedIdentityAndNamespace"] = True
        cases, blocked = build_cases(
            lab,
            datetime.now(UTC).replace(microsecond=0),
            lab.window if args.start else None,
        )
        receipt["cases"].update(
            {
                name: {"result": "blocked", "reason": reason}
                for name, reason in blocked.items()
                if name in selected
            }
        )
        for name, (prompts, turns) in cases.items():
            if name not in selected:
                continue
            if args.preflight:
                result = {"result": "ready", "turns": len(turns)}
            else:
                try:
                    with tempfile.TemporaryDirectory(prefix="xcsh-audit-live-") as temp:
                        rows = run_case(args, lab, turns, prompts, Path(temp))
                    result = {
                        "result": "passed"
                        if all(row["result"] == "passed" for row in rows)
                        else "failed",
                        "turns": rows,
                    }
                except (AcceptanceError, OSError, ValueError):
                    result = {
                        "result": "blocked",
                        "reason": "scoped Herdr session or evidence did not validate",
                    }
            receipt["cases"][name] = result
            print(args.tenant, name, result["result"], flush=True)
    except (AcceptanceError, OSError, ValueError, KeyError):
        receipt["blocker"] = (
            "candidate or independently verified tenant scope unavailable"
        )
    write_json(args.receipt, receipt)
    args.receipt.chmod(0o600)
    if args.preflight:
        return 0 if receipt.get("verifiedIdentityAndNamespace") else 1
    return (
        0
        if receipt["cases"].keys() == selected
        and all(result["result"] == "passed" for result in receipt["cases"].values())
        else 1
    )
