"""Compare migrated audit turns with the fixture, the wire and the journal."""

# ruff: noqa: ANN001, ANN201, PLR2004
from __future__ import annotations

import hashlib
from collections import Counter
from dataclasses import dataclass

from .common import Json, text_content
from .xc_api_prompts import NAMESPACES, WHO
from .xc_audit_cases import MONITOR, POOL, PRIYA
from .xc_audit_claims import AuditEvent, check_claim, synthetic_excerpt
from .xc_audit_fixture import (
    SHOP,
    STAGING,
    audit_parameters,
    audit_resource,
    audit_wire_row,
    request_receipts,
)

SCOPE = ("namespace", "startTime", "endTime")
FILTERS = ("actors", "resources", "outcome", "groupBy", "excludeEnd")
OUTCOMES = {"successful", "failed", "unknown"}
WRITE_OPERATIONS = {"create", "replace", "update", "patch", "delete"}
DISCOVERY = {("GET", WHO), ("HEAD", NAMESPACES), ("GET", NAMESPACES)}


@dataclass(frozen=True)
class VerifiedAudit:
    """Fixture events proven by a call and its complete scoped response."""

    scope: tuple[str, str, str]
    events: tuple[AuditEvent, ...]


def fixture_window(query, records):
    """Select the inclusive wire window independently of the installed tool."""
    ns, start, end = (query[key] for key in SCOPE)
    return tuple(
        audit_wire_row(row)
        for row in records
        if row["object_namespace"] == ns and start <= row["time"] <= end
    )


def selected_events(query, rows):
    """Independently apply the exact selectors and outcome to fixture records."""
    events = []
    resources = query.get("resources")
    if "kind" in query:
        resources = {audit_resource(query)}
    for _, kind, name, uid, time, actor, rpc, code, _ in rows:
        operation = rpc.rsplit(".", 1)[-1].lower()
        identity = (kind.split(".")[-2], name)
        outcome = (
            "successful"
            if 200 <= code < 300
            else "failed"
            if 400 <= code < 600
            else "unknown"
        )
        if operation not in WRITE_OPERATIONS:
            continue
        if resources and identity not in resources:
            continue
        if not all(
            (
                not query.get("actors") or actor in query["actors"],
                not query.get("outcome") or outcome == query["outcome"],
                not query.get("excludeEnd") or time != query["endTime"],
            )
        ):
            continue
        events.append(
            AuditEvent(identity, time, actor, operation, outcome, str(code), uid)
        )
    if query.get("mode") == "latest":
        successful = [event for event in events if event.outcome == "successful"]
        newest = max((event.time for event in successful), default=None)
        events = [event for event in successful if event.time == newest]
    return tuple(events)


def journal_event(change):
    """Read the exact structured event fields used for answer attribution."""
    return AuditEvent(
        audit_resource(change["resource"]),
        change["time"],
        change["actor"],
        change["operation"].lower(),
        change["outcome"],
        change["status"],
        change["objectId"],
    )


def bind_calls(messages, events):
    """Index unique journal tool calls, results and wire requests once per turn."""
    calls, results, wire = {}, {}, {}
    for message in messages:
        if message.get("role") == "assistant":
            for call in message.get("content", ()):
                if call.get("type") == "toolCall" and call.get("name") == "xcsh_api":
                    if not call.get("id") or call["id"] in calls:
                        return None
                    calls[call["id"]] = call
        elif (
            message.get("role") == "toolResult"
            and message.get("toolName") == "xcsh_api"
        ):
            identifier = message.get("toolCallId")
            if identifier not in calls or identifier in results:
                return None
            results[identifier] = message
    for event in events:
        if (event["method"], event["path"]) in DISCOVERY:
            continue
        identifier = event.get("requestId")
        if not identifier or identifier in wire:
            return None
        wire[identifier] = event
    receipts = {
        call_id: request_receipts(result) for call_id, result in results.items()
    }
    owners = Counter(identifier for ids in receipts.values() for identifier in ids)
    lineage = set(owners) == set(wire) and all(count == 1 for count in owners.values())
    return calls, results, receipts, wire, lineage


def page_matches(page, event, expected, target, namespace, total):
    """Match the journal page receipt to the actual response at the exact scope."""
    wire_scope = (
        event.get("credentialMatches"),
        event.get("endpoint"),
        event.get("method"),
        event.get("path"),
        event.get("status"),
        (event.get("payload") or {}).get("namespace"),
        (event.get("auditPage") or {}).get("total"),
    )
    page_receipt = (page.get("path"), page.get("status"), page.get("matching"))
    return wire_scope == (
        True,
        expected.endpoint,
        "POST",
        target,
        200,
        namespace,
        total,
    ) and page_receipt == (target, 200, str(total))


def verified_scan(report, query, wire, expected, records):
    """Require complete response pages in the original request and cursor order."""
    rows = fixture_window(query, records)
    scan = (report.get("coverage"), report.get("scanned"), report.get("matching"))
    incomplete = any(
        report.get(key)
        for key in ("omitted", "previouslyScanned", "canContinue", "problems")
    )
    if scan != ("complete", len(rows), str(len(rows))) or incomplete:
        return False
    pages = report.get("pages") or ()
    rows_served = []
    cursor = None
    seen = set()
    for index, page in enumerate(pages):
        identifier = page.get("requestId")
        event = wire.get(identifier, {})
        body = event.get("payload") or {}
        observed = event.get("auditPage") or {}
        target = expected.path + ("/scroll" if index else "")
        if (
            not identifier
            or identifier in seen
            or not page_matches(
                page, event, expected, target, query["namespace"], len(rows)
            )
        ):
            return False
        if index:
            token = body.get("scroll_id")
            if not token or hashlib.sha256(token.encode()).hexdigest() != cursor:
                return False
        elif (body.get("start_time"), body.get("end_time"), body.get("query")) != (
            query["startTime"],
            query["endTime"],
            "{}",
        ):
            return False
        seen.add(identifier)
        rows_served.extend(observed["rows"])
        cursor = observed["next"]
    return bool(pages) and cursor is None and Counter(rows_served) == Counter(rows)


def report_matches(report, actual):
    """Reconcile the runtime's normalized local selector with its call arguments."""
    selector = {
        key: report[key] for key in (*SCOPE, "mode", "kind", "name") if key in report
    }
    filters = report.get("filters") or {}
    if filters.keys() - set(FILTERS):
        return False
    selector.update(filters)
    return audit_parameters(selector) == {
        key: value
        for key, value in actual.items()
        if key not in ("pageSize", "continue")
    }


def nearby_matches(report, query, wire, expected):
    """Match each supplemental page and configuration read to its own receipt."""
    allowed = set()
    for nearby in report.get("nearby", ()):
        if (
            nearby.get("namespace") != query["namespace"]
            or not query["startTime"]
            <= nearby["startTime"]
            < nearby["endTime"]
            <= query["endTime"]
        ):
            return None
        for index, page in enumerate(nearby.get("pages", ())):
            event = wire.get(page.get("requestId"))
            target = expected.path + ("/scroll" if index else "")
            if (
                not event
                or not event["credentialMatches"]
                or (event["endpoint"], event["method"], event["path"], event["status"])
                != (expected.endpoint, "POST", target, page.get("status"))
                or page.get("path") != target
            ):
                return None
            body = event.get("payload") or {}
            if body.get("namespace") != query["namespace"] or (
                not index
                and (body.get("start_time"), body.get("end_time"))
                != (nearby["startTime"], nearby["endTime"])
            ):
                return None
            allowed.add(page["requestId"])
        for read in nearby.get("relationships", {}).get("reads", ()):
            event = wire.get(read.get("requestId"))
            if (
                not event
                or not event["credentialMatches"]
                or (event["endpoint"], event["method"], event["path"], event["status"])
                != (expected.endpoint, "GET", read.get("path"), read.get("status"))
            ):
                return None
            allowed.add(read["requestId"])
    return allowed


def verify_call(turn, actual, result, receipts, wire, wanted, records):
    """Verify one complete report against its exact wire scope and fixture events."""
    expected = turn.exchanges[0]
    details = result.get("details") or {}
    report = details.get("audit") or {}
    pages = report.get("pages") or ()
    if (
        result.get("isError")
        or details.get("status") != expected.status
        or not pages
        or details.get("requestId") != pages[0].get("requestId")
        or not report_matches(report, actual)
    ):
        return None
    if not verified_scan(report, actual, wire, expected, records):
        return None
    owned = {page["requestId"] for page in pages}
    supplemental = nearby_matches(report, actual, wire, expected)
    if supplemental is None or owned & supplemental or owned | supplemental != receipts:
        return None
    rows = fixture_window(wanted, records)
    expected_events = selected_events(wanted, rows)
    actual_events = selected_events(actual, rows)
    try:
        reported_events = Counter(journal_event(item) for item in report["changes"])
    except (KeyError, TypeError, AttributeError):
        return None
    if (
        Counter(expected_events) != Counter(actual_events)
        or Counter(actual_events) != reported_events
    ):
        return None
    return VerifiedAudit(tuple(wanted[key] for key in SCOPE), expected_events)


def read_evidence(turn, messages, events, records):
    """Find the required call without relaxing an unproved filter difference."""
    binding = bind_calls(messages, events)
    if binding is None:
        return None, "request-lineage", []
    calls, results, receipts, wire, lineage = binding
    wanted = audit_parameters(turn.calls[0].arguments["audit"])
    filters = []
    proof = None
    for identifier, call in calls.items():
        arguments = call.get("arguments", {})
        parameters = arguments.get("audit")
        if not parameters:
            continue
        actual = audit_parameters(parameters)
        outcome = actual.get("outcome")
        filters.append(outcome if outcome in OUTCOMES else "other" if outcome else None)
        comparable = actual.copy()
        if (
            turn.contract.equivalent_outcomes
            and outcome == "successful"
            and "outcome" not in wanted
        ):
            comparable.pop("outcome")
        if "pageSize" not in wanted:
            comparable.pop("pageSize", None)
        if (
            lineage
            and arguments.get("method") == "POST"
            and comparable == wanted
            and identifier in results
        ):
            proof = (
                verify_call(
                    turn,
                    actual,
                    results[identifier],
                    receipts[identifier],
                    wire,
                    wanted,
                    records,
                )
                or proof
            )
    if not lineage:
        return None, "request-lineage", filters
    return proof, None if proof else "missing-scoped-complete-evidence", filters


def rollout_evidence(prior):
    """Require the two simultaneous successful writes from the verified prior turn."""
    if prior is None:
        return None
    events = tuple(
        event
        for event in prior.events
        if event.actor == PRIYA
        and event.time[11:19] == "14:00:00"
        and event.outcome == "successful"
        and event.operation == "replace"
    )
    return (
        prior
        if Counter(event.resource for event in events) == Counter((POOL, MONITOR))
        else None
    )


def evaluate_recorded_turn(turn, messages, events, prior, *, complete, records=None):
    """Report evidence and claim outcomes independently when their inputs exist."""
    evidence, error, filters = None, None, []
    if turn.calls:
        wanted = audit_parameters(turn.calls[0].arguments["audit"])
        if records is None:
            records = STAGING if wanted["namespace"] == "staging" else SHOP
        facts = selected_events(wanted, fixture_window(wanted, records))
        if complete or any(message.get("role") == "toolResult" for message in messages):
            try:
                evidence, error, filters = read_evidence(
                    turn, messages, events, records
                )
            except (KeyError, AttributeError, TypeError, ValueError):
                error = "invalid-structured-evidence"
        if evidence and turn.contract.prior:
            if (
                prior is None
                or evidence.scope[0] != prior.scope[0]
                or not wanted.get("actors", set())
                <= {event.actor for event in prior.events}
            ):
                evidence, error = None, "prior-account-evidence"
            elif turn.contract.same_window and evidence.scope != prior.scope:
                evidence, error = None, "prior-window-evidence"
    else:
        evidence = rollout_evidence(prior)
        facts = evidence.events if evidence else ()
        if not evidence and (complete or messages):
            error = "prior-rollout-evidence"
    evidence_result: Json = {
        "status": "pass" if evidence else "fail" if error else "unevaluated"
    }
    if error:
        evidence_result["reason"] = error
    if filters:
        evidence_result["outcomeFilters"] = filters
    if evidence:
        evidence_result["verifiedEvents"] = len(evidence.events)
    answer = text_content(messages[-1]) if complete else ""
    claims: Json = {"status": "unevaluated"}
    if complete and (answer.strip() or messages[-1].get("stopReason") == "stop"):
        issue = (
            check_claim(turn.contract, answer, facts)
            if answer.strip()
            else "empty-answer"
        )
        claims = {"status": "fail" if issue else "pass"}
        if issue:
            claims["reason"] = issue
        if issue and answer.strip():
            claims["syntheticExcerpt"] = synthetic_excerpt(answer, facts)
    return evidence_result, claims, evidence
